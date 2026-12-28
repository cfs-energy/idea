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
from pydantic import Field, field_validator

import ideascheduler
from ideadatamodel import (
    constants,
    SocaBaseModel,
    SocaMemory,
    SocaJob,
    SocaJobState,
    SocaJobExecutionHost,
    SocaJobExecution,
    SocaJobExecutionRun,
    SocaJobExecutionResourcesUsed,
    SocaJobNotifications,
    SocaJobSubjob,
    HpcQueueProfile,
)
from ideasdk.utils import Utils

from ideascheduler.app.scheduler import SocaJobBuilder

from ideascheduler.app.scheduler.openpbs import openpbs_constants
from ideascheduler.app.scheduler.pbs_select import select_chunks, chunk_resources

from typing import Optional, Union, Dict, List
import arrow
import logging
import os
import re
import shlex
from datetime import datetime

DATE_FORMAT = 'ddd MMM D HH:mm:ss YYYY'

_logger = logging.getLogger('openpbs-model')


def epoch_millis_time(value: Optional[Union[int, str]]) -> Optional[datetime]:
    """
    a time IDEA stores in a PBS string resource as epoch milliseconds (provisioning_time):
    a number from qstat, text from the hook, which sends every value as text
    """
    if value is None:
        return None
    text = str(value).strip()
    if text in ('', '0'):
        return None
    if Utils.is_int(text):
        # arrow reads a millisecond timestamp as one
        return arrow.get(int(text)).datetime
    return arrow.get(text).datetime


def read_soft(job_id: Optional[str], field: str, read, default=None):
    """
    one field of a job that does not parse is logged and left out: a status update or a
    listing must not be dropped for an attribute it does not need
    """
    try:
        return read()
    except Exception as e:
        _logger.warning(f'job {job_id}: {field} not read: {e}')
        return default


DEFAULT_QUEUE_NAME = 'normal'


_DEPEND_JOB_ID = re.compile(r':([0-9]{1,18}(?:\[[0-9]*\])?)', re.ASCII)

# qsub flags that consume the following token as their argument (OpenPBS qsub(1))
_QSUB_OPTIONS_WITH_ARG = frozenset(
    {
        '-a',
        '-A',
        '-c',
        '-C',
        '-e',
        '-J',
        '-j',
        '-k',
        '-l',
        '-m',
        '-M',
        '-N',
        '-o',
        '-p',
        '-P',
        '-q',
        '-r',
        '-R',
        '-S',
        '-u',
        '-v',
        '-W',
    }
)

_JOB_ID_PARTS = re.compile(r'^(\d+)(?:\[(\d*)\])?$')


def _is_default_pbs_stream_filename(
    filename: str,
    stream: str,
    job_name: Optional[Union[int, str, float]],
    job_id: Optional[str],
) -> bool:
    """
    True when filename matches PBS's default stdout/stderr name (<job name>.o<seq> / .e<seq>,
    including array forms and PBS job-name truncation).
    """
    if not filename or job_name is None or not job_id:
        return False
    name = str(job_name).strip()
    if not name:
        return False
    match = _JOB_ID_PARTS.match(job_id.strip())
    if not match:
        return False
    seq, array_idx = match.group(1), match.group(2)

    marker = f'.{stream}{seq}'
    idx = filename.rfind(marker)
    if idx <= 0:
        return False
    prefix = filename[:idx]
    tail = filename[idx + len(marker) :]

    if array_idx is None:
        if tail != '':
            return False
    elif array_idx == '':
        if tail not in ('', '[]') and not re.fullmatch(r'\.\d+', tail):
            return False
    else:
        if tail not in (f'.{array_idx}', f'[{array_idx}]', ''):
            return False

    if prefix == name:
        return True
    return len(prefix) >= 10 and name.startswith(prefix)


def infer_pbs_submit_dir(
    output_path: Optional[str],
    error_path: Optional[str],
    job_name: Optional[Union[int, str, float]],
    job_id: Optional[str],
) -> Optional[str]:
    """
    Infer the folder where qsub ran solely from an untouched default Output_Path or Error_Path.
    Never uses PBS jobdir (which is the job's folder on the execution node, usually $HOME).
    """
    for candidate, stream in ((output_path, 'o'), (error_path, 'e')):
        if not candidate or not candidate.startswith('/'):
            continue
        norm = os.path.normpath(candidate)
        filename = os.path.basename(norm)
        if _is_default_pbs_stream_filename(filename, stream, job_name, job_id):
            parent = os.path.dirname(norm)
            if parent:
                return parent
    return None


def strip_pbs_host(raw: Optional[str]) -> Optional[str]:
    """Strip the leading 'host:' prefix PBS writes on Output_Path and Error_Path."""
    if raw is None:
        return None
    text = str(raw).strip()
    if not text:
        return None
    if not text.startswith('/') and ':' in text:
        prefix, rest = text.split(':', 1)
        if '/' not in prefix and rest:
            text = rest.strip()
    return text or None


def resolve_pbs_path(path: Optional[str], workdir: Optional[str]) -> Optional[str]:
    if not path:
        return None
    if path.startswith('/'):
        return os.path.normpath(path)
    if workdir and workdir.startswith('/'):
        return os.path.normpath(os.path.join(workdir, path))
    return path


def extract_pbs_script_path(
    submit_arguments: Optional[str], workdir: Optional[str]
) -> Optional[str]:
    """
    Extract the script path operand from PBS Submit_arguments.
    Returns None for stdin submissions or '-- command' invocations.
    """
    if not submit_arguments:
        return None
    try:
        tokens = shlex.split(submit_arguments)
    except ValueError:
        return None

    operand = None
    index = 0
    while index < len(tokens):
        token = tokens[index]
        if token == '--':
            # everything after '--' is an executable and arguments, not a script file
            return None
        if token in _QSUB_OPTIONS_WITH_ARG:
            index += 2
            continue
        if token.startswith('-') and len(token) > 1:
            # bundled option+arg (e.g. -Pproj) or boolean flag (e.g. -V)
            index += 1
            continue
        operand = token
        break

    if not operand or operand == '-':
        return None
    if operand.startswith('/'):
        return os.path.normpath(operand)
    if workdir and workdir.startswith('/'):
        return os.path.normpath(os.path.join(workdir, operand))
    return None


STARTED_JOB_STATES = (
    SocaJobState.RUNNING,
    SocaJobState.SUBJOB_BEGUN,
    SocaJobState.EXIT,
)
# how the PBS scheduler begins the comment of a job it did not run in a cycle
WAIT_COMMENT_PREFIXES = ('Not Running', 'Can Never Run')


def is_wait_comment(comment: Optional[str]) -> bool:
    return bool(comment) and comment.startswith(WAIT_COMMENT_PREFIXES)


class OpenPBSJob(SocaBaseModel):
    dry_run: Optional[str] = Field(default=None)
    id: Optional[str] = Field(default=None)
    accounting_id: Optional[str] = Field(default=None)
    Account_Name: Optional[str] = Field(default=None)
    accrue_type: Optional[str] = Field(default=None)
    alt_id: Optional[str] = Field(default=None)
    argument_list: Optional[str] = Field(default=None)
    array: Optional[str] = Field(default=None)
    array_id: Optional[str] = Field(default=None)
    array_index: Optional[str] = Field(default=None)
    array_indices_remaining: Optional[str] = Field(default=None)
    array_indices_submitted: Optional[str] = Field(default=None)
    array_state_count: Optional[str] = Field(default=None)
    block: Optional[str] = Field(default=None)
    Checkpoint: Optional[str] = Field(default=None)
    comment: Optional[str] = Field(default=None)
    create_resv_from_job: Optional[str] = Field(default=None)
    ctime: Optional[str] = Field(default=None)
    depend: Optional[str] = Field(default=None)
    egroup: Optional[str] = Field(default=None)
    eligible_time: Optional[str] = Field(default=None)
    Error_Path: Optional[str] = Field(default=None)
    estimated: Optional[str] = Field(default=None)
    etime: Optional[str] = Field(default=None)
    euser: Optional[str] = Field(default=None)
    Executable: Optional[str] = Field(default=None)
    Execution_Time: Optional[str] = Field(default=None)
    exec_host: Optional[str] = Field(default=None)
    exec_vnode: Optional[str] = Field(default=None)
    Exit_status: Optional[int] = Field(default=None, strict=False)
    group_list: Optional[dict] = Field(default=None)
    hashname: Optional[str] = Field(default=None)
    Hold_Types: Optional[str] = Field(default=None)
    interactive: Optional[str] = Field(default=None)
    jobdir: Optional[str] = Field(default=None)
    Job_Name: Optional[Union[int, str, float]] = Field(default=None)
    Job_Owner: Optional[str] = Field(default=None)
    job_state: Optional[str] = Field(default=None)
    Join_Path: Optional[str] = Field(default=None)
    Keep_Files: Optional[str] = Field(default=None)
    Mail_Points: Optional[str] = Field(default=None)
    Mail_Users: Optional[str] = Field(default=None)
    mtime: Optional[str] = Field(default=None)
    no_stdio_sockets: Optional[str] = Field(default=None)
    Output_Path: Optional[str] = Field(default=None)
    Priority: Optional[int] = Field(default=None, strict=False)
    project: Optional[str] = Field(default=None)
    pset: Optional[str] = Field(default=None)
    qtime: Optional[str] = Field(default=None)
    queue: Optional[str] = Field(default=None)
    queue_rank: Optional[int] = Field(default=None, strict=False)
    queue_type: Optional[str] = Field(default=None)
    release_nodes_on_stageout: Optional[str] = Field(default=None)
    Rerunable: Optional[str] = Field(default=None)
    resources_released: Optional[str] = Field(default=None)
    resources_released_list: Optional[dict] = Field(default=None)
    resources_used: Optional[Union[str, dict]] = Field(default=None)
    Resource_List: Optional[dict] = Field(default=None)
    run_count: Optional[int] = Field(default=None, strict=False)
    run_version: Optional[int] = Field(default=None, strict=False)
    sandbox: Optional[str] = Field(default=None)
    schedselect: Optional[str] = Field(default=None)
    sched_hint: Optional[str] = Field(default=None)
    server: Optional[str] = Field(default=None)
    session_id: Optional[int] = Field(default=None, strict=False)
    Shell_Path_List: Optional[str] = Field(default=None)
    stagein: Optional[str] = Field(default=None)
    stageout: Optional[str] = Field(default=None)
    Stageout_status: Optional[int] = Field(default=None, strict=False)
    stime: Optional[str] = Field(default=None)
    Submit_arguments: Optional[str] = Field(default=None)
    substate: Optional[int] = Field(default=None, strict=False)
    sw_index: Optional[str] = Field(default=None)
    umask: Optional[str] = Field(default=None)
    User_List: Optional[dict] = Field(default=None)
    Variable_List: Optional[dict] = Field(default=None)

    @field_validator(
        'Account_Name',
        'array_index',
        'array_indices_remaining',
        'array_indices_submitted',
        'comment',
        'project',
        mode='before',
    )
    @classmethod
    def _number_as_text(cls, value):
        # qstat's JSON writes a value that reads as a number bare: "array_index":1,
        # "array_indices_remaining":3 while one index is left, and the same for an account
        # or project named in digits. One such job must not fail every listing.
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return str(int(value)) if float(value).is_integer() else str(value)
        return value

    @staticmethod
    def to_soca_job_state(state: str) -> Optional[SocaJobState]:
        _token = state.lower()
        if _token == 't':
            # Job is being moved to new location
            return SocaJobState.TRANSITION
        elif _token == 'q':
            # Job is queued
            return SocaJobState.QUEUED
        elif _token == 'h':
            # Job is held
            return SocaJobState.HELD
        elif _token == 'w':
            # Job is waiting for its submitter-assigned start time to be reached
            return SocaJobState.WAITING
        elif _token == 'r':
            # job is running
            return SocaJobState.RUNNING
        elif _token == 'e':
            # job is exiting after having run
            return SocaJobState.EXIT
        elif _token == 'x':
            # Subjob has completed execution or has been deleted
            return SocaJobState.SUBJOB_EXPIRED
        elif _token == 'b':
            # Array job has at least one subjob running
            return SocaJobState.SUBJOB_BEGUN
        elif _token == 'm':
            # Job was moved to another server
            return SocaJobState.MOVED
        elif _token == 'f':
            # Job is finished
            return SocaJobState.FINISHED
        elif _token == 's':
            # Job is suspended
            return SocaJobState.SUSPENDED

        return None

    def get_dependent_job_ids(self) -> Optional[List[str]]:
        """
        the jobs a before* dependency names: beforeok:348.server@server:349.server. A server
        port can read as a number too, which only over-matches.
        """
        found = [
            job_id
            for part in (self.depend or '').split(',')
            if part.strip().startswith('before')
            for job_id in _DEPEND_JOB_ID.findall(part)
        ]
        return found or None

    @property
    def soca_job_state(self) -> Optional[SocaJobState]:
        if self.job_state is None:
            return None
        return self.to_soca_job_state(state=self.job_state)

    @staticmethod
    def _parse_select(select: str) -> Dict[str, str]:
        chunks = select_chunks(select)
        params = {}
        nodes = 0
        cpus = []
        instance_types = []
        for chunk in chunks:
            resources = chunk_resources(chunk)
            params.update(resources)
            count = chunk.split(':', 1)[0]
            nodes += int(count) if count.isdigit() else 1
            if 'ncpus' in resources:
                cpus.append(int(resources['ncpus']))
            for instance_type in resources.get('instance_type', '').split('+'):
                if instance_type and instance_type not in instance_types:
                    instance_types.append(instance_type)
        params['nodes'] = str(nodes)
        if cpus:
            params['ncpus'] = str(max(cpus))
        if instance_types:
            params['instance_type'] = '+'.join(instance_types)
        return params

    @staticmethod
    def _build_soca_job_params(soca_params: Dict[str, str], pbs_params: Dict[str, str]):
        if Utils.is_empty(pbs_params):
            return

        for key in pbs_params:
            if key == 'select':
                continue

            if key == 'ncpus':
                soca_params[constants.JOB_PARAM_CPUS] = pbs_params['ncpus']
                continue
            if key == 'nodect':
                soca_params[constants.JOB_PARAM_NODES] = pbs_params['nodect']
                continue
            # todo - verify difference between nodes and nodect
            if key == 'nodes' and constants.JOB_PARAM_NODES not in soca_params:
                soca_params[constants.JOB_PARAM_NODES] = pbs_params['nodes']
                continue
            # todo - verify gpu format
            if key == 'ngpus':
                soca_params[constants.JOB_PARAM_GPUS] = pbs_params['ngpus']
                continue
            if key == 'mpiprocs':
                soca_params[constants.JOB_PARAM_MPIPROCS] = pbs_params['mpiprocs']
                continue
            if key == 'mem':
                soca_params[constants.JOB_PARAM_MEMORY] = pbs_params['mem']
                continue
            if key == 'compute_node':
                soca_params[constants.JOB_PARAM_COMPUTE_STACK] = pbs_params[
                    'compute_node'
                ]
                continue
            if key == 'stack_id':
                soca_params[constants.JOB_PARAM_STACK_ID] = pbs_params['stack_id']
                continue

            # todo: placement

            soca_params[key] = pbs_params[key]

    def get_soca_job_params(self) -> Dict[str, str]:
        job_params = {}
        resources = self.Resource_List

        if resources is None:
            return job_params

        if 'select' in resources:
            select_params = self._parse_select(select=resources['select'])
            self._build_soca_job_params(
                soca_params=job_params, pbs_params=select_params
            )

        self._build_soca_job_params(soca_params=job_params, pbs_params=resources)

        if resources.get('select'):
            # CPU limits apply per chunk, not to the flattened job summary.
            job_params['select_chunks'] = []
            for chunk in select_chunks(resources['select']):
                params = {}
                self._build_soca_job_params(params, resources)
                self._build_soca_job_params(params, chunk_resources(chunk))
                job_params['select_chunks'].append(params)

        return job_params

    def is_dry_run(self) -> bool:
        resources = self.Resource_List
        if resources is None:
            return False
        return 'dry_run' in resources

    def get_job_group(self) -> Optional[str]:
        resources = self.Resource_List
        if resources is None:
            return None
        if 'job_group' in resources:
            return resources['job_group']
        return None

    def get_job_uid(self) -> Optional[str]:
        resources = self.Resource_List
        if resources is None:
            return None
        if 'job_uid' in resources:
            return resources['job_uid']
        return None

    def get_error_message(self) -> Optional[str]:
        resources = self.Resource_List
        if resources is None:
            return None
        # error_message is unset by writing an empty value
        return Utils.get_value_as_string('error_message', resources)

    def get_notifications(self) -> Optional[SocaJobNotifications]:
        flags = Utils.get_as_string(self.Mail_Points)
        if flags is None:
            return None
        started = None
        if 'b' in flags:
            started = True

        completed = None
        if 'e' in flags:
            completed = True

        if started or completed:
            return SocaJobNotifications(started=started, completed=completed)
        return None

    def provisioning_time(self) -> Optional[datetime]:
        resources = self.Resource_List
        if resources is None:
            return None
        if 'provisioning_time' not in resources:
            return None
        return epoch_millis_time(resources['provisioning_time'])

    def capacity_added(self) -> Optional[bool]:
        resources = self.Resource_List
        if resources is None:
            return None
        return Utils.get_value_as_bool('capacity_added', resources, True)

    def get_soca_execution_hosts(
        self, event: 'OpenPBSEvent'
    ) -> Optional[List[SocaJobExecutionHost]]:
        if event is None:
            return None

        execution_hosts = None
        if self.exec_host:
            # exec_host=ip-10-0-79-226/0+ip-10-0-114-162/0
            tokens = self.exec_host.split('+')
            execution_hosts = []
            for token in tokens:
                execution_hosts.append(token.split('/')[0])
        elif self.exec_vnode:
            # exec_vnode=(ip-10-0-79-226:ncpus=1)+(ip-10-0-114-162:ncpus=1)
            tokens = self.exec_vnode.split('+')
            execution_hosts = []
            for token in tokens:
                execution_hosts.append(token.split(':')[0][1:])

        if execution_hosts is None:
            return None

        soca_execution_hosts = []
        if event.type == 'runjob':
            for host in execution_hosts:
                soca_execution_hosts.append(SocaJobExecutionHost(host=host))
        elif event.type.startswith('execjob_'):
            # the name the mom is registered under. requestor_host is its resolved
            # hostname, which is a different string once nodes register by ipv4.
            host = event.node_name
            if Utils.is_empty(host):
                host = event.requestor_host.split('.')[0]
            execution_host = SocaJobExecutionHost(
                host=host,
                instance_id=event.instance_id,
                instance_type=event.instance_type,
                execution=SocaJobExecution(runs=[]),
            )
            soca_execution_hosts.append(execution_host)

            # todo - array jobs
            run_id = str(self.run_count or 1)

            if event.type == 'execjob_begin':
                run = SocaJobExecutionRun(
                    run_id=run_id, start=arrow.get(str(event.timestamp), 'x').datetime
                )
                execution_host.execution.runs.append(run)
            elif event.type == 'execjob_end':
                exit_code = Utils.get_as_int(self.Exit_status)

                if exit_code is not None and exit_code == 0:
                    status = 'success'
                else:
                    status = 'failed'

                cpu_time_secs = None
                memory = None
                virtual_memory = None
                cpus = None
                gpus = None
                cpu_percent = None

                resources_used = self.resources_used
                if resources_used is not None and isinstance(resources_used, str):
                    tokens = resources_used.split(',')
                    for token in tokens:
                        kv = token.split('=')
                        if len(kv) != 2:
                            continue
                        key = kv[0]
                        value = kv[1]
                        if key == 'cput':
                            cpu_time_secs = Utils.walltime_to_seconds(value)
                            continue
                        if key == 'mem':
                            memory = SocaMemory.resolve(value=value)
                            continue
                        if key == 'vmem':
                            virtual_memory = SocaMemory.resolve(value=value)
                            continue
                        if key == 'ncpus':
                            cpus = Utils.get_as_int(value)
                            continue
                        if key == 'cpupercent':
                            cpu_percent = Utils.get_as_int(value)
                            continue

                run = SocaJobExecutionRun(
                    run_id=run_id,
                    start=self.parse_pbs_datetime(self.stime),
                    end=arrow.get(str(event.timestamp), 'x').datetime,
                    exit_code=exit_code,
                    status=status,
                    resources_used=SocaJobExecutionResourcesUsed(
                        cpu_time_secs=cpu_time_secs,
                        memory=memory,
                        virtual_memory=virtual_memory,
                        cpus=cpus,
                        gpus=gpus,
                        cpu_percent=cpu_percent,
                    ),
                )
                execution_host.execution.runs.append(run)
        return soca_execution_hosts

    def get_select(self) -> Optional[str]:
        if not Utils.is_empty(self.schedselect):
            select = self.schedselect
        else:
            select = Utils.get_value_as_string('select', self.Resource_List)

        if select is None:
            return None

        if 'compute_node=' in select:
            return select

        return select + ':compute_node=tbd'

    @staticmethod
    def parse_pbs_datetime(value: Optional[Union[int, str]]) -> Optional[datetime]:
        if value is None or str(value) == '0':
            return None

        if Utils.is_int(value):
            return arrow.get(value, 'X').datetime

        value = Utils.get_as_string(value)
        if value is None:
            return None

        # replace double spaces with single space (ugh! C printf)
        # "Mon Nov  1 14:30:40 2021"
        # "Wed Oct 20 01:41:21 2021"
        value = value.replace('  ', ' ')
        return arrow.get(value, DATE_FORMAT).datetime

    def get_resources_used_wall_time(self) -> Optional[str]:
        resources_used = self.resources_used
        if resources_used is None:
            return None
        if isinstance(resources_used, str):
            resources_used = dict(
                token.split('=', 1)
                for token in resources_used.split(',')
                if '=' in token
            )
        return Utils.get_value_as_string('walltime', resources_used)

    def get_end_time(
        self, state: Optional[SocaJobState], start_time: Optional[datetime]
    ) -> Optional[datetime]:
        # end time computation using wall time from resources used.
        # a job terminated before its execution host reported resources_used has no walltime.
        # mtime is the time such a job entered the finished state.
        if (
            state not in (SocaJobState.FINISHED, SocaJobState.SUBJOB_EXPIRED)
            or start_time is None
        ):
            return None
        resources_used_walltime = self.get_resources_used_wall_time()
        if Utils.is_not_empty(resources_used_walltime):
            total_seconds = Utils.walltime_to_seconds(resources_used_walltime)
            return arrow.get(start_time).shift(seconds=total_seconds).datetime
        modified_time = self.parse_pbs_datetime(self.mtime)
        if modified_time is not None and modified_time >= start_time:
            return modified_time
        return None

    def as_subjob(self) -> SocaJobSubjob:
        """
        one subjob's outcome for its array's record. Read straight from the PBS fields: an
        array can have thousands, and none of them is provisioned or priced on its own.
        """
        state = self.soca_job_state
        start_time = self.parse_pbs_datetime(self.stime)
        terminated = None
        done = state in (SocaJobState.FINISHED, SocaJobState.SUBJOB_EXPIRED)
        if done and Utils.is_empty(self.exec_host) and Utils.is_empty(self.exec_vnode):
            # deleted while it was queued. Once its array has begun PBS lists it as done
            # with status 0, the comment 'Subjob finished' and the array's start and end,
            # the same as one that ran and passed. Only a subjob that ran has a host, so
            # this one is recorded as ended by qdel with no status and no times of its own.
            return SocaJobSubjob(
                job_id=self.id.split('.')[0], state=state, terminated=True
            )
        # a done subjob reads X while its array is active and F in history, same substates
        if done and self.substate is not None:
            terminated = self.substate == openpbs_constants.JOB_SUBSTATE_TERMINATED
        return SocaJobSubjob(
            job_id=self.id.split('.')[0],
            state=state,
            exit_status=self.Exit_status,
            terminated=terminated,
            start_time=start_time,
            end_time=self.get_end_time(state=state, start_time=start_time),
        )

    def as_soca_job(
        self,
        context: ideascheduler.AppContext,
        event: Optional['OpenPBSEvent'] = None,
        queue_profile: Optional[HpcQueueProfile] = None,
        job_builder: Optional[SocaJobBuilder] = None,
    ) -> Optional[SocaJob]:
        # "589.ip-10-0-0-9"
        job_id = None
        if self.id is not None:
            job_id = self.id.split('.')[0]

        # assigned during job submission by SOCA
        job_uid = self.get_job_uid()

        # "project":"sample_project"
        project = self.project

        # "Job_Name":"sample_job"
        name = self.Job_Name

        # "queue":"normal"
        queue = self.queue

        owner = self.Job_Owner
        if owner is not None:
            owner = owner.split('@')[0]
        if owner is None:
            owner = self.euser

        # "job_state":"Q"
        state = self.soca_job_state

        # exit status
        exit_status = self.Exit_status
        dependent_job_ids = read_soft(job_id, 'depend', self.get_dependent_job_ids)

        # a job qdel ended can still exit 0; only a finished job's substate says so
        terminated = None
        if state == SocaJobState.FINISHED and self.substate is not None:
            terminated = self.substate == openpbs_constants.JOB_SUBSTATE_TERMINATED

        params = self.get_soca_job_params()
        execution_hosts = read_soft(
            job_id, 'exec_host', lambda: self.get_soca_execution_hosts(event=event)
        )

        # "qtime":"Wed Oct 20 01:41:21 2021"
        # "qtime": "1635187450" from execution hosts
        queue_time = read_soft(
            job_id, 'qtime', lambda: self.parse_pbs_datetime(self.qtime)
        )

        # "stime":"Wed Oct 20 01:41:21 2021"
        # "stime": "1635187450" from execution hosts
        start_time = read_soft(
            job_id, 'stime', lambda: self.parse_pbs_datetime(self.stime)
        )

        end_time = read_soft(
            job_id,
            'end time',
            lambda: self.get_end_time(state=state, start_time=start_time),
        )

        if job_builder is None:
            # the project is passed so params are rebuilt against the project's current
            # bedrock state on every read, rather than a value pinned at submission. the
            # job id goes with it so a subnet choice can tell a retry from a first attempt.
            job_builder = SocaJobBuilder(
                context=context,
                params=params,
                queue_profile=queue_profile,
                project=project,
                job_id=job_id,
                at_submission=False,
            )

        job_params, provisioning_options = job_builder.build()

        # 2:ncpus=1:compute_node=tbd
        select = self.get_select()
        # put the select expression as is for later use during provisioning
        job_params.custom_params = {'select': select}

        provisioning_time = read_soft(
            job_id, 'provisioning_time', self.provisioning_time
        )

        provisioned = False
        if select is not None:
            provisioned = 'compute_node=tbd' not in select

        job_group = self.get_job_group()

        # a job that has started is past whatever kept it waiting. PBS leaves its last
        # wait comment on a begun array until the next subjob starts, and refuses to
        # clear a provisioning error from a job that runs: neither is shown for one.
        started = state in STARTED_JOB_STATES or (
            state == SocaJobState.FINISHED and start_time is not None
        )
        comment = None if started else self.get_error_message()
        if comment is None:
            comment = self.comment
            if started and is_wait_comment(comment):
                comment = None

        notifications = read_soft(job_id, 'Mail_Points', self.get_notifications)

        # always this cluster's name: a job_uid-like resource the submitter can set must
        # not name the stack and tag of another cluster (SJP-09)
        cluster_name = context.cluster_name()

        # capacity_added
        capacity_added = read_soft(job_id, 'capacity_added', self.capacity_added)

        queue_type = None
        scaling_mode = None

        if queue_profile is None and job_builder is not None:
            queue_profile = job_builder

        if queue_profile is not None:
            queue_type = queue_profile.name
            scaling_mode = queue_profile.scaling_mode

        raw_output_path = read_soft(
            job_id, 'Output_Path', lambda: strip_pbs_host(self.Output_Path)
        )
        raw_error_path = read_soft(
            job_id, 'Error_Path', lambda: strip_pbs_host(self.Error_Path)
        )
        # Never use PBS jobdir: that is the compute node directory ($HOME by default), not where qsub ran.
        working_directory = infer_pbs_submit_dir(
            raw_output_path, raw_error_path, name, job_id
        )

        output_path = resolve_pbs_path(raw_output_path, working_directory)
        error_path = resolve_pbs_path(raw_error_path, working_directory)
        join_path = (self.Join_Path or '').strip().lower()
        if join_path == 'oe' and output_path:
            error_path = output_path
        elif join_path == 'eo' and error_path:
            output_path = error_path

        job_script_path = read_soft(
            job_id,
            'Submit_arguments',
            lambda: extract_pbs_script_path(self.Submit_arguments, working_directory),
        )

        return SocaJob(
            cluster_name=cluster_name,
            job_id=job_id,
            job_uid=job_uid,
            job_group=job_group,
            project=project,
            name=name,
            queue=queue,
            queue_type=queue_type,
            scaling_mode=scaling_mode,
            owner=owner,
            state=state,
            exit_status=exit_status,
            terminated=terminated,
            dependent_job_ids=dependent_job_ids,
            provisioned=provisioned,
            queue_time=queue_time,
            start_time=start_time,
            end_time=end_time,
            provisioning_time=provisioning_time,
            capacity_added=capacity_added,
            params=job_params,
            provisioning_options=provisioning_options,
            execution_hosts=execution_hosts,
            comment=comment,
            notifications=notifications,
            job_script_path=job_script_path,
            working_directory=working_directory,
            output_path=output_path,
            error_path=error_path,
        )


class OpenPBSEvent(SocaBaseModel):
    timestamp: Optional[int] = Field(default=None)
    instance_id: Optional[str] = Field(default=None)
    instance_type: Optional[str] = Field(default=None)
    type: Optional[str] = Field(default=None)
    hook_name: Optional[str] = Field(default=None)
    requestor: Optional[str] = Field(default=None)
    requestor_host: Optional[str] = Field(default=None)
    node_name: Optional[str] = Field(default=None)
    hook_type: Optional[str] = Field(default=None)
    user: Optional[str] = Field(default=None)
    vnode_list: Optional[dict] = Field(default=None)
    job_list: Optional[dict] = Field(default=None)
    argv: Optional[str] = Field(default=None)
    env: Optional[str] = Field(default=None)
    prog: Optional[str] = Field(default=None)
    vnode_list_fail: Optional[dict] = Field(default=None)
    pid: Optional[str] = Field(default=None)
    src_queue: Optional[str] = Field(default=None)
    resv: Optional[str] = Field(default=None)
    job: Optional[OpenPBSJob] = Field(default=None)
    job_o: Optional[OpenPBSJob] = Field(default=None)

    def __str__(self):
        # all required parameters
        return (
            f'scheduler: openpbs, name: {self.hook_name}, type: {self.type}, '
            f'requestor: {self.requestor}, requestor_host: {self.requestor_host}'
        )

    def get_queue(self) -> str:
        pass

    def as_soca_job(
        self,
        context: ideascheduler.AppContext,
        queue_profile: HpcQueueProfile = None,
        job_builder: Optional[SocaJobBuilder] = None,
        owner: Optional[str] = None,
    ) -> SocaJob:
        job = self.job
        if job is None:
            job = self.job_o

        # when job is queued, job_id is not available
        if job.id is None:
            job.id = 'TBD'

        soca_job = job.as_soca_job(
            context=context,
            event=self,
            queue_profile=queue_profile,
            job_builder=job_builder,
        )
        # Resolve ownership locally; Job_Owner is read-only on a modifyjob event.
        owner = owner or soca_job.owner or self.requestor
        soca_job.owner = owner.split('@')[0] if owner else None
        return soca_job
