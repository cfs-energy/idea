"""
Test cases for job script, working directory, output/error paths and instance metadata.
"""

import logging
import os
import time
from unittest.mock import MagicMock

import pytest

from ideadatamodel import (
    EC2InstanceType,
    HpcQueueProfile,
    ListJobsRequest,
    SocaFilter,
    SocaJob,
    SocaJobParams,
    SocaJobState,
    SocaPaginator,
    SocaQueueManagementParams,
)
from ideasdk.config.soca_config import SocaConfig
from ideasdk.utils import Utils
from ideascheduler.app.api.active_jobs import list_active_job_page
from ideascheduler.app.documents.document_store import find_keyword_subfield_paths
from ideascheduler.app.provisioning.job_monitor.job_cache import JobCache
from ideascheduler.app.scheduler.job_param_builder import (
    InstanceTypesParamBuilder,
    JobParamsBuilderContext,
)
from ideascheduler.app.scheduler.openpbs.openpbs_model import (
    OpenPBSJob,
    extract_pbs_script_path,
    strip_pbs_host,
)
from ideascheduler.app.scheduler.openpbs.openpbs_qstat import OpenPBSQStat


JOBS_TEMPLATE = os.path.join(
    os.path.dirname(__file__), '..', 'resources', 'opensearch', 'template_jobs.json'
)


def _queue_profile() -> HpcQueueProfile:
    return HpcQueueProfile(
        name='compute',
        title='Compute',
        queues=['normal'],
        enabled=True,
        default_job_params=SocaJobParams(instance_types=['c5.large']),
        queue_management_params=SocaQueueManagementParams(),
    )


def test_strip_pbs_host():
    assert (
        strip_pbs_host('ip-10-0-1-5:/data/home/demo/jobs/run.o101')
        == '/data/home/demo/jobs/run.o101'
    )
    assert (
        strip_pbs_host('/data/home/demo/jobs/run.e101')
        == '/data/home/demo/jobs/run.e101'
    )
    assert strip_pbs_host('host:relative/out.log') == 'relative/out.log'
    assert strip_pbs_host('  ') is None
    assert strip_pbs_host(None) is None


@pytest.mark.parametrize(
    'submit_args,workdir,expected',
    [
        (
            '-l job_uid=abc /data/home/alice/jobs/wing_abc.que',
            '/data/home/alice/jobs',
            '/data/home/alice/jobs/wing_abc.que',
        ),
        (
            '-P cfd-aero -q normal run_case.pbs',
            '/data/home/alice/cases/wing',
            '/data/home/alice/cases/wing/run_case.pbs',
        ),
        (
            '-Pcfd-aero -V scripts/solve.sh',
            '/data/home/alice',
            '/data/home/alice/scripts/solve.sh',
        ),
        ('-l instance_type=c8i.4xlarge -- /bin/sleep 60', '/data/home/alice', None),
        ('-P cfd-aero -', '/data/home/alice', None),
        ('-P cfd-aero', '/data/home/alice', None),
        ('relative.pbs', None, None),
        ('"unclosed quote', '/data/home/alice', None),
    ],
)
def test_extract_pbs_script_path(submit_args, workdir, expected):
    assert extract_pbs_script_path(submit_args, workdir) == expected


def test_openpbs_job_extracts_paths_without_reading_variable_list(context):
    pbs_job = OpenPBSJob(
        id='42.scheduler',
        Job_Name='wing_sweep',
        Job_Owner='alice@scheduler',
        job_state='R',
        queue='normal',
        project='default',
        jobdir='/data/home/alice/cases/wing',
        Output_Path='ip-10-0-1-5:/data/home/alice/cases/wing/wing_sweep.o42',
        Error_Path='ip-10-0-1-5:/data/home/alice/cases/wing/wing_sweep.e42',
        Submit_arguments='-P default -q normal run_wing.pbs',
        Variable_List={
            'PBS_O_WORKDIR': '/secret/from/env',
            'AWS_SECRET_ACCESS_KEY': 'never-read',
        },
        Resource_List={'nodes': '1', 'ncpus': '2', 'instance_type': 'c5.large'},
    )

    soca_job = pbs_job.as_soca_job(context=context, queue_profile=_queue_profile())
    assert soca_job.working_directory == '/data/home/alice/cases/wing'
    assert soca_job.output_path == '/data/home/alice/cases/wing/wing_sweep.o42'
    assert soca_job.error_path == '/data/home/alice/cases/wing/wing_sweep.e42'
    assert soca_job.job_script_path == '/data/home/alice/cases/wing/run_wing.pbs'


def test_openpbs_job_falls_back_to_output_dir_and_honors_join_path(context):
    pbs_job = OpenPBSJob(
        id='43.scheduler',
        Job_Name='joined_run',
        Job_Owner='alice@scheduler',
        job_state='F',
        queue='normal',
        project='default',
        Join_Path='oe',
        Output_Path='scheduler:/data/home/alice/jobs/joined_run.o43',
        Error_Path='scheduler:/data/home/alice/jobs/joined_run.e43',
        Submit_arguments='-l job_uid=u43 /data/home/alice/jobs/joined_run_u43.que',
        Resource_List={'nodes': '1', 'ncpus': '2', 'instance_type': 'c5.large'},
    )

    soca_job = pbs_job.as_soca_job(context=context, queue_profile=_queue_profile())
    assert soca_job.working_directory == '/data/home/alice/jobs'
    assert soca_job.output_path == '/data/home/alice/jobs/joined_run.o43'
    # -j oe writes stderr into Output_Path
    assert soca_job.error_path == '/data/home/alice/jobs/joined_run.o43'
    assert soca_job.job_script_path == '/data/home/alice/jobs/joined_run_u43.que'


def test_qstat_json_parser_still_strips_variable_list():
    # OpenPBS qstat -F json writes `"Variable_List":{` with no space before the brace
    raw = (
        '{\n'
        '    "Jobs":{\n'
        '        "1.sched":{\n'
        '            "Job_Name":"demo",\n'
        '            "Output_Path":"sched:/data/home/alice/demo.o1",\n'
        '            "Variable_List":{\n'
        '                "SECRET_TOKEN":"do-not-keep",\n'
        '                "PBS_O_WORKDIR":"/data/home/alice"\n'
        '            },\n'
        '            "Submit_arguments":"/data/home/alice/jobs/demo.que"\n'
        '        }\n'
        '    }\n'
        '}\n'
    )
    parsed = OpenPBSQStat._parse_qstat_json(raw)
    job = parsed['Jobs']['1.sched']
    assert 'Variable_List' not in job
    assert job['Output_Path'] == 'sched:/data/home/alice/demo.o1'
    assert job['Submit_arguments'] == '/data/home/alice/jobs/demo.que'


def test_old_soca_job_record_without_path_fields_loads_cleanly():
    legacy = {
        'job_id': '100',
        'job_uid': 'legacy-uid',
        'name': 'old_run',
        'owner': 'alice',
        'state': 'finished',
        'exit_status': 0,
    }
    job = SocaJob(**legacy)
    assert job.job_script_path is None
    assert job.working_directory is None
    assert job.output_path is None
    assert job.error_path is None


def test_template_jobs_v2_adds_keyword_fields_without_breaking_existing_indices():
    with open(JOBS_TEMPLATE) as f:
        template = Utils.from_json(f.read())
    assert template['version'] >= 2
    props = template['mappings']['properties']
    for field in (
        'disposition',
        'job_script_path',
        'working_directory',
        'output_path',
        'error_path',
    ):
        assert props[field] == {'type': 'keyword'}
    # none of the new fields introduce a .raw keyword subfield requirement on existing indices
    subfields = find_keyword_subfield_paths(props)
    for field in (
        'disposition',
        'job_script_path',
        'working_directory',
        'output_path',
        'error_path',
    ):
        assert field not in subfields


def test_instance_type_options_includes_architecture_and_gpu(context):
    mock_aws = MagicMock()
    mock_aws.get_ec2_instance_type.side_effect = lambda instance_type: {
        'g6.4xlarge': EC2InstanceType(
            {
                'InstanceType': 'g6.4xlarge',
                'ProcessorInfo': {'SupportedArchitectures': ['x86_64']},
                'VCpuInfo': {
                    'DefaultVCpus': 16,
                    'DefaultCores': 8,
                    'DefaultThreadsPerCore': 2,
                },
                'MemoryInfo': {'SizeInMiB': 65536},
                'EbsInfo': {'EbsOptimizedSupport': 'default'},
                'GpuInfo': {
                    'Gpus': [{'Name': 'L4', 'Manufacturer': 'NVIDIA', 'Count': 1}]
                },
            }
        ),
        'c8g.4xlarge': EC2InstanceType(
            {
                'InstanceType': 'c8g.4xlarge',
                'ProcessorInfo': {'SupportedArchitectures': ['arm64']},
                'VCpuInfo': {
                    'DefaultVCpus': 16,
                    'DefaultCores': 16,
                    'DefaultThreadsPerCore': 1,
                },
                'MemoryInfo': {'SizeInMiB': 32768},
                'EbsInfo': {'EbsOptimizedSupport': 'default'},
            }
        ),
    }[instance_type]

    fake_ctx = MagicMock(wraps=context)
    fake_ctx.aws_util.return_value = mock_aws
    pb_ctx = JobParamsBuilderContext(
        fake_ctx, params={}, queue_profile=_queue_profile()
    )
    builder = InstanceTypesParamBuilder(pb_ctx, 'instance_types')
    options = builder.get_instance_type_options(
        ['g6.4xlarge', 'c8g.4xlarge'], enable_ht_support=True
    )

    gpu_opt, arm_opt = options
    assert gpu_opt.architecture == 'x86_64'
    assert gpu_opt.gpu_count == 1
    assert gpu_opt.gpu_name == 'L4'
    assert arm_opt.architecture == 'arm64'
    assert arm_opt.gpu_count is None
    assert arm_opt.gpu_name is None


def test_extract_pbs_script_path_handles_dash_R_argument():
    # qsub -R takes an argument (e.g. -R oe) which must not be mistaken for the script operand
    assert (
        extract_pbs_script_path('-R oe run.pbs', '/data/home/alice/case')
        == '/data/home/alice/case/run.pbs'
    )
    assert (
        extract_pbs_script_path('-P default -R o /data/home/alice/case/run.pbs', None)
        == '/data/home/alice/case/run.pbs'
    )


def test_openpbs_job_never_uses_jobdir_for_submit_folder(context):
    # jobdir is the compute node home folder, not where qsub ran; default Output_Path gives ~/cases/wing
    pbs_job = OpenPBSJob(
        id='44.scheduler',
        Job_Name='wing_sweep',
        Job_Owner='alice@scheduler',
        job_state='R',
        queue='normal',
        project='default',
        jobdir='/data/home/alice',
        Output_Path='ip-10-0-1-5:/data/home/alice/cases/wing/wing_sweep.o44',
        Error_Path='ip-10-0-1-5:/data/home/alice/cases/wing/wing_sweep.e44',
        Submit_arguments='run.sh',
        Resource_List={'nodes': '1', 'ncpus': '2', 'instance_type': 'c5.large'},
    )
    soca_job = pbs_job.as_soca_job(context=context, queue_profile=_queue_profile())
    assert soca_job.working_directory == '/data/home/alice/cases/wing'
    assert soca_job.job_script_path == '/data/home/alice/cases/wing/run.sh'


def test_openpbs_job_drops_relative_script_and_folder_when_outputs_are_custom(context):
    # Custom -o/-e hide the submit folder: never fall back to jobdir or custom output folder
    pbs_job = OpenPBSJob(
        id='45.scheduler',
        Job_Name='wing_sweep',
        Job_Owner='alice@scheduler',
        job_state='F',
        queue='normal',
        project='default',
        jobdir='/data/home/alice',
        Output_Path='scheduler:/data/home/alice/logs/custom.out',
        Error_Path='scheduler:/data/home/alice/logs/custom.err',
        Submit_arguments='run.sh',
        Resource_List={'nodes': '1', 'ncpus': '2', 'instance_type': 'c5.large'},
    )
    soca_job = pbs_job.as_soca_job(context=context, queue_profile=_queue_profile())
    assert soca_job.working_directory is None
    assert soca_job.job_script_path is None
    assert soca_job.output_path == '/data/home/alice/logs/custom.out'
    assert soca_job.error_path == '/data/home/alice/logs/custom.err'


def test_openpbs_job_keeps_absolute_script_when_submit_folder_unknown(context):
    pbs_job = OpenPBSJob(
        id='46.scheduler',
        Job_Name='wing_sweep',
        Job_Owner='alice@scheduler',
        job_state='F',
        queue='normal',
        project='default',
        jobdir='/data/home/alice',
        Output_Path='scheduler:/data/home/alice/logs/custom.out',
        Error_Path='scheduler:/data/home/alice/logs/custom.err',
        Submit_arguments='-P default /data/home/alice/cases/wing/run.sh',
        Resource_List={'nodes': '1', 'ncpus': '2', 'instance_type': 'c5.large'},
    )
    soca_job = pbs_job.as_soca_job(context=context, queue_profile=_queue_profile())
    assert soca_job.working_directory is None
    assert soca_job.job_script_path == '/data/home/alice/cases/wing/run.sh'


def test_openpbs_job_infers_submit_folder_from_default_error_path_arrays_and_truncation(
    context,
):
    # Custom -o but default Error_Path still reveals the submit folder
    pbs_err = OpenPBSJob(
        id='47.scheduler',
        Job_Name='very_long_simulation_job_name_2026',
        Job_Owner='alice@scheduler',
        job_state='F',
        queue='normal',
        project='default',
        jobdir='/data/home/alice',
        Output_Path='scheduler:/tmp/custom.out',
        Error_Path='scheduler:/data/home/alice/cases/long/very_long_simul.e47',
        Submit_arguments='solve.sh',
        Resource_List={'nodes': '1', 'ncpus': '2', 'instance_type': 'c5.large'},
    )
    job_err = pbs_err.as_soca_job(context=context, queue_profile=_queue_profile())
    assert job_err.working_directory == '/data/home/alice/cases/long'
    assert job_err.job_script_path == '/data/home/alice/cases/long/solve.sh'

    # Array parent job 123[] with default Output_Path sweep.o123
    pbs_arr = OpenPBSJob(
        id='123[].scheduler',
        Job_Name='sweep',
        Job_Owner='alice@scheduler',
        job_state='B',
        queue='normal',
        project='default',
        jobdir='/data/home/alice',
        Output_Path='scheduler:/data/home/alice/cases/arr/sweep.o123',
        Error_Path='scheduler:/data/home/alice/cases/arr/sweep.e123',
        Submit_arguments='array.sh',
        Resource_List={'nodes': '1', 'ncpus': '2', 'instance_type': 'c5.large'},
    )
    job_arr = pbs_arr.as_soca_job(context=context, queue_profile=_queue_profile())
    assert job_arr.working_directory == '/data/home/alice/cases/arr'
    assert job_arr.job_script_path == '/data/home/alice/cases/arr/array.sh'

    # Array subjob 123[5] with default Output_Path sweep.o123.5
    pbs_sub = OpenPBSJob(
        id='123[5].scheduler',
        Job_Name='sweep',
        Job_Owner='alice@scheduler',
        job_state='F',
        queue='normal',
        project='default',
        jobdir='/data/home/alice',
        Output_Path='scheduler:/data/home/alice/cases/arr/sweep.o123.5',
        Submit_arguments='array.sh',
        Resource_List={'nodes': '1', 'ncpus': '2', 'instance_type': 'c5.large'},
    )
    job_sub = pbs_sub.as_soca_job(context=context, queue_profile=_queue_profile())
    assert job_sub.working_directory == '/data/home/alice/cases/arr'
    assert job_sub.job_script_path == '/data/home/alice/cases/arr/array.sh'


def test_active_jobs_db_lock_hold_time_for_1000_jobs(tmp_path):
    """Measures how long JobsDB._db_lock is held while listing active jobs with 1,000 cached jobs."""

    class _MinimalCtx:
        def __init__(self, deploy_dir: str):
            self._deploy_dir = deploy_dir
            self._config = SocaConfig({})

        def config(self):
            return self._config

        def logger(self, name: str = None):
            return logging.getLogger(name or 'test-lock-bench')

        def get_scheduler_app_deploy_dir(self) -> str:
            return self._deploy_dir

    min_ctx = _MinimalCtx(str(tmp_path))
    cache = JobCache(context=min_ctx)
    min_ctx.job_cache = cache

    jobs = [
        SocaJob(
            cluster_name='idea-demo',
            job_id=str(10000 + i),
            job_uid=f'uid-{i}',
            job_group=f'group-{i % 10}',
            name=f'sim_case_{i}',
            owner='alice',
            project='default',
            queue='normal',
            queue_type='compute',
            scaling_mode='single-job',
            state=SocaJobState.RUNNING if i % 2 == 0 else SocaJobState.QUEUED,
            comment='Waiting for compute capacity' if i % 2 else None,
            job_script_path=f'/data/home/alice/jobs/sim_case_{i}.que',
            working_directory='/data/home/alice/cases/wing',
            output_path=f'/data/home/alice/cases/wing/sim_case_{i}.o{10000 + i}',
            error_path=f'/data/home/alice/cases/wing/sim_case_{i}.e{10000 + i}',
            params=SocaJobParams(
                nodes=2,
                cpus=32,
                instance_types=['c8i.4xlarge', 'c8i.8xlarge'],
                instance_ami='ami-0123456789abcdef0',
                base_os='amazonlinux2023',
                walltime='04:00:00',
                subnet_ids=['subnet-111111', 'subnet-222222'],
                security_groups=['sg-111111'],
                custom_params={'select': '2:ncpus=16:compute_node=tbd'},
            ),
        )
        for i in range(1000)
    ]
    cache.sync(jobs=jobs)

    class _TimedRLock:
        def __init__(self, inner):
            self._inner = inner
            self._depth = 0
            self._start = 0.0
            self.holds_ms = []

        def __enter__(self):
            self._inner.acquire()
            if self._depth == 0:
                self._start = time.perf_counter()
            self._depth += 1
            return self

        def __exit__(self, exc_type, exc_val, exc_tb):
            self._depth -= 1
            if self._depth == 0:
                self.holds_ms.append((time.perf_counter() - self._start) * 1000.0)
            self._inner.release()
            return False

    timed = _TimedRLock(cache._jobs_db._db_lock)
    cache._jobs_db._db_lock = timed

    # 1. Default paged read (page_size=30, no filters)
    paged_entries, paged_total = list_active_job_page(
        min_ctx,
        ListJobsRequest(paginator=SocaPaginator(page_size=30, start=0)),
        owner='alice',
    )
    paged_total_ms = sum(timed.holds_ms)
    paged_max_ms = max(timed.holds_ms) if timed.holds_ms else 0.0
    timed.holds_ms.clear()

    # 2. Filtered read across all 1,000 active jobs
    filtered_entries, filtered_total = list_active_job_page(
        min_ctx,
        ListJobsRequest(
            paginator=SocaPaginator(page_size=30, start=0),
            filters=[SocaFilter(key='queue', value='normal')],
        ),
        owner='alice',
    )
    full_total_ms = sum(timed.holds_ms)
    full_max_ms = max(timed.holds_ms) if timed.holds_ms else 0.0

    print(
        f'\n[LOCK BENCH 1000 active jobs] paged(30): total={paged_total_ms:.2f}ms max={paged_max_ms:.2f}ms | '
        f'filtered(1000): total={full_total_ms:.2f}ms max={full_max_ms:.2f}ms'
    )
    assert paged_total == 1000
    assert len(paged_entries) == 30
    assert filtered_total == 1000
    assert len(filtered_entries) == 30
    assert paged_total_ms >= 0.0
    assert full_total_ms >= 0.0


def test_active_jobs_state_filter_distinguishes_queued_and_provisioning():
    from types import SimpleNamespace
    from ideadatamodel import SocaFilter, SocaJob, SocaJobParams, SocaJobState
    from ideadatamodel.scheduler import ListJobsRequest
    from ideascheduler.app.api.active_jobs import list_active_job_page

    queued_job = SocaJob(
        job_id='101',
        name='waiting',
        owner='demo',
        state=SocaJobState.QUEUED,
        params=SocaJobParams(compute_stack='tbd'),
    )
    provisioning_job = SocaJob(
        job_id='102',
        name='booting',
        owner='demo',
        state=SocaJobState.QUEUED,
        params=SocaJobParams(compute_stack='cluster-job-102'),
    )
    running_job = SocaJob(
        job_id='103',
        name='running',
        owner='demo',
        state=SocaJobState.RUNNING,
        params=SocaJobParams(compute_stack='cluster-job-103'),
    )

    class _FakeCache:
        def list_jobs(self, **kwargs):
            return [queued_job, provisioning_job, running_job]

        def get_count(self, **kwargs):
            return 3

    ctx = SimpleNamespace(job_cache=_FakeCache())

    q_entries, q_total = list_active_job_page(
        ctx,
        ListJobsRequest(filters=[SocaFilter(key='state', value='queued')]),
        owner='demo',
    )
    assert [j.job_id for j in q_entries] == ['101']
    assert q_total == 1

    p_entries, p_total = list_active_job_page(
        ctx,
        ListJobsRequest(filters=[SocaFilter(key='state', value='provisioning')]),
        owner='demo',
    )
    assert [j.job_id for j in p_entries] == ['102']
    assert p_total == 1
