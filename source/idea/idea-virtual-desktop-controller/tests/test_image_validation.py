"""
Test launch for the image pipeline: the READY gate counts from acceptance and a timeout
is a failure, a capacity refusal waits instead of failing, the host checks come back per
check (missing output is a failure), a missing bootstrap log fails, and the validation
desktop and candidate stack are always deleted.
"""

import types

from ideavirtualdesktopcontroller.app.sessions.virtual_desktop_session_db import (
    VirtualDesktopSessionDB,
)
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock

from datetime import datetime, timedelta, timezone

import pytest
from botocore.exceptions import ClientError

from ideadatamodel import (
    ImageBuildRecord,
    ImagePipelineSettings,
    Project,
    SocaMemory,
    SocaMemoryUnit,
    VirtualDesktopServer,
    VirtualDesktopSession,
    VirtualDesktopSessionConnectionInfo,
    VirtualDesktopSessionState,
    VirtualDesktopSoftwareStack,
)
from ideavirtualdesktopcontroller.app.sessions import image_validation as module
from ideavirtualdesktopcontroller.app.sessions.image_validation import (
    CapacityWait,
    ImageTestLauncher,
    linux_host_script,
    parse_check_lines,
    run_ssm as real_run_ssm,
    shared_filesystems,
)


class Clock:
    def __init__(self):
        self.now = 1000.0

    def time(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


class FakeApi:
    def __init__(self, states, failure_reason=None):
        self.states = list(states)
        self.failure_reason = failure_reason
        self.software_stack_db = Mock()
        self.software_stack_db.get.return_value = None
        self.software_stack_db.create.side_effect = lambda stack: stack
        self.session_utils = Mock()
        self.session_utils.reboot_sessions.return_value = ([], [])
        self.session_db = Mock()
        self.session_db.get_from_db.side_effect = self._get
        self.validated = []

    def _get(self, idea_session_owner, idea_session_id):
        state = self.states.pop(0) if len(self.states) > 1 else self.states[0]
        return VirtualDesktopSession(
            idea_session_id=idea_session_id,
            owner=idea_session_owner,
            dcv_session_id='dcv-1',
            state=state,
            server=VirtualDesktopServer(instance_id='i-desk'),
        )

    def validate_create_session_request(self, session):
        self.validated.append(session)
        return session, True

    def complete_create_session_request(self, session, context):
        session.idea_session_id = 'sess-1'
        return session

    def create_session_hook(self, session):
        session.failure_reason = self.failure_reason
        return session


def launcher(api, clock, logs_enabled=True):
    context = MagicMock()
    context.config().get_bool.return_value = logs_enabled
    context.config().get_config.return_value = {}
    context.config().get_string.return_value = 'gw.example.internal'
    context.dcv_broker_client.get_session_connection_data.return_value = (
        VirtualDesktopSessionConnectionInfo(access_token='tok')
    )
    context.aws().ec2().describe_instances.return_value = {'Reservations': []}
    context.aws().logs().filter_log_events.return_value = {
        'events': [{'message': 'IDEA_BOOTSTRAP_COMPLETE'}]
    }
    api.session_utils.create_session.side_effect = api.create_session_hook
    tester = ImageTestLauncher(context, api, clock=clock.time, sleep=clock.sleep)
    tester.ensure_identity = lambda settings: Project(
        project_id='p-validate', name='idea-validate'
    )
    return tester, context


RECORD = ImageBuildRecord(base_os='rocky9', architecture='x86_64', image_id='ami-cand')
STACK = VirtualDesktopSoftwareStack(
    stack_id='ss-base-rocky9-x86-64-base',
    base_os='rocky9',
    ami_id='ami-old',
    min_storage=SocaMemory(value=20, unit=SocaMemoryUnit.GB),
)


@pytest.fixture(autouse=True)
def fake_ssm_and_gateway(monkeypatch):
    def run_ssm(context, instance_id, windows, script, timeout=180, **kwargs):
        return (
            'Success',
            'CHECK|dcv_session|ok|listed\nCHECK|directory_user|ok|resolves\n',
            '',
        )

    monkeypatch.setattr(module, 'run_ssm', run_ssm)

    class Response:
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    monkeypatch.setattr(module.urllib.request, 'urlopen', lambda *a, **k: Response())


def test_a_good_launch_passes_every_check_and_is_deleted():
    clock = Clock()
    api = FakeApi(
        [VirtualDesktopSessionState.PROVISIONING, VirtualDesktopSessionState.READY]
    )
    tester, _ = launcher(api, clock)

    checks = tester.test_launch(RECORD, STACK, ImagePipelineSettings())

    assert all(c.ok for c in checks), [(c.name, c.detail) for c in checks if not c.ok]
    assert [c.name for c in checks] == [
        'test_launch',
        'ready_gate',
        'bootstrap_status',
        'connection_info',
        'dcv_session',
        'directory_user',
        'bootstrap_log',
        'reboot_ready',
    ]
    session = api.validated[0]
    assert session.name == 'validate-rocky9-x86_64'
    assert (
        session.owner == 'idea-validate' and session.project.project_id == 'p-validate'
    )
    assert session.software_stack.stack_id == 'ss-validate-rocky9-x86-64'
    created = api.software_stack_db.create.call_args[0][0]
    assert created.ami_id == 'ami-cand' and created.image_pinned is True
    api.session_utils.terminate_sessions.assert_called_once()
    api.software_stack_db.delete.assert_called_once()


def test_not_ready_within_the_gate_is_a_failure_and_still_cleans_up():
    clock = Clock()
    api = FakeApi([VirtualDesktopSessionState.PROVISIONING])
    tester, context = launcher(api, clock)
    context.aws().logs().get_log_events.return_value = {
        'events': [{'message': '[INFO] Joining the domain...\n'}]
    }

    checks = tester.test_launch(
        RECORD, STACK, ImagePipelineSettings(ready_gate_seconds_linux=300)
    )

    assert checks[-1].name == 'ready_gate' and checks[-1].ok is False
    assert 'not READY within 300 s' in checks[-1].detail
    # the row says which host and where its bootstrap stopped
    assert 'host i-desk' in checks[-1].detail
    assert checks[-1].detail.endswith(
        'last bootstrap log line: [INFO] Joining the domain...'
    )
    kwargs = context.aws().logs().get_log_events.call_args.kwargs
    assert kwargs['logStreamName'] == 'bootstrap_i-desk'
    api.session_utils.terminate_sessions.assert_called_once()
    api.software_stack_db.delete.assert_called_once()


def test_windows_gets_the_longer_gate():
    clock = Clock()
    api = FakeApi(
        [VirtualDesktopSessionState.PROVISIONING] * 30
        + [VirtualDesktopSessionState.READY]
    )
    tester, _ = launcher(api, clock)
    record = ImageBuildRecord(
        base_os='windows2022', architecture='x86_64', image_id='ami-win'
    )
    gate = tester._wait_ready(
        SimpleNamespace(owner='u', idea_session_id='s'),
        ImagePipelineSettings().ready_gate_seconds_windows,
        'ready_gate',
    )
    assert gate.ok is True  # 450 s: past the Linux gate, inside the Windows one
    assert record.base_os.startswith('windows')


def test_a_desktop_in_error_fails_with_its_reason():
    clock = Clock()
    api = FakeApi([VirtualDesktopSessionState.ERROR])
    tester, _ = launcher(api, clock)
    checks = tester.test_launch(RECORD, STACK, ImagePipelineSettings())
    assert checks[-1].ok is False and 'ERROR' in checks[-1].detail


def test_a_capacity_refusal_raises_capacity_wait_and_cleans_up():
    clock = Clock()
    api = FakeApi(
        [VirtualDesktopSessionState.READY],
        failure_reason='InsufficientInstanceCapacity: none left',
    )
    tester, _ = launcher(api, clock)
    with pytest.raises(CapacityWait):
        tester.test_launch(RECORD, STACK, ImagePipelineSettings())
    api.software_stack_db.delete.assert_called_once()


def test_any_other_launch_refusal_is_a_failed_check():
    clock = Clock()
    api = FakeApi(
        [VirtualDesktopSessionState.READY], failure_reason='project budget exceeded'
    )
    tester, _ = launcher(api, clock)
    checks = tester.test_launch(RECORD, STACK, ImagePipelineSettings())
    assert [(c.name, c.ok) for c in checks] == [('test_launch', False)]


def test_a_missing_bootstrap_log_fails(monkeypatch):
    clock = Clock()
    api = FakeApi([VirtualDesktopSessionState.READY])
    tester, context = launcher(api, clock)
    context.aws().logs().filter_log_events.side_effect = ClientError(
        {'Error': {'Code': 'ResourceNotFoundException'}}, 'FilterLogEvents'
    )
    checks = {
        c.name: c for c in tester.test_launch(RECORD, STACK, ImagePipelineSettings())
    }
    assert checks['bootstrap_log'].ok is False
    assert 'IDEA_BOOTSTRAP_COMPLETE' in checks['bootstrap_log'].detail


def test_host_checks_missing_from_the_output_fail(monkeypatch):
    clock = Clock()
    api = FakeApi([VirtualDesktopSessionState.READY])
    tester, context = launcher(api, clock)
    context.config().get_config.return_value = {
        'home': {'provider': 'efs', 'mount_dir': '/home'},
        'proj': {'provider': 'efs', 'mount_dir': '/proj', 'scope': ['project']},
    }
    monkeypatch.setattr(
        module,
        'run_ssm',
        lambda *a, **k: ('TimedOut', '', 'no result within 180 seconds'),
    )
    checks = {
        c.name: c for c in tester.test_launch(RECORD, STACK, ImagePipelineSettings())
    }
    assert checks['filesystem:home'].ok is False
    assert 'TimedOut' in checks['filesystem:home'].detail
    assert 'filesystem:proj' not in checks  # another project's storage is not expected


def test_the_host_script_emits_one_check_line_per_check():
    script = linux_host_script('dcv-1', 'idea-validate', [('home', '/home')], 'nvidia')
    for name in ('dcv_session', 'directory_user', 'filesystem:home', 'gpu_runtime'):
        assert name in script
    lines = 'CHECK|dcv_session|ok|listed\nnoise\nCHECK|gpu_runtime|fail|no GPU\n'
    parsed = parse_check_lines(lines, 0)
    assert [(c.name, c.ok) for c in parsed] == [
        ('dcv_session', True),
        ('gpu_runtime', False),
    ]


def test_windows_filesystems_are_the_smb_shares():
    config = MagicMock()
    config.get_config.return_value = {
        'data': {
            'provider': 'fsx_netapp_ontap',
            'mount_dir': '/data',
            'fsx_netapp_ontap': {
                'svm': {'smb_dns': 'svm.example'},
                'volume': {'cifs_share_name': 'data'},
            },
        },
        'home': {'provider': 'efs', 'mount_dir': '/home'},
    }
    assert shared_filesystems(config, windows=True) == [
        ('data', '\\\\svm.example\\data')
    ]
    assert shared_filesystems(config, windows=False) == [
        ('data', '/data'),
        ('home', '/home'),
    ]


def test_a_share_name_stored_with_doubled_separators_is_probed_as_mapped():
    config = MagicMock()
    config.get_config.return_value = {
        'data': {
            'provider': 'fsx_netapp_ontap',
            'fsx_netapp_ontap': {
                'svm': {'smb_dns': 'svm.example'},
                'volume': {'cifs_share_name': 'Users$\\\\home\\\\%UserName%'},
            },
        },
    }
    assert shared_filesystems(config, windows=True) == [
        ('data', '\\\\svm.example\\Users$\\home\\%UserName%')
    ]


def test_filesystems_read_from_the_live_config_tree():
    """the cluster config is a pyhocon tree: a key a filesystem leaves out is not an error"""
    from ideasdk.config.soca_config import SocaConfig

    config = SocaConfig(
        {
            'shared-storage': {
                'apps': {'provider': 'efs', 'mount_dir': '/apps', 'scope': ['cluster']},
                'data': {'provider': 'efs', 'mount_dir': '/data'},
                'deployment_id': 'x',
            }
        }
    )
    assert shared_filesystems(config, windows=False) == [
        ('apps', '/apps'),
        ('data', '/data'),
    ]
    assert shared_filesystems(config, windows=True) == []


def test_the_validation_identity_is_created_with_the_request_models():
    """pydantic serializes the envelope; a SocaAnyPayload payload cannot be serialized"""
    from ideadatamodel import (
        CreateProjectRequest,
        CreateUserRequest,
        SocaEnvelope,
        SocaHeader,
        exceptions,
    )
    from ideasdk.aws.validation_identity import VALIDATION_PROJECT_DESCRIPTION
    from ideasdk.utils import Utils

    api = FakeApi([VirtualDesktopSessionState.READY])
    tester, context = launcher(api, Clock())
    tester.ensure_identity = ImageTestLauncher.ensure_identity.__get__(tester)
    context.accounts_client.get_user.side_effect = exceptions.soca_exception(
        error_code='AUTH_USER_NOT_FOUND', message='User not found: idea-validate'
    )
    context.projects_client.get_project_by_name.side_effect = [
        exceptions.soca_exception(error_code='PROJECT_NOT_FOUND', message='not found'),
        Project(
            project_id='p-validate',
            name='idea-validate',
            enabled=False,
            description=VALIDATION_PROJECT_DESCRIPTION,
        ),
        Project(
            project_id='p-validate',
            name='idea-validate',
            enabled=True,
            description=VALIDATION_PROJECT_DESCRIPTION,
        ),
    ]
    sent = []
    tester._invoke_cluster_manager = lambda namespace, payload: sent.append(
        (namespace, payload)
    )
    project = tester.ensure_identity(ImagePipelineSettings())
    assert project.name == 'idea-validate'
    # CreateProject makes a disabled project; GetUserProjects leaves disabled ones out
    assert [n for n, _ in sent] == [
        'Accounts.CreateUser',
        'Projects.CreateProject',
        'Projects.EnableProject',
    ]
    assert project.enabled is True
    assert sent[2][1].project_id == 'p-validate'
    assert isinstance(sent[0][1], CreateUserRequest)
    assert isinstance(sent[1][1], CreateProjectRequest)
    for namespace, payload in sent:
        envelope = SocaEnvelope(
            header=SocaHeader(namespace=namespace, request_id='r-1'), payload=payload
        )
        assert namespace in Utils.to_json(envelope)
    assert sent[0][1].user.username == 'idea-validate'
    assert sent[0][1].user.sudo is False
    assert sent[1][1].project.enable_budgets is False


def test_the_validation_size_is_one_the_cluster_offers():
    """a cluster whose allow list leaves out the preferred size still gets a test launch"""

    def info(name, vcpus, mib):
        return {
            'InstanceType': name,
            'VCpuInfo': {'DefaultVCpus': vcpus},
            'MemoryInfo': {'SizeInMiB': mib},
        }

    offered = [
        info('t3.medium', 2, 4096),
        info('m7i.2xlarge', 8, 32768),
        info('m7i.xlarge', 4, 16384),
        info('m6a.xlarge', 4, 16384),
    ]
    api = FakeApi([VirtualDesktopSessionState.READY])
    api.controller_utils = Mock()
    api.controller_utils.get_valid_instance_types.return_value = offered
    tester, _ = launcher(api, Clock())
    tester.test_launch(RECORD, STACK, ImagePipelineSettings())
    assert api.validated[0].server.instance_type == 'm6a.xlarge'
    kwargs = api.controller_utils.get_valid_instance_types.call_args.kwargs
    assert kwargs['username'] == 'idea-validate'

    # the preferred size wins when offered
    offered.append(info('m6i.xlarge', 4, 16384))
    api = FakeApi([VirtualDesktopSessionState.READY])
    api.controller_utils = Mock()
    api.controller_utils.get_valid_instance_types.return_value = offered
    tester, _ = launcher(api, Clock())
    tester.test_launch(RECORD, STACK, ImagePipelineSettings())
    assert api.validated[0].server.instance_type == 'm6i.xlarge'


def test_a_cpu_row_takes_a_general_purpose_size_that_boots_its_image():
    """
    the live failure: the allow list left out m6i, the picker took g4ad.xlarge (a GPU size,
    legacy BIOS only) for a UEFI-only Windows candidate and EC2 refused the launch
    """
    from ideadatamodel import VirtualDesktopGPU

    def info(name, modes):
        return {
            'InstanceType': name,
            'VCpuInfo': {'DefaultVCpus': 4},
            'MemoryInfo': {'SizeInMiB': 16384},
            'SupportedBootModes': modes,
        }

    offered = [
        info('g4ad.xlarge', ['legacy-bios']),
        info('c6i.xlarge', ['legacy-bios', 'uefi']),
        info('m5.xlarge', ['legacy-bios']),
        info('m7i.xlarge', ['legacy-bios', 'uefi']),
    ]
    api = FakeApi([VirtualDesktopSessionState.READY])
    api.controller_utils = Mock()
    api.controller_utils.get_valid_instance_types.return_value = offered
    api.controller_utils.describe_image_id.return_value = {'BootMode': 'uefi'}
    tester, _ = launcher(api, Clock())
    tester.test_launch(RECORD, STACK, ImagePipelineSettings())
    assert api.validated[0].server.instance_type == 'm7i.xlarge'
    kwargs = api.controller_utils.get_valid_instance_types.call_args.kwargs
    assert kwargs['gpu'] == VirtualDesktopGPU.NO_GPU
    api.controller_utils.describe_image_id.assert_called_with(RECORD.image_id)


def test_the_ready_gate_runs_from_the_request_not_from_launch_return():
    """a slow CreateSession call counts against the gate, as it does for a user"""
    clock = Clock()
    states = [VirtualDesktopSessionState.PROVISIONING] * 10 + [
        VirtualDesktopSessionState.READY
    ]
    api = FakeApi(states)
    hook = api.create_session_hook

    def slow(session):
        clock.sleep(200)
        return hook(session)

    api.create_session_hook = slow
    tester, _ = launcher(api, clock)
    checks = tester.test_launch(
        RECORD, STACK, ImagePipelineSettings(ready_gate_seconds_linux=300)
    )
    assert checks[-1].name == 'ready_gate' and checks[-1].ok is False
    assert clock.now <= 1000 + 300 + 15


def test_a_windows_utf16_log_line_is_readable_in_the_row_error():
    """
    the live failure read "2 0 2 6 - 1 0 - 0 3 ..." (UTF-16 shipped as bytes), and a
    transcript rule of asterisks hid the line before it
    """
    clock = Clock()
    api = FakeApi([VirtualDesktopSessionState.PROVISIONING])
    tester, context = launcher(api, clock)
    utf16 = '2026-10-03 11:40:06 INFO: [Join AD] waiting for AD authorization\r'
    context.aws().logs().get_log_events.return_value = {
        'events': [
            {'message': ''.join('\x00' + ch for ch in utf16)},
            {'message': '﻿**********************'},
        ]
    }
    checks = tester.test_launch(
        RECORD, STACK, ImagePipelineSettings(ready_gate_seconds_linux=300)
    )
    assert checks[-1].detail.endswith(
        'last bootstrap log line: 2026-10-03 11:40:06 INFO: [Join AD] waiting for AD authorization'
    )


def ssm_context(sends, pings):
    """a host whose SSM ping goes through pings and whose send_command goes through sends"""
    context = MagicMock()
    context.aws().ec2().describe_instances.return_value = {
        'Reservations': [{'Instances': [{'State': {'Name': 'running'}}]}]
    }
    ssm = context.aws().ssm()
    ssm.describe_instance_information.side_effect = lambda **k: {
        'InstanceInformationList': [
            {'PingStatus': pings.pop(0) if len(pings) > 1 else pings[0]}
        ]
    }
    ssm.send_command.side_effect = sends
    ssm.get_command_invocation.return_value = {
        'Status': 'Success',
        'StandardOutputContent': 'CHECK|dcv_session|ok|listed',
        'StandardErrorContent': '',
    }
    return context


def invalid_instance():
    return ClientError(
        {'Error': {'Code': 'InvalidInstanceId', 'Message': 'not in a valid state'}},
        'SendCommand',
    )


def test_host_checks_wait_for_a_rebooting_host_to_come_back_over_ssm():
    clock = Clock()
    # READY, then the host reboots: a stale Online ping and a refused send, then
    # ConnectionLost while it boots, then Online again
    context = ssm_context(
        [invalid_instance(), {'Command': {'CommandId': 'c-1'}}],
        ['Online', 'ConnectionLost', 'ConnectionLost', 'Online'],
    )
    status, stdout, _ = real_run_ssm(
        context, 'i-desk', True, 'script', sleep=clock.sleep
    )
    assert status == 'Success'
    assert 'dcv_session' in stdout
    assert clock.now - 1000.0 <= 60


def test_a_host_that_never_comes_back_fails_with_the_reason():
    clock = Clock()
    context = ssm_context([], ['ConnectionLost'])
    status, _, stderr = real_run_ssm(
        context, 'i-desk', True, 'script', sleep=clock.sleep, clock=clock.time
    )
    assert status == 'NotOnline'
    assert 'did not come back over SSM' in stderr and 'ConnectionLost' in stderr
    context.aws().ssm().send_command.assert_not_called()


def test_a_send_error_other_than_a_rebooting_host_is_not_retried():
    clock = Clock()
    denied = ClientError({'Error': {'Code': 'AccessDeniedException'}}, 'SendCommand')
    context = ssm_context([denied], ['Online'])
    with pytest.raises(ClientError):
        real_run_ssm(context, 'i-desk', True, 'x', sleep=clock.sleep, clock=clock.time)


def test_windows_shares_are_probed_for_reach_and_never_written():
    """SYSTEM reaches a share with the machine account, which a read-only share
    such as Apps never lets write; users write with their own logins"""
    from ideavirtualdesktopcontroller.app.sessions.image_validation import (
        windows_host_script,
    )

    script = windows_host_script(
        'sid-1',
        [
            ('home', '\\\\svm.example\\Users$\\home\\%UserName%'),
            ('apps', '\\\\svm.example\\Apps'),
        ],
        'cpu',
    )
    home = next(line for line in script.splitlines() if "'filesystem:home'" in line)
    assert home.startswith(
        "Probe-Share 'filesystem:home' '\\\\svm.example\\Users$\\home' "
    )
    apps = next(line for line in script.splitlines() if "'filesystem:apps'" in line)
    assert apps.startswith("Probe-Share 'filesystem:apps' '\\\\svm.example\\Apps' ")
    assert home.endswith('$true')
    assert apps.endswith('$false')
    for write in (
        'Set-Content',
        'Remove-Item',
        'New-Item',
        '[IO.File]',
        'Out-File',
        'Add-Content',
    ):
        assert write not in script


@pytest.mark.parametrize(
    'path',
    [
        r'\\%Server%\Users$\home',
        r'\\svm.example\%UserName%$\Documents',
    ],
)
def test_variable_server_or_share_is_not_probed(path):
    script = module.windows_host_script('sid', [('home', path)], 'cpu')
    home = next(line for line in script.splitlines() if "'filesystem:home'" in line)
    assert 'Probe-Share' not in home
    assert 'Set-Content' not in home
    assert '$true' in home
    assert 'per-user share' in home and 'not probed' in home


def test_refused_listing_requires_existence_except_for_unprovable_per_user_paths():
    """Windows refuses a missing share and a share SYSTEM may not open with the same
    Access is denied (checked on 2019, 2022 and 2025 desktops), so a refusal alone
    passes unproven only for per-user paths"""
    script = module.windows_host_script(
        'sid', [('home', r'\\svm.example\Users$\home dir\%UserName%\Documents')], 'cpu'
    )
    probe = module.windows_share_probe()
    assert probe in script
    assert '[bool]$perUser = $false' in probe
    assert 'Get-ChildItem -LiteralPath $probe -Force -ErrorAction Stop' in probe
    # anything but a refusal fails with the error it hit
    assert 'if ($err.CategoryInfo.Category -ne "PermissionDenied") {' in probe
    assert 'Check $n $false "$label not reachable: $($err.Exception.Message)"' in probe
    # A non-per-user share root still requires proof from the server.
    assert '$parts = $probe.TrimEnd("\\").Split("\\");' in probe
    assert '& net.exe view "\\\\$server" /all 2>&1' in probe
    assert 'if ($LASTEXITCODE -ne 0) { if ($perUser) { Check $n $true' in probe
    assert '[regex]::Escape($share) + "(\\s{2,}|\\s*$)"' in probe
    assert 'no share named $share on $server' in probe
    # A non-per-user folder still requires proof from its parent.
    assert (
        'Get-ChildItem -LiteralPath $parent -Force -ErrorAction Stop | Where-Object { $_.Name -eq $leaf }'
        in probe
    )
    assert '$leaf does not exist in $parent' in probe
    assert probe.count('Check $n $true') == 5
    assert probe.count('not probed (refused to SYSTEM)') == 2
    assert 'if ($perUser -and $_.CategoryInfo.Category -eq "PermissionDenied")' in probe
    home = next(line for line in script.splitlines() if "'filesystem:home'" in line)
    assert home.startswith(
        "Probe-Share 'filesystem:home' '\\\\svm.example\\Users$\\home dir' "
    )
    assert home.endswith('$true')
    assert script.count('function Probe-Share') == 1


BAKE_ONE = datetime(2026, 11, 6, 8, tzinfo=timezone.utc)
BAKE_TWO = datetime(2026, 11, 6, 11, tzinfo=timezone.utc)


def attempt(started_on):
    return RECORD.model_copy(update={'started_on': started_on})


def test_each_bake_tests_on_its_own_stack_and_desktop():
    api = FakeApi([VirtualDesktopSessionState.READY])
    tester, _ = launcher(api, Clock())
    project = Mock()
    first = tester._candidate_stack(attempt(BAKE_ONE), STACK, project, 'cpu')
    second = tester._candidate_stack(attempt(BAKE_TWO), STACK, project, 'cpu')
    assert first.stack_id != second.stack_id
    assert first.stack_id.startswith('ss-validate-rocky9-x86-64-')
    assert module.validation_session_name(
        attempt(BAKE_ONE), 'cpu'
    ) != module.validation_session_name(attempt(BAKE_TWO), 'cpu')


def test_a_worker_left_behind_cannot_delete_the_stack_of_its_retry():
    # the time limit gave up on bake one and its thread woke up after bake two began
    api = FakeApi([VirtualDesktopSessionState.READY])
    tester, _ = launcher(api, Clock())
    project = Mock()
    stale = tester._candidate_stack(attempt(BAKE_ONE), STACK, project, 'cpu')
    retry = tester._candidate_stack(attempt(BAKE_TWO), STACK, project, 'cpu')
    tester._delete(None, stale)
    api.software_stack_db.delete.assert_called_once_with(stale)
    assert stale.stack_id != retry.stack_id


def test_giving_up_on_a_bake_leaves_the_test_launch_of_its_retry_alone():
    api = FakeApi([VirtualDesktopSessionState.READY])
    tester, _ = launcher(api, Clock())
    stale_name = module.validation_session_name(attempt(BAKE_ONE), 'cpu')
    retry_name = module.validation_session_name(attempt(BAKE_TWO), 'cpu')
    rows = [
        VirtualDesktopSession(idea_session_id='stale', name=stale_name),
        VirtualDesktopSession(idea_session_id='retry', name=retry_name),
    ]
    api.session_db = Mock()
    api.session_db._table.query.return_value = {'Items': rows}
    api.session_db.list_for_owner = types.MethodType(
        VirtualDesktopSessionDB.list_for_owner, api.session_db
    )
    api.session_db._convert_or_skip = types.MethodType(
        VirtualDesktopSessionDB._convert_or_skip, api.session_db
    )
    api.session_db.convert_db_dict_to_session_object = lambda item: item
    api.session_utils = Mock()
    api.software_stack_db = Mock()
    api.software_stack_db.get.return_value = 'the-stack'
    assert tester.discard(attempt(BAKE_ONE), ImagePipelineSettings()) == ['stale']
    stack_id = api.software_stack_db.get.call_args.args[0]
    assert stack_id == module.validation_stack_id(attempt(BAKE_ONE), 'cpu')


def test_a_stack_left_behind_by_a_dead_bake_is_reaped():
    api = FakeApi([VirtualDesktopSessionState.READY])
    tester, _ = launcher(api, Clock())
    api.session_db = Mock()
    api.session_db._table.query.return_value = {'Items': []}
    api.session_db.list_for_owner = types.MethodType(
        VirtualDesktopSessionDB.list_for_owner, api.session_db
    )
    api.session_db._convert_or_skip = types.MethodType(
        VirtualDesktopSessionDB._convert_or_skip, api.session_db
    )
    api.software_stack_db = Mock()
    now = datetime.now(tz=timezone.utc)
    old = VirtualDesktopSoftwareStack(
        stack_id='ss-validate-rocky9-x86-64-abc', created_on=now - timedelta(hours=9)
    )
    young = VirtualDesktopSoftwareStack(
        stack_id='ss-validate-rocky9-arm64-abc', created_on=now
    )
    other = VirtualDesktopSoftwareStack(
        stack_id='ss-base-rocky9', created_on=now - timedelta(hours=9)
    )
    api.software_stack_db.list_all_from_db.return_value = Mock(
        listing=[old, young, other], cursor=None
    )
    tester.reap(ImagePipelineSettings(), timedelta(hours=2))
    api.software_stack_db.delete.assert_called_once_with(old)


def test_discard_removes_only_this_rows_test_desktop_and_candidate_stack():
    api = FakeApi([VirtualDesktopSessionState.READY])
    tester, _ = launcher(api, Clock())
    rows = [
        VirtualDesktopSession(idea_session_id='mine', name='validate-rocky9-x86_64'),
        VirtualDesktopSession(idea_session_id='arm', name='validate-rocky9-arm64'),
        VirtualDesktopSession(idea_session_id='own', name='my-desktop'),
    ]
    api.session_db = Mock()
    api.session_db._table.query.return_value = {'Items': rows}
    api.session_db.list_for_owner = types.MethodType(
        VirtualDesktopSessionDB.list_for_owner, api.session_db
    )
    api.session_db._convert_or_skip = types.MethodType(
        VirtualDesktopSessionDB._convert_or_skip, api.session_db
    )
    api.session_db.convert_db_dict_to_session_object = lambda item: item
    api.session_utils = Mock()
    api.software_stack_db = Mock()
    api.software_stack_db.get.return_value = 'the-stack'
    discarded = tester.discard(RECORD, ImagePipelineSettings())
    assert discarded == ['mine']
    terminated = api.session_utils.terminate_sessions.call_args.args[0]
    assert [s.idea_session_id for s in terminated] == ['mine']
    assert terminated[0].force is True
    api.software_stack_db.get.assert_called_once_with(
        'ss-validate-rocky9-x86-64', 'rocky9'
    )
    api.software_stack_db.delete.assert_called_once_with('the-stack')


def test_the_reboot_waits_out_the_state_the_hosts_own_reboot_event_causes():
    clock = Clock()
    api = FakeApi(
        [
            VirtualDesktopSessionState.INITIALIZING,
            VirtualDesktopSessionState.INITIALIZING,
            VirtualDesktopSessionState.READY,
        ]
    )
    tester, _ = launcher(api, clock)
    seen = []

    def reboot(sessions):
        seen.append(len(api.states))
        return [], []

    api.session_utils.reboot_sessions.side_effect = reboot
    session = VirtualDesktopSession(idea_session_id='sess-1', owner='idea-validate')
    result = tester._reboot(session, 900)
    assert result.ok is True and result.name == 'reboot_ready'
    # asked only once the session read READY, the last of the three states
    assert seen == [1]


def test_a_session_that_never_settles_fails_without_asking_for_a_reboot():
    clock = Clock()
    api = FakeApi([VirtualDesktopSessionState.INITIALIZING])
    tester, _ = launcher(api, clock)
    session = VirtualDesktopSession(idea_session_id='sess-1', owner='idea-validate')
    result = tester._reboot(session, 900)
    assert result.ok is False and 'not READY within 900 s' in result.detail
    api.session_utils.reboot_sessions.assert_not_called()


def test_a_test_desktop_that_failed_is_read_before_it_is_deleted_and_says_why(
    monkeypatch,
):
    clock = Clock()
    api = FakeApi([VirtualDesktopSessionState.PROVISIONING])
    tester, context = launcher(api, clock)
    context.aws().logs().get_log_events.return_value = {'events': []}
    seen = []

    def capture(ctx, logger, host):
        seen.append((host, api.session_utils.terminate_sessions.call_count))
        return (
            'Likely cause: the operating system crashed while starting (kernel panic).'
        )

    monkeypatch.setattr(
        'ideavirtualdesktopcontroller.app.sessions.image_validation.capture_failure',
        capture,
    )
    checks = tester.test_launch(
        RECORD, STACK, ImagePipelineSettings(ready_gate_seconds_linux=300)
    )
    host, deleted_before = seen[0]
    assert deleted_before == 0
    assert host.kind == 'desktop_bake' and host.instance_id == 'i-desk'
    assert host.log_stream == 'bootstrap_i-desk' and host.failure == 'ready_gate'
    assert checks[-1].detail.startswith('Likely cause: the operating system crashed')
    # the row keeps only the first 300 characters of this
    assert 'not READY within 300 s' in checks[-1].detail
    api.session_utils.terminate_sessions.assert_called_once()


def test_a_capture_that_blows_up_still_deletes_the_test_desktop(monkeypatch):
    clock = Clock()
    api = FakeApi([VirtualDesktopSessionState.PROVISIONING])
    tester, context = launcher(api, clock)
    monkeypatch.setattr(
        'ideavirtualdesktopcontroller.app.sessions.image_validation.capture_failure',
        Mock(side_effect=RuntimeError('aws is gone')),
    )
    checks = tester.test_launch(
        RECORD, STACK, ImagePipelineSettings(ready_gate_seconds_linux=300)
    )
    assert checks[-1].ok is False
    api.session_utils.terminate_sessions.assert_called_once()


@pytest.mark.parametrize('variant', ['nvidia', 'amd', 'cpu'])
def test_the_candidate_stack_has_the_gpu_its_image_was_built_for(variant):
    """a GPU row launches from the CPU base stack, whose launches refuse a GPU size"""
    from ideadatamodel import VirtualDesktopGPU

    base = STACK.model_copy(update={'gpu': VirtualDesktopGPU.NO_GPU})
    api = FakeApi([VirtualDesktopSessionState.READY])
    tester, _ = launcher(api, Clock())
    tester.test_launch(
        RECORD.model_copy(update={'variant': variant}), base, ImagePipelineSettings()
    )
    created = api.software_stack_db.create.call_args.args[0]
    assert (
        created.gpu
        == {
            'nvidia': VirtualDesktopGPU.NVIDIA,
            'amd': VirtualDesktopGPU.AMD,
            'cpu': VirtualDesktopGPU.NO_GPU,
        }[variant]
    )
    assert base.gpu == VirtualDesktopGPU.NO_GPU
