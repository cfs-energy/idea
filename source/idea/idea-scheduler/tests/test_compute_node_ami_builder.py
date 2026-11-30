"""
The compute builder gives up on a builder instance that never reports ready, and routes
that through keep_for_inspection so the instance is stopped instead of billing forever.
"""

from unittest.mock import MagicMock

import itertools
import json
import pytest

from ideadatamodel import exceptions
from ideascheduler.app.images import compute_node_ami_builder as module
from ideascheduler.app.images.compute_node_ami_builder import ComputeNodeAmiBuilder


def test_wait_for_software_packages_gives_up_after_the_deadline(monkeypatch):
    builder = ComputeNodeAmiBuilder.__new__(ComputeNodeAmiBuilder)
    builder.context = MagicMock()
    builder.context.aws().ec2().describe_instances.return_value = {
        'Reservations': [{'Instances': [{'InstanceId': 'i-stuck', 'Tags': []}]}]
    }
    clock = itertools.chain([0, 0, 100], itertools.repeat(5000))
    monkeypatch.setattr(module.time, 'time', lambda: next(clock))
    monkeypatch.setattr(module.time, 'sleep', lambda seconds: None)

    with pytest.raises(exceptions.SocaException) as exc_info:
        builder.wait_for_software_packages('i-stuck')
    assert 'did not report ready within 60 minutes' in exc_info.value.message


@pytest.mark.parametrize('state', ['failed', 'error', 'invalid', 'deregistered'])
def test_wait_for_image_raises_on_any_terminal_state_but_available(monkeypatch, state):
    builder = ComputeNodeAmiBuilder.__new__(ComputeNodeAmiBuilder)
    builder.context = MagicMock()
    builder.context.aws().ec2().describe_images.return_value = {
        'Images': [{'ImageId': 'ami-dead', 'State': state}]
    }
    monkeypatch.setattr(module.time, 'sleep', lambda seconds: None)
    with pytest.raises(exceptions.SocaException) as exc_info:
        builder.wait_for_image('ami-dead')
    assert f'ended in state {state}' in exc_info.value.message


def test_wait_for_image_returns_on_available_and_rides_out_a_throttle(monkeypatch):
    from botocore.exceptions import ClientError

    builder = ComputeNodeAmiBuilder.__new__(ComputeNodeAmiBuilder)
    builder.context = MagicMock()
    answers = iter(
        [
            ClientError({'Error': {'Code': 'RequestLimitExceeded'}}, 'DescribeImages'),
            {'Images': [{'ImageId': 'ami-ok', 'State': 'pending'}]},
            {'Images': [{'ImageId': 'ami-ok', 'State': 'available'}]},
        ]
    )

    def describe_images(ImageIds):
        answer = next(answers)
        if isinstance(answer, Exception):
            raise answer
        return answer

    builder.context.aws().ec2().describe_images.side_effect = describe_images
    monkeypatch.setattr(module.time, 'sleep', lambda seconds: None)
    builder.wait_for_image('ami-ok')


@pytest.mark.parametrize('status', ['failed:kernel_default', 'failed', 'ready'])
def test_builder_requires_exact_complete_status(status):
    builder = ComputeNodeAmiBuilder.__new__(ComputeNodeAmiBuilder)
    builder.context = MagicMock()
    builder.context.aws().ec2().describe_instances.return_value = {
        'Reservations': [
            {
                'Instances': [
                    {
                        'InstanceId': 'i-builder',
                        'Tags': [
                            {'Key': 'idea:AmiBuilderStatus', 'Value': status},
                        ],
                    }
                ]
            }
        ]
    }
    # the tag comes back as reported; the checks read decides, with the failing detail
    assert builder.wait_for_software_packages('i-builder') == status
    builder.context.aws().ssm().get_command_invocation.return_value = {
        'Status': 'Success',
        'StandardOutputContent': json.dumps(
            {'release': module.__version__, 'checks': [{'name': 'ssm', 'ok': True}]}
        ),
    }
    with pytest.raises(exceptions.SocaException, match='complete is required'):
        builder.read_bake_checks('i-builder', builder_status=status)
    builder.context.aws().ssm().get_command_invocation.return_value = {
        'Status': 'Success',
        'StandardOutputContent': json.dumps(
            {
                'release': module.__version__,
                'checks': [
                    {'name': 'bootstrap', 'ok': False, 'detail': 'a command failed: x'}
                ],
            }
        ),
    }
    with pytest.raises(
        exceptions.SocaException,
        match='in-bake check bootstrap failed on builder i-builder: a command failed: x',
    ):
        builder.read_bake_checks('i-builder', builder_status=status)


@pytest.mark.parametrize(
    'release,checks',
    [
        ('old', [{'name': 'kernel_default', 'ok': True}]),
        (module.__version__, []),
        (module.__version__, [{'name': 'kernel_default', 'ok': False}]),
    ],
)
def test_in_bake_evidence_rejects_missing_failed_or_wrong_release(release, checks):
    import json

    builder = ComputeNodeAmiBuilder.__new__(ComputeNodeAmiBuilder)
    builder.context = MagicMock()
    builder.context.aws().ssm().get_command_invocation.return_value = {
        'Status': 'Success',
        'StandardOutputContent': json.dumps({'release': release, 'checks': checks}),
    }
    with pytest.raises(exceptions.SocaException, match='in-bake check'):
        builder.read_bake_checks('i-builder')


def test_in_bake_evidence_is_copied_before_snapshot():
    import json

    builder = ComputeNodeAmiBuilder.__new__(ComputeNodeAmiBuilder)
    builder.context = MagicMock()
    builder.context.aws().ssm().get_command_invocation.return_value = {
        'Status': 'Success',
        'StandardOutputContent': json.dumps(
            {
                'release': module.__version__,
                'checks': [{'name': 'kernel_default', 'ok': True, 'seconds': 3}],
            }
        ),
    }
    progress = MagicMock()
    checks = builder.read_bake_checks('i-builder', progress)
    assert checks[0].ok is True
    assert checks[0].seconds == 3
    progress.assert_called_once_with({'checks': checks})


@pytest.mark.parametrize(
    'base_os', ['ubuntu2204', 'amazonlinux2023', 'rhel8', 'rocky9']
)
def test_compute_snapshot_stops_the_builder_and_does_not_reboot(monkeypatch, base_os):
    from ideasdk.aws import image_builds as images

    builder = ComputeNodeAmiBuilder.__new__(ComputeNodeAmiBuilder)
    builder.context = MagicMock()
    builder.base_os = base_os
    builder.ami_name = 'sample-image'
    builder.instance_id = None
    builder.no_reboot = False
    builder.stop = False
    builder.terminate = True
    builder.progress = None
    builder.get_image_by_name = lambda: None
    builder.get_ami_full_name = lambda: 'sample-image'
    builder.get_ami_dir = lambda: '/tmp/ami'
    instance = MagicMock(instance_id='i-builder', private_ip_address='10.0.0.8')
    builder.launch_ec2_instance = lambda: instance
    builder.wait_for_software_packages = lambda instance_id: 'complete'
    builder.read_bake_checks = lambda instance_id, progress, status: []
    builder.wait_for_image = lambda image_id: None
    order = []

    def stop_instances(InstanceIds):
        order.append('stop')

    def create_image(instance_id):
        order.append(('create', builder.no_reboot))
        return 'ami-new'

    builder.create_image = create_image
    builder.context.aws().ec2().stop_instances.side_effect = stop_instances
    states = iter(['running', 'stopped'])

    def describe_instances(InstanceIds):
        return {'Reservations': [{'Instances': [{'State': {'Name': next(states)}}]}]}

    builder.context.aws().ec2().describe_instances.side_effect = describe_instances
    monkeypatch.setattr(module.time, 'sleep', lambda seconds: None)
    monkeypatch.setattr(images.time, 'sleep', lambda seconds: None)
    assert builder.build() == 'ami-new'
    assert order == ['stop', ('create', True)]


@pytest.mark.parametrize(
    'status, expected',
    [
        (
            'failed:userdata-aws-cli',
            'failed:userdata-aws-cli: E: Failed to fetch InRelease 503',
        ),
        # a later failure names its check; a detail tag is not its reason
        ('failed:kernel_default', 'failed:kernel_default'),
    ],
)
def test_a_user_data_failure_fails_the_build_with_its_reason(status, expected):
    builder = ComputeNodeAmiBuilder.__new__(ComputeNodeAmiBuilder)
    builder.context = MagicMock()
    builder.context.aws().ec2().describe_instances.return_value = {
        'Reservations': [
            {
                'Instances': [
                    {
                        'InstanceId': 'i-builder',
                        'Tags': [
                            {'Key': 'idea:AmiBuilderStatus', 'Value': status},
                            {
                                'Key': 'idea:BootstrapDetail',
                                'Value': 'E: Failed to fetch InRelease 503',
                            },
                        ],
                    }
                ]
            }
        ]
    }
    assert builder.wait_for_software_packages('i-builder') == expected
    if expected == status:
        return
    # the in-bake checks the user data never installed are not waited for
    builder.instance_id = 'i-builder'
    builder.get_image_by_name = lambda: None
    builder.get_ami_full_name = lambda: 'idea-compute-node-test'
    builder.keep_for_inspection = MagicMock()
    builder.read_bake_checks = MagicMock(side_effect=AssertionError('not installed'))
    with pytest.raises(exceptions.SocaException) as raised:
        builder.build(progress=lambda update: None)
    assert raised.value.message == f'builder i-builder reported {expected}'
    builder.read_bake_checks.assert_not_called()
    builder.keep_for_inspection.assert_called_once()


def _silent_builder(monkeypatch, console, state='running'):
    builder = ComputeNodeAmiBuilder.__new__(ComputeNodeAmiBuilder)
    builder.context = MagicMock()
    ec2 = builder.context.aws().ec2()
    ec2.describe_instances.return_value = {
        'Reservations': [
            {
                'Instances': [
                    {'InstanceId': 'i-quiet', 'Tags': [], 'State': {'Name': state}}
                ]
            }
        ]
    }
    ec2.get_console_output.return_value = {'Output': console}
    now = [0.0]

    def sleep(seconds):
        now[0] += seconds

    monkeypatch.setattr(module.time, 'time', lambda: now[0])
    monkeypatch.setattr(module.time, 'sleep', sleep)
    return builder, ec2, now


@pytest.mark.parametrize(
    'console, expected',
    [
        # fail_userdata could not tag (no route to EC2) but wrote its line to the console
        (
            'Cloud-init v. 24.4 running modules:final\n'
            'IDEA userdata failed: aws-cli: E: Failed to fetch InRelease 503\n'
            'util.py[WARNING]: Failed running /var/lib/cloud/instance/scripts/part-001 [1]\n',
            'failed:userdata-aws-cli: E: Failed to fetch InRelease 503',
        ),
        # the user data died before fail_userdata: cloud-init still says so
        (
            'cc_scripts_user.py[WARNING]: Failed to run module scripts_user\n',
            'failed:userdata-script: cloud-init reports the user data script failed',
        ),
    ],
)
def test_a_builder_that_could_not_tag_fails_from_its_console(
    monkeypatch, console, expected
):
    builder, ec2, now = _silent_builder(monkeypatch, console)
    assert builder.wait_for_software_packages('i-quiet') == expected
    # read once it has had time to boot, minutes not the hour
    assert 300 <= now[0] < 400
    assert ec2.get_console_output.call_count == 1


def test_a_quiet_console_keeps_waiting_and_is_not_read_every_poll(monkeypatch):
    builder, ec2, now = _silent_builder(
        monkeypatch, 'Cloud-init v. 24.4 running modules:final\n'
    )
    with pytest.raises(exceptions.SocaException) as exc_info:
        builder.wait_for_software_packages('i-quiet')
    assert 'did not report ready within 60 minutes' in exc_info.value.message
    # 5 minutes in, then every 2 minutes: 28 reads, not 360
    assert 25 <= ec2.get_console_output.call_count <= 30


def test_a_builder_that_is_gone_fails_on_the_next_poll(monkeypatch):
    builder, ec2, now = _silent_builder(monkeypatch, '', state='terminated')
    assert (
        builder.wait_for_software_packages('i-quiet')
        == 'failed:userdata-builder-terminated'
    )
    assert now[0] == 0


def test_an_earlier_boots_failure_does_not_fail_this_attempt(monkeypatch):
    console = (
        'Linux version 6.8.0 (first boot)\n'
        'IDEA userdata failed: aws-cli: E: Failed to fetch InRelease 503\n'
        'Linux version 6.8.0 (this boot)\n'
        'Cloud-init v. 24.4 running modules:final\n'
    )
    builder, ec2, now = _silent_builder(monkeypatch, console)
    with pytest.raises(exceptions.SocaException) as exc_info:
        builder.wait_for_software_packages('i-quiet')
    assert 'did not report ready within 60 minutes' in exc_info.value.message


def test_a_console_that_cannot_be_read_keeps_waiting(monkeypatch):
    builder, ec2, now = _silent_builder(monkeypatch, '')
    ec2.get_console_output.side_effect = TimeoutError('read timed out')
    with pytest.raises(exceptions.SocaException) as exc_info:
        builder.wait_for_software_packages('i-quiet')
    assert 'did not report ready within 60 minutes' in exc_info.value.message
    assert ec2.get_console_output.call_count > 1
