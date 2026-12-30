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
import re
from abc import abstractmethod

from botocore.exceptions import ClientError
from typing import List, Optional

from ideavirtualdesktopcontroller.app.sessions.dcv_session_recovery import (
    RESTARTING_MESSAGE,
)

import ideavirtualdesktopcontroller
from ideadatamodel import (
    CreateSessionRequest,
    ListSoftwareStackRequest,
    ListSoftwareStackResponse,
    ListPermissionsRequest,
    ListPermissionsResponse,
    UpdateSessionPermissionRequest,
    VirtualDesktopSessionState,
    VirtualDesktopSessionType,
    VirtualDesktopServer,
    VirtualDesktopSession,
    VirtualDesktopSessionScreenshot,
    VirtualDesktopSessionConnectionInfo,
    VirtualDesktopBaseOS,
    VirtualDesktopSoftwareStack,
    VirtualDesktopSessionPermission,
    SocaMemory,
    SocaMemoryUnit,
    SocaFilter,
    VirtualDesktopGPU,
    VirtualDesktopArchitecture,
    VirtualDesktopSessionPermissionActorType,
    GetUserRequest,
    GetProjectRequest,
    DayOfWeek,
    VirtualDesktopScheduleType,
    VirtualDesktopWeekSchedule,
)
from ideadatamodel import exceptions
from ideadatamodel import constants
from ideasdk.api import ApiInvocationContext, BaseAPI
from ideasdk.utils import Utils
from ideavirtualdesktopcontroller.app.events.events_utils import EventsUtils
from ideavirtualdesktopcontroller.app.sessions.launch_progress import LaunchProgress
from ideavirtualdesktopcontroller.app.permission_profiles.virtual_desktop_permission_profile_db import (
    VirtualDesktopPermissionProfileDB,
)
from ideavirtualdesktopcontroller.app.schedules.virtual_desktop_schedule_db import (
    VirtualDesktopScheduleDB,
)
from ideavirtualdesktopcontroller.app.schedules.virtual_desktop_schedule_utils import (
    VirtualDesktopScheduleUtils,
)
from ideavirtualdesktopcontroller.app.servers.virtual_desktop_server_db import (
    VirtualDesktopServerDB,
)
from ideavirtualdesktopcontroller.app.servers.virtual_desktop_server_utils import (
    VirtualDesktopServerUtils,
)
from ideavirtualdesktopcontroller.app.session_permissions.constants import (
    ACTOR_NAME_PATTERN,
    GROUP_ACTOR_PREFIX,
    MAX_GROUP_SHARE_MEMBERS,
    bare_actor_name,
    share_actor_key,
    ACTOR_NAME_RULE,
    SESSION_PERMISSIONS_FILTER_SESSION_ID_KEY,
    SESSION_PERMISSIONS_FILTER_ACTOR_KEY,
)
from ideavirtualdesktopcontroller.app.sessions.constants import (
    SESSION_NAME_PATTERN,
    SESSION_NAME_RULE,
)
from ideavirtualdesktopcontroller.app.session_permissions.virtual_desktop_session_permission_db import (
    VirtualDesktopSessionPermissionDB,
)
from ideavirtualdesktopcontroller.app.session_permissions.virtual_desktop_session_permission_utils import (
    VirtualDesktopSessionPermissionUtils,
    group_enabled,
    group_state,
    group_members,
)
from ideavirtualdesktopcontroller.app.sessions.virtual_desktop_session_db import (
    VirtualDesktopSessionDB,
)
from ideavirtualdesktopcontroller.app.sessions.virtual_desktop_session_utils import (
    VirtualDesktopSessionUtils,
)
from ideavirtualdesktopcontroller.app.software_stacks.virtual_desktop_software_stack_db import (
    VirtualDesktopSoftwareStackDB,
)
from ideavirtualdesktopcontroller.app.software_stacks.stack_expiry import (
    StackExpiry,
    sunset_state,
)
from ideavirtualdesktopcontroller.app.software_stacks.virtual_desktop_software_stack_utils import (
    VirtualDesktopSoftwareStackUtils,
)
from ideavirtualdesktopcontroller.app.ssm_commands.virtual_desktop_ssm_commands_db import (
    VirtualDesktopSSMCommandsDB,
)
from ideavirtualdesktopcontroller.app.ssm_commands.virtual_desktop_ssm_commands_utils import (
    VirtualDesktopSSMCommandsUtils,
)
from ideavirtualdesktopcontroller.app.virtual_desktop_controller_utils import (
    VirtualDesktopControllerUtils,
    resolve_project_instance_profile_arn,
)


STACK_DISABLED_MESSAGE = (
    'This software stack has been disabled by an administrator. Choose another one.'
)
# the groups of one user whose shares are listed for them
MAX_LISTED_GROUPS = 50
SESSION_CHANGED_MESSAGE = (
    'This desktop changed while it was being edited. Refresh and try again.'
)
# a custom schedule's start or stop time
SCHEDULE_TIME_PATTERN = re.compile(r'([01][0-9]|2[0-3]):[0-5][0-9]')


class VirtualDesktopAPI(BaseAPI):
    TEMP_IMAGE_ID = 'TEMP_IMAGE_ID'

    def __init__(self, context: ideavirtualdesktopcontroller.AppContext):
        self.context = context
        self._logger = context.logger('virtual-desktop-api')
        self.events_utils: EventsUtils = EventsUtils(context=self.context)
        self.controller_utils: VirtualDesktopControllerUtils = (
            VirtualDesktopControllerUtils(context=self.context)
        )
        self.software_stack_db: VirtualDesktopSoftwareStackDB = (
            VirtualDesktopSoftwareStackDB(context=self.context)
        )
        self.server_db: VirtualDesktopServerDB = VirtualDesktopServerDB(
            context=self.context
        )
        self.schedule_db: VirtualDesktopScheduleDB = VirtualDesktopScheduleDB(
            context=self.context
        )
        self.permission_profile_db: VirtualDesktopPermissionProfileDB = (
            VirtualDesktopPermissionProfileDB(context=self.context)
        )
        self.session_db: VirtualDesktopSessionDB = VirtualDesktopSessionDB(
            context=self.context,
            server_db=self.server_db,
            software_stack_db=self.software_stack_db,
            schedule_db=self.schedule_db,
        )
        self.ssm_commands_db: VirtualDesktopSSMCommandsDB = VirtualDesktopSSMCommandsDB(
            context=self.context
        )
        self.session_permissions_db: VirtualDesktopSessionPermissionDB = (
            VirtualDesktopSessionPermissionDB(self.context)
        )

        self.software_stack_utils: VirtualDesktopSoftwareStackUtils = (
            VirtualDesktopSoftwareStackUtils(
                context=self.context, db=self.software_stack_db
            )
        )
        self.server_utils: VirtualDesktopServerUtils = VirtualDesktopServerUtils(
            context=self.context, db=self.server_db
        )
        self.schedule_utils: VirtualDesktopScheduleUtils = VirtualDesktopScheduleUtils(
            context=self.context, db=self.schedule_db
        )
        self.ssm_commands_utils: VirtualDesktopSSMCommandsUtils = (
            VirtualDesktopSSMCommandsUtils(
                context=self.context, db=self.ssm_commands_db
            )
        )
        self.session_permissions_utils: VirtualDesktopSessionPermissionUtils = (
            VirtualDesktopSessionPermissionUtils(
                context=context,
                db=self.session_permissions_db,
                permission_profile_db=self.permission_profile_db,
            )
        )
        self.session_utils: VirtualDesktopSessionUtils = VirtualDesktopSessionUtils(
            context=self.context,
            db=self.session_db,
            session_permission_db=self.session_permissions_db,
            permission_profile_db=self.permission_profile_db,
        )

        self.DEFAULT_ROOT_VOL_IOPS = '100'
        self.VDI_GROUPS = [
            self.controller_utils.get_virtual_desktop_users_group(),
            self.controller_utils.get_virtual_desktop_admin_group(),
        ]

    def get_session_if_owner(
        self, username: str, idea_session_id: str
    ) -> Optional[VirtualDesktopSession]:
        return self.session_db.get_from_db(
            idea_session_id=idea_session_id, idea_session_owner=username
        )

    @staticmethod
    def _validate_actors_for_session_permission_requests(
        session_permissions: List[VirtualDesktopSessionPermission],
    ) -> tuple[bool, str]:
        if Utils.is_empty(session_permissions):
            return False, 'Invalid session_permissions'

        actors_seen = set()
        duplicate_actors = set()
        is_valid = True
        for session_permission in session_permissions:
            if session_permission.actor_name not in actors_seen:
                actors_seen.add(session_permission.actor_name)
            else:
                duplicate_actors.add(session_permission.actor_name)
                is_valid = False

        message = ''
        if not is_valid:
            message = f'actors: {duplicate_actors} not unique'
        return is_valid, message

    def _validate_session_for_session_permission_request(
        self, session: VirtualDesktopSession
    ) -> tuple[bool, str]:
        if Utils.is_empty(session):
            return False, 'Invalid session'

        # Simplified Windows detection to match all Windows variations
        is_windows = 'windows' in str(session.base_os).lower()

        if is_windows and not self.controller_utils.is_active_directory():
            return (
                False,
                'Windows sessions do not support sessions permissions for OpenLDAP',
            )
        return True, ''

    def _validate_session_permission_create_request(
        self, permission: VirtualDesktopSessionPermission
    ) -> tuple[VirtualDesktopSessionPermission, bool]:
        """
        Comprehensive validation for create session permission requests.
        Validates that the actor (user/group) is valid and belongs to the same project.
        """
        # First validate the basic fields
        is_valid, message = self.validate_create_session_permission_request(permission)
        if not is_valid:
            permission.failure_reason = message
            return permission, False

        # the profile id becomes an alias name in the host's permissions file
        if (
            self.permission_profile_db.get(
                profile_id=permission.permission_profile.profile_id
            )
            is None
        ):
            permission.failure_reason = f'Permission profile "{permission.permission_profile.profile_id}" was not found.'
            return permission, False

        # Additional validation: Check if actor is valid user and belongs to project
        if permission.actor_type == VirtualDesktopSessionPermissionActorType.USER:
            is_valid, message = self._validate_user_and_project_membership(
                username=permission.actor_name,
                session_project_id=self._get_session_project_id(
                    permission.idea_session_id, permission.idea_session_owner
                ),
            )
            if not is_valid:
                permission.failure_reason = message
                return permission, False
        else:
            failure_reason = self._group_share_refusal(
                bare_actor_name(permission.actor_name)
            )
            if failure_reason is not None:
                permission.failure_reason = failure_reason
                return permission, False

        return permission, True

    @staticmethod
    def _describe_permission_from_session(
        permission: VirtualDesktopSessionPermission, session: VirtualDesktopSession
    ):
        """a share shows the stored desktop's details, never what the request said about it"""
        permission.idea_session_owner = session.owner
        permission.idea_session_name = session.name
        permission.idea_session_instance_type = (
            session.server.instance_type if session.server else None
        )
        permission.idea_session_state = session.state
        permission.idea_session_base_os = session.base_os
        permission.idea_session_created_on = session.created_on
        permission.idea_session_hibernation_enabled = session.hibernation_enabled
        permission.idea_session_type = session.type

    def _group_share_refusal(self, group_name: str) -> Optional[str]:
        """
        a group may be shared with when it exists and is no larger than the share admits;
        each member is held to the desktop's project and desktop access when connecting
        """
        state = group_state(self.context, group_name)
        if state == 'unreadable':
            return f'Group "{group_name}" could not be checked with the accounts service. Try again.'
        if state == 'missing':
            return f'Group "{group_name}" was not found in the system.'
        members = group_members(self.context, group_name, MAX_GROUP_SHARE_MEMBERS + 1)
        if members is None:
            return f'The members of group "{group_name}" could not be read. Try again.'
        if len(members) > MAX_GROUP_SHARE_MEMBERS:
            return (
                f'Group "{group_name}" has more than {MAX_GROUP_SHARE_MEMBERS} members; '
                f'share with a smaller group or with users.'
            )
        return None

    def _validate_session_permission_update_request_comprehensive(
        self, permission: VirtualDesktopSessionPermission
    ) -> tuple[VirtualDesktopSessionPermission, bool]:
        """an update carries the same fields as a create and is checked the same way"""
        return self._validate_session_permission_create_request(permission)

    def _validate_session_permission_delete_request(
        self, permission: VirtualDesktopSessionPermission
    ) -> tuple[VirtualDesktopSessionPermission, bool]:
        """
        Validation for delete session permission requests.
        """
        is_valid = True
        if Utils.is_empty(permission.idea_session_id):
            permission.failure_reason = 'Session ID is required. Unable to identify which session permission to delete.'
            is_valid = False
        if Utils.is_empty(permission.actor_name):
            permission.failure_reason = 'Username is required. Unable to identify which user permission to delete.'
            is_valid = False
        # the entry is removed by (session id, actor), so the named owner must own that session
        if is_valid and Utils.is_empty(
            self.get_session_if_owner(
                username=permission.idea_session_owner,
                idea_session_id=permission.idea_session_id,
            )
        ):
            permission.failure_reason = 'Invalid session'
            is_valid = False
        return permission, is_valid

    def _validate_user_and_project_membership(
        self, username: str, session_project_id: str
    ) -> tuple[bool, str]:
        """
        Validate that the user exists, is a valid VDI user, and is a member of the specified project.
        """
        if Utils.is_empty(username):
            return (
                False,
                'Username is required. Please specify a valid username to share the session with.',
            )

        if Utils.is_empty(session_project_id):
            return (
                False,
                'Unable to determine session project. Please ensure the session exists and try again.',
            )

        # Check if user exists and get user details
        try:
            user_response = self.context.accounts_client.get_user(
                GetUserRequest(username=username)
            )
            user = user_response.user
        except Exception:
            return (
                False,
                f'User "{username}" was not found in the system. Please verify the username is correct and that the user account exists.',
            )

        # Check if user is cluster administrator (bypass VDI group validation)
        is_cluster_admin = self.is_cluster_administrator_username(username)

        # Validate user is authorized to use VDI (admin or member of VDI groups)
        if not is_cluster_admin:
            users_groups = Utils.get_as_list(user.additional_groups, default=[])
            is_user_part_of_vdi_group = False

            for group in self.VDI_GROUPS:
                if group in users_groups:
                    is_user_part_of_vdi_group = True
                    break

            if not is_user_part_of_vdi_group:
                return (
                    False,
                    f'Cannot share session with "{username}". This user is not authorized to access Virtual Desktops. Please contact your administrator to grant the user appropriate VDI permissions.',
                )

        # Check if user is member of the same project as the session
        try:
            user_projects = self.context.projects_client.get_user_projects(
                username=username
            )
            is_user_part_of_project = False

            for project in user_projects:
                if project.project_id == session_project_id:
                    is_user_part_of_project = True
                    break

            if not is_user_part_of_project:
                # Get the session project name for better error message
                session_project_name = "this session's project"
                try:
                    project_response = self.context.projects_client.get_project(
                        GetProjectRequest(project_id=session_project_id)
                    )
                    if project_response and project_response.project:
                        session_project_name = f'"{project_response.project.name}"'
                except Exception:
                    pass

                return (
                    False,
                    f'Cannot share session with "{username}". This user is not a member of {session_project_name}. Users can only access sessions within their assigned projects. Please contact your administrator if you believe this user should have access.',
                )

        except Exception:
            return (
                False,
                f'Unable to verify project membership for "{username}". Please try again or contact your administrator if the problem persists.',
            )

        return True, ''

    def _get_session_project_id(self, session_id: str, session_owner: str) -> str:
        """
        Get the project ID for a session.
        """
        try:
            session = self.get_session_if_owner(
                username=session_owner, idea_session_id=session_id
            )
            if session and session.project:
                return session.project.project_id
        except Exception:
            pass
        return ''

    def validate_update_session_permission_request(
        self, request: UpdateSessionPermissionRequest
    ) -> tuple[bool, UpdateSessionPermissionRequest]:
        # one form for every request: a group share named with or without its prefix is
        # keyed as a group, so it is never taken for a user of the same name
        for permission in request.create + request.update + request.delete:
            if isinstance(
                permission.actor_name, str
            ) and permission.actor_name.startswith(GROUP_ACTOR_PREFIX):
                permission.actor_type = VirtualDesktopSessionPermissionActorType.GROUP
            permission.actor_name = share_actor_key(
                permission.actor_type, permission.actor_name
            )
        is_valid_request = True
        if Utils.is_not_empty(request.create):
            for permission in request.create:
                permission, is_valid = self._validate_session_permission_create_request(
                    permission
                )
                if is_valid:
                    session = self.get_session_if_owner(
                        username=permission.idea_session_owner,
                        idea_session_id=permission.idea_session_id,
                    )
                    is_valid, message = (
                        self._validate_session_for_session_permission_request(session)
                    )
                    if not is_valid:
                        permission.failure_reason = message
                    else:
                        self._describe_permission_from_session(permission, session)
                is_valid_request = is_valid_request and is_valid

        if Utils.is_not_empty(request.update):
            for permission in request.update:
                permission, is_valid = (
                    self._validate_session_permission_update_request_comprehensive(
                        permission
                    )
                )
                if is_valid:
                    session = self.get_session_if_owner(
                        username=permission.idea_session_owner,
                        idea_session_id=permission.idea_session_id,
                    )
                    is_valid, message = (
                        self._validate_session_for_session_permission_request(session)
                    )
                    if not is_valid:
                        permission.failure_reason = message
                    else:
                        self._describe_permission_from_session(permission, session)
                is_valid_request = is_valid_request and is_valid

        if Utils.is_not_empty(request.delete):
            for permission in request.delete:
                permission, is_valid = self._validate_session_permission_delete_request(
                    permission
                )
                is_valid_request = is_valid_request and is_valid

        if is_valid_request:
            is_valid, message = self._validate_actors_for_session_permission_requests(
                request.create + request.update + request.delete
            )
            is_valid_request = is_valid_request and is_valid

        if not is_valid_request:
            for permission in request.create:
                if Utils.is_empty(permission.failure_reason):
                    permission.failure_reason = (
                        'Invalid request. Rejecting all permissions'
                    )
            for permission in request.update:
                if Utils.is_empty(permission.failure_reason):
                    permission.failure_reason = (
                        'Invalid request. Rejecting all permissions'
                    )
            for permission in request.delete:
                if Utils.is_empty(permission.failure_reason):
                    permission.failure_reason = (
                        'Invalid request. Rejecting all permissions'
                    )
        return is_valid_request, request

    @staticmethod
    def validate_create_session_permission_request(
        permission: VirtualDesktopSessionPermission,
    ) -> tuple[bool, str]:
        if Utils.is_empty(permission):
            return (
                False,
                'Permission object is required. Please provide valid permission details.',
            )
        if Utils.is_empty(permission.idea_session_id):
            return (
                False,
                'Session ID is required. Please specify which session to share.',
            )
        if Utils.is_empty(permission.idea_session_owner):
            return (
                False,
                'Session owner is required. Unable to identify the session owner.',
            )
        if Utils.is_empty(permission.idea_session_name):
            return False, 'Session name is required. Unable to identify the session.'
        if Utils.is_empty(permission.idea_session_instance_type):
            return (
                False,
                'Session instance type is required. Unable to determine session configuration.',
            )
        if Utils.is_empty(permission.idea_session_state):
            return (
                False,
                'Session state is required. Unable to determine if session is accessible.',
            )
        if Utils.is_empty(permission.idea_session_base_os):
            return False, 'Session operating system information is required.'
        if Utils.is_empty(permission.idea_session_created_on):
            return (
                False,
                'Session creation time is required. Unable to validate session details.',
            )
        if Utils.is_empty(permission.idea_session_type):
            return (
                False,
                'Session type is required. Unable to determine session configuration.',
            )
        if Utils.is_empty(permission.permission_profile) or Utils.is_empty(
            permission.permission_profile.profile_id
        ):
            return (
                False,
                'Permission profile is required. Please select what level of access to grant.',
            )
        if Utils.is_empty(permission.actor_type):
            return (
                False,
                'Actor type is required. Please specify if sharing with a user or group.',
            )
        if Utils.is_empty(permission.actor_name):
            return (
                False,
                'Username is required. Please specify who to share the session with.',
            )
        failure_reason = VirtualDesktopAPI.validate_actor_name(
            bare_actor_name(permission.actor_name)
        )
        if Utils.is_not_empty(failure_reason):
            return False, failure_reason
        if Utils.is_empty(permission.expiry_date):
            return (
                False,
                'Expiry date is required. Please specify when this permission should expire.',
            )
        return True, ''

    @staticmethod
    def validate_reboot_session_request(session: VirtualDesktopSession) -> bool:
        if Utils.is_empty(session):
            exceptions.invalid_params('missing session')

        if Utils.is_empty(session.idea_session_id):
            exceptions.invalid_params('missing session.idea_session_id')
        return True

    @staticmethod
    def validate_stop_session_request(session: VirtualDesktopSession) -> bool:
        if Utils.is_empty(session):
            exceptions.invalid_params('missing session')

        if Utils.is_empty(session.idea_session_id):
            exceptions.invalid_params('missing session.idea_session_id')
        return True

    @staticmethod
    def validate_get_session_info_request(session: VirtualDesktopSession) -> bool:
        if Utils.is_empty(session):
            exceptions.invalid_params('missing session')

        if Utils.is_empty(session.idea_session_id):
            exceptions.invalid_params('missing session.idea_session_id')
        return True

    def validate_idle_autostop_delay(self, idle_autostop_delay: int) -> Optional[str]:
        """
        Check a user supplied idle autostop delay (in minutes) against the admin cap.
        Returns the failure reason, or None when the value is acceptable.
        """
        if idle_autostop_delay <= 0:
            # clears the override, the session falls back to the cluster default
            return None

        max_user_delay = self.context.config().get_int(
            'virtual-desktop-controller.dcv_session.idle_autostop_delay_max', default=0
        )
        if max_user_delay <= 0:
            return 'per-session idle autostop delay overrides are not enabled for this cluster'
        if idle_autostop_delay > max_user_delay:
            return f'session.idle_autostop_delay: {idle_autostop_delay} must be between 1 and {max_user_delay} minutes'
        return None

    @staticmethod
    def validate_session_name(name: Optional[str]) -> Optional[str]:
        """
        A new or changed desktop name. Returns the failure reason, or None when acceptable.
        An empty name is left to the caller (create picks one, update keeps the old one).
        """
        if Utils.is_empty(name) or SESSION_NAME_PATTERN.fullmatch(name):
            return None
        return SESSION_NAME_RULE

    @staticmethod
    def validate_actor_name(name: Optional[str]) -> Optional[str]:
        """A user or group a desktop is shared with. Returns the failure reason, or None."""
        if Utils.is_not_empty(name) and ACTOR_NAME_PATTERN.fullmatch(name):
            return None
        return ACTOR_NAME_RULE

    @staticmethod
    def validate_base_os(base_os) -> Optional[str]:
        """
        Check a requested base os against the end-of-life list.
        Returns the failure reason, or None when the value is acceptable.
        """
        requested_base_os = Utils.get_as_string(base_os)
        if requested_base_os in constants.EOL_BASEOS:
            return (
                f'session.software_stack.base_os: {requested_base_os} has reached end-of-life and is '
                f'no longer supported. Select a {constants.EOL_BASEOS[requested_base_os]} software stack instead.'
            )
        return None

    @staticmethod
    def validate_schedule(week: VirtualDesktopWeekSchedule) -> Optional[str]:
        """a custom day needs both times as HH:MM. Returns the failure reason, or None."""
        for day in DayOfWeek:
            schedule = getattr(week, day.value, None)
            if (
                schedule is None
                or schedule.schedule_type != VirtualDesktopScheduleType.CUSTOM_SCHEDULE
            ):
                continue
            for value in (schedule.start_up_time, schedule.shut_down_time):
                if not SCHEDULE_TIME_PATTERN.fullmatch(value or ''):
                    return f'A custom schedule for {day.value} needs a start and stop time as HH:MM (00:00 to 23:59).'
        return None

    def is_cluster_administrator_username(self, username: str) -> bool:
        # the setting holds one username: compare it whole, not as a substring
        return username == self.context.config().get_string(
            'cluster.administrator_username', required=True
        )

    def validate_create_session_request(
        self, session: VirtualDesktopSession, custom_instance_type: bool = False
    ) -> tuple[VirtualDesktopSession, bool]:
        """
        every check a new desktop passes. custom_instance_type, for an administrator's
        custom size, skips only the allowed-size rejection; the hardware checks still run.
        """
        # fields a caller may not choose are dropped by creatable_session, which every
        # create passes through in complete_create_session_request
        failure_reason = self.validate_session_name(session.name)
        if Utils.is_not_empty(failure_reason):
            session.failure_reason = failure_reason
            return session, False

        if Utils.is_empty(session.project) or Utils.is_empty(
            session.project.project_id
        ):
            session.failure_reason = 'missing session.project.project_id'
            return session, False

        # validate if the user belongs to this project
        is_user_part_of_project = False
        user_projects = self.context.projects_client.get_user_projects(
            username=session.owner
        )
        for project in user_projects:
            if project.project_id == session.project.project_id:
                is_user_part_of_project = True
                session.project = project
                break

        # Relax the check for clusteradmin
        if not is_user_part_of_project and not self.is_cluster_administrator_username(
            session.owner
        ):
            session.failure_reason = "You aren't a member of this project."
            self._logger.info(
                f'user {session.owner} does not belong in project_id {session.project.project_id}'
            )
            return session, False

        # Check the Project budget if we are enabled for budget enforcement
        if self.context.config().get_bool(
            'vdc.controller.enforce_project_budgets', default=True
        ):
            self._logger.info('eVDI Project budgets is enabled. Checking budgets.')

            if not session.project.is_budgets_enabled():
                self._logger.info(
                    f'Project budget disabled or not configured for {session.project.name}'
                )
            else:
                project_budget_name = Utils.get_as_string(
                    session.project.budget.budget_name, default=None
                )

                if project_budget_name:
                    self._logger.debug(f'Found Budget name: {project_budget_name}')
                    project_budget = self.context.aws_util().budgets_get_budget(
                        budget_name=project_budget_name
                    )

                    if Utils.is_not_empty(project_budget):
                        self._logger.debug(f'Budget details: {project_budget}')

                        if project_budget.actual_spend > project_budget.budget_limit:
                            self._logger.error(
                                'Budget exceeded. Denying session request'
                            )
                            session.failure_reason = f'Project {project_budget_name} budget has been exceeded. Unable to start session. Contact your Administrator.'
                            return session, False

                        else:
                            self._logger.debug('Budget usage is acceptable. Proceeding')
        else:
            self._logger.info(
                'VDI Project budgets are disabled (vdc.controller.enforce_project_budgets). Not checking budgets.'
            )

        # Validate Software Stack Object
        if Utils.is_empty(session.software_stack):
            session.failure_reason = 'missing session.software_stack'
            return session, False

        # Missing information in Software Stack
        if Utils.is_empty(session.software_stack.stack_id) or Utils.is_empty(
            session.software_stack.base_os
        ):
            session.failure_reason = 'missing session.software_stack.stack_id and/or session.software_stack.base_os'
            return session, False

        failure_reason = self.validate_base_os(session.software_stack.base_os)
        if Utils.is_not_empty(failure_reason):
            session.failure_reason = failure_reason
            return session, False

        software_stack = self.software_stack_db.get(
            stack_id=session.software_stack.stack_id,
            base_os=session.software_stack.base_os,
        )
        if Utils.is_empty(software_stack):
            session.failure_reason = f'Invalid session.software_stack.stack_id: {session.software_stack.stack_id} and/or session.software_stack.base_os: {session.software_stack.base_os}'
            return session, False
        # an administrator withdrew it; a legacy row without the flag stays usable
        if software_stack.enabled is False:
            session.failure_reason = STACK_DISABLED_MESSAGE
            return session, False

        # validate software stack part of the same project
        is_software_stack_part_of_project = False
        for project in software_stack.projects:
            if project.project_id == session.project.project_id:
                is_software_stack_part_of_project = True
                break

        if not is_software_stack_part_of_project:
            session.failure_reason = f'session.software_stack.stack_id: {session.software_stack.stack_id} is not part of session.project.project_id: {session.project.project_id}'
            return session, False

        session.software_stack = software_stack

        refusal = StackExpiry(self.context).refusal(software_stack)
        if refusal is not None:
            session.failure_reason = refusal
            return session, False

        # Validate hibernation value
        if Utils.is_empty(session.hibernation_enabled):
            session.failure_reason = 'missing session.hibernation_enabled'
            return session, False

        # Instance Type validation
        if Utils.is_empty(session.server) or Utils.is_empty(
            session.server.instance_type
        ):
            session.failure_reason = 'missing session.server.instance_type'
            return session, False

        if not custom_instance_type:
            failure_reason = self.controller_utils.get_instance_type_rejection_reason(
                instance_type_name=session.server.instance_type,
                hibernation_support=session.hibernation_enabled,
                software_stack=session.software_stack,
                username=session.owner,
            )
            if Utils.is_not_empty(failure_reason):
                session.failure_reason = failure_reason
                return session, False

        # Technical Validation for Hibernation.
        # Simplified Windows detection to match all Windows variations
        is_windows = 'windows' in str(session.software_stack.base_os).lower()

        if session.hibernation_enabled and is_windows:
            ram = self.controller_utils.get_instance_ram(
                session.server.instance_type
            ).as_unit(SocaMemoryUnit.GiB)
            if ram.value > 16:
                session.failure_reason = f'OS {session.software_stack.base_os} does not support Instance Hibernation for instances with RAM greater than 16GiB.'
                return session, False
        else:
            # amazonlinux2023, ubuntu2204, ubuntu2404, rhel8, rocky8 support hibernation
            pass

        # Technical Validations for Session Type
        # // https://docs.aws.amazon.com/dcv/latest/adminguide/servers.html - AMD GPU, Windows support Console sessions only
        if session.type is VirtualDesktopSessionType.VIRTUAL and is_windows:
            session.failure_reason = (
                f'{session.software_stack.base_os} does not support Virtual Sessions'
            )
            return session, False

        gpu_manufacturer = self.controller_utils.get_gpu_manufacturer(
            session.server.instance_type
        )
        if (
            session.type is VirtualDesktopSessionType.VIRTUAL
            and gpu_manufacturer is VirtualDesktopGPU.AMD
        ):
            session.failure_reason = f'Instance type: {session.server.instance_type} with GPU {gpu_manufacturer} does not support Virtual Sessions'
            return session, False

        # DCV runs these on Wayland, which has virtual sessions only
        if (
            session.type is VirtualDesktopSessionType.CONSOLE
            and session.software_stack.base_os in constants.WAYLAND_DESKTOP_BASEOS
        ):
            session.failure_reason = (
                f'{session.software_stack.base_os} does not support Console Sessions'
            )
            return session, False

        architecture = self.controller_utils.get_architecture(
            session.server.instance_type
        )
        if (
            session.type is VirtualDesktopSessionType.CONSOLE
            and architecture is VirtualDesktopArchitecture.ARM64
        ):
            session.failure_reason = f'Instance type: {session.server.instance_type} does not support Console Sessions'
            return session, False

        # Validate Root Volume Size
        if Utils.is_empty(session.server) or Utils.is_empty(
            session.server.root_volume_size
        ):
            session.failure_reason = 'missing session.server.root_volume_size'
            return session, False

        # Business Validation for MAX Root Volume
        max_root_volume_size = self.context.config().get_int(
            'virtual-desktop-controller.dcv_session.max_root_volume_memory',
            required=True,
        )
        if session.server.root_volume_size > max_root_volume_size:
            session.failure_reason = f'root volume size: {session.server.root_volume_size} is greater than maximum allowed root volume size: {max_root_volume_size}GB.'
            return session, False

        # Technical Validation for Root Volume
        min_root_volume: SocaMemory = software_stack.min_storage
        if session.hibernation_enabled:
            min_root_volume = (
                software_stack.min_storage
                + self.controller_utils.get_instance_ram(session.server.instance_type)
            )

        if session.server.root_volume_size < min_root_volume:
            session.failure_reason = f'root volume size: {session.server.root_volume_size} is less than the minimum required root volume size: {min_root_volume} when hibernation is {"enabled" if session.hibernation_enabled else "disabled"}.'
            return session, False

        # Business Validation for the per-session idle autostop delay override
        if Utils.is_not_empty(session.idle_autostop_delay):
            failure_reason = self.validate_idle_autostop_delay(
                session.idle_autostop_delay
            )
            if Utils.is_not_empty(failure_reason):
                session.failure_reason = failure_reason
                return session, False
            if session.idle_autostop_delay <= 0:
                session.idle_autostop_delay = None

        return session, True

    @staticmethod
    def validate_delete_session_request(
        session: VirtualDesktopSession,
    ) -> tuple[VirtualDesktopSession, bool]:
        is_valid = True
        if Utils.is_empty(session.idea_session_id):
            session.failure_reason = 'missing session.idea_session_id'
            is_valid = False

        return session, is_valid

    @staticmethod
    def complete_delete_session_request(
        session: VirtualDesktopSession, context: ApiInvocationContext
    ) -> VirtualDesktopSession:
        if Utils.is_empty(session.owner):
            session.owner = context.get_username()

        return session

    def _get_software_stack_info(
        self, software_stack_id: str
    ) -> VirtualDesktopSoftwareStack:
        software_stack_response = self.software_stack_db.get_from_index(
            stack_id=software_stack_id
        )
        if Utils.is_empty(software_stack_response):
            software_stack = VirtualDesktopSoftwareStack(
                stack_id=software_stack_id,
                failure_reason=f'invalid stack_id: {software_stack_id}',
            )
        else:
            software_stack = software_stack_response
        return software_stack

    def _get_session_info(
        self, session: VirtualDesktopSession
    ) -> VirtualDesktopSession:
        session_response = self.session_db.get_from_index(
            idea_session_id=session.idea_session_id
        )
        if Utils.is_empty(session_response):
            session.failure_reason = f'invalid session.idea_session_id: {session.idea_session_id} for {session.name} owned by user: {session.owner}'
        else:
            session = session_response
        return session

    @staticmethod
    def validate_resume_session_request(
        session: VirtualDesktopSession,
    ) -> tuple[VirtualDesktopSession, bool]:
        if Utils.is_empty(session.idea_session_id):
            session.failure_reason = 'missing session.idea_session_id'
            return session, False
        return session, True

    @staticmethod
    def validate_create_software_stack_request(
        software_stack: VirtualDesktopSoftwareStack,
    ) -> tuple[VirtualDesktopSoftwareStack, bool]:
        if Utils.is_empty(software_stack):
            software_stack = VirtualDesktopSoftwareStack()
            software_stack.failure_reason = 'missing software_stack'
            return software_stack, False

        if Utils.is_empty(software_stack.min_storage):
            software_stack.failure_reason = 'missing software_stack.min_storage'
            return software_stack, False

        if Utils.is_empty(software_stack.name):
            software_stack.failure_reason = 'missing software_stack.name'
            return software_stack, False

        if Utils.is_empty(software_stack.projects):
            software_stack.failure_reason = 'missing software_stack.projects'
            return software_stack, False

        base_os = Utils.get_as_string(software_stack.base_os)
        if base_os in constants.EOL_BASEOS:
            software_stack.failure_reason = (
                f'software_stack.base_os: {base_os} has reached end-of-life and is no longer '
                f'supported. Create the software stack using {constants.EOL_BASEOS[base_os]} instead.'
            )
            return software_stack, False

        if base_os in constants.SUNSET_BASEOS and not software_stack.allow_sunset_os:
            software_stack.failure_reason = (
                f'{base_os} is no longer offered for new software stacks. '
                f'Use {constants.SUNSET_BASEOS[base_os]} instead, or set allow_sunset_os to true to allow new desktops on this stack.'
            )
            return software_stack, False

        return software_stack, True

    @staticmethod
    def validate_get_connection_info_request(
        connection_info: VirtualDesktopSessionConnectionInfo,
    ) -> tuple[str, bool]:
        if Utils.is_not_empty(connection_info.dcv_session_id):
            return '', True

        if Utils.is_not_empty(
            connection_info.idea_session_owner
        ) and Utils.is_not_empty(connection_info.idea_session_id):
            return '', True

        return (
            'Need to provide either (idea_session_id and idea_session_owner) or dcv_session_id',
            False,
        )

    @staticmethod
    def validate_get_session_screenshot_request(
        screenshot: VirtualDesktopSessionScreenshot,
    ) -> tuple[VirtualDesktopSessionScreenshot, bool]:
        if Utils.is_empty(screenshot.idea_session_id) and Utils.is_empty(
            screenshot.dcv_session_id
        ):
            screenshot.failure_reason = (
                'Provide either idea_session_id or dcv_session_id'
            )
            return screenshot, False
        return screenshot, True

    @staticmethod
    def complete_get_session_info_request(
        session: VirtualDesktopSession, context: ApiInvocationContext
    ) -> VirtualDesktopSession:
        if Utils.is_empty(session.owner):
            session.owner = context.get_username()
        return session

    @staticmethod
    def complete_get_session_screenshots_request(
        screenshots: List[VirtualDesktopSessionScreenshot],
        context: ApiInvocationContext,
    ) -> List[VirtualDesktopSessionScreenshot]:
        for screenshot in screenshots:
            if Utils.is_empty(screenshot.idea_session_owner):
                screenshot.idea_session_owner = context.get_username()
        return screenshots

    @staticmethod
    def complete_resume_session_request(
        session: VirtualDesktopSession, context: ApiInvocationContext
    ):
        if Utils.is_empty(session.owner):
            session.owner = context.get_username()

    @staticmethod
    def complete_reboot_session_request(
        session: VirtualDesktopSession, context: ApiInvocationContext
    ):
        if Utils.is_empty(session.owner):
            session.owner = context.get_username()

    @staticmethod
    def complete_stop_session_request(
        session: VirtualDesktopSession, context: ApiInvocationContext
    ):
        if Utils.is_empty(session.owner):
            session.owner = context.get_username()

    @staticmethod
    def complete_update_session_request(
        session: VirtualDesktopSession, context: ApiInvocationContext
    ):
        if Utils.is_empty(session.owner):
            session.owner = context.get_username()

    def _resolve_instance_profile_arn(self, session: VirtualDesktopSession) -> str:
        """
        the shared dcv host profile, unless the session's project carries a bedrock
        project profile. the project is re-read here, so nothing in the request
        payload can select the profile.
        """
        shared_instance_profile_arn = self.context.config().get_string(
            'virtual-desktop-controller.dcv_host_instance_profile_arn',
            required=True,
        )

        project_instance_profile_arn = resolve_project_instance_profile_arn(
            self.context, self._logger, session
        )
        if project_instance_profile_arn is None:
            return shared_instance_profile_arn

        return project_instance_profile_arn

    @staticmethod
    def creatable_session(request: VirtualDesktopSession) -> VirtualDesktopSession:
        """
        A new desktop holds only what a caller chooses for it. The request is the whole stored
        session model, so every other field (broker session id, schedules, locks, recovery and
        cleanup state, host state) starts from its default instead of the request's value.
        """
        server = request.server or VirtualDesktopServer()
        return VirtualDesktopSession(
            name=request.name,
            description=request.description,
            owner=request.owner,
            type=request.type,
            project=request.project,
            software_stack=request.software_stack,
            hibernation_enabled=request.hibernation_enabled,
            idle_autostop_delay=request.idle_autostop_delay,
            server=VirtualDesktopServer(
                instance_type=server.instance_type,
                root_volume_size=server.root_volume_size,
                root_volume_iops=server.root_volume_iops,
                subnet_id=server.subnet_id,
                # replaced below; kept so a supplied value is logged as ignored
                instance_profile_arn=server.instance_profile_arn,
                key_pair_name=server.key_pair_name,
                security_groups=server.security_groups,
            ),
        )

    def launch_progress(self, context: ApiInvocationContext):
        """where this create reports each zone, when the portal asked to follow it"""
        launch_id = context.get_request_payload_as(CreateSessionRequest).launch_id
        if Utils.is_empty(launch_id):
            return None
        return LaunchProgress(self.context, context.get_username(), launch_id)

    def complete_create_session_request(
        self, session: VirtualDesktopSession, context: ApiInvocationContext
    ) -> VirtualDesktopSession:
        session = self.creatable_session(session)
        if Utils.is_empty(session.name):
            session.name = Utils.uuid()

        gpu_manufacturer = self.controller_utils.get_gpu_manufacturer(
            session.server.instance_type
        )
        # Simplified Windows detection to match all Windows variations
        is_windows = 'windows' in str(session.software_stack.base_os).lower()

        if Utils.is_empty(session.type):
            if is_windows or gpu_manufacturer is VirtualDesktopGPU.AMD:
                session.type = VirtualDesktopSessionType.CONSOLE
            else:
                session.type = VirtualDesktopSessionType.VIRTUAL

        if Utils.is_empty(session.owner):
            session.owner = context.get_username()

        if Utils.is_empty(session.server.root_volume_iops):
            session.server.root_volume_iops = self.DEFAULT_ROOT_VOL_IOPS

        # the instance profile is selected by the controller from cluster configuration
        # and the session's project. a value supplied by the caller is discarded.
        requested_instance_profile_arn = session.server.instance_profile_arn
        session.server.instance_profile_arn = self._resolve_instance_profile_arn(
            session
        )
        if (
            Utils.is_not_empty(requested_instance_profile_arn)
            and requested_instance_profile_arn != session.server.instance_profile_arn
        ):
            self._logger.warning(
                f'ignoring instance_profile_arn supplied in create session request: {requested_instance_profile_arn}'
            )

        # the key pair and security groups come from cluster configuration only. nothing in
        # the product sets them on a request, so a value supplied by the caller is discarded.
        if Utils.is_not_empty(session.server.key_pair_name) or Utils.is_not_empty(
            session.server.security_groups
        ):
            self._logger.warning(
                'ignoring key_pair_name/security_groups supplied in create session request'
            )
        session.server.key_pair_name = self.context.config().get_string(
            'cluster.network.ssh_key_pair', required=True
        )

        security_group_ids = set()
        security_group_ids.add(
            self.context.config().get_string(
                'virtual-desktop-controller.dcv_host_security_group_id', required=True
            )
        )
        additional_security_groups = self.context.config().get_list(
            'virtual-desktop-controller.dcv_session.additional_security_groups',
            default=[],
        )
        security_group_ids.update(additional_security_groups)
        session.server.security_groups = list(security_group_ids)
        session.idea_session_id = Utils.uuid()

        return session

    def _get_session_screenshots(
        self, screenshots: List[VirtualDesktopSessionScreenshot]
    ) -> tuple[
        List[VirtualDesktopSessionScreenshot], List[VirtualDesktopSessionScreenshot]
    ]:
        if Utils.is_empty(screenshots):
            return [], []

        failed_requests = []
        valid_screenshots = []
        for screenshot in screenshots:
            if Utils.is_empty(screenshot.dcv_session_id):
                session = self.session_db.get_from_db(
                    idea_session_owner=screenshot.idea_session_owner,
                    idea_session_id=screenshot.idea_session_id,
                )
                if Utils.is_empty(session):
                    screenshot.failure_reason = f'invalid IDEA session id: {screenshot.idea_session_id} for user: {screenshot.idea_session_owner}'
                    self._logger.error(screenshot.failure_reason)
                    failed_requests.append(screenshot)
                    continue

                # the stored broker id names this desktop's session only once it is READY
                if (
                    Utils.is_empty(session.dcv_session_id)
                    or session.state != VirtualDesktopSessionState.READY
                ):
                    screenshot.failure_reason = f'DCV session does not yet exist for IDEA session id: {screenshot.idea_session_id} for user: {screenshot.idea_session_owner}'
                    self._logger.error(screenshot.failure_reason)
                    failed_requests.append(screenshot)
                    continue

                screenshot.dcv_session_id = session.dcv_session_id
                valid_screenshots.append(screenshot)
            else:
                valid_screenshots.append(screenshot)

        success_response, fail_response = (
            self.context.dcv_broker_client.get_session_screenshots(valid_screenshots)
        )
        fail_response.extend(failed_requests)
        return success_response, fail_response

    def _update_session(
        self, new_session: VirtualDesktopSession
    ) -> VirtualDesktopSession:
        old_session = self.session_db.get_from_db(
            idea_session_id=new_session.idea_session_id,
            idea_session_owner=new_session.owner,
        )

        if Utils.is_empty(old_session):
            new_session.failure_reason = f'invalid IDEA session id: {new_session.idea_session_id}:{new_session.name} or owner {new_session.owner}. Not updating the session.'
            self._logger.error(new_session.failure_reason)
            return new_session

        if new_session.server and (
            new_session.server.instance_id or new_session.server.instance_type
        ):
            if (
                not old_session.server
                or not old_session.server.instance_id
                or (
                    new_session.server.instance_id
                    and new_session.server.instance_id != old_session.server.instance_id
                )
            ):
                new_session.failure_reason = (
                    'Instance does not match the stored session.'
                )
                return new_session

        # every refusal comes before EC2 is touched, so a refused edit changes nothing
        if Utils.is_not_empty(new_session.idle_autostop_delay):
            failure_reason = self.validate_idle_autostop_delay(
                new_session.idle_autostop_delay
            )
            if Utils.is_not_empty(failure_reason):
                new_session.failure_reason = failure_reason
                self._logger.error(failure_reason)
                return new_session
        if Utils.is_not_empty(new_session.schedule):
            failure_reason = self.validate_schedule(new_session.schedule)
            if Utils.is_not_empty(failure_reason):
                new_session.failure_reason = failure_reason
                return new_session

        operation_failed = False
        is_session_updated = False
        is_server_updated = False

        if (
            Utils.is_not_empty(new_session.name)
            and new_session.name != old_session.name
        ):
            # only a rename is checked, so a desktop whose stored name predates the rule
            # can still be edited while it keeps that name
            failure_reason = self.validate_session_name(new_session.name)
            if Utils.is_not_empty(failure_reason):
                new_session.failure_reason = failure_reason
                return new_session
            is_session_updated = True
            old_session.name = new_session.name

        if (
            not operation_failed
            and Utils.is_not_empty(new_session.description)
            and new_session.description != old_session.description
        ):
            is_session_updated = True
            old_session.description = new_session.description

        if (
            not operation_failed
            and Utils.is_not_empty(new_session.server)
            and Utils.is_not_empty(new_session.server.instance_type)
        ):
            old_server = self.server_db.get(instance_id=old_session.server.instance_id)
            if (
                Utils.is_not_empty(old_server)
                and old_server.instance_type != new_session.server.instance_type
            ):
                # a size change keeps the instance, its disk, address and zone, so it is only
                # made where the desktop comes back as it was: stopped, and on the GPU maker
                # its graphics driver was installed for
                if old_session.hibernation_enabled:
                    error = f'Not allowed to change Instance type for session: {new_session.idea_session_id} because hibernation is enabled'
                    success = False
                elif old_session.state != VirtualDesktopSessionState.STOPPED:
                    error = 'Stop the desktop before changing its size.'
                    success = False
                elif self.controller_utils.get_gpu_manufacturer(
                    new_session.server.instance_type
                ) != self.controller_utils.get_gpu_manufacturer(
                    old_server.instance_type
                ):
                    error = (
                        f'{new_session.server.instance_type} has a different GPU than '
                        f"{old_server.instance_type}, so this desktop's graphics driver would not match. "
                        'Choose a size with the same kind of GPU, or launch a new desktop.'
                    )
                    success = False
                else:
                    error, success = self.controller_utils.change_instance_type(
                        instance_id=old_session.server.instance_id,
                        instance_type_name=new_session.server.instance_type,
                    )

                if not success:
                    new_session.failure_reason = error
                    operation_failed = True
                else:
                    old_session.previous_instance_type = old_server.instance_type
                    old_session.server.instance_type = new_session.server.instance_type
                    # A new size answers a stored capacity failure; other edits keep it.
                    old_session.failure_reason = None
                    is_server_updated = True
                    is_session_updated = True

        if not operation_failed and Utils.is_not_empty(new_session.idle_autostop_delay):
            old_session.idle_autostop_delay = (
                new_session.idle_autostop_delay
                if new_session.idle_autostop_delay > 0
                else None
            )
            is_session_updated = True

        if not operation_failed and Utils.is_not_empty(new_session.schedule):
            old_session = self.schedule_utils.update_schedule_for_session(
                new_session.schedule, old_session
            )
            is_session_updated = True

        if not operation_failed and is_server_updated:
            _ = self.server_db.update(old_session.server)

        if not operation_failed and is_session_updated:
            # a stop, delete or other change since the read keeps its result
            try:
                new_session = self.session_db.update(old_session, check_version=True)
            except ClientError as e:
                if e.response['Error']['Code'] != 'ConditionalCheckFailedException':
                    raise
                new_session.failure_reason = SESSION_CHANGED_MESSAGE
                return new_session
            self.controller_utils.create_tag(
                new_session.server.instance_id,
                constants.IDEA_TAG_NAME,
                f'{self.context.cluster_name()}-{new_session.name}-{new_session.owner}',
            )
            # The stored diagnostic describes the desktop, not the result of this edit.
            # ponytail: failure_reason is both the stored diagnostic and this request's
            # result, so the response omits a still-stored diagnostic and the card shows
            # it again only on the next list refresh (30 s). Split the fields if that matters.
            new_session.failure_reason = None

        return new_session

    def _reboot_sessions(
        self, sessions: List[VirtualDesktopSession]
    ) -> tuple[List[VirtualDesktopSession], List[VirtualDesktopSession]]:
        if Utils.is_empty(sessions):
            return [], []

        return self.session_utils.reboot_sessions(sessions)

    def _stop_sessions(
        self, sessions: List[VirtualDesktopSession]
    ) -> tuple[List[VirtualDesktopSession], List[VirtualDesktopSession]]:
        if Utils.is_empty(sessions):
            return [], []

        return self.session_utils.stop_sessions(sessions)

    def _resume_sessions(
        self, sessions: List[VirtualDesktopSession], by_admin: bool = False
    ) -> tuple[List[VirtualDesktopSession], List[VirtualDesktopSession]]:
        if Utils.is_empty(sessions):
            return [], []

        return self.session_utils.resume_sessions(sessions, by_admin=by_admin)

    def _create_software_stack(
        self, software_stack: VirtualDesktopSoftwareStack
    ) -> VirtualDesktopSoftwareStack:
        return self.software_stack_utils.create_software_stack(software_stack)

    def _create_software_stack_from_session(
        self,
        session: VirtualDesktopSession,
        new_software_stack: VirtualDesktopSoftwareStack,
    ) -> VirtualDesktopSoftwareStack:
        self._logger.info(
            f'creating new software for session: {session.idea_session_id}, owner: {session.owner}'
        )
        new_software_stack, is_valid = self.validate_create_software_stack_request(
            new_software_stack
        )
        if not is_valid:
            self._logger.error(new_software_stack.failure_reason)
            return new_software_stack

        session = self.session_db.get_from_db(
            idea_session_id=session.idea_session_id, idea_session_owner=session.owner
        )
        if Utils.is_empty(session):
            new_software_stack = VirtualDesktopSoftwareStack(
                failure_reason=f'Failed to create Software Stack because of invalid IDEA Session {session.idea_session_id}:{session.name} for owner: {session.owner}'
            )
            self._logger.error(new_software_stack.failure_reason)
            return new_software_stack

        # base_os is inherited from the session, so it is only known after the session is loaded.
        session_base_os = Utils.get_as_string(session.base_os)
        if session_base_os in constants.EOL_BASEOS:
            new_software_stack = VirtualDesktopSoftwareStack(
                failure_reason=f'Failed to create Software Stack because session base_os: {session_base_os} '
                f'has reached end-of-life and is no longer supported. '
                f'Migrate the session to {constants.EOL_BASEOS[session_base_os]} first.'
            )
            self._logger.error(new_software_stack.failure_reason)
            return new_software_stack

        if (
            session_base_os in constants.SUNSET_BASEOS
            and not new_software_stack.allow_sunset_os
        ):
            new_software_stack = VirtualDesktopSoftwareStack(
                failure_reason=(
                    f'{session_base_os} is no longer offered for new software stacks. '
                    f'Use {constants.SUNSET_BASEOS[session_base_os]} instead, or set allow_sunset_os to true to allow new desktops on this stack.'
                )
            )
            self._logger.error(new_software_stack.failure_reason)
            return new_software_stack

        # the person whose desktop it came from answers for it unless told otherwise
        new_software_stack.owner = new_software_stack.owner or session.owner

        # Simplified Windows detection to match all Windows variations
        is_windows = 'windows' in str(session.base_os).lower()

        if is_windows:
            image_id = self.TEMP_IMAGE_ID
        else:
            response = self.controller_utils.create_image_for_instance_id(
                session.server.instance_id,
                new_software_stack.name,
                new_software_stack.description,
            )
            image_id = Utils.get_value_as_string('ImageId', response, None)

            if Utils.is_empty(image_id):
                new_software_stack.failure_reason = f'Unable to create AMI for InstanceID: {session.server.instance_id} for some reason. Please contact Administrators.'
                self._logger.error(new_software_stack.failure_reason)
                return new_software_stack

        new_software_stack.base_os = VirtualDesktopBaseOS(session.base_os)
        new_software_stack.ami_id = image_id
        new_software_stack.architecture = session.software_stack.architecture
        new_software_stack.gpu = self.controller_utils.get_gpu_manufacturer(
            session.server.instance_type
        )

        # Preserve user-selected projects if present, otherwise default to the session's project
        if Utils.is_empty(new_software_stack.projects):
            new_software_stack.projects = [session.project]

        new_software_stack.min_ram = SocaMemory(
            value=int(
                self.controller_utils.get_instance_ram(
                    session.server.instance_type
                ).gib()
            ),
            unit=SocaMemoryUnit.GiB,
        )
        new_software_stack = self._create_software_stack(new_software_stack)

        # Simplified Windows detection to match all Windows variations
        is_windows = 'windows' in str(session.base_os).lower()

        if is_windows:
            _ = self.ssm_commands_utils.submit_ssm_command_to_enable_userdata_execution_on_windows(
                instance_id=session.server.instance_id,
                idea_session_id=session.idea_session_id,
                idea_session_owner=session.owner,
                software_stack_id=new_software_stack.stack_id,
            )
        else:
            self.events_utils.publish_validate_software_stack_creation_event(
                software_stack_id=new_software_stack.stack_id,
                base_os=new_software_stack.base_os,
                instance_id=session.server.instance_id,
                idea_session_id=session.idea_session_id,
                idea_session_owner=session.owner,
            )

        session.locked = True
        session.server.locked = True
        _ = self.server_db.update(session.server)
        _ = self.session_db.update(session)

        return new_software_stack

    def _list_session_permissions(
        self, idea_session_id: str, request: ListPermissionsRequest
    ) -> ListPermissionsResponse:
        session_filter_found = False
        if Utils.is_empty(request.filters):
            request.filters = []

        for listing_filter in request.filters:
            if listing_filter.key == SESSION_PERMISSIONS_FILTER_SESSION_ID_KEY:
                listing_filter.value = idea_session_id
                session_filter_found = True

        if not session_filter_found:
            request.add_filter(
                SocaFilter(
                    key=SESSION_PERMISSIONS_FILTER_SESSION_ID_KEY, value=idea_session_id
                )
            )

        return self.session_permissions_db.list_from_index(request)

    def _list_shared_permissions(
        self, username: str, request: ListPermissionsRequest
    ) -> ListPermissionsResponse:
        actor_filter_found = False
        if Utils.is_empty(request.filters):
            request.filters = []

        # the caller's own shares and those with the groups the caller is in now, in one
        # index query: the request's filters, sort and paging apply to both, and the total
        # is the index's
        try:
            user = self.context.accounts_client.get_user(
                GetUserRequest(username=username)
            ).user
            groups = sorted(
                Utils.get_as_list(user.additional_groups, []) if user else []
            )
        except Exception as e:
            self._logger.warning(f'could not read the groups of {username}: {e}')
            groups = []
        actors = [username] + [
            share_actor_key('GROUP', group)
            for group in groups[:MAX_LISTED_GROUPS]
            # a disabled group's share admits nobody, so it is not offered either
            if group_enabled(self.context, group)
        ]

        for listing_filter in request.filters:
            if listing_filter.key == SESSION_PERMISSIONS_FILTER_ACTOR_KEY:
                listing_filter.value = actors
                actor_filter_found = True

        if not actor_filter_found:
            request.add_filter(
                SocaFilter(key=SESSION_PERMISSIONS_FILTER_ACTOR_KEY, value=actors)
            )

        response = self.session_permissions_db.list_from_index(request)
        # a row under the caller's name is a user share and a group key's row a group share;
        # a bare-named group row is nobody's.
        # shortcut: such a row still counts in the total (it exists only where a user name
        # equals a group name shared before typed group keys); filter it in the index if not rare
        response.listing = [
            p
            for p in (response.listing or [])
            if (p.actor_type == VirtualDesktopSessionPermissionActorType.GROUP)
            == (p.actor_name != username)
        ]
        return response

    def _list_software_stacks(
        self, request: ListSoftwareStackRequest
    ) -> ListSoftwareStackResponse:
        return self.software_stack_db.list_from_index(request)

    def _annotate_software_stacks(
        self, response: ListSoftwareStackResponse
    ) -> ListSoftwareStackResponse:
        """an expiry date is a convenience on a listing: failing to work it out loses only that"""
        stacks = response.listing or []
        for stack in stacks:
            stack.sunset_state = sunset_state(stack)
        try:
            StackExpiry(self.context).annotate(stacks)
        except Exception as e:
            self._logger.warning(f'could not annotate stacks: {type(e).__name__}')
        return response

    def _annotate_software_stack(
        self, stack: Optional[VirtualDesktopSoftwareStack]
    ) -> Optional[VirtualDesktopSoftwareStack]:
        if stack is not None and Utils.is_empty(stack.failure_reason):
            stack.sunset_state = sunset_state(stack)
            try:
                StackExpiry(self.context).annotate([stack])
            except Exception as e:
                self._logger.warning(f'could not annotate stack: {type(e).__name__}')
        return stack

    def _get_session_connection_info(
        self,
        connection_info_request: VirtualDesktopSessionConnectionInfo,
        context: ApiInvocationContext,
    ) -> VirtualDesktopSessionConnectionInfo:
        connection_info = VirtualDesktopSessionConnectionInfo()

        is_valid_idea_session = True
        session = None

        if connection_info_request.idea_session_id:
            session = self.session_db.get_from_db(
                idea_session_id=connection_info_request.idea_session_id,
                idea_session_owner=connection_info_request.idea_session_owner
                or context.get_username(),
            )
            if session is None:
                connection_info.failure_reason = 'The desktop could not be found.'
                is_valid_idea_session = False
            elif session.recovering:
                connection_info.failure_reason = RESTARTING_MESSAGE
                is_valid_idea_session = False
            elif session.state != VirtualDesktopSessionState.READY:
                connection_info.failure_reason = (
                    session.failure_reason or f'The desktop is {session.state}.'
                )
                is_valid_idea_session = False
            else:
                connection_info_request.dcv_session_id = session.dcv_session_id

        if is_valid_idea_session:
            connection_info = (
                self.context.dcv_broker_client.get_session_connection_data(
                    dcv_session_id=connection_info_request.dcv_session_id,
                    username=connection_info_request.username,
                )
            )
            if Utils.is_not_empty(connection_info.failure_reason):
                if session is not None:
                    response = self.context.dcv_broker_client.describe_sessions(
                        [session]
                    )
                    current = response.get('sessions', {}).get(
                        session.dcv_session_id, {}
                    )
                    if current.get('state') != 'READY':
                        self.events_utils.publish_validate_dcv_session_creation_event(
                            idea_session_id=session.idea_session_id,
                            idea_session_owner=session.owner,
                        )
                        connection_info.failure_reason = RESTARTING_MESSAGE
            else:
                # Valid connection
                custom_certificate_provided = self.context.config().get_bool(
                    'virtual-desktop-controller.dcv_connection_gateway.certificate.provided',
                    default=False,
                )
                if custom_certificate_provided:
                    connection_info.endpoint = f'https://{self.context.config().get_string("virtual-desktop-controller.dcv_connection_gateway.certificate.custom_dns_name", required=True)}'
                else:
                    connection_info.endpoint = f'https://{self.context.config().get_string("virtual-desktop-controller.external_nlb.load_balancer_dns_name", required=True)}'

        return connection_info

    @abstractmethod
    def invoke(self, context: ApiInvocationContext): ...
