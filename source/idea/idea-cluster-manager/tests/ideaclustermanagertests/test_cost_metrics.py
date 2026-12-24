"""
Test Cases for the cost metrics collector
Cost Explorer is a recording stub; every request is billed, so what is asked is asserted
alongside what comes out. Nothing reaches AWS.
"""

from ideaclustermanager.app.metrics.cost_metrics_service import (
    CostExplorerReader,
    CostMetricsService,
    CostRow,
    FAMILY,
    FAMILY_BY_SERVICE,
    FAMILY_STORAGE,
    aggregate,
    strip_tag_key,
    tag_value,
)
from ideaclustermanagertests.metrics_fakes import FakeContext, FakeCostsStore

import arrow

MODULE_TAG = 'idea:ModuleId'


def metric(amortized, unblended):
    return {
        'AmortizedCost': {'Amount': str(amortized)},
        'UnblendedCost': {'Amount': str(unblended)},
    }


def result(day, groups):
    return {'TimePeriod': {'Start': day, 'End': day}, 'Groups': groups}


class StubCostExplorer:
    """answers by the module in the filter, the grouping, and the page."""

    def __init__(self, modules, responses):
        self.modules = modules
        self.responses = responses
        self.requests = []

    def get_tags(self, **kwargs):
        self.requests.append(('GetTags', kwargs))
        token = kwargs.get('NextPageToken')
        if token is None:
            return {'Tags': self.modules[:1], 'NextPageToken': 'page2'}
        return {'Tags': self.modules[1:]}

    def get_cost_and_usage(self, **kwargs):
        self.requests.append(('GetCostAndUsage', kwargs))
        selector = self._selector(kwargs)
        pages = self.responses.get(selector, [{'ResultsByTime': []}])
        index = int(kwargs.get('NextPageToken', 0))
        page = dict(pages[index])
        if index + 1 < len(pages):
            page['NextPageToken'] = str(index + 1)
        return page

    @staticmethod
    def _selector(kwargs):
        expression = kwargs.get('Filter')
        groups = tuple(g['Key'] for g in kwargs['GroupBy'])
        if expression is None:
            return ('all', groups)
        tags = expression.get('Tags')
        if tags is not None:
            if 'MatchOptions' in tags:
                return ('untagged', groups)
            return (tags['Values'][0], groups)
        return ('storage', groups)


def responses():
    project_owner = ('idea:Project', 'idea:JobOwner')
    return {
        ('scheduler', project_owner): [
            {
                'ResultsByTime': [
                    result(
                        '2026-09-13',
                        [
                            {
                                'Keys': ['idea:Project$r-and-d', 'idea:JobOwner$alice'],
                                'Metrics': metric(10, 12),
                            },
                            {
                                'Keys': ['idea:Project$', 'idea:JobOwner$'],
                                'Metrics': metric(0, 0),
                            },
                        ],
                    )
                ]
            },
            {
                'ResultsByTime': [
                    result(
                        '2026-09-14',
                        [
                            {
                                'Keys': ['idea:Project$r-and-d', 'idea:JobOwner$alice'],
                                'Metrics': metric(5, 6),
                            },
                        ],
                    )
                ]
            },
        ],
        ('vdc', project_owner): [
            {
                'ResultsByTime': [
                    result(
                        '2026-09-13',
                        [
                            {
                                'Keys': [
                                    'idea:Project$Design Team',
                                    'idea:JobOwner$Bob',
                                ],
                                'Metrics': metric(3, 3),
                            },
                        ],
                    )
                ]
            },
        ],
        ('untagged', project_owner): [
            {
                'ResultsByTime': [
                    result(
                        '2026-09-13',
                        [
                            {
                                'Keys': ['idea:Project$', 'idea:JobOwner$'],
                                'Metrics': metric(-54, 20),
                            },
                        ],
                    )
                ]
            },
        ],
        ('all', (MODULE_TAG, 'SERVICE')): [
            {
                'ResultsByTime': [
                    result(
                        '2026-09-13',
                        [
                            {
                                'Keys': [
                                    'idea:ModuleId$scheduler',
                                    'Amazon Elastic Compute Cloud - Compute',
                                ],
                                'Metrics': metric(10, 12),
                            },
                        ],
                    )
                ]
            },
        ],
        ('storage', ('SERVICE', 'USAGE_TYPE')): [
            {
                'ResultsByTime': [
                    result(
                        '2026-09-13',
                        [
                            {
                                'Keys': ['Amazon FSx', 'USE2-ONTAP-SSD-GB-Mo'],
                                'Metrics': metric(7, 7),
                            },
                        ],
                    )
                ]
            },
        ],
    }


def values(**overrides):
    base = {
        'metrics.provider': 'dogstatsd',
        'cluster-manager.metrics.cost.enabled': True,
        'cluster-manager.metrics.cost.lookback_days': 2,
    }
    base.update(overrides)
    return base


def test_tag_values_and_group_keys():
    assert tag_value(' Design Team ') == 'design_team'
    assert tag_value('') == 'unknown'
    assert tag_value(None) == 'unknown'
    assert strip_tag_key('idea:Project$r-and-d') == 'r-and-d'
    assert strip_tag_key('idea:Project$') == ''
    assert strip_tag_key('Amazon FSx') == 'Amazon FSx'


def test_aggregate_sums_one_point_per_family_day_and_dimensions():
    rows = [
        CostRow(FAMILY, '2026-09-13', {'module': 'a', 'project': 'p'}, 1.0, 2.0),
        CostRow(FAMILY, '2026-09-13', {'project': 'p', 'module': 'a'}, 3.0, 4.0),
        CostRow(FAMILY, '2026-09-14', {'module': 'a', 'project': 'p'}, 1.0, 1.0),
    ]
    totals = aggregate(rows)
    assert [(r.day, r.amortized, r.unblended) for r in totals] == [
        ('2026-09-13', 4.0, 6.0),
        ('2026-09-14', 1.0, 1.0),
    ]


def test_reader_asks_once_per_module_plus_the_partition_cuts_and_reads_every_page():
    stub = StubCostExplorer(['scheduler', 'vdc'], responses())
    reader = CostExplorerReader(stub, MODULE_TAG, 'idea:Project', 'idea:JobOwner')
    start, end = arrow.get('2026-09-13'), arrow.get('2026-09-15')
    rows = aggregate(reader.fetch_all(start, end, by_account=False))

    calls = [name for name, _ in stub.requests]
    assert calls.count('GetTags') == 2, 'both tag pages'
    # scheduler (2 pages) + vdc + untagged + by service + storage
    assert calls.count('GetCostAndUsage') == 6
    periods = {
        kwargs['TimePeriod']['Start'] + '..' + kwargs['TimePeriod']['End']
        for _, kwargs in stub.requests
    }
    assert periods == {'2026-09-13..2026-09-15'}
    for name, kwargs in stub.requests:
        if name == 'GetCostAndUsage':
            assert kwargs['Granularity'] == 'DAILY'
            assert kwargs['Metrics'] == ['AmortizedCost', 'UnblendedCost']

    by_key = {(r.family, r.day, tuple(sorted(r.dimensions.items()))): r for r in rows}
    scheduler_13 = by_key[
        (
            FAMILY,
            '2026-09-13',
            (('module', 'scheduler'), ('owner', 'alice'), ('project', 'r-and-d')),
        )
    ]
    assert (scheduler_13.amortized, scheduler_13.unblended) == (10.0, 12.0)
    assert (
        FAMILY,
        '2026-09-14',
        (('module', 'scheduler'), ('owner', 'alice'), ('project', 'r-and-d')),
    ) in by_key, 'second page'
    assert (
        FAMILY,
        '2026-09-13',
        (('module', 'vdc'), ('owner', 'bob'), ('project', 'design_team')),
    ) in by_key
    untagged = by_key[
        (
            FAMILY,
            '2026-09-13',
            (('module', 'unknown'), ('owner', 'unknown'), ('project', 'unknown')),
        )
    ]
    assert (untagged.amortized, untagged.unblended) == (-54.0, 20.0), (
        'savings arrive as untagged negatives'
    )
    assert (
        FAMILY_BY_SERVICE,
        '2026-09-13',
        (
            ('module', 'scheduler'),
            ('service', 'amazon_elastic_compute_cloud_-_compute'),
        ),
    ) in by_key
    assert (
        FAMILY_STORAGE,
        '2026-09-13',
        (('service', 'amazon_fsx'), ('usage_type', 'use2-ontap-ssd-gb-mo')),
    ) in by_key
    assert any(r.amortized == 0 and r.unblended == 0 for r in rows)


def test_service_publishes_counts_stamped_at_the_day():
    stub = StubCostExplorer(['scheduler', 'vdc'], responses())
    context = FakeContext(values(), cost_explorer=stub)
    service = CostMetricsService(context)
    assert service.is_enabled()

    service.run_once()

    assert all('host' not in context.dimensions(e) for e in context.published())
    amortized = context.published('cost.amortized')
    assert len(amortized) > 0
    scheduler = [
        e
        for e in amortized
        if context.dimensions(e).get('module') == 'scheduler'
        and context.dimensions(e).get('owner') == 'alice'
    ]
    assert {e['Timestamp'] for e in scheduler} == {
        int(arrow.get('2026-09-13').timestamp()),
        int(arrow.get('2026-09-14').timestamp()),
    }
    assert all(e['MetricType'] == 'Counter' for e in amortized)
    assert context.published('cost.unblended')[0]['Value'] > 0
    assert context.distributed_lock().held == [], 'the lock is released'


def test_window_is_the_trailing_full_days():
    context = FakeContext(values())
    start, end = CostMetricsService(context).window(
        arrow.get('2026-09-15T13:00:00+00:00')
    )
    assert (start.format('YYYY-MM-DD'), end.format('YYYY-MM-DD')) == (
        '2026-09-13',
        '2026-09-15',
    )


def test_disabled_outside_the_commercial_partition_or_without_a_provider():
    assert not CostMetricsService(
        FakeContext(values(), partition='aws-us-gov')
    ).is_enabled()
    assert not CostMetricsService(
        FakeContext(values(**{'metrics.provider': None}))
    ).is_enabled()
    assert not CostMetricsService(
        FakeContext(values(**{'cluster-manager.metrics.cost.enabled': False}))
    ).is_enabled()


def test_zero_row_is_published_for_both_cost_bases():
    context = FakeContext(
        values(), cost_explorer=StubCostExplorer(['scheduler'], responses())
    )
    CostMetricsService(context).run_once()
    zero_points = [entry for entry in context.published() if entry['Value'] == 0]
    assert {entry['MetricName'] for entry in zero_points} == {
        'cost.amortized',
        'cost.unblended',
    }
    assert len(zero_points) == 2
    assert all(
        entry['Timestamp'] == int(arrow.get('2026-09-13').timestamp())
        for entry in zero_points
    )


def test_two_runs_publish_each_day_once_with_only_documented_tags():
    from ideasdk.metrics.dogstatsd.dogstatsd_metrics import DogStatsdMetrics

    context = FakeContext(
        values(), cost_explorer=StubCostExplorer(['scheduler'], responses())
    )
    service = CostMetricsService(context)
    service.run_once()
    first = list(context.published())
    assert first
    assert context.aws().s3().values == {}
    service.run_once()
    assert context.published() == first
    points = context.published('cost.amortized')
    identities = [
        (e['Timestamp'], tuple(sorted(context.dimensions(e).items()))) for e in points
    ]
    assert len(identities) == len(set(identities))
    assert len({e['Timestamp'] for e in points}) == 2
    provider = DogStatsdMetrics(context, 'test-cluster/cluster-manager')
    for point in points:
        tags = set(provider.format_entry(point).split('|#')[1].split('|')[0].split(','))
        assert tags == {
            'idea_cluster:test-cluster',
            *[f'{key}:{value}' for key, value in context.dimensions(point).items()],
        }
        assert set(context.dimensions(point)) == {'module', 'project', 'owner'}


def test_disabled_collector_starts_so_configuration_can_enable_it():
    from unittest.mock import Mock

    context = FakeContext(values(**{'cluster-manager.metrics.cost.enabled': False}))
    service = CostMetricsService(context)
    service._thread = Mock()
    service.start()
    service._thread.start.assert_called_once_with()
    service.stop()
    assert service._exit.is_set()
    service._thread.join.assert_called_once_with()


def test_collection_rechecks_enabled_each_cycle():
    from unittest.mock import Mock
    from threading import Event

    context = FakeContext(
        values(**{'cluster-manager.metrics.cost.enabled': False}),
        cost_explorer=StubCostExplorer(['scheduler'], responses()),
    )
    service = CostMetricsService(context)
    reader = service.reader()
    reader.fetch_all = Mock(wraps=reader.fetch_all)
    service.reader = Mock(return_value=reader)
    waits = []

    class CycleExit(Event):
        def wait(self, seconds):
            waits.append(seconds)
            if len(waits) == 1:
                reader.fetch_all.assert_not_called()
                assert context.published() == []
                context.config().values['cluster-manager.metrics.cost.enabled'] = True
            elif len(waits) == 2:
                reader.fetch_all.assert_called_once()
                assert context.published()
                context.config().values['cluster-manager.metrics.cost.enabled'] = False
                # A checkpoint must not hide a disabled-cycle collection attempt.
                context.config().db.values.clear()
            else:
                reader.fetch_all.assert_called_once()
                self.set()

    service._exit = CycleExit()
    service._loop()
    assert len(waits) == 3
    assert waits == [service.get_interval_seconds()] * 3
    service.reader.assert_called_once()
    assert not context.distributed_lock().held


def test_disabled_run_once_does_not_lock_replay_or_query():
    from unittest.mock import Mock

    context = FakeContext(values(**{'cluster-manager.metrics.cost.enabled': False}))
    context.distributed_lock().acquire = Mock()
    service = CostMetricsService(context)
    service.reader = Mock()
    service.run_once()
    context.distributed_lock().acquire.assert_not_called()
    service.reader.assert_not_called()
    assert context.published() == []


def test_bills_are_stored_per_day_with_history_once_and_storage_cost_is_allocated():
    stub = StubCostExplorer(['scheduler', 'vdc'], responses())
    context = FakeContext(
        values(
            **{
                'shared-storage': {
                    'home': {
                        'provider': 'fsx_netapp_ontap',
                        'fsx_netapp_ontap': {'file_system_id': 'fs-1'},
                    }
                }
            }
        ),
        cost_explorer=stub,
    )
    store = FakeCostsStore()
    store.put_source(
        '!collector',
        'share:2026-09-13:fs-1',
        dict(filesystem_id='fs-1', complete=True, users={'alice': 1}, total_bytes=4),
    )
    context.personal_costs_store = store
    service = CostMetricsService(context)
    service.run_once()

    bill = store.get('!collector', 'storage-bill:2026-09-13')
    assert bill and all(value > 0 for value in bill.values())
    spend = store.get('!collector', 'compute-bill:2026-09-13')['rows']
    assert ['scheduler', 'r-and-d', 'alice', 10.0] in spend
    assert ['vdc', 'design_team', 'bob', 3.0] in spend
    periods = [
        r[1]['TimePeriod']['Start'] for r in stub.requests if r[0] == 'GetCostAndUsage'
    ]
    start = service.window()[0]
    # the storage history from a year back, the compute history from last month
    assert start.floor('month').shift(months=-12).format('YYYY-MM-DD') in periods
    assert start.floor('month').shift(months=-1).format('YYYY-MM-DD') in periods
    points = context.published('storage.cost')
    assert {context.dimensions(p)['user'] for p in points} == {'alice'}
    assert sum(p['Value'] for p in points) == sum(bill.values()) / 4
    assert {p['Timestamp'] for p in points} == {
        int(arrow.get('2026-09-13').timestamp())
    }

    # a second collection reads only the window
    stub.requests.clear()
    context.config().db.values.clear()
    service.run_once()
    assert len([r for r in stub.requests if r[0] == 'GetCostAndUsage']) == len(
        [
            r
            for r in stub.requests
            if r[0] == 'GetCostAndUsage'
            and r[1]['TimePeriod']['Start'] == start.format('YYYY-MM-DD')
        ]
    )


def test_an_interrupted_bill_history_is_read_again():
    stub = StubCostExplorer(['scheduler', 'vdc'], responses())
    context = FakeContext(values(), cost_explorer=stub)
    store = context.personal_costs_store = FakeCostsStore()
    put_source, stored = store.put_source, []

    def fail_after_one(subject, record, value):
        if stored:
            raise RuntimeError('throttled')
        stored.append(record)
        put_source(subject, record, value)

    store.put_source = fail_after_one
    service = CostMetricsService(context)
    service.run_once()
    assert len(stored) == 1

    store.put_source = put_source
    stub.requests.clear()
    context.config().db.values.clear()
    service.run_once()
    periods = [
        r[1]['TimePeriod']['Start'] for r in stub.requests if r[0] == 'GetCostAndUsage'
    ]
    first = service.window()[0].floor('month')
    assert first.shift(months=-12).format('YYYY-MM-DD') in periods
    assert first.shift(months=-1).format('YYYY-MM-DD') in periods
