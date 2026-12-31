"""Soft-sunset operating system rules for HPC queue profiles (Rule 6)."""

from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from ideadatamodel import (
    HpcQueueProfile,
    Project,
    SocaJobParams,
    SocaQueueMode,
    SocaScalingMode,
    constants,
    exceptions,
)
from ideascheduler.app.provisioning.job_provisioning_queue.hpc_queue_profiles_dao import (
    HpcQueueProfilesDAO,
)
from ideascheduler.app.provisioning.job_provisioning_queue.hpc_queue_profiles_service import (
    HpcQueueProfilesService,
)
from ideascheduler.app.scheduler_default_settings import SchedulerDefaultSettings


def _profile(
    base_os='rhel8',
    allow_sunset_os=None,
    name='test-q',
    queue_profile_id='qp-1',
):
    return HpcQueueProfile(
        queue_profile_id=queue_profile_id,
        title='Test Queue',
        name=name,
        queues=['q1'],
        queue_mode=SocaQueueMode.FIFO,
        scaling_mode=SocaScalingMode.SINGLE_JOB,
        terminate_when_idle=0,
        keep_forever=False,
        allow_sunset_os=allow_sunset_os,
        projects=[Project(project_id='p1')],
        default_job_params=SocaJobParams(
            base_os=base_os,
            instance_types=['c7i.large'],
            instance_ami='ami-12345678',
        ),
    )


def _service(existing=None):
    svc = HpcQueueProfilesService.__new__(HpcQueueProfilesService)
    svc.context = Mock()
    svc.logger = Mock()
    svc.validate_and_sanitize_queue_profile = Mock()
    svc.queue_profile_dao = Mock()
    svc.queue_profile_dao.get_queue_profile_by_name.return_value = None
    svc.queue_profile_dao.convert_to_db.side_effect = HpcQueueProfilesDAO.convert_to_db
    svc.queue_profile_dao.convert_from_db.side_effect = (
        HpcQueueProfilesDAO.convert_from_db
    )
    svc.queue_profile_dao.create_queue_profile.side_effect = lambda d: {
        **d,
        'queue_profile_id': 'qp-new',
    }
    svc.queue_profile_dao.get_queue_profile_by_id.return_value = {}
    svc.queue_profile_dao.update.side_effect = lambda d, remove_keys=None: d
    svc._refuse_queues_of_other_profiles = Mock()
    svc._create_queues = Mock()
    svc._delete_queues = Mock(return_value={})
    svc.cache_set = Mock()
    svc.get_queue_profile = Mock(return_value=existing)
    svc.initialize_job_provisioner = Mock()
    return svc


def test_dao_allow_sunset_os_round_trip_and_absent_means_false():
    db_absent = HpcQueueProfilesDAO.convert_to_db(_profile(allow_sunset_os=None))
    assert 'allow_sunset_os' not in db_absent
    loaded = HpcQueueProfilesDAO.convert_from_db(db_absent)
    assert loaded.allow_sunset_os is False

    for flag in (True, False):
        db_row = HpcQueueProfilesDAO.convert_to_db(_profile(allow_sunset_os=flag))
        assert db_row['allow_sunset_os'] is flag
        assert HpcQueueProfilesDAO.convert_from_db(db_row).allow_sunset_os is flag


@pytest.mark.parametrize('base_os', ['rhel8', 'rocky8', 'ubuntu2204'])
def test_create_queue_profile_refuses_sunset_os_without_override(base_os):
    svc = _service()
    with pytest.raises(exceptions.SocaException) as exc:
        svc.create_queue_profile(_profile(base_os=base_os, allow_sunset_os=None))
    message = str(exc.value.message)
    assert base_os in message
    assert constants.SUNSET_BASEOS[base_os] in message
    assert 'allow_sunset_os' in message
    svc._create_queues.assert_not_called()

    created = svc.create_queue_profile(_profile(base_os=base_os, allow_sunset_os=True))
    assert created.allow_sunset_os is True


def test_update_queue_profile_refuses_switching_to_sunset_os_without_override():
    existing = _profile(base_os='rhel9', allow_sunset_os=False)
    svc = _service(existing=existing)

    with pytest.raises(exceptions.SocaException) as exc:
        svc.update_queue_profile(_profile(base_os='rhel8', allow_sunset_os=None))
    assert 'rhel8' in str(exc.value.message)
    assert 'rhel10' in str(exc.value.message)

    updated = svc.update_queue_profile(_profile(base_os='rhel8', allow_sunset_os=True))
    assert updated.allow_sunset_os is True


def test_update_queue_profile_already_on_sunset_os_stays_editable_without_flag():
    existing = _profile(base_os='rhel8', allow_sunset_os=False)
    svc = _service(existing=existing)

    edited = _profile(base_os='rhel8', allow_sunset_os=None)
    edited.description = 'Updated description'
    updated = svc.update_queue_profile(edited)
    assert updated.description == 'Updated description'
    svc.queue_profile_dao.update.assert_called_once()


def test_builtin_queue_profiles_start_up_on_sunset_compute_node_os():
    ctx = Mock()
    ctx.config.return_value.get_string.side_effect = lambda key, required=False: {
        'scheduler.compute_node_os': 'rhel8',
        'scheduler.compute_node_ami': 'ami-12345678',
    }[key]
    ctx.projects_client.get_default_project.return_value = SimpleNamespace(
        project=Project(project_id='default')
    )
    created = []
    ctx.queue_profiles.create_queue_profile.side_effect = lambda queue_profile: (
        created.append(queue_profile)
        or SimpleNamespace(queue_profile_id=f'qp-{queue_profile.name}')
    )
    ctx.queue_profiles.list_queue_profiles.return_value = SimpleNamespace(listing=[])
    ctx.logger.return_value = Mock()

    defaults = SchedulerDefaultSettings(ctx)
    defaults.is_existing_queue_profile = Mock(return_value=False)
    defaults.queues_are_free = Mock(return_value=True)
    defaults.create_queue_profiles()

    assert [p.name for p in created] == ['compute', 'job-shared', 'test']
    assert all(p.allow_sunset_os is True for p in created)
