from types import SimpleNamespace

from ideavirtualdesktopcontroller.app import instance_availability as ia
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


DAY_MS = 24 * 60 * 60 * 1000
T0 = 1796198400000  # 2026-12-02T00:00Z
HOUR_MS = 60 * 60 * 1000


def test_levels():
    assert [ia.level(s) for s in (None, 1, 3, 4, 6, 7, 10)] == [
        None,
        'unavailable',
        'unavailable',
        'limited',
        'limited',
        'available',
        'available',
    ]


def test_gpu_families_are_scored_in_bands_of_three_and_cpu_families_are_not():
    offered = [
        'g6e.xlarge',
        'g6e.2xlarge',
        'g6e.4xlarge',
        'g6e.8xlarge',
        'g7e.2xlarge',
        'g5.2xlarge',
        'c7i.large',
        'c7i.xlarge',
        'c7i.2xlarge',
        'c7i.4xlarge',
        'z1d.2xlarge',
        'm7i.2xlarge',
    ]
    allow = ['g6e', 'g7e.2xlarge', 'g5', 'c7i.2xlarge', 'z1d.2xlarge', 'm7i']
    deny = ['g5', 'g6e.4xlarge']
    asked = [types for _, types in ia.requests_to_make(offered, allow, deny)]
    # a Spot score says little about On-Demand CPU capacity: c7i, z1d and m7i read launches only
    assert asked == [
        ['g6e.xlarge', 'g6e.2xlarge', 'g6e.4xlarge'],
        ['g6e.2xlarge', 'g6e.4xlarge', 'g6e.8xlarge'],
        ['g7e.2xlarge'],
    ]


def test_a_size_reads_its_own_reading_else_the_family_reading():
    readings = {'g6e.2xlarge': {'level': 'unavailable'}, 'c7i': {'level': 'limited'}}
    assert ia.reading_for(readings, 'g6e.2xlarge')['level'] == 'unavailable'
    assert ia.reading_for(readings, 'c7i.8xlarge')['level'] == 'limited'
    assert ia.reading_for(readings, 'g6e.4xlarge') is None


def test_a_reading_keeps_the_best_zones_level_per_day_for_seven_days():
    item = None
    for day in range(9):
        item = ia.record_check(
            item,
            {'us-east-2a': 1, 'us-east-2b': 2, 'us-east-2c': 9 if day % 2 else 3},
            T0 + day * DAY_MS,
        )
    item = ia.record_check(
        item,
        {'us-east-2a': 1, 'us-east-2b': None, 'us-east-2c': 2},
        T0 + 8 * DAY_MS + 1000,
    )
    assert sorted(item['days']) == [
        '2026-12-04',
        '2026-12-05',
        '2026-12-06',
        '2026-12-07',
        '2026-12-08',
        '2026-12-09',
        '2026-12-10',
    ]
    assert item['days']['2026-12-10'] == {'unavailable': 2}
    assert item['days']['2026-12-09'] == {'available': 1}
    assert item['scores'] == {'us-east-2a': 1, 'us-east-2c': 2}
    summary = ia.summarize(item)
    assert summary['level'] == 'unavailable' and summary['zones'] == {
        'us-east-2a': 'unavailable',
        'us-east-2c': 'unavailable',
    }


def test_a_zone_with_no_score_does_not_count_as_a_reading():
    item = ia.record_check(None, {'us-east-2a': None}, T0)
    assert item['days'] == {} and item['scores'] == {}
    assert ia.summarize(item)['level'] is None


class FakeEc2:
    def __init__(self, scores, fail_on=None):
        self.scores, self.fail_on, self.asked = scores, fail_on, []

    def get_paginator(self, _):
        return SimpleNamespace(
            paginate=lambda **_: [
                {'InstanceTypeOfferings': [{'InstanceType': t} for t in self.scores]}
            ]
        )

    def describe_availability_zones(self, Filters):
        return {
            'AvailabilityZones': [
                {
                    'ZoneId': f'use2-az{n}',
                    'ZoneName': f'us-east-2{c}',
                    'State': 'available',
                }
                for n, c in ((1, 'a'), (2, 'b'), (3, 'c'))
            ]
        }

    def describe_subnets(self, SubnetIds):
        return {
            'Subnets': [
                {'AvailabilityZoneId': 'use2-az1', 'AvailabilityZone': 'us-east-2a'},
                {'AvailabilityZoneId': 'use2-az3', 'AvailabilityZone': 'us-east-2c'},
            ]
        }

    def get_spot_placement_scores(
        self, InstanceTypes, TargetCapacity, SingleAvailabilityZone, RegionNames
    ):
        t = InstanceTypes[0]
        assert (
            TargetCapacity == 1
            and SingleAvailabilityZone
            and RegionNames == ['us-east-2']
        )
        self.asked.append(t)
        if t == self.fail_on:
            raise RuntimeError('RequestLimitExceeded')
        return {
            'SpotPlacementScores': [
                {'AvailabilityZoneId': z, 'Score': s} for z, s in self.scores[t].items()
            ]
        }


class FakeTable:
    def __init__(self):
        self.items = {}

    def get_item(self, Key):
        item = self.items.get(Key['instance_type'])
        return {'Item': item} if item else {}

    def put_item(self, Item):
        self.items[Item['instance_type']] = Item

    def scan(self, **_):
        return {'Items': list(self.items.values())}


def service(ec2, table):
    config = {
        'virtual-desktop-controller.dcv_session.instance_types.allow': [
            'g6e',
            'g7e',
            'c7i',
        ],
        'virtual-desktop-controller.dcv_session.instance_types.deny': [],
        'vdc.dcv_session.network.private_subnets': ['subnet-a', 'subnet-c'],
    }
    cfg = SimpleNamespace(
        get_list=lambda k, default=None, required=False: config.get(k, default),
        get_bool=lambda k, default=None: default,
        get_int=lambda k, default=None: default,
    )
    log = SimpleNamespace(info=lambda *_: None, warning=lambda *_: None)
    context = SimpleNamespace(
        config=lambda: cfg,
        logger=lambda _: log,
        aws=lambda: SimpleNamespace(aws_region=lambda: 'us-east-2'),
    )
    return ia.InstanceAvailability(context, ec2_client=ec2, table=table)


def test_a_pass_stores_every_zone_and_the_portal_reads_the_best_desktop_zone():
    ec2 = FakeEc2(
        {
            'g6e.2xlarge': {'use2-az1': 1, 'use2-az2': 8, 'use2-az3': 1},
            'g7e.2xlarge': {'use2-az1': 1, 'use2-az3': 9},
            'c7i.2xlarge': {'use2-az1': 9},
        }
    )
    table = FakeTable()
    assert service(ec2, table).poll(now_ms=T0) == 2
    assert ec2.asked == ['g6e.2xlarge', 'g7e.2xlarge']
    readings = service(ec2, table).all()
    # az2 has no desktop subnet, so its 8 does not make g6e look available to users
    assert readings['g6e.2xlarge']['level'] == 'unavailable'
    assert readings['g6e.2xlarge']['zones']['us-east-2b'] == 'available'
    assert readings['g7e.2xlarge']['level'] == 'available'
    assert readings['g7e.2xlarge']['zones'] == {
        'us-east-2a': 'unavailable',
        'us-east-2c': 'available',
    }
    assert 'c7i.2xlarge' not in readings


def test_a_real_launch_outranks_the_spot_score_in_its_zone_for_six_hours():
    table = FakeTable()
    table.items['c7i.2xlarge'] = {'instance_type': 'c7i.2xlarge'}
    svc = service(FakeEc2({}), table)
    svc.record_launch('c7i.2xlarge', 'us-east-2a', True)
    assert svc.all()['c7i.2xlarge']['level'] == 'available'
    item = ia.record_check(None, {'us-east-2a': 9, 'us-east-2c': 9}, T0) | {
        'instance_type': 'g6e.2xlarge'
    }
    item = ia.record_launch_result(item, 'us-east-2a', False, T0)
    item = ia.record_launch_result(item, 'us-east-2c', False, T0)
    assert ia.summarize(item, now_ms=T0 + HOUR_MS)['level'] == 'unavailable'
    # after 6 hours the launch no longer counts and the stale Spot score is not shown either
    assert ia.summarize(item, now_ms=T0 + 7 * HOUR_MS)['level'] is None


def test_a_refused_call_ends_the_pass_and_keeps_what_was_stored():
    ec2 = FakeEc2(
        {'g6e.2xlarge': {'use2-az1': 1}, 'g7e.2xlarge': {'use2-az1': 9}},
        fail_on='g7e.2xlarge',
    )
    table = FakeTable()
    table.items['g7e.2xlarge'] = ia.record_check(
        None, {'us-east-2a': 9}, T0 - DAY_MS
    ) | {'instance_type': 'g7e.2xlarge'}
    assert service(ec2, table).poll(now_ms=T0) == 1
    assert table.items['g7e.2xlarge']['checked_on'] == T0 - DAY_MS


def test_a_desktops_zone_comes_only_from_the_clusters_desktop_subnets():
    ec2 = FakeEc2({})
    ec2.describe_subnets = lambda SubnetIds: {
        'Subnets': [
            {
                'SubnetId': s,
                'AvailabilityZoneId': {'subnet-a': 'use2-az1', 'subnet-c': 'use2-az3'}[
                    s
                ],
                'AvailabilityZone': {
                    'subnet-a': 'us-east-2a',
                    'subnet-c': 'us-east-2c',
                }[s],
            }
            for s in SubnetIds
        ]
    }
    svc = service(ec2, FakeTable())
    assert svc.zone_of_subnet('subnet-a') == 'us-east-2a'
    assert (
        svc.zone_of_subnet('subnet-elsewhere') is None
        and svc.zone_of_subnet(None) is None
    )
    # an existing desktop's server record keeps no subnet: its instance says where it is
    instances = {'i-desk': 'subnet-c', 'i-other': 'subnet-elsewhere'}
    ec2.describe_instances = lambda InstanceIds: {
        'Reservations': [
            {'Instances': [{'SubnetId': instances[i]} for i in InstanceIds]}
        ]
    }
    assert svc.zone_of(None, 'i-desk') == 'us-east-2c'
    assert svc.zone_of('subnet-a', 'i-desk') == 'us-east-2a'
    assert svc.zone_of(None, 'i-other') is None and svc.zone_of(None, None) is None
    table = FakeTable()
    table.items['g7e.2xlarge'] = ia.record_check(
        None, {'us-east-2a': 1, 'us-east-2c': 9}, T0
    ) | {'instance_type': 'g7e.2xlarge'}
    out = service(ec2, table).annotate(
        [{'InstanceType': 'g7e.2xlarge'}], zone='us-east-2a'
    )
    assert out[0]['IdeaAvailability']['desktop_zone'] == 'us-east-2a'
    assert out[0]['IdeaAvailability']['zones']['us-east-2a'] == 'unavailable'


def test_annotate_copies_entries_and_leaves_unchecked_types_alone():
    table = FakeTable()
    table.items['g7e.2xlarge'] = ia.record_check(None, {'us-east-2c': 9}, T0) | {
        'instance_type': 'g7e.2xlarge'
    }
    svc = service(FakeEc2({}), table)
    listing = [{'InstanceType': 'g7e.2xlarge'}, {'InstanceType': 'c7i.2xlarge'}]
    out = svc.annotate(listing)
    assert out[0]['IdeaAvailability']['level'] == 'available'
    assert 'IdeaAvailability' not in out[1] and 'IdeaAvailability' not in listing[0]


def test_a_table_that_cannot_be_read_is_no_readings_and_the_catalog_still_lists():
    class Missing(FakeTable):
        def scan(self, **_):
            raise RuntimeError('ResourceNotFoundException: table not found')

    svc = service(FakeEc2({}), Missing())
    assert svc.cached() == {}
    listing = [{'InstanceType': 'g7e.2xlarge'}]
    assert svc.annotate(listing) == listing
    svc._logger = SimpleNamespace(info=lambda *_: None, debug=lambda *_: None)
    svc.record_outcome('start', 'g7e.2xlarge', 'started', zone='us-east-2a')
    rows = ia.catalog_rows(
        allow=['g7e'],
        deny=[],
        readings={},
        offered=None,
        previous_generation=set(),
        in_use={},
    )
    assert rows[0]['entry'] == 'g7e' and rows[0]['offered'] is None


def test_each_launch_outcome_is_logged_with_the_level_shown_for_its_zone():
    lines = []
    table = FakeTable()
    table.items['g6e.2xlarge'] = ia.record_check(
        None, {'us-east-2a': 1, 'us-east-2c': 9}, T0
    ) | {'instance_type': 'g6e.2xlarge'}
    svc = service(FakeEc2({}), table)
    svc._logger = SimpleNamespace(info=lines.append, debug=lines.append)
    svc.record_outcome(
        'start', 'g6e.2xlarge', 'InsufficientInstanceCapacity', zone='us-east-2a'
    )
    svc.record_outcome('launch', 'c7i.2xlarge', 'started', zone='us-east-2a')
    assert lines == [
        'capacity_outcome action=start instance_type=g6e.2xlarge zone=us-east-2a '
        'outcome=InsufficientInstanceCapacity zone_level=unavailable best_level=available',
        'capacity_outcome action=launch instance_type=c7i.2xlarge zone=us-east-2a '
        'outcome=started zone_level=None best_level=None',
    ]


def test_catalog_rows_cover_allow_and_deny_with_daily_levels_and_desktops_on_each():
    readings = {
        'g6e.2xlarge': ia.summarize(ia.record_check(None, {'us-east-2a': 1}, T0)),
        'g6e.4xlarge': ia.summarize(ia.record_check(None, {'us-east-2a': 2}, T0)),
        'g7e.2xlarge': ia.summarize(ia.record_check(None, {'us-east-2c': 9}, T0)),
        'z1d': ia.summarize(ia.record_check(None, {'us-east-2a': 5}, T0)),
    }
    rows = ia.catalog_rows(
        allow=['g6e', 'g7e', 'c7i', 'z1d.2xlarge'],
        deny=['g5'],
        readings=readings,
        offered={'g6e.2xlarge', 'g7e.2xlarge', 'c7i.2xlarge', 'g5.2xlarge'},
        previous_generation={'g5'},
        in_use={'g6e.2xlarge': 7, 'g6e.4xlarge': 2, 'c7i.4xlarge': 19},
    )
    by = {r['entry']: r for r in rows}
    assert [r['entry'] for r in rows] == ['g6e', 'g7e', 'c7i', 'z1d.2xlarge', 'g5']
    assert by['g6e']['level'] == 'unavailable' and by['g6e']['in_use'] == 9
    assert by['g6e']['days'] == [{'day': '2026-12-02', 'level': 'unavailable'}]
    assert (
        by['g7e']['level'] == 'available'
        and by['c7i']['gpu'] is False
        and by['c7i']['days'] == []
    )
    assert (
        by['z1d.2xlarge']['offered'] is False and by['z1d.2xlarge']['scope'] == 'size'
    )
    # a one-size entry reads its family's reading
    assert by['z1d.2xlarge']['level'] == 'limited'
    assert by['g5']['disabled'] and by['g5']['previous_generation']


def test_a_type_ec2_will_not_score_is_skipped_and_the_pass_goes_on():
    from botocore.exceptions import ClientError

    ec2 = FakeEc2({'g4ad.xlarge': {}, 'g6e.2xlarge': {'use2-az1': 1}})
    plain = ec2.get_spot_placement_scores

    def scores(**kwargs):
        if kwargs['InstanceTypes'] == ['g4ad.xlarge']:
            raise ClientError(
                {'Error': {'Code': 'InvalidParameterValue', 'Message': 'not valid'}},
                'GetSpotPlacementScores',
            )
        return plain(**kwargs)

    ec2.get_spot_placement_scores = scores
    table = FakeTable()
    svc = service(ec2, table)
    svc.context = SimpleNamespace(**{**svc.context.__dict__})
    allow = {
        'virtual-desktop-controller.dcv_session.instance_types.allow': ['g4ad', 'g6e']
    }
    base = svc.context.config()
    svc.context.config = lambda: SimpleNamespace(
        get_list=lambda k, default=None, required=False: allow.get(
            k, base.get_list(k, default)
        ),
        get_bool=base.get_bool,
        get_int=base.get_int,
    )
    assert svc.poll(now_ms=T0) == 1 and 'g6e.2xlarge' in table.items


def test_the_catalog_and_scheduler_availability_models_are_exported_from_the_package():
    # the admin API imports them from the package root; 26.12.1-rc.5 shipped without the export
    from ideadatamodel import (  # noqa: F401
        ListInstanceAvailabilityRequest,
        ListInstanceAvailabilityResult,
        ListInstanceTypeCatalogRequest,
        ListInstanceTypeCatalogResponse,
    )


def test_only_bands_holding_a_pickable_size_are_asked_and_desktop_sizes_go_first():
    sizes = ('xlarge', '2xlarge', '4xlarge', '8xlarge', '12xlarge', '16xlarge')
    offered = [f'g6e.{s}' for s in sizes] + [f'g6.{s}' for s in sizes[:3]]
    # g6e.2xlarge alone is allowed: its band is asked about, the large g6e band is not;
    # the queue-only g6 family comes after the desktop sizes
    asked = [
        t
        for _, t in ia.requests_to_make(
            offered, ['g6e.2xlarge', 'g6'], [], first=['g6e.2xlarge']
        )
    ]
    assert asked == [
        ['g6e.xlarge', 'g6e.2xlarge', 'g6e.4xlarge'],
        ['g6.xlarge', 'g6.2xlarge', 'g6.4xlarge'],
    ]
    asked = [
        t
        for _, t in ia.requests_to_make(
            offered, ['g6e.2xlarge', 'g6'], [], first=['g6']
        )
    ]
    assert asked[0] == ['g6.xlarge', 'g6.2xlarge', 'g6.4xlarge']


def test_a_reading_older_than_two_hours_shows_as_not_checked():
    item = ia.record_check(None, {'us-east-2a': 1}, T0)
    assert ia.summarize(item, now_ms=T0 + HOUR_MS)['level'] == 'unavailable'
    stale = ia.summarize(item, now_ms=T0 + 3 * HOUR_MS)
    assert stale['level'] is None and stale['zones'] == {}
    # the history stays
    assert stale['days'] == {'2026-12-02': {'unavailable': 1}}


def test_shapes_past_the_daily_cap_are_skipped_and_the_rest_still_refresh():
    from botocore.exceptions import ClientError

    ec2 = FakeEc2({'g6e.2xlarge': {'use2-az1': 1}, 'g7e.2xlarge': {'use2-az1': 9}})
    plain = ec2.get_spot_placement_scores

    def scores(**kwargs):
        if kwargs['InstanceTypes'] == ['g6e.2xlarge']:
            raise ClientError(
                {'Error': {'Code': 'MaxConfigLimitExceeded', 'Message': 'cap'}},
                'GetSpotPlacementScores',
            )
        return plain(**kwargs)

    ec2.get_spot_placement_scores = scores
    table = FakeTable()
    assert service(ec2, table).poll(now_ms=T0) == 1 and 'g7e.2xlarge' in table.items


def test_a_size_under_a_denied_family_reads_disabled_with_its_family():
    rows = {
        r['entry']: r
        for r in ia.catalog_rows(
            ['g5.2xlarge', 'g6.2xlarge'],
            ['g5'],
            {},
            {'g5.2xlarge', 'g6.2xlarge'},
            set(),
            {},
        )
    }
    assert rows['g5.2xlarge']['disabled'] and rows['g5.2xlarge']['disabled_by_family']
    assert rows['g5']['disabled'] and not rows['g5']['disabled_by_family']
    assert not rows['g6.2xlarge']['disabled']


def test_available_is_confirmed_only_by_a_recent_real_launch():
    item = ia.record_check(None, {'us-east-2a': 9, 'us-east-2b': 9}, T0)
    assert ia.summarize(item, now_ms=T0)['confirmed'] is False
    item = shared.record_launch_result(item, 'us-east-2b', True, T0)
    known = ia.summarize(item, now_ms=T0 + HOUR_MS)
    assert known['confirmed'] is True and known['confirmed_zones'] == ['us-east-2b']
    assert ia.summarize(item, now_ms=T0 + 7 * HOUR_MS)['confirmed'] is False
