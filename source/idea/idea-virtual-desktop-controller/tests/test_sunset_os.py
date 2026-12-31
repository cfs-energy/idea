"""Soft-sunset operating system rules for virtual desktops and software stacks."""

from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from ideadatamodel import (
    Project,
    SocaMemory,
    SocaMemoryUnit,
    VirtualDesktopArchitecture,
    VirtualDesktopBaseOS,
    VirtualDesktopGPU,
    VirtualDesktopSession,
    VirtualDesktopSoftwareStack,
    VirtualDesktopTenancy,
    constants,
)
from ideavirtualdesktopcontroller.app.api.virtual_desktop_admin_api import (
    STATUS_ONLY_STACK_FIELDS,
    VirtualDesktopAdminAPI,
)
from ideavirtualdesktopcontroller.app.api.virtual_desktop_api import VirtualDesktopAPI
from ideavirtualdesktopcontroller.app.api.virtual_desktop_user_api import (
    VirtualDesktopUserAPI,
)
from ideavirtualdesktopcontroller.app.software_stacks.stack_expiry import (
    SUNSET_ALLOWED,
    SUNSET_BLOCKED,
    StackExpiry,
    sunset_state,
)
from ideavirtualdesktopcontroller.app.software_stacks.virtual_desktop_software_stack_db import (
    VirtualDesktopSoftwareStackDB,
)


def _config(values=None):
    values = dict(values or {})
    cfg = Mock()
    cfg.get_int.side_effect = lambda k, default=None: values.get(k, default)
    cfg.get_string.side_effect = lambda k, default=None, required=False: values.get(
        k, default
    )
    cfg.get_list.side_effect = lambda k, default=None: values.get(k, default)
    return cfg


def _context(values=None):
    ctx = Mock()
    ctx.config.return_value = _config(values)
    ctx.logger.return_value = Mock()
    return ctx


def _stack(
    base_os='rhel8',
    stack_id='ss-test',
    allow_sunset_os=None,
    enabled=True,
):
    return VirtualDesktopSoftwareStack(
        stack_id=stack_id,
        name=f'Stack {base_os}',
        description='Test stack',
        base_os=base_os,
        ami_id='ami-12345678',
        enabled=enabled,
        allow_sunset_os=allow_sunset_os,
        min_storage=SocaMemory(value=20, unit=SocaMemoryUnit.GB),
        min_ram=SocaMemory(value=4, unit=SocaMemoryUnit.GB),
        architecture=VirtualDesktopArchitecture.X86_64,
        gpu=VirtualDesktopGPU.NO_GPU,
        launch_tenancy=VirtualDesktopTenancy.DEFAULT,
        projects=[Project(project_id='p1')],
    )


def test_sunset_baseos_constant_is_soft_sunset_only():
    assert constants.SUNSET_BASEOS == {
        'rhel8': 'rhel10',
        'rocky8': 'rocky10',
        'ubuntu2204': 'ubuntu2404',
        'windows2019': 'windows2025',
        'windows2022': 'windows2025',
    }
    for os_id in constants.SUNSET_BASEOS:
        assert os_id not in constants.EOL_BASEOS
        assert os_id in constants.SUPPORTED_OS
        assert VirtualDesktopBaseOS(os_id).value == os_id


@pytest.mark.parametrize(
    'base_os,replacement',
    list(constants.SUNSET_BASEOS.items()),
)
def test_refusal_blocks_every_sunset_os_and_names_replacement(base_os, replacement):
    reason = StackExpiry(_context()).refusal(_stack(base_os=base_os))
    assert reason is not None
    assert base_os in reason
    assert replacement in reason
    assert 'administrator' in reason.lower()

    assert (
        StackExpiry(_context()).refusal(_stack(base_os=base_os, allow_sunset_os=True))
        is None
    )


def test_sunset_refusal_is_never_swallowed_when_settings_fail():
    broken = Mock()
    broken.config.side_effect = RuntimeError('settings table unavailable')
    broken.logger.return_value = Mock()

    reason = StackExpiry(broken).refusal(_stack(base_os='rhel8'))
    assert reason is not None
    assert 'rhel8' in reason and 'rhel10' in reason
    assert StackExpiry(broken).refusal(_stack(base_os='rhel10')) is None


def test_launch_checks_stored_stack_ignoring_request_override():
    api = VirtualDesktopAPI.__new__(VirtualDesktopAPI)
    api.context = _context()
    api._logger = Mock()
    api.software_stack_db = Mock()
    api.software_stack_db.get.return_value = _stack(
        base_os='rhel8', stack_id='ss-rhel8', allow_sunset_os=False
    )
    api.controller_utils = Mock()
    api.controller_utils.is_gpu_instance.return_value = False
    api.controller_utils.get_instance_ram.return_value = SocaMemory(
        value=16, unit=SocaMemoryUnit.GB
    )
    api.controller_utils.get_architecture.return_value = (
        VirtualDesktopArchitecture.X86_64
    )
    api.controller_utils.describe_image_id.return_value = {
        'ImageId': 'ami-12345678',
        'BlockDeviceMappings': [{'DeviceName': '/dev/sda1', 'Ebs': {'VolumeSize': 20}}],
        'RootDeviceName': '/dev/sda1',
    }
    api.session_db = Mock()
    api.session_db.list_all_from_db.return_value = SimpleNamespace(listing=[])
    api.get_instance_type_info = Mock(return_value={})
    api.validate_session_name = Mock(return_value='')
    api.validate_base_os = Mock(return_value='')
    api.validate_min_ram = Mock(return_value=True)
    api.validate_min_storage = Mock(return_value=True)
    project = Project(project_id='p1', name='proj', title='Proj', enabled=True)
    api.context.projects_client.get_project.return_value = SimpleNamespace(
        project=project
    )
    api.context.projects_client.get_user_projects.return_value = [project]
    api.context.config.return_value.get_bool.return_value = False

    # Caller tries to spoof allow_sunset_os=True in the launch request
    request_session = VirtualDesktopSession(
        name='my-desktop',
        owner='alice',
        project=Project(project_id='p1'),
        software_stack=VirtualDesktopSoftwareStack(
            stack_id='ss-rhel8',
            base_os='rhel8',
            allow_sunset_os=True,
        ),
        hibernation_enabled=False,
    )
    request_session.server = SimpleNamespace(
        instance_type='m7i.large',
        root_volume_size=SocaMemory(value=50, unit=SocaMemoryUnit.GB),
    )

    session, ok = api.validate_create_session_request(request_session)
    assert ok is False
    assert session.failure_reason is not None
    assert 'rhel8' in session.failure_reason and 'rhel10' in session.failure_reason


def test_existing_desktop_validation_is_unaffected():
    api = VirtualDesktopAPI.__new__(VirtualDesktopAPI)
    api.context = _context()
    api._logger = Mock()
    existing = VirtualDesktopSession(
        idea_session_id='sess-1',
        name='existing-rhel8',
        owner='alice',
        base_os='rhel8',
        software_stack=_stack(base_os='rhel8', allow_sunset_os=False),
    )
    session, ok = api.validate_resume_session_request(existing)
    assert ok is True
    assert session.failure_reason is None


def test_create_software_stack_requires_override_for_sunset_os():
    blocked = _stack(base_os='ubuntu2204', allow_sunset_os=False)
    _, ok = VirtualDesktopAPI.validate_create_software_stack_request(blocked)
    assert ok is False
    assert 'ubuntu2204' in blocked.failure_reason
    assert 'ubuntu2404' in blocked.failure_reason
    assert 'allow_sunset_os' in blocked.failure_reason

    allowed = _stack(base_os='ubuntu2204', allow_sunset_os=True)
    _, ok = VirtualDesktopAPI.validate_create_software_stack_request(allowed)
    assert ok is True

    current = _stack(base_os='ubuntu2404', allow_sunset_os=None)
    _, ok = VirtualDesktopAPI.validate_create_software_stack_request(current)
    assert ok is True


def test_create_software_stack_from_session_checks_loaded_session_os():
    api = VirtualDesktopAPI.__new__(VirtualDesktopAPI)
    api.context = _context()
    api._logger = Mock()
    api.session_db = Mock()
    api.controller_utils = Mock()
    api.session_db.get_from_db.return_value = VirtualDesktopSession(
        idea_session_id='sess-win',
        name='win2019-box',
        owner='alice',
        base_os='windows2019',
        software_stack=_stack(base_os='windows2019'),
    )

    refused = api._create_software_stack_from_session(
        VirtualDesktopSession(idea_session_id='sess-win', owner='alice'),
        VirtualDesktopSoftwareStack(
            name='From Win2019',
            description='Snapshot',
            min_storage=SocaMemory(value=50, unit=SocaMemoryUnit.GB),
            projects=[Project(project_id='p1')],
        ),
    )
    assert refused.failure_reason is not None
    assert 'windows2019' in refused.failure_reason
    assert 'windows2025' in refused.failure_reason
    api.controller_utils.create_image_for_instance_id.assert_not_called()


def test_db_and_index_conversions_and_never_storing_sunset_state():
    # Absent means false on read
    raw_db = VirtualDesktopSoftwareStackDB.convert_software_stack_object_to_db_dict(
        _stack(base_os='rocky8', allow_sunset_os=None)
    )
    assert 'allow_sunset_os' not in raw_db
    loaded = VirtualDesktopSoftwareStackDB.convert_db_dict_to_software_stack_object(
        raw_db
    )
    assert loaded.allow_sunset_os is False

    # True and False round-trip through DB and index
    for flag in (True, False):
        item = _stack(base_os='rocky8', allow_sunset_os=flag)
        item.sunset_state = sunset_state(item)
        db_dict = (
            VirtualDesktopSoftwareStackDB.convert_software_stack_object_to_db_dict(item)
        )
        assert db_dict['allow_sunset_os'] is flag
        assert 'sunset_state' not in db_dict
        reloaded = (
            VirtualDesktopSoftwareStackDB.convert_db_dict_to_software_stack_object(
                db_dict
            )
        )
        assert reloaded.allow_sunset_os is flag

    db = VirtualDesktopSoftwareStackDB.__new__(VirtualDesktopSoftwareStackDB)
    db.context = Mock()
    db.context.projects_client.get_project.return_value = SimpleNamespace(
        project=Project(project_id='p1', name='proj', title='Proj')
    )
    index_dict = db.convert_software_stack_object_to_index_dict(
        _stack(base_os='rocky8', allow_sunset_os=None)
    )
    assert index_dict['allow_sunset_os'] is False
    assert 'sunset_state' not in index_dict


def test_status_only_update_changes_allow_sunset_os_alone(monkeypatch):
    assert 'allow_sunset_os' in STATUS_ONLY_STACK_FIELDS

    table = Mock()
    stored = VirtualDesktopSoftwareStackDB.convert_software_stack_object_to_db_dict(
        _stack(base_os='rhel8', stack_id='ss-1', allow_sunset_os=True, enabled=True)
    )
    table.update_item.return_value = {'Attributes': stored}
    monkeypatch.setattr(VirtualDesktopSoftwareStackDB, '_table', table)
    db = VirtualDesktopSoftwareStackDB.__new__(VirtualDesktopSoftwareStackDB)
    db.trigger_update_event = Mock()

    api = VirtualDesktopAdminAPI.__new__(VirtualDesktopAdminAPI)
    api.context = _context()
    api._logger = Mock()
    api.software_stack_db = db

    ctx = Mock()
    ctx.get_request_payload_as.return_value = SimpleNamespace(
        software_stack=VirtualDesktopSoftwareStack(
            stack_id='ss-1', base_os='rhel8', allow_sunset_os=True
        )
    )
    api.update_software_stack(ctx)

    req = table.update_item.call_args.kwargs
    assert '#sunset = :sunset' in req['UpdateExpression']
    assert '#enabled' not in req['ExpressionAttributeNames']
    assert req['ExpressionAttributeValues'][':sunset'] is True
    ctx.success.assert_called_once()
    returned = ctx.success.call_args.args[0].software_stack
    assert returned.allow_sunset_os is True
    assert returned.sunset_state == SUNSET_ALLOWED


def test_only_admin_api_exposes_software_stack_mutations():
    user_api = VirtualDesktopUserAPI.__new__(VirtualDesktopUserAPI)
    assert not hasattr(user_api, 'create_software_stack')
    assert not hasattr(user_api, 'update_software_stack')
    assert not hasattr(user_api, 'create_software_stack_from_session')


def test_picker_hides_sunset_stacks_even_when_expiry_not_enforced_or_unreadable():
    blocked = _stack(base_os='rhel8', stack_id='ss-blocked', allow_sunset_os=False)
    allowed = _stack(base_os='rhel8', stack_id='ss-allowed', allow_sunset_os=True)
    current = _stack(base_os='rhel10', stack_id='ss-current')

    # Expiry enforce_from is NOT set
    offered = StackExpiry(_context()).offered_for_new_desktops(
        [blocked, allowed, current]
    )
    assert [s.stack_id for s in offered] == ['ss-allowed', 'ss-current']

    # Settings unreadable: sunset filtering still runs
    broken = Mock()
    broken.config.side_effect = RuntimeError('no config')
    broken.logger.return_value = Mock()
    offered_broken = StackExpiry(broken).offered_for_new_desktops(
        [blocked, allowed, current]
    )
    assert [s.stack_id for s in offered_broken] == ['ss-allowed', 'ss-current']

    # Admin listing annotation keeps all stacks and marks sunset_state
    annotated = StackExpiry(_context()).annotate([blocked, allowed, current])
    assert [(s.stack_id, s.sunset_state) for s in annotated] == [
        ('ss-blocked', SUNSET_BLOCKED),
        ('ss-allowed', SUNSET_ALLOWED),
        ('ss-current', None),
    ]


def test_seeding_skips_sunset_base_os():
    db = VirtualDesktopSoftwareStackDB.__new__(VirtualDesktopSoftwareStackDB)
    db._logger = Mock()
    db.context = _context({'cluster.aws.region': 'us-east-1'})
    db.context.projects_client.get_default_project.return_value = SimpleNamespace(
        project=Project(project_id='default')
    )
    db.list_all_from_db = Mock(return_value=SimpleNamespace(listing=[]))
    db._base_stack_projects = Mock(return_value={})
    db.raise_base_stack_min_storage = Mock()

    os_entry = {
        'x86-64': {
            'default-name': 'Base',
            'default-description': 'Base desc',
            'default-min-storage-value': 20,
            'default-min-storage-unit': 'gb',
            'default-min-ram-value': 4,
            'default-min-ram-unit': 'gb',
            'us-east-1': [
                {
                    'ami-id': 'ami-11111111',
                    'ss-id-suffix': 'base',
                    'gpu-manufacturer': 'NO_GPU',
                }
            ],
        }
    }
    db.get_base_software_stack_config = Mock(
        return_value={
            'rhel8': os_entry,
            'rocky8': os_entry,
            'ubuntu2204': os_entry,
            'windows2019': os_entry,
            'windows2022': os_entry,
            'rhel10': os_entry,
            'rocky10': os_entry,
        }
    )
    created_os = []
    db.get = Mock(return_value=None)
    db.create = Mock(side_effect=lambda s: created_os.append(s.base_os.value) or s)

    db._create_base_software_stacks()

    assert set(created_os) == {'rhel10', 'rocky10'}
    assert not (set(created_os) & set(constants.SUNSET_BASEOS))
