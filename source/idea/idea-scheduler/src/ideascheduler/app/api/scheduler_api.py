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

from ideascheduler.app.accounts_guard import require_enabled
from ideadatamodel import (
    constants,
    errorcodes,
    exceptions,
    SocaPaginator,
    SocaFilter,
    GetUserRequest,
    ImagePipelineSettings,
)
from ideadatamodel.scheduler import (
    SocaJob,
    ListJobsRequest,
    ListJobsResult,
    GetUserApplicationsRequest,
    DryRunOption,
    SubmitJobRequest,
    SubmitJobResult,
    GetInstanceTypeOptionsRequest,
    GetInstanceTypeOptionsResult,
    ListQueuesRequest,
    ListQueuesResult,
    ListInstanceAvailabilityRequest,
    ListInstanceAvailabilityResult,
    QueueSummary,
    SocaQueueManagementParams,
    GetJobRequest,
    GetJobResult,
    DeleteJobRequest,
    DeleteJobResult,
)
from ideasdk.api import BaseAPI, ApiInvocationContext
from ideasdk.utils import Utils, GroupNameHelper
from ideasdk.aws.validation_identity import call_within
from ideascheduler.app.api.active_jobs import list_active_job_page
from ideascheduler.app.job_messages import JOB_INTERNAL_ERROR_MESSAGE
from ideascheduler.app.api.job_waiting_signals import apply_waiting_signals
from ideascheduler.app.scheduler.job_param_builder import (
    JobParamsBuilderContext,
    InstanceTypesParamBuilder,
)

from datetime import datetime, timezone

from cacheout import Cache
from threading import BoundedSemaphore, Event, RLock, Thread
from typing import Optional

import ideascheduler
import errno
import grp
import os
import pwd
import re
import shlex
import stat
import subprocess

QSUB_DIRECTIVE_ERROR = 'qsub: directive error:'


def qsub_directive_refusal(stderr: Optional[str]) -> Optional[str]:
    """
    what to tell the owner of a script with a #PBS line qsub cannot read, or None. qsub
    reads those lines itself, before it asks the server: nothing reaches the submit hook,
    so no result is recorded, and it is the script that is wrong, not the scheduler.
    """
    for line in Utils.get_as_string(stderr, '').splitlines():
        if line.startswith(QSUB_DIRECTIVE_ERROR):
            directive = line.removeprefix(QSUB_DIRECTIVE_ERROR).strip()
            return (
                f"This job can't be queued: qsub refused a line of the script "
                f'(directive error: {directive}). Correct the line that reads '
                f'#PBS {directive} and submit again.'
            )
    return None


# how long a completed submission can be replayed for: must be at least
# SERVICE_WORKER_REPLY_TIMEOUT (660s), the delay before the webapp shows a client timeout.
JOB_SUBMISSION_DEDUPE_TTL_SECONDS = 900
# the SDK server's default request worker count when scheduler.server.max_workers is unset
DEFAULT_SERVER_WORKERS = 16
# shortcut: a fixed bound on a bash submission script, not a setting; make it a
# scheduler setting if a site's submission scripts legitimately need longer
BASH_SUBMISSION_TIMEOUT_SECONDS = 300
# a file call under a user's home on shared storage, and qsub, which starts in the jobs dir
HOME_ANSWER_SECONDS = 60
QSUB_TIMEOUT_SECONDS = 120

JOB_SUBMISSION_DEDUPE_MAX_ENTRIES = 512
# same shape as the api envelope's request_id: the value is used as a cache key and is logged.
PATTERN_CLIENT_SUBMISSION_ID = r'^[0-9a-zA-Z-_]{1,64}$'


def home_unanswered(mount: str) -> str:
    return (
        f'The home directory on {mount} did not answer within {HOME_ANSWER_SECONDS} '
        f'seconds, so the job could not be submitted. Try again later; if it repeats, '
        f'tell an administrator to check that file system.'
    )


# cross-module read: the maintenance window is owned by cluster-manager. read on every
# submission, never cached, so closing the window takes effect straight away.
MAINTENANCE_ENABLED_CONFIG_KEY = 'cluster-manager.maintenance.enabled'
MAINTENANCE_MESSAGE_CONFIG_KEY = 'cluster-manager.maintenance.message'
# Leave time to return the notice inside the PBS hook's ten-second socket deadline.
MAINTENANCE_LOOKUP_TIMEOUT_SECONDS = 2
# Token retrieval can stall too; cap outstanding lookups without queuing more work.
_maintenance_lookup_slots = BoundedSemaphore(4)

# the job name is taken from the user-supplied '#PBS -N' line and is only used as a
# cosmetic filename prefix. it must never influence the path a root process writes to.
JOB_NAME_PREFIX_MAX_LENGTH = 64
PATTERN_JOB_NAME_DISALLOWED = re.compile(r'[^A-Za-z0-9._-]')


def maintenance_message(config):
    message = Utils.get_as_string(
        config.get_string(MAINTENANCE_MESSAGE_CONFIG_KEY, default=''), ''
    ).strip()
    message = (
        f'Cluster is in maintenance: {message}'
        if message
        else 'Cluster is in maintenance.'
    )
    ends_at = config.get_string('cluster-manager.maintenance.ends_at', default='')
    try:
        end = datetime.fromisoformat(ends_at.strip().replace('Z', '+00:00'))
        if end.tzinfo is None:
            end = end.replace(tzinfo=timezone.utc)
        if not message.endswith(('.', '!', '?')):
            message += '.'
        message += (
            f' Expected to end {end.astimezone(timezone.utc):%Y-%m-%d %H:%M} UTC.'
        )
    except (ValueError, AttributeError, OverflowError):
        pass
    return message


def maintenance_exempt(context, username, logger):
    if username == 'root':
        return True
    # Upgrade image canaries run while ordinary submissions are closed.
    settings = ImagePipelineSettings(
        **dict(
            context.config().get_config(
                'virtual-desktop-controller.software_stacks.image_pipeline', default={}
            )
            or {}
        )
    )
    if username and username == settings.validation_user:
        return True
    if not _maintenance_lookup_slots.acquire(blocking=False):
        logger.warning(
            'Maintenance admin exemption lookup capacity exhausted; refusing %s',
            username,
        )
        return False
    done = Event()
    exempt = False

    def lookup():
        nonlocal exempt
        try:
            user = context.accounts_client.get_user(
                GetUserRequest(username=username)
            ).user
            exempt = user is not None and user.sudo is True
        except Exception:
            logger.warning(
                'Could not verify maintenance admin exemption', exc_info=True
            )
        finally:
            _maintenance_lookup_slots.release()
            done.set()

    try:
        Thread(target=lookup, name='maintenance-exemption', daemon=True).start()
    except Exception:
        _maintenance_lookup_slots.release()
        logger.warning('Could not start maintenance exemption lookup', exc_info=True)
        return False
    if not done.wait(MAINTENANCE_LOOKUP_TIMEOUT_SECONDS):
        logger.warning('Maintenance admin exemption lookup timed out')
        return False
    return exempt


def sanitize_job_name_prefix(job_name: Optional[str]) -> str:
    """
    reduce an untrusted '#PBS -N' job name to a safe filename prefix.

    collapses any path structure to a single component, restricts the charset to
    [A-Za-z0-9._-], strips leading/trailing dots (so the result can never be '.' or
    '..'), and caps the length. the return value never contains a path separator and
    can never escape the intended directory when joined into a filename.
    """
    if Utils.is_empty(job_name):
        return ''
    candidate = os.path.basename(job_name.strip())
    candidate = PATTERN_JOB_NAME_DISALLOWED.sub('_', candidate)
    candidate = candidate.strip('.')
    return candidate[:JOB_NAME_PREFIX_MAX_LENGTH]


def open_new_job_script(path: str, dir_fd: Optional[int] = None):
    """
    open a brand-new job script for writing under a root process.

    O_EXCL fails if anything already exists at the path (a pre-planted file cannot be
    overwritten); O_NOFOLLOW refuses to follow a symlink at the final component (a
    pre-planted symlink cannot redirect the write). mode 0o600 keeps the root-owned
    script from being world-readable/writable before ownership is handed to the user.
    with dir_fd, path is resolved relative to an already opened directory, so a directory
    swapped for a symlink after it was checked cannot redirect the write either.
    """
    fd = os.open(
        path,
        os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW,
        0o600,
        dir_fd=dir_fd,
    )
    return os.fdopen(fd, 'w')


def chown_fd(fd: int, user: str, group: str):
    """hand the open file to its owner; the fd cannot be redirected the way a path can"""
    os.fchown(fd, pwd.getpwnam(user).pw_uid, grp.getgrnam(group).gr_gid)


def account_uid(user: str) -> int:
    return pwd.getpwnam(user).pw_uid


def open_jobs_dir(jobs_dir: str, user: str, group: str) -> int:
    """
    open the owner's jobs folder, creating it when missing. it is created and opened
    relative to the opened home folder, and a new one is handed to the owner through its
    descriptor. a link there is used only when the folder it reaches already belongs to the
    owner. the caller works through the returned descriptor and closes it. the caller
    resolves the account first; a folder this call made and could not hand over is removed,
    so nothing in the home is left owned by root.
    """
    home, name = os.path.split(jobs_dir)
    try:
        home_fd = os.open(home, os.O_RDONLY | os.O_DIRECTORY)
    except FileNotFoundError:
        raise exceptions.general_exception(
            f'the home folder {home} does not exist. ask an administrator to create it.'
        )
    created = False
    fd = None
    try:
        try:
            os.mkdir(name, dir_fd=home_fd)
            created = True
        except FileExistsError:
            pass
        try:
            fd = os.open(
                name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=home_fd
            )
            linked = False
        except OSError as e:
            if e.errno not in (errno.ELOOP, errno.ENOTDIR):
                raise
            # a link to a folder elsewhere (scratch, to save home quota) is followed only to
            # the descriptor, which is then checked below; it is never handed over
            try:
                fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY, dir_fd=home_fd)
            except OSError:
                raise exceptions.general_exception(
                    f'{jobs_dir} is not a folder or a link to one. remove it and try again.'
                )
            linked = True
        info = os.fstat(fd)
        # a folder in the home itself (not a link), owned by this process and empty: made
        # here a moment ago, or left by an earlier submission that could not hand it over
        # (before 26.11.2 a user the scheduler host could not resolve yet locked themself
        # out this way). either is handed to the owner
        fresh = (
            stat.S_ISDIR(info.st_mode)
            and not linked
            and info.st_uid == os.geteuid()
            and not os.listdir(fd)
        )
        if not stat.S_ISDIR(info.st_mode) or (
            not fresh and info.st_uid != account_uid(user)
        ):
            raise exceptions.general_exception(
                f'{jobs_dir} does not belong to {user}. ask an administrator to fix its owner.'
            )
        if fresh:
            chown_fd(fd, user=user, group=group)
        return fd
    except BaseException:
        if fd is not None:
            os.close(fd)
        if created:
            # never leave a root-owned folder behind in the owner's home
            try:
                os.rmdir(name, dir_fd=home_fd)
            except OSError:
                pass
        raise
    finally:
        os.close(home_fd)


class JobSubmissionEntry:
    def __init__(self, fingerprint: str, result: Optional[SubmitJobResult] = None):
        self.fingerprint = fingerprint
        self.result = result


class JobSubmissionDeduplicator:
    """
    collapses repeat deliveries of a single job submission into one qsub.

    Scheduler.SubmitJob is not idempotent on its own: job_uid is minted server side per call,
    so every delivery of the same submission - a double click that beats the portal's loading
    state, a client or proxy retry after a read timeout - creates another job and therefore
    another compute stack.

    an entry is keyed on (username, client_submission_id) and carries a fingerprint of the
    request. a result is replayed only when the fingerprint matches, so a client that reuses a
    submission id for a different job script gets a fresh submission and never another job's
    result. only accepted submissions are cached: a rejected one must be resubmittable.
    """

    def __init__(self):
        self._lock = RLock()
        self._cache = Cache(
            maxsize=JOB_SUBMISSION_DEDUPE_MAX_ENTRIES,
            ttl=JOB_SUBMISSION_DEDUPE_TTL_SECONDS,
        )

    @staticmethod
    def build_key(username: str, client_submission_id: str) -> str:
        return f'{username}:{client_submission_id}'

    @staticmethod
    def build_fingerprint(request: SubmitJobRequest) -> str:
        return Utils.sha256(
            Utils.to_json(
                {
                    'project': request.project,
                    'job_script_interpreter': request.job_script_interpreter,
                    'job_script': request.job_script,
                }
            )
        )

    def begin(self, key: str, fingerprint: str) -> Optional[SubmitJobResult]:
        """
        claim the key for this submission.

        returns the result of an identical submission that already completed, or None when the
        caller owns the submission and must call commit() or rollback() for the key.
        raises when an identical submission is still in flight - the two concurrent halves of a
        double click land here, and only one of them may reach qsub.
        """
        with self._lock:
            entry = self._cache.get(key)
            if entry is not None and entry.fingerprint == fingerprint:
                if entry.result is not None:
                    return entry.result
                raise exceptions.soca_exception(
                    error_code=errorcodes.JOB_SUBMISSION_IN_PROGRESS,
                    message='An identical job submission is already in progress.',
                )
            self._cache.set(key, JobSubmissionEntry(fingerprint=fingerprint))
            return None

    def commit(self, key: str, fingerprint: str, result: SubmitJobResult):
        with self._lock:
            self._cache.set(
                key, JobSubmissionEntry(fingerprint=fingerprint, result=result)
            )

    def rollback(self, key: str):
        with self._lock:
            self._cache.delete(key)


class SchedulerAPI(BaseAPI):
    def __init__(self, context: ideascheduler.AppContext):
        self.context = context
        self.logger = context.logger('scheduler-api')
        self.group_name_helper = GroupNameHelper(context)
        self.job_submission_deduplicator = JobSubmissionDeduplicator()
        # a submission holds a request worker inside qsub while qsub waits for the PBS
        # hook, whose answer needs a worker from the same pool; past half the pool, a
        # submission is refused as busy instead of starving the hooks (SCHED-14)
        workers = self.context.config().get_int(
            'scheduler.server.max_workers', default=DEFAULT_SERVER_WORKERS
        )
        workers = workers if isinstance(workers, int) else DEFAULT_SERVER_WORKERS
        self.submission_slots = BoundedSemaphore(max(1, workers // 2))

        self.SCOPE_WRITE = f'{self.context.module_id()}/write'
        self.SCOPE_READ = f'{self.context.module_id()}/read'

        self.acl = {
            'Scheduler.ListActiveJobs': {
                'scope': self.SCOPE_READ,
                'method': self.list_active_jobs,
            },
            'Scheduler.ListCompletedJobs': {
                'scope': self.SCOPE_READ,
                'method': self.list_completed_jobs,
            },
            'Scheduler.GetUserApplications': {
                'scope': self.SCOPE_READ,
                'method': self.get_user_applications,
            },
            'Scheduler.SubmitJob': {
                'scope': self.SCOPE_WRITE,
                'method': self.submit_job,
            },
            'Scheduler.DeleteJob': {
                'scope': self.SCOPE_WRITE,
                'method': self.delete_job,
            },
            'Scheduler.GetActiveJob': {
                'scope': self.SCOPE_READ,
                'method': self.get_active_job,
            },
            'Scheduler.GetCompletedJob': {
                'scope': self.SCOPE_READ,
                'method': self.get_completed_job,
            },
            'Scheduler.GetInstanceTypeOptions': {
                'scope': self.SCOPE_READ,
                'method': self.get_instance_type_options,
            },
            'Scheduler.ListQueues': {
                'scope': self.SCOPE_READ,
                'method': self.list_queues,
            },
            'Scheduler.ListInstanceAvailability': {
                'scope': self.SCOPE_READ,
                'method': self.list_instance_availability,
            },
        }

    @staticmethod
    def _caller_is_administrator(context: ApiInvocationContext) -> bool:
        # queue-wide numbers are for administrators; a caller whose role cannot be read
        # (no authorization on the invocation) gets the owner view.
        try:
            return context.is_administrator()
        except exceptions.SocaException:
            return False

    def list_active_jobs(self, context: ApiInvocationContext):
        payload = context.get_request_payload_as(ListJobsRequest)
        entries, total = list_active_job_page(
            self.context, payload, owner=context.get_username()
        )
        # enriched here rather than in the job cache: the signals are per-request and
        # must not be written back into the cached job_data by an internal sync.
        apply_waiting_signals(
            context=self.context,
            jobs=entries,
            is_administrator=self._caller_is_administrator(context),
        )

        context.success(
            ListJobsResult(
                paginator=SocaPaginator(
                    total=total, page_size=payload.page_size, start=payload.page_start
                ),
                filters=payload.filters,
                listing=entries,
            )
        )

    @staticmethod
    def get_scoped_username(context: ApiInvocationContext) -> str:
        """
        the username every job read is scoped to. an empty value is refused rather than
        passed on: the term filter for an empty value is dropped, which matches every
        owner instead of none.
        """
        username = context.get_username()
        if Utils.is_empty(username):
            raise exceptions.unauthorized_access()
        return username

    def list_completed_jobs(self, context: ApiInvocationContext):
        payload = context.get_request_payload_as(ListJobsRequest)
        username = self.get_scoped_username(context)

        if self.context.document_store.is_enabled():
            # owner is server owned: strip any client-supplied owner/owner.raw filter
            # before adding our own, so a client cannot inject an owner term.
            filters = []
            for search_filter in payload.filters or []:
                if search_filter.key in ('owner', 'owner.raw'):
                    continue
                filters.append(search_filter)

            # owner.raw, not owner: the analysed field is tokenised, so a hyphenated username
            # won't match its own docs and a substring username can cross-match. see DocumentStore._search.
            owner_filter = SocaFilter(key='owner.raw', value=username)
            filters.append(owner_filter)
            payload.filters = filters
            result = self.context.document_store.search_jobs(payload)
        else:
            payload = context.get_request_payload_as(ListJobsRequest)
            page_size = payload.page_size
            page_start = payload.page_start
            entries = self.context.job_cache.list_completed_jobs(
                owner=username, _limit=page_size, _offset=page_start
            )
            total = self.context.job_cache.get_completed_jobs_count(owner=username)
            result = ListJobsResult(
                paginator=SocaPaginator(
                    total=total, page_size=payload.page_size, start=payload.page_start
                ),
                listing=entries,
            )

        context.success(result)

    def get_user_applications(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(GetUserApplicationsRequest)
        request.username = context.get_username()
        result = self.context.applications.get_user_applications(request)
        return context.success(result)

    def check_maintenance(self, context: ApiInvocationContext):
        """
        Refuse portal submissions before calling PBS. The queuejob hook also gates direct
        qsub while PBS is running; this API can explain maintenance before contacting PBS.
        """
        config = self.context.config()
        if not config.get_bool(MAINTENANCE_ENABLED_CONFIG_KEY, default=False):
            return
        if maintenance_exempt(self.context, context.get_username(), self.logger):
            return
        message = maintenance_message(config)
        raise exceptions.soca_exception(
            error_code=errorcodes.JOB_SUBMISSION_FAILED,
            message=message,
        )

    def submit_job(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(SubmitJobRequest)
        client_submission_id = request.client_submission_id
        dry_run = DryRunOption.resolve(request.dry_run)
        # Keyed retries may replay accepted work even after maintenance starts.
        if dry_run is not None or Utils.is_empty(client_submission_id):
            self.check_maintenance(context)

        job_owner = request.job_owner
        context_user = context.get_username()

        if Utils.is_empty(job_owner):
            job_owner = context.get_username()

        if Utils.is_empty(context_user):
            raise exceptions.invalid_params('Empty context user')

        if context_user != job_owner:
            raise exceptions.invalid_params(
                'Mismatched user information in job request'
            )

        require_enabled(self.context, job_owner)

        job_script = request.job_script
        if Utils.is_empty(job_script):
            raise exceptions.invalid_params(
                'job_script is required in form of base64 encoded job script.'
            )

        job_script_interpreter = request.job_script_interpreter
        if Utils.is_empty(job_script_interpreter):
            raise exceptions.invalid_params('job_script_interpreter is required.')
        if job_script_interpreter not in ('pbs', 'bash'):
            raise exceptions.invalid_params(
                'job_script_interpreter must be one of [pbs, bash]'
            )

        # the project names one the owner belongs to, the same list the submit hook checks
        if Utils.is_not_empty(request.project) and request.project not in {
            project.name
            for project in self.context.projects_client.get_user_projects(
                username=job_owner
            )
        }:
            raise exceptions.invalid_params(
                f'You are not a member of project {request.project!r}.'
            )

        if Utils.is_not_empty(client_submission_id) and not re.match(
            PATTERN_CLIENT_SUBMISSION_ID, client_submission_id
        ):
            raise exceptions.invalid_params(
                f'client_submission_id must satisfy regex: {PATTERN_CLIENT_SUBMISSION_ID}'
            )

        # a dry run creates no capacity, so it is never deduplicated - and it must not share a
        # key with the real submission that follows it from the same form.
        if dry_run is not None or Utils.is_empty(client_submission_id):
            context.success(
                self._submit_job(request=request, job_owner=job_owner, dry_run=dry_run)
            )
            return

        dedupe_key = JobSubmissionDeduplicator.build_key(
            username=context_user, client_submission_id=client_submission_id
        )
        dedupe_fingerprint = JobSubmissionDeduplicator.build_fingerprint(request)

        submitted_result = self.job_submission_deduplicator.begin(
            key=dedupe_key, fingerprint=dedupe_fingerprint
        )
        if submitted_result is not None:
            self.logger.info(
                f'duplicate job submission suppressed for user: {context_user}, '
                f'client_submission_id: {client_submission_id}'
            )
            context.success(submitted_result)
            return

        try:
            self.check_maintenance(context)
            result = self._submit_job(
                request=request, job_owner=job_owner, dry_run=dry_run
            )
        except BaseException as error:
            # a qsub that timed out may have queued the job: the key stays claimed for its
            # lifetime, so a retry with the same id is refused instead of queuing a second
            if not getattr(error, 'submission_indeterminate', False):
                self.job_submission_deduplicator.rollback(dedupe_key)
            raise

        if Utils.get_as_bool(result.accepted, False):
            self.job_submission_deduplicator.commit(
                key=dedupe_key, fingerprint=dedupe_fingerprint, result=result
            )
        else:
            # nothing was queued, so the same submission must be able to run again
            self.job_submission_deduplicator.rollback(dedupe_key)

        context.success(result)

    def _submit_job(
        self,
        request: SubmitJobRequest,
        job_owner: str,
        dry_run: Optional[DryRunOption],
    ) -> SubmitJobResult:
        if not self.submission_slots.acquire(blocking=False):
            raise exceptions.soca_exception(
                errorcodes.SCHEDULER_QUEUE_BUSY,
                'The scheduler is busy with other job submissions. Try again in a few '
                'seconds.',
            )
        try:
            return self._submit_job_in_slot(request, job_owner, dry_run)
        finally:
            self.submission_slots.release()

    def _submit_job_in_slot(
        self,
        request: SubmitJobRequest,
        job_owner: str,
        dry_run: Optional[DryRunOption],
    ) -> SubmitJobResult:
        job_script = request.job_script
        job_script_interpreter = request.job_script_interpreter

        data_dir = self.context.config().get_string(
            'shared-storage.data.mount_dir', required=True
        )
        job_submission_dir = os.path.join(data_dir, 'home', job_owner, 'jobs')

        job_uid = Utils.short_uuid()
        # Try to extract job name from PBS script if present
        job_name = None
        script_content = Utils.base64_decode(job_script)
        for line in script_content.split('\n'):
            if line.startswith('#PBS -N '):
                job_name = line.replace('#PBS -N ', '').strip()
                break

        # job name is untrusted and cosmetic; sanitizing it to a bare prefix keeps a
        # '#PBS -N /etc/profile.d/x' value from making os.path.join absolute or escaping the dir.
        job_name_prefix = sanitize_job_name_prefix(job_name)
        filename_base = f'{job_name_prefix}_{job_uid}' if job_name_prefix else job_uid

        extension = '.que' if job_script_interpreter == 'pbs' else '.sh'
        script_name = f'{filename_base}{extension}'
        job_submit_script = os.path.join(job_submission_dir, script_name)

        group_name = self.group_name_helper.get_user_group(job_owner)
        # the account is resolved before anything is made in the home: the scheduler host
        # learns a new user at its next user sync (IDEA_USER_SYNC_INTERVAL, 60 s)
        try:
            account_uid(job_owner)
        except KeyError:
            raise exceptions.soca_exception(
                errorcodes.JOB_SUBMISSION_FAILED,
                f'Your account {job_owner} is not yet known to the scheduler host. Try '
                f'again in a minute.',
            )

        def write_script() -> int:
            # defense in depth: the resolved target must resolve to a direct child of the
            # user's jobs dir. rejects any residual traversal or a symlinked directory.
            real_dir = os.path.realpath(job_submission_dir)
            real_target = os.path.realpath(job_submit_script)
            if os.path.dirname(real_target) != real_dir:
                raise exceptions.general_exception(
                    f'refusing to write job script outside {job_submission_dir}'
                )
            # the script is created relative to the jobs dir opened and checked here and
            # chowned through its fd, so nothing swapped in at the path can redirect it.
            fd = open_jobs_dir(job_submission_dir, user=job_owner, group=group_name)
            created = False
            try:
                with open_new_job_script(script_name, dir_fd=fd) as f:
                    created = True
                    f.write(Utils.base64_decode(job_script))
                    f.write('\n')
                    chown_fd(f.fileno(), user=job_owner, group=group_name)
            except BaseException:
                # a script this call created and could not finish (a full quota) is removed
                if created:
                    try:
                        os.unlink(script_name, dir_fd=fd)
                    except OSError:
                        pass
                os.close(fd)
                raise
            return fd

        def remove(names, fd):
            for name in names:
                try:
                    os.unlink(name, dir_fd=fd)
                except OSError:
                    pass
            os.close(fd)

        # the home is on shared storage: a hard mount that stops answering blocks a file
        # call for ever, which held this request worker and the submission slot (the image
        # validation hung here). a script written after the wait was given up is removed
        try:
            dir_fd = call_within(
                write_script,
                HOME_ANSWER_SECONDS,
                on_late=lambda fd: remove([script_name], fd),
            )
        except TimeoutError:
            raise exceptions.soca_exception(
                errorcodes.JOB_SUBMISSION_FAILED,
                home_unanswered(data_dir),
            )

        # the script stays in the owner's jobs dir, where the owner and an administrator read
        # it afterwards, when the job was queued or a dry run passed; the result then names it.
        # a refusal, a failed dry run or an exception leaves no file behind. it is written and
        # removed only through dir_fd, never by its path, which the owner can change.
        keep_script = False
        # a bash script's output: kept for the owner only when the script failed
        log_name = None
        keep_log = False
        try:
            if job_script_interpreter == 'pbs':
                command = ['qsub']
                if dry_run is not None:
                    command += ['-l', f'dry_run={dry_run.value}']
                if Utils.is_not_empty(request.project):
                    command += ['-P', request.project]
                command += ['-l', f'job_uid={job_uid}', job_submit_script]

                self.logger.info(f'as {job_owner}: {shlex.join(command)}')
                try:
                    # qsub starts in the owner's jobs dir and reads the script there
                    result = self.context.shell.invoke_as_user(
                        job_owner,
                        command,
                        cwd=job_submission_dir,
                        timeout=QSUB_TIMEOUT_SECONDS,
                    )
                except subprocess.TimeoutExpired:
                    keep_script = True
                    self.logger.error(
                        f'qsub did not finish in {QSUB_TIMEOUT_SECONDS} s: '
                        f'{shlex.join(command)}'
                    )
                    timed_out = exceptions.soca_exception(
                        errorcodes.JOB_SUBMISSION_FAILED,
                        f'The submission did not finish within {QSUB_TIMEOUT_SECONDS} '
                        f'seconds; the home directory on {data_dir} may not be answering. '
                        f'Check Active Jobs before submitting it again.',
                    )
                    timed_out.submission_indeterminate = True
                    raise timed_out

                job_id = None
                if result.returncode == 0:
                    job_id = str(result.stdout).split('.')[0]

                # read the tracker before surfacing failure: the PBS submit hook's structured
                # result (accepted=False + reasons) is what the caller needs, not the raw shell repr.
                submission_result = self.context.job_submission_tracker.get(job_uid)
                if isinstance(submission_result, BaseException):
                    raise submission_result

                if submission_result is None:
                    if result.returncode != 0:
                        # no structured result was recorded - the raw failure is all we have.
                        self.logger.error(f'Failed to submit job: {result}')
                        raise exceptions.soca_exception(
                            errorcodes.JOB_SUBMISSION_FAILED,
                            qsub_directive_refusal(result.stderr)
                            or JOB_INTERNAL_ERROR_MESSAGE,
                        )
                    # rc == 0 but the tracker has no record for this job_uid (tracker TTL
                    # miss): avoid the opaque AttributeError and report clearly instead.
                    raise exceptions.soca_exception(
                        errorcodes.JOB_SUBMISSION_FAILED,
                        'Your job was submitted, but the result could not be read. '
                        'Check Active Jobs before submitting it again.',
                    )

                if job_id is not None:
                    submission_result.job.job_id = job_id

                # a refused submission is a failure, not a success with accepted=False. use the
                # hook's own message text - the shell repr leaks the command line and home path.
                if dry_run is None and result.returncode != 0:
                    self.logger.error(f'Failed to submit job: {result}')
                    reason = (
                        result.stderr
                        if Utils.is_not_empty(result.stderr)
                        else result.stdout
                    )
                    raise exceptions.soca_exception(
                        errorcodes.JOB_SUBMISSION_FAILED,
                        reason.removeprefix('qsub: ').strip()
                        if Utils.is_not_empty(reason)
                        else JOB_INTERNAL_ERROR_MESSAGE,
                    )

                # a dry run is never 'accepted', so a passed one is a report with no findings
                findings = [
                    entry
                    for report in (
                        submission_result.validations,
                        submission_result.incidentals,
                    )
                    if report is not None
                    for entry in report.results or []
                ]
                keep_script = dry_run is None or not findings
                if keep_script:
                    submission_result.job_script_path = job_submit_script
                return submission_result

            elif job_script_interpreter == 'bash':
                # a bash script is run, not validated: a dry run would submit for real
                if dry_run is not None:
                    raise exceptions.invalid_params(
                        'A dry run is not available for bash scripts. Submit the job, '
                        'or use a PBS script to check it first.'
                    )
                command = ['bash', job_submit_script]

                # the script's output goes to <script>.log in the owner's jobs folder,
                # never into this service's memory or log; it is kept when the script fails
                log_name = f'{script_name}.log'

                def open_log():
                    log = open_new_job_script(log_name, dir_fd=dir_fd)
                    chown_fd(log.fileno(), user=job_owner, group=group_name)
                    return log

                try:
                    log = call_within(open_log, HOME_ANSWER_SECONDS)
                except TimeoutError:
                    log_name = None
                    raise exceptions.soca_exception(
                        errorcodes.JOB_SUBMISSION_FAILED,
                        home_unanswered(data_dir),
                    )
                with log:
                    self.logger.info(f'as {job_owner}: {shlex.join(command)}')
                    try:
                        result = self.context.shell.invoke_as_user(
                            job_owner,
                            command,
                            cwd=job_submission_dir,
                            timeout=BASH_SUBMISSION_TIMEOUT_SECONDS,
                            output_fd=log.fileno(),
                        )
                    except subprocess.TimeoutExpired:
                        keep_log = True
                        self.logger.error(
                            f'bash submission did not finish in '
                            f'{BASH_SUBMISSION_TIMEOUT_SECONDS} s: {shlex.join(command)}'
                        )
                        raise exceptions.soca_exception(
                            errorcodes.JOB_SUBMISSION_FAILED,
                            f'The submission script did not finish within '
                            f'{BASH_SUBMISSION_TIMEOUT_SECONDS} seconds. A submission '
                            f'script should submit the job and end; run long work inside '
                            f'the job. Its output is in {job_submit_script}.log.',
                        )

                if result.returncode == 0:
                    keep_script = True
                    return SubmitJobResult(
                        accepted=True, job_script_path=job_submit_script
                    )
                else:
                    keep_log = True
                    self.logger.error(
                        f'bash submission as {job_owner} exited {result.returncode}'
                    )
                    raise exceptions.soca_exception(
                        errorcodes.JOB_SUBMISSION_FAILED,
                        f'The submission script exited with status {result.returncode}. '
                        f'Its output is in {job_submit_script}.log.',
                    )
        finally:
            removed = [] if keep_script else [script_name]
            if log_name is not None and not keep_log:
                removed.append(log_name)
            try:
                call_within(lambda: remove(removed, dir_fd), HOME_ANSWER_SECONDS)
            except TimeoutError:
                # finished on its own thread when the mount answers again
                self.logger.warning(home_unanswered(data_dir))

    def list_instance_availability(self, context: ApiInvocationContext):
        """the queues' instance types' capacity readings; empty when there are none yet"""
        context.get_request_payload_as(ListInstanceAvailabilityRequest)
        service = getattr(self.context, 'instance_availability', None)
        try:
            readings = service.cached() if service is not None else {}
        except Exception as e:
            self.logger.warning(f'availability not shown: {e}')
            readings = {}
        context.success(ListInstanceAvailabilityResult(readings=readings))

    def list_queues(self, context: ApiInvocationContext):
        """
        each queue of an enabled queue profile with the processor architecture, operating
        system and default instance types its jobs launch with, so a user can pick a queue
        that runs what their job needs.
        """
        context.get_request_payload_as(ListQueuesRequest)
        default_os = self.context.config().get_string(
            'scheduler.compute_node_os', default=None
        )
        aws_util = self.context.aws_util()
        listing = []
        for profile in self.context.queue_profiles.list_queue_profiles() or []:
            if not profile.enabled or (profile.name or '').startswith('iv-'):
                continue
            params = profile.default_job_params
            instance_types = list((params.instance_types if params else None) or [])
            architectures = None
            for instance_type in instance_types:
                try:
                    supported = set(
                        aws_util.get_ec2_instance_type(
                            instance_type=instance_type
                        ).processor_info_supported_architectures
                        or []
                    )
                except exceptions.SocaException:
                    continue
                architectures = (
                    supported if architectures is None else architectures & supported
                )
            # x86_64 types also report i386, which no queue launches
            architecture = '/'.join(sorted((architectures or set()) - {'i386'}))
            for queue in profile.queues or []:
                listing.append(
                    QueueSummary(
                        name=queue,
                        instance_type_rules=(
                            profile.queue_management_params
                            or SocaQueueManagementParams()
                        ).instance_type_rules(),
                        queue_profile=profile.name,
                        base_os=(params.base_os if params else None) or default_os,
                        architecture=architecture or None,
                        instance_types=instance_types,
                    )
                )
        context.success(ListQueuesResult(listing=sorted(listing, key=lambda q: q.name)))

    def get_instance_type_options(self, context: ApiInvocationContext):
        """
        This API is used to get the instance type options during job submission.
        Based on ht support is enabled or disabled, threads_per_core is computed by InstanceTypesParamBuilder

        :param context:
        :return:
        """
        request = context.get_request_payload_as(GetInstanceTypeOptionsRequest)

        instance_types = request.instance_types
        queue_name = request.queue_name
        queue_profile_name = request.queue_profile_name
        enable_ht_support = request.enable_ht_support

        if Utils.are_empty(queue_name, queue_profile_name):
            raise exceptions.invalid_params(
                'One of [queue_name, queue_profile_name] is required.'
            )

        queue_profile = self.context.queue_profiles.get_queue_profile(
            queue_profile_name=queue_profile_name, queue_name=queue_name
        )

        if Utils.is_empty(instance_types):
            instance_types = queue_profile.default_job_params.instance_types
        if enable_ht_support is None:
            enable_ht_support = Utils.get_as_bool(
                queue_profile.default_job_params.enable_ht_support, False
            )

        param_builder_context = JobParamsBuilderContext(
            self.context, params={}, queue_profile=queue_profile
        )
        builder = InstanceTypesParamBuilder(
            param_builder_context, constants.JOB_PARAM_INSTANCE_TYPES
        )
        instance_type_options = builder.get_instance_type_options(
            instance_types, enable_ht_support
        )
        context.success(
            GetInstanceTypeOptionsResult(instance_types=instance_type_options)
        )

    def get_active_job(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(GetJobRequest)
        job_id = request.job_id
        if Utils.is_empty(job_id):
            raise exceptions.invalid_params('job_id is required')

        username = self.get_scoped_username(context)

        job = self.context.job_cache.get_job(job_id)
        if job is None:
            raise exceptions.soca_exception(
                error_code=errorcodes.JOB_NOT_FOUND,
                message=f'Job not found for job id: {job_id}',
            )
        # job ids are sequential, so an unscoped read by id is enumerable. same ownership
        # check as delete_job, with administrators and managers exempt.
        if job.owner != username and not context.is_authorized(elevated_access=True):
            raise exceptions.unauthorized_access()

        apply_waiting_signals(
            context=self.context,
            jobs=[job],
            is_administrator=self._caller_is_administrator(context),
        )
        return context.success(GetJobResult(job=job))

    def _resolve_completed_job(
        self,
        job_id: Optional[str],
        job_uid: Optional[str],
        owner: Optional[str],
    ) -> Optional[SocaJob]:
        """
        read a completed job from the store the completed jobs listing reads.

        the document store keys jobs on job_uid and survives replacement of the
        scheduler host. the local job cache is keyed on job_id, which the scheduler
        reuses after a replacement, so it is only asked for a job_uid: a job_id lookup
        there can resolve to a different job than the listing holds, with its costs.
        """
        document_store_enabled = self.context.document_store.is_enabled()
        if document_store_enabled:
            job = self.context.document_store.get_job(
                job_uid=job_uid, job_id=job_id, owner=owner
            )
            if job is not None:
                return job
        if Utils.is_not_empty(job_uid):
            return self.context.job_cache.get_completed_job_by_uid(job_uid)
        if not document_store_enabled:
            return self.context.job_cache.get_completed_job(job_id)
        return None

    def get_completed_job(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(GetJobRequest)
        job_id = request.job_id
        job_uid = request.job_uid
        if Utils.are_empty(job_id, job_uid):
            raise exceptions.invalid_params('one of [job_id, job_uid] is required')

        username = self.get_scoped_username(context)
        elevated_access = context.is_authorized(elevated_access=True)

        # a job id is only unique for the life of the scheduler host that issued it, so
        # a lookup by job_id is scoped to the caller; job_uid needs no scoping.
        job = self._resolve_completed_job(
            job_id=job_id,
            job_uid=job_uid,
            owner=None if elevated_access else username,
        )
        if job is None:
            requested = (
                f'job uid: {job_uid}'
                if Utils.is_not_empty(job_uid)
                else f'job id: {job_id}'
            )
            raise exceptions.soca_exception(
                error_code=errorcodes.JOB_NOT_FOUND,
                message=f'Job not found for {requested}',
            )
        # scoped as in get_active_job. a completed job additionally carries
        # estimated_bom_cost and estimated_budget_usage, which is project spend.
        if job.owner != username and not elevated_access:
            raise exceptions.unauthorized_access()

        return context.success(GetJobResult(job=job))

    def delete_job(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(DeleteJobRequest)
        if Utils.is_empty(request.job_id):
            raise exceptions.invalid_params('job_id is required')

        username = self.get_scoped_username(context)

        job = self.context.scheduler.get_job(job_id=request.job_id)
        if job is None:
            raise exceptions.soca_exception(
                errorcodes.JOB_NOT_FOUND, f'Job not found for Job Id: {request.job_id}'
            )
        if job.owner != username:
            raise exceptions.unauthorized_access()

        from ideascheduler.app.provisioning.lifecycle_events import OWNER_CANCELLATION

        self.context.job_cache.sync(jobs=[job])
        self.context.scheduler.delete_job(job.job_id)
        self.context.job_cache.record_deleted_job(
            job=job,
            error_code=OWNER_CANCELLATION,
            message='Cancelled by the owner.',
        )
        context.success(DeleteJobResult())

    def invoke(self, context: ApiInvocationContext):
        if not context.is_authorized_user():
            raise exceptions.unauthorized_access()

        namespace = context.namespace
        if namespace == 'Scheduler.ListActiveJobs':
            return self.list_active_jobs(context)
        elif namespace == 'Scheduler.ListCompletedJobs':
            return self.list_completed_jobs(context)
        elif namespace == 'Scheduler.GetUserApplications':
            return self.get_user_applications(context)
        elif namespace == 'Scheduler.SubmitJob':
            return self.submit_job(context)
        elif namespace == 'Scheduler.DeleteJob':
            return self.delete_job(context)
        elif namespace == 'Scheduler.GetActiveJob':
            return self.get_active_job(context)
        elif namespace == 'Scheduler.GetCompletedJob':
            return self.get_completed_job(context)
        elif namespace == 'Scheduler.GetInstanceTypeOptions':
            return self.get_instance_type_options(context)
        elif namespace == 'Scheduler.ListQueues':
            return self.list_queues(context)
        elif namespace == 'Scheduler.ListInstanceAvailability':
            return self.list_instance_availability(context)
