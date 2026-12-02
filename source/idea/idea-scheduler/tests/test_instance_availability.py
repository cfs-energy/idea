from types import SimpleNamespace

from ideadatamodel import HpcQueueProfile, SocaJobParams, SocaQueueManagementParams
from ideascheduler.app import instance_availability as ia
import pytest
from ideasdk.aws import instance_availability as shared


@pytest.fixture(autouse=True)
def _clock(monkeypatch):
    # readings in these tests are stamped 2026-12-02T00:00Z; read them an hour later
    monkeypatch.setattr(
        shared.Utils,
        'current_time_ms',
        staticmethod(lambda: 1796198400000 + 60 * 60 * 1000),
    )


T0 = 1796198400000  # 2026-12-02T00:00Z
HOUR = 60 * 60 * 1000


def profile(name, enabled=True, defaults=(), allowed=()):
    return HpcQueueProfile(
        name=name,
        enabled=enabled,
        default_job_params=SocaJobParams(instance_types=list(defaults)),
        queue_management_params=SocaQueueManagementParams(
            allowed_instance_types=list(allowed)
        ),
    )


def test_queues_serve_their_default_and_allowed_types_and_hpc_families_are_set_apart():
    served, hpc = ia.queue_types(
        [
            profile('normal', defaults=['c7i.2xlarge'], allowed=['c7i', 'm7i.4xlarge']),
            profile('hpc', defaults=['hpc7a.96xlarge'], allowed=['hpc7a', 'hpc6a']),
            profile('gpu', defaults=['g6e.12xlarge']),
            profile('off', enabled=False, defaults=['r8g.2xlarge']),
            profile('iv-internal', defaults=['t3.large']),
        ]
    )
    assert served == [
        'c7i',
        'c7i.2xlarge',
        'g6e.12xlarge',
        'hpc6a',
        'hpc7a',
        'hpc7a.96xlarge',
        'm7i.4xlarge',
    ]
    assert hpc == ['hpc6a', 'hpc7a']
    # the HPC families are left out of the Spot requests: EC2 has no score for them
    offered = [
        'c7i.large',
        'c7i.xlarge',
        'c7i.2xlarge',
        'hpc7a.12xlarge',
        'hpc7a.24xlarge',
        'hpc7a.48xlarge',
        'hpc7a.96xlarge',
        'g6e.12xlarge',
    ]
    asked = [types for _, types in ia.requests_to_make(offered, served, hpc)]
    assert asked == [['g6e.12xlarge'], ['c7i.large', 'c7i.xlarge', 'c7i.2xlarge']]


def test_an_insufficient_capacity_message_names_the_type_and_zone():
    message = (
        'Launching a new EC2 instance. Status Reason: We currently do not have sufficient '
        'hpc7a.96xlarge capacity in the Availability Zone you requested (us-east-2b). Our system '
        'will be working on provisioning additional capacity.'
    )
    assert ia.capacity_failure(message) == ('hpc7a.96xlarge', 'us-east-2b')
    assert (
        ia.capacity_failure(
            'You have requested more vCPU capacity than your current vCPU limit'
        )
        is None
    )


class FakeTable:
    def __init__(self):
        self.items = {}

    def get_item(self, Key):
        item = self.items.get(Key['instance_type'])
        return {'Item': item} if item else {}

    def put_item(self, Item):
        self.items[Item['instance_type']] = Item


def test_hpc_launches_are_the_reading_for_their_family_and_age_out():
    log = SimpleNamespace(
        info=lambda *_: None, debug=lambda *_: None, warning=lambda *_: None
    )
    context = SimpleNamespace(logger=lambda _: log)
    table = FakeTable()
    svc = ia.SchedulerInstanceAvailability(context, ec2_client=object(), table=table)
    svc.record_launch('hpc7a.96xlarge', 'us-east-2b', False)
    svc.record_launch(
        'c7i.2xlarge', 'us-east-2b', False
    )  # scored by Spot, not recorded here
    assert list(table.items) == ['hpc7a']
    item = table.items['hpc7a']
    at = item['outcomes']['us-east-2b']['at']
    assert ia.summarize(item, now_ms=at)['level'] == 'unavailable'
    item = ia.record_launch_result(item, 'us-east-2b', True, at + HOUR)
    assert ia.summarize(item, now_ms=at + HOUR)['level'] == 'available'
    # nothing in 6 hours: no reading rather than a stale one
    assert ia.summarize(item, now_ms=at + 8 * HOUR)['level'] is None
    assert (
        ia.reading_for(
            {'hpc7a': ia.summarize(item, now_ms=at + HOUR)}, 'hpc7a.96xlarge'
        )['level']
        == 'available'
    )


def test_the_scheduler_scores_the_desktop_list_with_the_queues_once_for_the_cluster():
    config = {
        'virtual-desktop-controller.dcv_session.instance_types.allow': [
            'g7e',
            'm7i',
            'g4ad',
            'hpc6a',
        ],
        'virtual-desktop-controller.dcv_session.instance_types.deny': ['g4ad'],
    }
    log = SimpleNamespace(
        info=lambda *_: None, debug=lambda *_: None, warning=lambda *_: None
    )
    context = SimpleNamespace(
        logger=lambda _: log,
        config=lambda: SimpleNamespace(
            get_list=lambda k, default=None: config.get(k, default)
        ),
        queue_profiles=SimpleNamespace(
            list_queue_profiles=lambda: [
                profile('hpc', defaults=['hpc7a.96xlarge'], allowed=['hpc7a'])
            ]
        ),
    )
    served, hpc = ia.SchedulerInstanceAvailability(
        context, ec2_client=object(), table=FakeTable()
    ).allow_deny()
    assert served == ['g7e', 'hpc7a', 'hpc7a.96xlarge', 'm7i']
    assert hpc == ['hpc7a']
