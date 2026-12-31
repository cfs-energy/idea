#  Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
#
#  Licensed under the Apache License, Version 2.0 (the "License"). You may not use this file except in compliance
#  with the License. A copy of the License is located at
#
#      http://www.apache.org/licenses/LICENSE-2.0
#
#  or in the 'license' file accompanying this file. This file is distributed on an 'AS IS' BASIS, WITHOUT WARRANTIES
#  OR CONDITIONS OF ANY KIND, express or implied. See the License for the specific language governing permissions
#  and limitations under the License.
import hashlib
import re
from datetime import datetime, timedelta, timezone
from threading import RLock
from typing import List, Dict, Optional

from botocore.exceptions import ClientError

from ideadatamodel import GetProjectRequest, GetUserRequest
import ideavirtualdesktopcontroller
from ideavirtualdesktopcontroller.app.sessions import constants as sessions_constants
from ideadatamodel import (
    ListSessionsRequest,
    Notification,
    SocaPaginator,
    VirtualDesktopSession,
    VirtualDesktopServer,
    VirtualDesktopSessionState,
)
from ideadatamodel import constants, exceptions
from ideasdk.analytics.analytics_service import (
    AnalyticsEntry,
    EntryAction,
    EntryContent,
)
from ideasdk.utils import Utils, DateTimeUtils
from ideavirtualdesktopcontroller.app.events.events_utils import EventsUtils
from ideavirtualdesktopcontroller.app.permission_profiles.virtual_desktop_permission_profile_db import (
    VirtualDesktopPermissionProfileDB,
)
from ideavirtualdesktopcontroller.app.schedules.virtual_desktop_schedule_utils import (
    VirtualDesktopScheduleUtils,
)
from ideavirtualdesktopcontroller.app.servers.virtual_desktop_server_utils import (
    VirtualDesktopServerUtils,
)
from ideavirtualdesktopcontroller.app.session_permissions.virtual_desktop_session_permission_db import (
    VirtualDesktopSessionPermissionDB,
)
from ideavirtualdesktopcontroller.app.session_permissions.virtual_desktop_session_permission_utils import (
    VirtualDesktopSessionPermissionUtils,
)
from ideavirtualdesktopcontroller.app.sessions.virtual_desktop_session_db import (
    VirtualDesktopSessionDB,
)
from ideavirtualdesktopcontroller.app.sessions.dcv_session_recovery import (
    REBOOT_SECONDS,
)
from ideavirtualdesktopcontroller.app.ssm_commands.virtual_desktop_ssm_commands_db import (
    VirtualDesktopSSMCommandsDB,
)
from ideavirtualdesktopcontroller.app.ssm_commands.virtual_desktop_ssm_commands_utils import (
    BOOTSTRAP_REFRESH_VERSION,
    VirtualDesktopSSMCommandsUtils,
)
from ideasdk.aws.failure_capture import FailedHost, capture_failure
from ideavirtualdesktopcontroller.app.sessions.session_metrics import (
    publish_provisioning_failure,
)
from ideavirtualdesktopcontroller.app.virtual_desktop_controller_utils import (
    BOOTSTRAP_LOG_STREAM,
    bootstrap_status_admin_hint,
    BOOTSTRAP_STATUS_MESSAGES,
    VirtualDesktopControllerUtils,
    build_bootstrap_failure_message,
    build_bootstrap_log_hint,
    dcv_host_cloudwatch_logs_enabled,
    dcv_host_log_group,
    resolve_project_instance_profile_arn,
)

# a desktop in one of these states has no host worth moving onto another instance profile:
# it is on its way out, or it failed and would be retried by every pass for nothing.
# what the stopped desktop cleanup decided from: its warning write holds only while these stand
CLEANUP_WARNING_READ_KEYS = (
    sessions_constants.USER_SESSION_DB_STATE_KEY,
    sessions_constants.USER_SESSION_DB_CLEANUP_WARNING_SENT_ON_KEY,
    sessions_constants.USER_SESSION_DB_CLEANUP_WARNING_STOP_TIME_KEY,
    sessions_constants.USER_SESSION_DB_CLEANUP_EXEMPT_KEY,
)

INSTANCE_PROFILE_REPAIR_SKIPPED_STATES = {
    VirtualDesktopSessionState.DELETING,
    VirtualDesktopSessionState.DELETED,
    VirtualDesktopSessionState.ERROR,
}

# the queue behind this scheduled event makes a message visible again after 30s; going over
# that would replay it, so the pass gives up remaining work and resumes on the next message.
INSTANCE_PROFILE_REPAIR_TIME_BUDGET_MS = 10 * 1000

# a gpu driver build takes about ten minutes and ec2 mac launches up to twenty, so a shorter
# timeout would release healthy desktops; raise it here rather than in code; 0 disables the sweep.
PROVISIONING_TIMEOUT_CONFIG_KEY = (
    'virtual-desktop-controller.dcv_session.provisioning_timeout_seconds'
)
PROVISIONING_TIMEOUT_SECONDS_DEFAULT = 1800

PROVISIONING_TIMEOUT_TIME_BUDGET_MS = 10 * 1000

# a stopped desktop is billed for its volume for as long as it sits there, and a record whose
# instance is gone holds one of the owner's session slots for nothing. off unless enabled.
STOPPED_SESSION_CLEANUP_CONFIG_PREFIX = (
    'virtual-desktop-controller.dcv_session.stopped_session_cleanup'
)
STOPPED_SESSION_CLEANUP_KEEP_TAGS_DEFAULT = ['idea:keep', 'ideal:keep']
STOPPED_SESSION_CLEANUP_STATES = {
    VirtualDesktopSessionState.STOPPED,
    VirtualDesktopSessionState.ERROR,
}
STOPPED_SESSION_CLEANUP_COUNTERS = (
    'candidates',
    'kept',
    'no_stop_time',
    'not_due',
    'warned',
    'raced',
    'deleted',
    'orphans_cleaned',
    'failed',
)
# the two sweeps above may already have used most of the 30s the queue allows this message.
STOPPED_SESSION_CLEANUP_TIME_BUDGET_MS = 5 * 1000

OWNER_LEFT_PROJECT_MESSAGE = (
    "You are no longer a member of this desktop's project, so it cannot be started or "
    'connected to. Ask an administrator to move it to one of your projects or to add you '
    'back to the project. You can still delete it.'
)


PROJECT_DISABLED_MESSAGE = (
    "This desktop's project is disabled, so it cannot be started or connected to. Ask an "
    'administrator to enable the project or to move the desktop to another of your '
    'projects. You can still delete it.'
)
ADMIN_OWNER_LEFT_PROJECT_MESSAGE = (
    'The owner of this desktop is no longer a member of its project. Move it to one of '
    "the owner's projects, or add the owner back, before starting it."
)
ADMIN_PROJECT_DISABLED_MESSAGE = (
    "This desktop's project is disabled. Enable the project, or move the desktop to "
    "another of the owner's projects, before starting it."
)
# every reason a desktop is held for its project, to the owner and to an administrator
PROJECT_HOLD_MESSAGES = (
    OWNER_LEFT_PROJECT_MESSAGE,
    PROJECT_DISABLED_MESSAGE,
    ADMIN_OWNER_LEFT_PROJECT_MESSAGE,
    ADMIN_PROJECT_DISABLED_MESSAGE,
)
# one membership read per owner serves every check within this many seconds
OWNER_PROJECTS_CACHE_SECONDS = 30
_OWNER_PROJECTS_CACHE: Dict[str, tuple] = {}
_OWNER_PROJECTS_LOCK = RLock()


def _owner_project_ids(context, owner: str) -> frozenset:
    now = Utils.current_time_ms()
    with _OWNER_PROJECTS_LOCK:
        cached = _OWNER_PROJECTS_CACHE.get(owner)
        if cached is not None and cached[0] > now:
            return cached[1]
    project_ids = frozenset(
        project.project_id
        for project in context.projects_client.get_user_projects(username=owner)
    )
    with _OWNER_PROJECTS_LOCK:
        _OWNER_PROJECTS_CACHE[owner] = (
            now + OWNER_PROJECTS_CACHE_SECONDS * 1000,
            project_ids,
        )
    return project_ids


def owner_project_refusal(
    context, session: VirtualDesktopSession, for_admin: bool = False
) -> Optional[str]:
    """
    why the desktop is held for its project, or None: its owner is no longer a member, or
    the project is disabled (the cluster manager's membership leaves disabled projects
    out). a desktop stored without a project, and the cluster administrator, are not held,
    as at create.
    """
    if session.project is None or Utils.is_empty(session.project.project_id):
        return None
    if session.owner == context.config().get_string(
        'cluster.administrator_username', required=True
    ):
        return None
    if session.project.project_id in _owner_project_ids(context, session.owner):
        return None
    try:
        project = context.projects_client.get_project(
            GetProjectRequest(project_id=session.project.project_id)
        ).project
    except Exception:
        project = None
    if project is not None and not project.is_enabled():
        return ADMIN_PROJECT_DISABLED_MESSAGE if for_admin else PROJECT_DISABLED_MESSAGE
    return ADMIN_OWNER_LEFT_PROJECT_MESSAGE if for_admin else OWNER_LEFT_PROJECT_MESSAGE


def desktop_cleanup_table_name(context) -> str:
    """where the cluster manager records that a deletion notice was sent"""
    return f'{context.cluster_name()}.{context.module_id()}.desktop-cleanup'


def initialize_desktop_cleanup_table(context):
    """the receipt table: pk 'delivered', sk the receipt, expiring at expires_at"""
    name = desktop_cleanup_table_name(context)
    if context.aws_util().dynamodb_check_table_exists(name, True):
        return
    context.aws_util().dynamodb_create_table(
        create_table_request={
            'TableName': name,
            'AttributeDefinitions': [
                {'AttributeName': 'pk', 'AttributeType': 'S'},
                {'AttributeName': 'sk', 'AttributeType': 'S'},
            ],
            'KeySchema': [
                {'AttributeName': 'pk', 'KeyType': 'HASH'},
                {'AttributeName': 'sk', 'KeyType': 'RANGE'},
            ],
            'BillingMode': 'PAY_PER_REQUEST',
        },
        wait=True,
        ttl=True,
        ttl_attribute_name='expires_at',
    )


def cleanup_warning_receipt(idea_session_id: str, stopped_at: datetime) -> str:
    """the notice's receipt: one per desktop and stop episode, so a later stop needs a new one"""
    # 32 hex characters: the only receipt form the cluster manager records
    return hashlib.sha256(
        f'{idea_session_id}:{Utils.to_milliseconds(stopped_at)}'.encode()
    ).hexdigest()[:32]


CLEANUP_WARNING_NOTIFICATION_PREFIX = (
    'virtual-desktop-controller.dcv_session.notifications.cleanup_warning'
)

# the tag an admin exemption writes onto the instance, so it shows in ec2 and is honored by
# tooling outside idea. the session flag is what the cleanup pass itself reads.
CLEANUP_EXEMPT_TAG = 'idea:keep'

# ec2 formats StateTransitionReason like 'User initiated (2026-07-30 14:02:11 GMT)'
STATE_TRANSITION_TIME_PATTERN = re.compile(
    r'\((\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} GMT)\)'
)
STATE_TRANSITION_TIME_FORMAT = '%Y-%m-%d %H:%M:%S GMT'

# no bootstrap status on the host: all that is established is that it never checked in.
REBOOT_HOST_UNKNOWN_MESSAGE = (
    'The state of this desktop could not be checked. Try again in a few minutes.'
)
REBOOT_NO_HOST_MESSAGE = "This desktop's host no longer exists, so there is nothing to reboot. Delete this desktop and create a new one."
PROVISIONING_TIMEOUT_FAILURE_MESSAGE = 'The host for this desktop did not finish starting up within {minutes} minutes and never reported back to the cluster, so it has been released. Try again, and ask an administrator to check the host bootstrap log if it keeps happening.'


def parse_stop_time(state_transition_reason: Optional[str]) -> Optional[datetime]:
    """when ec2 stopped the instance, or None when the reason does not carry a time"""
    match = STATE_TRANSITION_TIME_PATTERN.search(state_transition_reason or '')
    if match is None:
        return None
    return datetime.strptime(match.group(1), STATE_TRANSITION_TIME_FORMAT).replace(
        tzinfo=timezone.utc
    )


def instance_state(instance: Optional[Dict]) -> str:
    return Utils.get_value_as_string(
        'Name', Utils.get_value_as_dict('State', instance, {}), ''
    )


# guards the sweep resume cursors below, which every queue handler thread shares
SWEEP_CURSOR_LOCK = RLock()

BOOTSTRAP_REFRESH_LINUX_BASE_OS = {
    'amazonlinux2023',
    'rhel8',
    'rhel9',
    'rhel10',
    'rocky8',
    'rocky9',
    'rocky10',
    'ubuntu2204',
    'ubuntu2404',
    'ubuntu2604',
}


class VirtualDesktopSessionUtils:
    # where the last sweep stopped, so a table larger than one pass's time budget is still
    # walked to the end across passes. None starts again at the first page.
    #
    # held on the class, never on the instance: every queue handler thread builds its own
    # VirtualDesktopSessionUtils, and threads come and go as the queue depth moves. Read
    # and written under SWEEP_CURSOR_LOCK, and assigned through the class so an assignment
    # cannot shadow the shared value with an instance attribute. Overlapping passes and a
    # controller restart only cost time, because every sweep is idempotent.
    _instance_profile_repair_cursor: Optional[str] = None
    _provisioning_timeout_cursor: Optional[str] = None
    _stopped_session_cleanup_cursor: Optional[str] = None
    _bootstrap_refresh_cursor: Optional[str] = None

    def __init__(
        self,
        context: ideavirtualdesktopcontroller.AppContext,
        db: VirtualDesktopSessionDB,
        session_permission_db: VirtualDesktopSessionPermissionDB,
        permission_profile_db: VirtualDesktopPermissionProfileDB,
    ):
        self.context = context
        self._controller_utils = VirtualDesktopControllerUtils(self.context)
        self.events_utils = EventsUtils(context=self.context)
        self._session_db = db
        self._session_permission_db = session_permission_db
        self._permission_profile_db = permission_profile_db
        self._schedule_utils = VirtualDesktopScheduleUtils(
            context=self.context, db=self._session_db.schedule_db
        )
        self._session_permission_utils = VirtualDesktopSessionPermissionUtils(
            context=self.context,
            db=self._session_permission_db,
            permission_profile_db=self._permission_profile_db,
        )
        self._server_utils = VirtualDesktopServerUtils(
            context=self.context, db=self._session_db.server_db
        )
        self._logger = context.logger('virtual-desktop-session-utils')

    _dcv_health_cursor = None

    def check_dcv_session_health(self):
        result = self._session_db.list_all_from_db(
            ListSessionsRequest(paginator=SocaPaginator(cursor=self._dcv_health_cursor))
        )
        for session in result.listing:
            if (
                session.reboot_deadline
                or session.state == VirtualDesktopSessionState.READY
                or (
                    session.recovering
                    and session.state == VirtualDesktopSessionState.INITIALIZING
                )
            ):
                self.events_utils.publish_validate_dcv_session_creation_event(
                    idea_session_id=session.idea_session_id,
                    idea_session_owner=session.owner,
                )
        self._dcv_health_cursor = result.cursor

    def create_session(
        self, session: VirtualDesktopSession, progress=None
    ) -> VirtualDesktopSession:
        # request has been validated and everything.
        try:
            session.server = self._server_utils.provision_host_for_session(
                session, progress=progress
            )
        except exceptions.SocaException as e:
            # the plain reason built while provisioning. str() would prefix the error code.
            session.failure_reason = e.message
            publish_provisioning_failure(
                self.context,
                session,
                getattr(e, 'launch_error_code', None) or 'create_failed',
            )
            return session
        except Exception as e:
            session.failure_reason = f'{e}'
            publish_provisioning_failure(self.context, session, 'internal')
            return session

        if not session.server:
            publish_provisioning_failure(self.context, session, 'no_host')
            session.failure_reason = (
                'Unable to create DCV host. Contact the Administrator.'
            )
            return session

        try:
            session = self._schedule_utils.update_schedule_for_session(
                self._schedule_utils.get_default_schedules(), session
            )
            session.state = VirtualDesktopSessionState.PROVISIONING
            return self._session_db.create(session)
        except Exception as e:
            # a launched host with no desktop row is counted and stopped by nothing
            self._logger.exception(
                f'desktop {session.idea_session_id} could not be recorded after its host '
                f'{session.server.instance_id} launched; releasing the host: {e}'
            )
            self._server_utils.terminate_dcv_hosts([session.server], force=True)
            try:
                self._schedule_utils.delete_schedules_for_session(session)
            except Exception as cleanup_error:
                self._logger.error(
                    f'schedules of {session.idea_session_id} left behind: {cleanup_error}'
                )
            publish_provisioning_failure(self.context, session, 'internal')
            session.failure_reason = 'The desktop could not be created. Try again, or contact the Administrator.'
            return session

    def repair_project_instance_profile(self, session: VirtualDesktopSession) -> bool:
        """
        move a desktop that launched before its project's bedrock instance profile existed
        onto that profile. the launch falls back to the shared dcv host profile, and
        without this the desktop is denied every bedrock call for the life of the instance.

        anything that cannot be established leaves the desktop as it is: the recorded
        profile is only corrected from what ec2 reports, never guessed.
        """
        if session.state in INSTANCE_PROFILE_REPAIR_SKIPPED_STATES:
            return False
        if Utils.is_empty(session.server) or Utils.is_empty(session.server.instance_id):
            return False

        project_instance_profile_arn = resolve_project_instance_profile_arn(
            self.context, self._logger, session
        )
        recorded = session.server.instance_profile_arn
        if project_instance_profile_arn is not None:
            keep = {project_instance_profile_arn}
        else:
            # not entitled now: the project's own profile stays on (a spent budget withdraws
            # nothing from a desktop), but another project's profile, which a move before this
            # release could leave behind, goes back to the shared one
            if Utils.is_empty(recorded):
                return False
            project_instance_profile_arn = self.context.config().get_string(
                'virtual-desktop-controller.dcv_host_instance_profile_arn'
            )
            keep = {project_instance_profile_arn}
            if recorded in keep:
                return False
            try:
                project = self.context.projects_client.get_project(
                    GetProjectRequest(project_id=session.project.project_id)
                ).project
            except Exception as e:
                self._logger.warning(
                    f'could not read the project of {session.idea_session_id}: {e}'
                )
                return False
            bedrock = getattr(project, 'bedrock', None)
            if bedrock is not None and Utils.is_not_empty(bedrock.instance_profile_arn):
                keep.add(bedrock.instance_profile_arn)
        if recorded in keep:
            return False

        instance_id = session.server.instance_id
        association = self._controller_utils.get_instance_profile_association(
            instance_id
        )
        if association is None:
            return False

        applied_instance_profile_arn = Utils.get_value_as_string(
            'Arn', Utils.get_value_as_dict('IamInstanceProfile', association, {})
        )
        if applied_instance_profile_arn in keep:
            # the host is on a profile it may keep, only the record was behind.
            self._record_applied_instance_profile(session, applied_instance_profile_arn)
            return False

        if not self._controller_utils.apply_instance_profile(
            instance_id=instance_id,
            instance_profile_arn=project_instance_profile_arn,
            association_id=Utils.get_value_as_string('AssociationId', association),
            stopped=session.state == VirtualDesktopSessionState.STOPPED,
            previous_arn=applied_instance_profile_arn,
        ):
            return False

        self._logger.info(
            f'moved {session.idea_session_id} host {instance_id} from instance profile '
            f'{applied_instance_profile_arn} to its project profile '
            f'{project_instance_profile_arn}'
        )
        self._record_applied_instance_profile(session, project_instance_profile_arn)
        return True

    def repair_project_instance_profiles(
        self, time_budget_ms: int = INSTANCE_PROFILE_REPAIR_TIME_BUDGET_MS
    ) -> int:
        """
        the same repair across every desktop, for the project profiles that were
        provisioned after their desktops launched. one desktop that cannot be repaired
        does not stop the rest, and a pass that runs out of time resumes at the page it
        stopped on: a desktop already on its project profile costs no aws call.
        """
        if not self._is_bedrock_enabled():
            return 0

        repaired = 0
        deadline = Utils.current_time_ms() + time_budget_ms
        with SWEEP_CURSOR_LOCK:
            cursor: Optional[str] = (
                VirtualDesktopSessionUtils._instance_profile_repair_cursor
            )
        resume_cursor = cursor
        loop_break = False
        while not loop_break:
            result = self._session_db.list_all_from_db(
                ListSessionsRequest(paginator=SocaPaginator(cursor=cursor))
            )
            for session in Utils.get_as_list(result.listing, []):
                if Utils.current_time_ms() >= deadline:
                    self._logger.info(
                        'instance profile repair is out of time for this pass, the '
                        'remaining desktops are checked on the next one'
                    )
                    with SWEEP_CURSOR_LOCK:
                        VirtualDesktopSessionUtils._instance_profile_repair_cursor = (
                            resume_cursor
                        )
                    return repaired
                try:
                    if self.repair_project_instance_profile(session):
                        repaired += 1
                except Exception as e:
                    self._logger.warning(
                        f'could not check the instance profile of session '
                        f'{session.idea_session_id}: {e}'
                    )
                resume_cursor = self._session_db.cursor_for(session) or resume_cursor
            cursor = result.cursor
            resume_cursor = cursor
            loop_break = Utils.is_empty(cursor)

        with SWEEP_CURSOR_LOCK:
            VirtualDesktopSessionUtils._instance_profile_repair_cursor = None
        return repaired

    def refresh_bootstrap(self, time_budget_ms: int = 10 * 1000) -> int:
        commands = VirtualDesktopSSMCommandsUtils(
            self.context, VirtualDesktopSSMCommandsDB(self.context)
        )
        attempted = 0
        submitted = 0
        deadline = Utils.current_time_ms() + time_budget_ms
        with SWEEP_CURSOR_LOCK:
            cursor = VirtualDesktopSessionUtils._bootstrap_refresh_cursor
        resume_cursor = cursor
        while True:
            result = self._session_db.list_all_from_db(
                ListSessionsRequest(paginator=SocaPaginator(cursor=cursor))
            )
            for session in Utils.get_as_list(result.listing, []):
                if attempted >= 5 or Utils.current_time_ms() >= deadline:
                    with SWEEP_CURSOR_LOCK:
                        VirtualDesktopSessionUtils._bootstrap_refresh_cursor = (
                            resume_cursor
                        )
                    return submitted
                try:
                    if self._bootstrap_refresh_due(session):
                        attempted += 1
                        commands.submit_ssm_command_to_refresh_bootstrap(session)
                        submitted += 1
                except Exception as e:
                    self._logger.warning(
                        f'Bootstrap refresh failed for session '
                        f'{session.idea_session_id}: {" ".join(str(e).splitlines())}'
                    )
                resume_cursor = self._session_db.cursor_for(session) or resume_cursor
            cursor = result.cursor
            resume_cursor = cursor
            if Utils.is_empty(cursor):
                with SWEEP_CURSOR_LOCK:
                    VirtualDesktopSessionUtils._bootstrap_refresh_cursor = None
                return submitted

    def _bootstrap_refresh_due(self, session: VirtualDesktopSession) -> bool:
        if not (
            session.state == VirtualDesktopSessionState.READY
            and session.base_os in BOOTSTRAP_REFRESH_LINUX_BASE_OS
            and session.server is not None
            and session.server.instance_id
        ):
            return False
        # Session rows embed an older copy of the server, so only the server table can
        # establish whether a completed refresh ran.
        server = self._session_db.server_db.get(session.server.instance_id)
        return (
            server is not None
            and (server.bootstrap_refresh_version or 0) < BOOTSTRAP_REFRESH_VERSION
        )

    def refresh_bootstrap_on_ready(self, session: VirtualDesktopSession) -> bool:
        """
        refresh a linux desktop as it becomes READY after a start or resume, so one that
        was created before a scheduler move gets the new scheduler name in /etc/pbs.conf
        now instead of on the next sweep, up to six hours later. the sweep stays the
        backstop: a refresh already on its way to the instance is not sent again, and
        anything that goes wrong here is logged and left to the sweep rather than failing
        the desktop.
        """
        try:
            if not self._bootstrap_refresh_due(session):
                return False
            commands_db = VirtualDesktopSSMCommandsDB(self.context)
            if commands_db.has_bootstrap_refresh_in_flight(
                session.server.instance_id, BOOTSTRAP_REFRESH_VERSION
            ):
                return False
            VirtualDesktopSSMCommandsUtils(
                self.context, commands_db
            ).submit_ssm_command_to_refresh_bootstrap(session)
            return True
        except Exception as e:
            self._logger.warning(
                f'Bootstrap refresh failed for session {session.idea_session_id}, '
                f'the sweep retries it: {" ".join(str(e).splitlines())}'
            )
            return False

    def _is_bedrock_enabled(self) -> bool:
        # no project carries an instance profile while the feature is off, so the whole
        # pass is skipped rather than reading every project to find that out.
        config = self.context.config()
        module_id = config.get_module_id(constants.MODULE_CLUSTER_MANAGER)
        return config.get_bool(f'{module_id}.bedrock.enabled', False)

    def _record_applied_instance_profile(
        self, session: VirtualDesktopSession, instance_profile_arn: str
    ):
        session.server.instance_profile_arn = instance_profile_arn
        self._session_db.update(session)

    def provisioning_timeout_seconds(self) -> int:
        return self.context.config().get_int(
            PROVISIONING_TIMEOUT_CONFIG_KEY,
            default=PROVISIONING_TIMEOUT_SECONDS_DEFAULT,
        )

    def fail_stuck_provisioning_session(
        self, session: VirtualDesktopSession, timeout_seconds: int
    ) -> bool:
        """
        fail a desktop whose host never became usable, and release the instance it is
        still being billed for. nothing else moves a desktop out of PROVISIONING: the host
        reports itself ready, and a host that aborted its own bootstrap never does.

        releasing someone's desktop is destructive, so anything that cannot be established
        leaves it running: a session whose record or creation time cannot be read, a
        session still inside the timeout, and an ec2 answer that could not be read.
        """
        if Utils.is_empty(session):
            return False
        if session.state != VirtualDesktopSessionState.PROVISIONING:
            return False
        if Utils.is_empty(session.server) or Utils.is_empty(session.server.instance_id):
            return False
        if session.created_on is None:
            self._logger.warning(
                f'session {session.idea_session_id} has no creation time, how long it '
                f'has been provisioning cannot be established. leaving it alone'
            )
            return False

        # PROVISIONING is only ever entered at creation, so created_on is when the launch
        # started and is not moved by anything else writing the record.
        provisioning_seconds = (
            Utils.current_time_ms() - Utils.to_milliseconds(session.created_on)
        ) / 1000
        if provisioning_seconds <= timeout_seconds:
            return False

        bootstrap_status = self._controller_utils.get_bootstrap_status(
            session.server.instance_id
        )
        if bootstrap_status is None:
            self._logger.warning(
                f'session {session.idea_session_id} has been provisioning for '
                f'{int(provisioning_seconds)}s, but ec2 could not be read for host '
                f'{session.server.instance_id}. leaving it alone'
            )
            return False

        if Utils.is_not_empty(bootstrap_status):
            failure_reason = build_bootstrap_failure_message(bootstrap_status)
        else:
            failure_reason = PROVISIONING_TIMEOUT_FAILURE_MESSAGE.format(
                minutes=int(timeout_seconds / 60)
            )
        self._fail_provisioning_session(session, failure_reason, bootstrap_status)
        return True

    def _fail_provisioning_session(
        self,
        session: VirtualDesktopSession,
        failure_reason: str,
        bootstrap_status: Optional[str],
    ):
        cause = self._capture_failed_host(session, failure_reason)
        session.failure_reason = (
            failure_reason
            + (f' {cause}' if cause else '')
            + build_bootstrap_log_hint(self.context, session.server.instance_id)
        )
        session.state = VirtualDesktopSessionState.ERROR
        if Utils.is_empty(bootstrap_status):
            reason = 'timeout'
        else:
            reason = (
                bootstrap_status
                if bootstrap_status in BOOTSTRAP_STATUS_MESSAGES
                else 'bootstrap_other'
            )
        publish_provisioning_failure(self.context, session, reason)

        self._logger.error(
            f'session {session.idea_session_id} failed while '
            f'provisioning on host {session.server.instance_id}, bootstrap status: '
            f'{bootstrap_status if Utils.is_not_empty(bootstrap_status) else "none"}. '
            f'{session.failure_reason}'
        )
        hint = bootstrap_status_admin_hint(self.context, bootstrap_status)
        if hint is not None:
            self._logger.error(f'session {session.idea_session_id}: {hint}')
        # recorded before the host is released, so a release that fails still leaves the desktop
        # out of PROVISIONING and logged; deleting the failed desktop releases the host again.
        self._session_db.update(session)

        response = self._server_utils.terminate_dcv_hosts([session.server], force=True)
        if 'ERROR' in response:
            self._logger.error(
                f'could not release host {session.server.instance_id} of session '
                f'{session.idea_session_id}: {Utils.get_value_as_string("ERROR", response)}'
            )
            return
        # ERROR alone does not end a run, a desktop can come back from it. this host cannot.
        self._session_db.history_db.close_runs(session)

    def _capture_failed_host(
        self, session: VirtualDesktopSession, failure_reason: str
    ) -> Optional[str]:
        """read while the host exists. returns a plain sentence for the desktop's owner, if any."""
        try:
            stack = session.software_stack
            instance_id = session.server.instance_id
            return capture_failure(
                self.context,
                self._logger,
                FailedHost(
                    kind='desktop',
                    identifier=session.idea_session_id,
                    instance_id=instance_id,
                    failure=failure_reason,
                    os=getattr(session.base_os, 'value', session.base_os),
                    arch=getattr(getattr(stack, 'architecture', None), 'value', None),
                    ami=getattr(stack, 'ami_id', None),
                    instance_type=session.server.instance_type,
                    release=self.context.module_version(),
                    log_group=dcv_host_log_group(self.context)
                    if dcv_host_cloudwatch_logs_enabled(self.context)
                    else None,
                    log_stream=BOOTSTRAP_LOG_STREAM.format(instance_id=instance_id),
                    owner=session.owner,
                ),
            )
        except Exception as e:
            self._logger.warning(f'could not read the failed host: {type(e).__name__}')
            return None

    def fail_bootstrap_aborted_sessions(self) -> int:
        """
        fail a provisioning desktop as soon as its host records that it gave up, rather
        than at the provisioning timeout. one ec2 call per pass; the session is looked up
        from the host, and only a PROVISIONING session still on that host is failed.
        """
        failures = self._controller_utils.list_bootstrap_failures()
        if not failures:
            return 0
        failed = 0
        for instance_id, bootstrap_status in failures.items():
            try:
                server = self._session_db.server_db.get(instance_id)
                if Utils.is_empty(server):
                    continue
                session = self._session_db.get_from_db(
                    idea_session_owner=server.idea_session_owner,
                    idea_session_id=server.idea_session_id,
                )
                if (
                    Utils.is_empty(session)
                    or session.state != VirtualDesktopSessionState.PROVISIONING
                    or Utils.is_empty(session.server)
                    or session.server.instance_id != instance_id
                ):
                    continue
                self._fail_provisioning_session(
                    session,
                    build_bootstrap_failure_message(bootstrap_status),
                    bootstrap_status,
                )
                failed += 1
            except Exception as e:
                self._logger.warning(
                    f'could not fail the desktop on host {instance_id} whose bootstrap '
                    f'recorded {bootstrap_status}: {e}'
                )
        return failed

    def fail_stuck_provisioning_sessions(
        self, time_budget_ms: int = PROVISIONING_TIMEOUT_TIME_BUDGET_MS
    ) -> int:
        """
        the same check across every desktop. one desktop that cannot be checked does not
        stop the rest, and a pass that runs out of time resumes at the page it stopped
        on: a desktop inside its timeout costs no aws call.
        """
        timeout_seconds = self.provisioning_timeout_seconds()
        if timeout_seconds <= 0:
            return 0

        failed = 0
        deadline = Utils.current_time_ms() + time_budget_ms
        with SWEEP_CURSOR_LOCK:
            cursor: Optional[str] = (
                VirtualDesktopSessionUtils._provisioning_timeout_cursor
            )
        resume_cursor = cursor
        loop_break = False
        while not loop_break:
            result = self._session_db.list_all_from_db(
                ListSessionsRequest(paginator=SocaPaginator(cursor=cursor))
            )
            for session in Utils.get_as_list(result.listing, []):
                if Utils.current_time_ms() >= deadline:
                    self._logger.info(
                        'the provisioning timeout sweep is out of time for this pass, '
                        'the remaining desktops are checked on the next one'
                    )
                    with SWEEP_CURSOR_LOCK:
                        VirtualDesktopSessionUtils._provisioning_timeout_cursor = (
                            resume_cursor
                        )
                    return failed
                try:
                    if self.fail_stuck_provisioning_session(session, timeout_seconds):
                        failed += 1
                except Exception as e:
                    self._logger.warning(
                        f'could not check how long session '
                        f'{session.idea_session_id if Utils.is_not_empty(session) else None} '
                        f'has been provisioning: {e}'
                    )
                resume_cursor = self._session_db.cursor_for(session) or resume_cursor
            cursor = result.cursor
            resume_cursor = cursor
            loop_break = Utils.is_empty(cursor)

        with SWEEP_CURSOR_LOCK:
            VirtualDesktopSessionUtils._provisioning_timeout_cursor = None
        return failed

    def set_cleanup_exemption(
        self,
        session: VirtualDesktopSession,
        exempt: bool,
        reason: Optional[str],
        actor: str,
    ) -> VirtualDesktopSession:
        """
        an admin override the stopped desktop cleanup honors ahead of anything it reads from
        ec2. the flag on the session record is authoritative; the tag mirrors it onto the
        instance and a tag that cannot be written is logged rather than failing the request.
        """
        reason = Utils.get_as_string(reason, default='').strip() or actor
        session.cleanup_exempt = True if exempt else None
        session.cleanup_exempt_reason = reason if exempt else None
        session = self._session_db.update(session)

        instance_id = session.server.instance_id if session.server else None
        if Utils.is_empty(instance_id):
            return session
        try:
            if exempt:
                self._controller_utils.create_tag(
                    instance_id, CLEANUP_EXEMPT_TAG, reason[:256]
                )
            else:
                self._controller_utils.delete_tag(instance_id, CLEANUP_EXEMPT_TAG)
        except Exception as e:
            self._logger.warning(
                f'could not update the {CLEANUP_EXEMPT_TAG} tag on {instance_id} for '
                f'session {session.idea_session_id}: {e}'
            )
        return session

    def _tear_down_session(
        self, session: VirtualDesktopSession, outcome: str, why: str, dry_run: bool
    ) -> str:
        who = f'session {session.idea_session_id} ({session.name}) of {session.owner}'
        if dry_run:
            self._logger.info(f'[dry run] would delete {who}: {why}')
            return outcome
        # the path VirtualDesktopAdmin.DeleteSessions takes: the host, the record, its schedules
        # and permissions go together, and the record deletion sends the owner the deleted notification
        _, failed = self.terminate_sessions([session])
        if failed:
            self._logger.error(f'could not delete {who}: {failed[0].failure_reason}')
            return 'failed'
        self._logger.info(f'deleted {who}: {why}')
        return outcome

    def _cleanup_warning_outcome(
        self, session: VirtualDesktopSession, stopped_at: datetime
    ) -> tuple:
        """
        what became of the deletion notice: ('sent', None), ('cannot-notify', reason) when the
        owner cannot be emailed for a reason retrying will not change, or ('retry', None).
        the cluster manager's receipt decides first (row: pk 'delivered', sk the receipt,
        outcome 'sent' or 'cannot-notify', reason; a row with no outcome was sent). without
        one, what the controller can see itself: email off for the cluster, the owner disabled
        or without an address. anything else is a send that may yet go: warn again.
        """
        receipt = cleanup_warning_receipt(session.idea_session_id, stopped_at)
        try:
            item = (
                self.context.aws()
                .dynamodb_table()
                .Table(desktop_cleanup_table_name(self.context))
                .get_item(Key={'pk': 'delivered', 'sk': receipt}, ConsistentRead=True)
                .get('Item')
            )
        except Exception as e:
            self._logger.warning(
                f'could not read the deletion notice receipt of {session.idea_session_id}: {e}'
            )
            item = None
        if item is not None:
            if item.get('outcome', 'sent') == 'cannot-notify':
                return 'cannot-notify', item.get(
                    'reason'
                ) or 'the cluster manager could not send it'
            return 'sent', None

        config = self.context.config()
        if not config.get_bool('cluster.ses.enabled', default=False):
            return 'cannot-notify', 'email is off for the cluster (cluster.ses.enabled)'
        if not config.get_bool(
            'cluster-manager.notifications.email.enabled', default=True
        ):
            return 'cannot-notify', 'cluster manager email notifications are off'
        try:
            user = self.context.accounts_client.get_user(
                GetUserRequest(username=session.owner)
            ).user
        except Exception as e:
            self._logger.warning(f'could not read the owner {session.owner}: {e}')
            return 'retry', None
        if user is None or user.enabled is False:
            return 'cannot-notify', 'the owner account is disabled'
        if Utils.is_empty(user.email):
            return 'cannot-notify', 'the owner has no email address'
        return 'retry', None

    def _warn_owner(
        self,
        session: VirtualDesktopSession,
        stopped_at: datetime,
        stopped_for: timedelta,
        deletion_at: datetime,
        dry_run: bool,
    ) -> str:
        who = f'session {session.idea_session_id} ({session.name}) of {session.owner}'
        deletion_date = deletion_at.strftime('%Y-%m-%d %H:%M UTC')
        what = f'stopped for {stopped_for.days} days, deletion on {deletion_date}'
        if dry_run:
            self._logger.info(f'[dry run] would warn {who}: {what}')
            return 'warned'

        prefix = CLEANUP_WARNING_NOTIFICATION_PREFIX
        if self.context.config().get_bool(f'{prefix}.enabled', default=True):
            self.context.notification_async_client.send_notification(
                Notification(
                    username=session.owner,
                    template_name=self.context.config().get_string(
                        f'{prefix}.email_template', required=True
                    ),
                    params={
                        'cluster_name': self.context.cluster_name(),
                        'session': session,
                        'session_name': session.name,
                        'stopped_days': stopped_for.days,
                        'deletion_date': deletion_date,
                        # the cluster manager records this once SES accepts the email
                        'delivery_receipt': cleanup_warning_receipt(
                            session.idea_session_id, stopped_at
                        ),
                    },
                )
            )
        else:
            self._logger.info(
                f'{who}: the deletion notice is not enabled, the warning window still applies'
            )
        # recorded after the send, so a send that raises is tried again on the next pass
        session.cleanup_warning_sent_on = datetime.now(timezone.utc)
        session.cleanup_warning_stop_time = stopped_at
        try:
            # only the warning fields are written, and only while the desktop is still in the
            # stop and warning state this pass read: a resume, a move or another pass wins
            self._session_db.update(session, unless_changed=CLEANUP_WARNING_READ_KEYS)
        except ClientError as e:
            if (
                e.response.get('Error', {}).get('Code')
                != 'ConditionalCheckFailedException'
            ):
                raise
            self._logger.info(
                f'{who} changed while being warned, checked again next pass'
            )
            return 'raced'
        self._logger.info(f'warned {who}: {what}')
        return 'warned'

    def clean_up_stopped_session(
        self,
        session: VirtualDesktopSession,
        stopped_after_days: int,
        warn_days_before: int,
        keep_tags: set,
        dry_run: bool,
    ) -> Optional[str]:
        """
        the counter this desktop lands in, or None when the cleanup has no interest in it.
        deleting someone's desktop is destructive, so anything that cannot be established
        leaves it alone: an ec2 answer that could not be read, a stop time that does not
        parse, and a desktop that is no longer stopped when it is read again before acting.
        with a warning window, the owner is told first and given the whole window.
        """
        if (
            Utils.is_empty(session)
            or session.state not in STOPPED_SESSION_CLEANUP_STATES
        ):
            return None
        if Utils.is_empty(session.server) or Utils.is_empty(session.server.instance_id):
            return None
        if session.cleanup_exempt:
            return 'kept'

        instance_id = session.server.instance_id
        instance = self._controller_utils.describe_instance(instance_id)
        if instance is None:
            return 'failed'

        state = instance_state(instance)
        if Utils.is_empty(instance) or state == 'terminated':
            # a record whose instance is gone holds a session slot for nothing: always cleaned
            return self._tear_down_session(
                session,
                'orphans_cleaned',
                f'host {instance_id} is {state or "gone"}',
                dry_run,
            )

        # ERROR is only ever an orphan candidate; a stopped host under a failed record is a
        # desktop someone may still want to look at
        if session.state != VirtualDesktopSessionState.STOPPED or state != 'stopped':
            return None

        tag_keys = {
            Utils.get_value_as_string('Key', tag, '')
            for tag in Utils.get_value_as_list('Tags', instance, [])
        }
        if keep_tags & tag_keys:
            return 'kept'

        stopped_at = parse_stop_time(
            Utils.get_value_as_string('StateTransitionReason', instance, '')
        )
        if stopped_at is None:
            self._logger.warning(
                f'session {session.idea_session_id} of {session.owner}: no stop time in '
                f'the state transition reason of host {instance_id}, leaving it alone'
            )
            return 'no_stop_time'
        now = datetime.now(timezone.utc)
        stopped_for = now - stopped_at
        cutoff = timedelta(days=stopped_after_days)
        if warn_days_before > 0:
            warning = timedelta(days=warn_days_before)
            # a warning is for one stop episode: a stop time other than the one it was sent
            # for means the desktop ran in between, and the clock starts again
            warned_at = (
                session.cleanup_warning_sent_on
                if Utils.to_milliseconds(session.cleanup_warning_stop_time)
                == Utils.to_milliseconds(stopped_at)
                else None
            )
            if warned_at is None:
                if stopped_for < cutoff - warning:
                    return 'not_due'
                deletion_at = max(stopped_at + cutoff, now + warning)
                return self._warn_owner(
                    session, stopped_at, stopped_for, deletion_at, dry_run
                )
            if stopped_for < cutoff or now < warned_at + warning:
                return 'not_due'
            if self.context.config().get_bool(
                f'{CLEANUP_WARNING_NOTIFICATION_PREFIX}.enabled', default=True
            ):
                # the full window has passed since the warning. an owner who cannot be
                # emailed does not hold the desktop forever: it goes, as before receipts,
                # with the reason logged. a send that may yet go is tried again, with a new
                # window. a desktop warned before the upgrade is judged the same way.
                outcome, reason = self._cleanup_warning_outcome(session, stopped_at)
                if outcome == 'cannot-notify':
                    self._logger.warning(
                        f'session {session.idea_session_id} of {session.owner}: the deletion '
                        f'notice could not be sent ({reason}); deleting after the window'
                    )
                elif outcome == 'retry':
                    self._logger.warning(
                        f'session {session.idea_session_id} of {session.owner}: the deletion '
                        f'notice has no delivery record, warning again'
                    )
                    return self._warn_owner(
                        session, stopped_at, stopped_for, now + warning, dry_run
                    )
            else:
                # no notice is ever requested, so no receipt will come: the window from the
                # first warning is all the owner gets, as before receipts
                self._logger.warning(
                    f'session {session.idea_session_id} of {session.owner}: deletion notices '
                    f'are off ({CLEANUP_WARNING_NOTIFICATION_PREFIX}.enabled); deleting after the window'
                )
        elif stopped_for < cutoff:
            return 'not_due'

        if not dry_run:
            # read again right before acting: a desktop resumed since the first read stays
            instance = self._controller_utils.describe_instance(instance_id)
            if instance is None:
                return 'failed'
            if instance_state(instance) != 'stopped':
                self._logger.info(
                    f'session {session.idea_session_id} of {session.owner}: host '
                    f'{instance_id} is now {instance_state(instance)}, leaving it alone'
                )
                return 'raced'
            # an exemption, a keep tag or a resume set since the first read keeps the desktop
            if keep_tags & {
                Utils.get_value_as_string('Key', tag, '')
                for tag in Utils.get_value_as_list('Tags', instance, [])
            }:
                return 'kept'
            if (
                parse_stop_time(
                    Utils.get_value_as_string('StateTransitionReason', instance, '')
                )
                != stopped_at
            ):
                return 'raced'
            current = self._session_db.get_from_db(
                idea_session_owner=session.owner,
                idea_session_id=session.idea_session_id,
            )
            if current is None or current.state not in STOPPED_SESSION_CLEANUP_STATES:
                return 'raced'
            if current.cleanup_exempt:
                return 'kept'
            # deleted from the row as it is now, not as the pass first listed it
            session = current

        return self._tear_down_session(
            session,
            'deleted',
            f'stopped for {stopped_for.days} days, cutoff {stopped_after_days}',
            dry_run,
        )

    def clean_up_stopped_sessions(
        self, time_budget_ms: int = STOPPED_SESSION_CLEANUP_TIME_BUDGET_MS
    ) -> Dict[str, int]:
        """
        the same check across every desktop, at most max_per_pass deletions per pass. one
        desktop that cannot be checked does not stop the rest, and a pass that runs out
        of time or deletions resumes at the page it stopped on.
        """
        config = self.context.config()
        prefix = STOPPED_SESSION_CLEANUP_CONFIG_PREFIX
        if not config.get_bool(f'{prefix}.enabled', default=False):
            return {}
        dry_run = config.get_bool(f'{prefix}.dry_run', default=True)
        stopped_after_days = config.get_int(f'{prefix}.stopped_after_days', default=30)
        warn_days_before = config.get_int(f'{prefix}.warn_days_before', default=7)
        max_per_pass = config.get_int(f'{prefix}.max_per_pass', default=25)
        keep_tags = set(
            Utils.get_as_list(
                config.get_list(
                    f'{prefix}.keep_tags',
                    default=STOPPED_SESSION_CLEANUP_KEEP_TAGS_DEFAULT,
                ),
                STOPPED_SESSION_CLEANUP_KEEP_TAGS_DEFAULT,
            )
        )

        counters = {key: 0 for key in STOPPED_SESSION_CLEANUP_COUNTERS}
        # dry run takes no action, so the cap does not apply and the whole table is reported
        deletions = 0
        deadline = Utils.current_time_ms() + time_budget_ms
        with SWEEP_CURSOR_LOCK:
            cursor: Optional[str] = (
                VirtualDesktopSessionUtils._stopped_session_cleanup_cursor
            )
        resume_cursor = cursor
        loop_break = False
        while not loop_break:
            result = self._session_db.list_all_from_db(
                ListSessionsRequest(paginator=SocaPaginator(cursor=cursor))
            )
            for session in Utils.get_as_list(result.listing, []):
                if Utils.current_time_ms() >= deadline or deletions >= max_per_pass:
                    self._logger.info(
                        'the stopped desktop cleanup is out of time or deletions for this '
                        'pass, the remaining desktops are checked on the next one'
                    )
                    with SWEEP_CURSOR_LOCK:
                        VirtualDesktopSessionUtils._stopped_session_cleanup_cursor = (
                            resume_cursor
                        )
                    self._log_cleanup_pass(counters, dry_run)
                    return counters
                try:
                    outcome = self.clean_up_stopped_session(
                        session,
                        stopped_after_days,
                        warn_days_before,
                        keep_tags,
                        dry_run,
                    )
                except Exception as e:
                    outcome = 'failed'
                    self._logger.warning(
                        f'could not check session '
                        f'{session.idea_session_id if Utils.is_not_empty(session) else None} '
                        f'for the stopped desktop cleanup: {e}'
                    )
                # a desktop that could not be checked is still behind us; resuming
                # before it would pin the sweep to this page
                resume_cursor = self._session_db.cursor_for(session) or resume_cursor
                if outcome is None:
                    continue
                counters['candidates'] += 1
                counters[outcome] += 1
                if not dry_run and outcome in ('deleted', 'orphans_cleaned'):
                    deletions += 1
            cursor = result.cursor
            resume_cursor = cursor
            loop_break = Utils.is_empty(cursor)

        with SWEEP_CURSOR_LOCK:
            VirtualDesktopSessionUtils._stopped_session_cleanup_cursor = None
        self._log_cleanup_pass(counters, dry_run)
        return counters

    def _log_cleanup_pass(self, counters: Dict[str, int], dry_run: bool):
        summary = ' '.join(f'{key}={value}' for key, value in counters.items())
        self._logger.info(
            f'stopped desktop cleanup pass{" (dry run)" if dry_run else ""}: {summary}'
        )

    def stop_sessions(
        self, sessions: List[VirtualDesktopSession]
    ) -> tuple[List[VirtualDesktopSession], List[VirtualDesktopSession]]:
        success_response_list: List[VirtualDesktopSession] = []
        fail_response_list: List[VirtualDesktopSession] = []
        session_map: Dict[str:VirtualDesktopSession] = {}
        invalid_dcv_sessions: List[VirtualDesktopSession] = []
        sessions_to_delete: List[VirtualDesktopSession] = []

        for session_orig in sessions:
            session = self._session_db.get_from_db(
                idea_session_owner=session_orig.owner,
                idea_session_id=session_orig.idea_session_id,
            )
            if Utils.is_empty(session):
                # the lookup missed, so `session` is None - report against the request.
                session_orig.failure_reason = (
                    f'Invalid IDEA session id: {session_orig.idea_session_id}:{session_orig.name} '
                    f'for user: {session_orig.owner}. Nothing to stop'
                )
                self._logger.error(session_orig.failure_reason)
                fail_response_list.append(session_orig)
                continue

            # Allow forced operations to proceed regardless of session state
            if not (
                Utils.is_not_empty(session_orig.force) and session_orig.force
            ) and session.state not in {
                VirtualDesktopSessionState.READY,
                VirtualDesktopSessionState.RESUMING,
            }:
                session.failure_reason = (
                    "This desktop isn't running, so it can't be stopped right now."
                )
                self._logger.error(
                    f'cannot stop {session.idea_session_id}:{session.name} for user: {session.owner}: state is {session.state}'
                )
                fail_response_list.append(session)
                continue

            if Utils.is_empty(session.dcv_session_id):
                # DCV Session doesn't exist. no point deleting.
                self._logger.info("DCV Session doesn't exist. no point deleting.")
                invalid_dcv_sessions.append(session)
                continue

            session.force = session_orig.force
            sessions_to_delete.append(session)
            session_map[session.dcv_session_id] = session

        success_list, error_list = self.context.dcv_broker_client.delete_sessions(
            sessions_to_delete
        )

        servers_to_stop: List[VirtualDesktopServer] = []
        servers_to_hibernate: List[VirtualDesktopServer] = []

        for session in success_list:
            session = session_map[session.dcv_session_id]
            session.state = VirtualDesktopSessionState.STOPPING
            # the recorded reason is persisted, so an earlier failure would be read as
            # the reason this desktop stopped.
            session.failure_reason = None
            session = self._session_db.update(session)
            self.events_utils.publish_validate_dcv_session_deletion_event(
                idea_session_id=session.idea_session_id,
                idea_session_owner=session.owner,
            )
            success_response_list.append(session)

        for session in invalid_dcv_sessions:
            if session.hibernation_enabled:
                servers_to_hibernate.append(session.server)
            else:
                servers_to_stop.append(session.server)
            session.state = VirtualDesktopSessionState.STOPPING
            session.failure_reason = None
            session = self._session_db.update(session)
            success_response_list.append(session)

        for session in error_list:
            session_map[session.dcv_session_id].failure_reason = session.failure_reason
            fail_response_list.append(session_map[session.dcv_session_id])

        self._server_utils.stop_or_hibernate_servers(
            servers_to_stop, servers_to_hibernate
        )
        return success_response_list, fail_response_list

    def resume_sessions(
        self, sessions: List[VirtualDesktopSession], by_admin: bool = False
    ) -> tuple[List[VirtualDesktopSession], List[VirtualDesktopSession]]:
        success_response_list: List[VirtualDesktopSession] = []
        fail_response_list: List[VirtualDesktopSession] = []
        servers_to_start: List[VirtualDesktopServer] = []
        session_server_map: Dict[str:VirtualDesktopSession] = {}

        for session_orig in sessions:
            session = self._session_db.get_from_db(
                idea_session_owner=session_orig.owner,
                idea_session_id=session_orig.idea_session_id,
            )
            if Utils.is_empty(session):
                session_orig.failure_reason = (
                    f'Invalid IDEA session id: {session_orig.idea_session_id}:{session_orig.name} '
                    f'for user: {session_orig.owner}. Nothing to resume'
                )
                self._logger.error(session_orig.failure_reason)
                fail_response_list.append(session_orig)
                continue

            user = self.context.accounts_client.get_user(
                GetUserRequest(username=session.owner)
            ).user
            if user is None or user.enabled is not True:
                session.failure_reason = 'Session owner is disabled'
                fail_response_list.append(session)
                continue

            refusal = owner_project_refusal(self.context, session, for_admin=by_admin)
            if refusal is not None:
                session.failure_reason = refusal
                self._logger.info(
                    f'not resuming {session.idea_session_id}: {session.owner} is not in its project'
                )
                fail_response_list.append(session)
                continue

            if session.state not in {VirtualDesktopSessionState.STOPPED}:
                # trying to resume a session that is not stopped. Error.
                session.failure_reason = (
                    "This desktop isn't stopped, so it can't be started right now."
                )
                self._logger.error(
                    f'cannot resume {session.idea_session_id}:{session.name} for user: {session.owner}: state is {session.state}'
                )
                fail_response_list.append(session)
                continue

            session.server.idea_session_id = session.idea_session_id
            servers_to_start.append(session.server)
            session_server_map[session.server.instance_id] = session

        for server in servers_to_start:
            response = self._server_utils.start_dcv_hosts(
                [server],
                hibernation_enabled=bool(
                    session_server_map[server.instance_id].hibernation_enabled
                ),
            )
            if 'ERROR' in response:
                session_server_map[
                    server.instance_id
                ].failure_reason = Utils.get_value_as_string(
                    'ERROR', response, 'There is an error, please check with Admin.'
                )
                session = self._session_db.update(
                    session_server_map[server.instance_id]
                )
                fail_response_list.append(session)
            else:
                session_server_map[
                    server.instance_id
                ].state = VirtualDesktopSessionState.RESUMING
                # the recorded reason is persisted, so an earlier failure would be read as
                # the reason this desktop resumed.
                session_server_map[server.instance_id].failure_reason = None
                # the cleanup's deletion notice was for this stop; the next stop starts fresh
                session_server_map[server.instance_id].cleanup_warning_sent_on = None
                session_server_map[server.instance_id].cleanup_warning_stop_time = None
                session = self._session_db.update(
                    session_server_map[server.instance_id]
                )
                success_response_list.append(session)

        return success_response_list, fail_response_list

    def reboot_sessions(
        self, sessions: List[VirtualDesktopSession]
    ) -> tuple[List[VirtualDesktopSession], List[VirtualDesktopSession]]:
        success_response_list: List[VirtualDesktopSession] = []
        fail_response_list: List[VirtualDesktopSession] = []
        sessions_to_reboot: List[VirtualDesktopSession] = []
        sessions_to_reboot_pending_validation: List[VirtualDesktopSession] = []

        for session_orig in sessions:
            session = self._session_db.get_from_db(
                idea_session_owner=session_orig.owner,
                idea_session_id=session_orig.idea_session_id,
            )
            if Utils.is_empty(session):
                # the lookup missed, so `session` is None - report against the request.
                session_orig.failure_reason = (
                    f'Invalid IDEA session id: {session_orig.idea_session_id}:{session_orig.name} '
                    f'for user: {session_orig.owner}. Nothing to reboot'
                )
                self._logger.error(session_orig.failure_reason)
                fail_response_list.append(session_orig)
                continue

            if session.state not in {
                VirtualDesktopSessionState.READY,
                VirtualDesktopSessionState.ERROR,
            }:
                session.failure_reason = (
                    "This desktop isn't running, so it can't be rebooted right now."
                )
                self._logger.error(
                    f'cannot reboot {session.idea_session_id}:{session.name} for user: {session.owner}: state is {session.state}'
                )
                fail_response_list.append(session)
                continue

            session.force = session_orig.force
            if Utils.is_empty(session.dcv_session_id):
                # a host with no DCV session has no connections to count. a failed start
                # releases its host; a host whose session creation failed is still running,
                # and rebooting it is how its owner retries.
                instance = (
                    self._controller_utils.describe_instance(session.server.instance_id)
                    if session.server and session.server.instance_id
                    else {}
                )
                host_state = instance_state(instance) if instance else instance
                if instance is None:
                    session.failure_reason = REBOOT_HOST_UNKNOWN_MESSAGE
                elif not instance or host_state in {'shutting-down', 'terminated'}:
                    session.failure_reason = REBOOT_NO_HOST_MESSAGE
                else:
                    sessions_to_reboot.append(session)
                    continue
                self._logger.error(
                    f'cannot reboot {session.idea_session_id}:{session.name} for user: {session.owner}: '
                    f'no DCV session, host state {host_state}'
                )
                fail_response_list.append(session)
                continue

            if Utils.is_not_empty(session.force) and session.force:
                sessions_to_reboot.append(session)
            else:
                sessions_to_reboot_pending_validation.append(session)

        try:
            sessions_with_count = (
                self.context.dcv_broker_client.get_active_counts_for_sessions(
                    sessions_to_reboot_pending_validation
                )
            )
        except exceptions.SocaException as e:
            for session in sessions_to_reboot_pending_validation:
                session.failure_reason = e.message
                fail_response_list.append(session)
            sessions_with_count = []

        for session in sessions_with_count:
            if session.connection_count > 0:
                session.failure_reason = f'{session.connection_count} connection(s) are open on this desktop.'
                self._logger.error(
                    f'{session.connection_count} active connection(s) on {session.idea_session_id}:{session.name}'
                )
                fail_response_list.append(session)
                continue

            sessions_to_reboot.append(session)

        for session in sessions_to_reboot:
            original = session.model_copy(deep=True)
            session.state = VirtualDesktopSessionState.RESUMING
            session.failure_reason = None
            session.reboot_deadline = Utils.current_time_ms() + REBOOT_SECONDS * 1000
            # Save intent before EC2 can remove the session from the broker.
            session = self._session_db.update(session, check_version=True)
            response = self._server_utils.reboot_dcv_hosts([session.server])
            if 'ERROR' in response:
                original._updated_on_ms = session._updated_on_ms
                # compared with the row as the intent write left it, so all of it goes back
                original._read_entry = session._read_entry
                session = self._session_db.update(original, check_version=True)
                session.failure_reason = Utils.get_value_as_string(
                    'ERROR', response, 'There is an error, please check with Admin.'
                )
                self._logger.error(session.failure_reason)
                fail_response_list.append(session)
            else:
                success_response_list.append(session)

        return success_response_list, fail_response_list

    def terminate_sessions(
        self, sessions: List[VirtualDesktopSession]
    ) -> tuple[List[VirtualDesktopSession], List[VirtualDesktopSession]]:
        success_response_list: List[VirtualDesktopSession] = []
        fail_response_list: List[VirtualDesktopSession] = []
        session_map: Dict[str, VirtualDesktopSession] = {}
        stopped_sessions: List[VirtualDesktopSession] = []
        sessions_to_delete: List[VirtualDesktopSession] = []

        for session_orig in sessions:
            session = self._session_db.get_from_db(
                idea_session_owner=session_orig.owner,
                idea_session_id=session_orig.idea_session_id,
            )
            if Utils.is_empty(session):
                # the lookup missed, so `session` is None here: an admin deleting someone
                # else's session without naming the owner lands in this branch.
                session_orig.failure_reason = (
                    f'Invalid IDEA session id: {session_orig.idea_session_id}:{session_orig.name} '
                    f'for user: {session_orig.owner}. Nothing to delete'
                )
                self._logger.info(session_orig.failure_reason)
                fail_response_list.append(session_orig)
                continue

            self._logger.info(
                f'Found db entry for {session.idea_session_id}:{session.name} for user: {session.owner}. DCV Session ID: {session.dcv_session_id}'
            )
            if Utils.is_empty(session.dcv_session_id) or session.state in {
                VirtualDesktopSessionState.STOPPED
            }:
                self._logger.info(
                    f'dcv session id: {session.dcv_session_id} for user: {session.owner}. Current state: {session.state}. Nothing to delete'
                )
                session.force = (
                    session_orig.force
                )  # Preserve force flag for stopped sessions too
                stopped_sessions.append(session)
                continue

            session_map[session.dcv_session_id] = session
            session.force = session_orig.force
            sessions_to_delete.append(session)

        success_list, error_list = self.context.dcv_broker_client.delete_sessions(
            sessions_to_delete
        )

        session_db_entries_to_delete = []
        for session in success_list:
            session = session_map[session.dcv_session_id]
            session.state = VirtualDesktopSessionState.DELETING
            session = self._session_db.update(session)
            self.events_utils.publish_validate_dcv_session_deletion_event(
                idea_session_id=session.idea_session_id,
                idea_session_owner=session.owner,
            )
            success_response_list.append(session)

        # Handle stopped sessions - always use force termination for deletions
        servers_to_terminate = [s.server for s in stopped_sessions if s.server]
        released = set()
        terminate_error = None
        if servers_to_terminate:
            response = self._server_utils.terminate_dcv_hosts(
                servers_to_terminate, force=True
            )
            terminate_error = Utils.get_value_as_string('ERROR', response, None)
            released = {
                Utils.get_value_as_string('InstanceId', i, None)
                for i in Utils.get_value_as_list('TerminatingInstances', response, [])
            } | set(Utils.get_value_as_list('MissingInstanceIds', response, []))

        for session in stopped_sessions:
            # a session whose host was not terminated stays, so deleting it again retries;
            # one whose host is already gone (a released failed desktop) has nothing left
            if (
                session.server
                and session.server.instance_id
                and session.server.instance_id not in released
            ):
                session.failure_reason = (
                    f'could not terminate host {session.server.instance_id}: '
                    f'{terminate_error or "not terminated"}'
                )
                self._logger.error(
                    f'not deleting session {session.idea_session_id}: {session.failure_reason}'
                )
                fail_response_list.append(session)
                continue
            session_db_entries_to_delete.append(session)

        for session in session_db_entries_to_delete:
            self._schedule_utils.delete_schedules_for_session(session)
            self._session_permission_utils.delete_permissions_for_session(session)
            self._session_db.delete(session)
            session.state = VirtualDesktopSessionState.DELETED
            session.updated_on = DateTimeUtils.current_datetime()
            success_response_list.append(session)

        for session in error_list:
            session_map[session.dcv_session_id].failure_reason = session.failure_reason
            fail_response_list.append(session_map[session.dcv_session_id])

        return success_response_list, fail_response_list

    def drop_index_entries_without_a_row(self) -> int:
        """
        A search document whose table row is gone is a desktop every admin listing still
        shows and nothing can act on. One arrives when a session's last update reaches the
        index after its delete (an update creates the document it does not find), or when
        a row is removed out of band. Each document is checked against the table with a
        consistent read, so a desktop created a moment ago is never dropped.
        """
        # ponytail: pages by offset, which the index refuses past 10,000 documents; the
        # sweep then fails with a warning and drops nothing. page with search_after then
        page_size = 100
        indexed: List[VirtualDesktopSession] = []
        while True:
            listing = (
                self._session_db.list_from_index(
                    ListSessionsRequest(
                        paginator=SocaPaginator(start=len(indexed), page_size=page_size)
                    )
                ).listing
                or []
            )
            indexed.extend(listing)
            if len(listing) < page_size:
                break
        dropped = 0
        for session in indexed:
            if Utils.is_empty(session.idea_session_id) or Utils.is_empty(session.owner):
                continue
            if self._session_db.get_from_db(session.owner, session.idea_session_id):
                continue
            self.delete_session_entry_from_opensearch(session.idea_session_id)
            dropped += 1
        if dropped:
            self._logger.info(
                f'dropped {dropped} desktop(s) from the search index: no table row'
            )
        return dropped

    def delete_session_entry_from_opensearch(self, idea_session_id: str):
        index_name = f'{self.context.config().get_string("virtual-desktop-controller.opensearch.dcv_session.alias", required=True)}-{self.context.sessions_template_version}'
        self.context.analytics_service().post_entry(
            AnalyticsEntry(
                entry_id=idea_session_id,
                entry_action=EntryAction.DELETE_ENTRY,
                entry_content=EntryContent(index_id=index_name),
            )
        )

    def update_session_entry_to_opensearch(self, session: VirtualDesktopSession):
        index_name = f'{self.context.config().get_string("virtual-desktop-controller.opensearch.dcv_session.alias", required=True)}-{self.context.sessions_template_version}'
        self.context.analytics_service().post_entry(
            AnalyticsEntry(
                entry_id=session.idea_session_id,
                entry_action=EntryAction.UPDATE_ENTRY,
                entry_content=EntryContent(
                    index_id=index_name,
                    entry_record=self._session_db.convert_session_object_to_db_dict(
                        session
                    ),
                ),
            )
        )

    def index_session_entry_to_opensearch(self, session: VirtualDesktopSession):
        index_name = f'{self.context.config().get_string("virtual-desktop-controller.opensearch.dcv_session.alias", required=True)}-{self.context.sessions_template_version}'
        index_dict = self._session_db.convert_session_object_to_index_dict(session)
        self.context.analytics_service().post_entry(
            AnalyticsEntry(
                entry_id=session.idea_session_id,
                entry_action=EntryAction.CREATE_ENTRY,
                entry_content=EntryContent(
                    index_id=index_name, entry_record=index_dict
                ),
            )
        )
