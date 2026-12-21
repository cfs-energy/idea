"""Recorded coverage, period boundaries and activity formulas."""

import json
import time
from datetime import datetime, timezone
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from ideadatamodel import ReportingPeriodRequest, constants, exceptions
from ideaclustermanager.app.reporting.reporting_service import (
    ReportingService,
    resolve_period,
    selected_money,
    job_values,
    walltime,
)
from ideaclustermanager.app.costs.personal_costs_store import PersonalCostsStore
from ideaclustermanager.app.reporting.reporting_sources import ReportingSources
from ideaclustermanager.app.reporting.snapshot_store import FACETS


def period(
    start='2024-02-01', end='2024-02-29', now='2024-03-01T12:00:00+00:00', zone='UTC'
):
    return resolve_period(
        ReportingPeriodRequest(period='custom', start_date=start, end_date=end),
        zone,
        datetime.fromisoformat(now),
    )


def projection(points, state='ready', currency='USD'):
    return dict(
        state=state,
        head={'as_of': '2024-03-01T00:00:00+00:00'},
        costs=dict(
            currency=currency,
            timezone='UTC',
            current={
                facet: dict(daily=points, source_as_of='2024-03-01T00:00:00+00:00')
                for facet in FACETS
            },
        ),
    )


def data():
    return dict(
        users={'former': 'former'},
        projects={},
        projections={},
        jobs=[],
        desktops=[],
        coverage=dict(
            accounts='ready',
            projects='ready',
            projections='ready',
            jobs='ready',
            desktops='ready',
            desktop_history='ready',
        ),
        warnings=[],
    )


def build(value, selected=None):
    return ReportingService.build(
        value, selected or period(), 'USD', 'UTC', time.monotonic() + 30
    )


def job(identity='one', **kwargs):
    value = dict(
        job_uid=identity,
        job_id='1',
        owner='former',
        state='finished',
        project='recorded',
        start_time='2024-02-02T00:00:00+00:00',
        end_time='2024-02-02T02:00:00+00:00',
        params=dict(walltime='01:00:00', nodes=2),
        # spend is the line items (compute + job storage); total and savings_total are
        # the pre-26.10.1 reserved-instance figures and must be ignored.
        estimated_bom_cost=dict(
            total=dict(amount=1, unit='USD'),
            savings_total=dict(amount=3, unit='USD'),
            line_items=[
                dict(service='aws.ec2', total_price=dict(amount=3, unit='USD')),
                dict(service='aws.ebs', total_price=dict(amount=1, unit='USD')),
            ],
        ),
    )
    value.update(kwargs)
    return {'_id': identity, '_source': value}


@pytest.mark.parametrize(
    'now,kind,first,last',
    [
        ('2024-03-01T12:00:00+00:00', 'last_30_days', '2024-02-01', '2024-03-01'),
        ('2025-03-01T12:00:00+00:00', 'last_30_days', '2025-01-31', '2025-03-01'),
        ('2025-01-01T12:00:00+00:00', 'last_month', '2024-12-01', '2024-12-31'),
        ('2024-03-01T12:00:00+00:00', 'last_month', '2024-02-01', '2024-02-29'),
        ('2024-03-31T12:00:00+00:00', 'this_month', '2024-03-01', '2024-03-31'),
    ],
)
def test_calendar_rollovers(now, kind, first, last):
    result = resolve_period(
        ReportingPeriodRequest(period=kind), 'UTC', datetime.fromisoformat(now)
    )
    assert (result.start_date, result.end_date) == (first, last)


@pytest.mark.parametrize('day,hours', [('2024-03-10', 23), ('2024-11-03', 25)])
def test_custom_end_is_inclusive_across_dst(day, hours):
    result = period(day, day, now='2024-12-01T00:00:00+00:00', zone='America/New_York')
    elapsed = (
        datetime.fromisoformat(result.end).timestamp()
        - datetime.fromisoformat(result.start).timestamp()
    )
    assert elapsed == hours * 3600


def test_current_day_is_clipped_and_custom_limits_are_exact():
    result = period('2024-03-01', '2024-03-01')
    assert result.provisional
    assert result.end == '2024-03-01T12:00:00+00:00'
    assert period('2024-01-01', '2024-12-31', now='2025-01-01T00:00:00+00:00')
    for first, last in [
        ('2023-12-31', '2024-12-31'),
        ('2025-01-02', '2025-01-02'),
        ('2024-02-02', '2024-02-01'),
    ]:
        with pytest.raises(exceptions.SocaException):
            period(first, last, now='2025-01-01T00:00:00+00:00')
    with pytest.raises(exceptions.SocaException):
        period(zone='invalid/timezone')
    with pytest.raises(exceptions.SocaException):
        resolve_period(
            ReportingPeriodRequest(period='last_month', start_date='2024-01-01'),
            'UTC',
            datetime.now(timezone.utc),
        )


def test_march_trailing_window_keeps_january_gap_partial():
    selected = resolve_period(
        ReportingPeriodRequest(period='last_30_days'),
        'UTC',
        datetime.fromisoformat('2025-03-01T12:00:00+00:00'),
    )
    points = [
        dict(date=f'2025-02-{day:02}', amount=1, status='ready') for day in range(1, 29)
    ] + [dict(date='2025-03-01', amount=1, status='ready')]
    amount, cover = selected_money(projection(points), 'jobs', selected, 'USD', 'UTC')
    assert amount == 29
    assert cover['status'] == 'partial'
    assert cover['missing_days'] == 1


def test_missing_zero_stale_and_currency_are_distinct():
    selected = period('2024-02-01', '2024-02-01')
    amount, cover = selected_money(
        projection([dict(date='2024-02-01', amount=0, status='ready')]),
        'jobs',
        selected,
        'USD',
        'UTC',
    )
    assert amount == 0 and cover['status'] == 'estimated'
    amount, cover = selected_money(projection([]), 'jobs', selected, 'USD', 'UTC')
    assert amount is None and cover['status'] == 'unavailable'
    amount, cover = selected_money(
        projection([dict(date='2024-02-01', amount=2, status='ready')], state='stale'),
        'jobs',
        selected,
        'USD',
        'UTC',
    )
    assert amount == 2 and cover['status'] == 'partial' and 'stale' in cover['reason']
    assert (
        selected_money(projection([], currency='EUR'), 'jobs', selected, 'USD', 'UTC')[
            0
        ]
        is None
    )


def test_a_facet_that_does_not_apply_misses_no_days():
    selected = period('2024-02-01', '2024-02-02')
    off = [
        dict(date=f'2024-02-0{day}', amount=None, status='not_applicable')
        for day in (1, 2)
    ]
    amount, cover = selected_money(projection(off), 'ai', selected, 'USD', 'UTC')
    # AI with Bedrock off read "missing at least 2 days" on every row of an export
    assert amount is None
    assert cover['status'] == 'not_applicable' and cover['missing_days'] == 0
    off[1] = dict(date='2024-02-02', amount=None, status='unavailable')
    amount, cover = selected_money(projection(off), 'ai', selected, 'USD', 'UTC')
    assert cover['status'] == 'unavailable' and cover['missing_days'] == 1


def test_efficiency_is_ratio_of_sums_and_can_exceed_one_hundred():
    value = data()
    value['jobs'] = [
        job(),
        job('two', params=dict(walltime='03:00:00', nodes=3), total_time_secs=18000),
    ]
    tables, tiles, _, _ = build(value)
    row = tables['user'][0]
    assert row['job_count'] == 2
    assert row['requested_walltime_hours'] == 4
    assert row['elapsed_hours'] == 7
    assert row['efficiency_pct'] == 175
    assert row['node_hours'] == 19
    assert tiles['total']['efficiency_pct'] == 175


def test_never_started_cancelled_missing_elapsed_and_running_jobs():
    value = data()
    value['jobs'] = [
        job(),
        job('cancel', state='cancelled', start_time=None, total_time_secs=None),
        job('running', state='running'),
        job('bad', start_time=None, total_time_secs=-1),
        job('edge', end_time='2024-03-01T00:00:00+00:00'),
    ]
    row = build(value)[0]['user'][0]
    assert row['job_count'] == 3
    assert row['elapsed_hours'] == 2
    assert row['requested_walltime_hours'] == 1
    assert row['coverage']['efficiency_pct']['eligible_count'] == 1
    assert row['coverage']['node_hours']['missing_records'] == 2
    assert (
        job_values(job(start_time=None, total_time_secs=None)['_source'], 'USD')[
            'elapsed'
        ]
        is None
    )


def test_job_identity_never_deduplicates_on_reusable_job_id():
    value = data()
    value['jobs'] = [
        job('first'),
        job('second'),
        job('first'),
        job('document', job_uid=None),
        job('document2', job_uid=None),
    ]
    assert build(value)[0]['user'][0]['job_count'] == 4


def test_bom_line_items_currency_missing_price_and_units():
    value = job()['_source']
    assert job_values(value, 'USD')['cost'] == 4
    assert job_values(value, 'EUR')['cost'] is None
    value['estimated_bom_cost']['price_unavailable'] = True
    assert job_values(value, 'USD')['cost'] is None
    value['estimated_bom_cost'] = dict(
        line_items=[
            dict(
                service='aws.ec2',
                unit='per hour',
                quantity=2,
                unit_price=dict(amount='1.25', unit='USD'),
            )
        ]
    )
    assert job_values(value, 'USD')['cost'] == Decimal('2.50')
    value['estimated_bom_cost']['line_items'][0]['unit_price']['unit'] = None
    assert job_values(value, 'USD')['cost'] == Decimal('2.50')  # unitless = USD
    value['estimated_bom_cost']['line_items'][0]['unit_price']['unit'] = 'EUR'
    assert job_values(value, 'USD')['cost'] is None
    assert walltime('1-02:30:00') == 95400
    assert walltime('01:99:00') is None


def test_project_recorded_labels_no_membership_allocation_and_partial_top():
    value = data()
    value['projects'] = {'recorded': 'current label'}
    value['project_names'] = {'recorded': 'recorded'}
    value['jobs'] = [
        job(project_name='recorded label'),
        job('unpriced', estimated_bom_cost=None),
        job('unassigned', project=None),
    ]
    value['projections']['former'] = projection(
        [dict(date='2024-02-01', amount=1, status='ready')]
    )
    tables, tiles, _, warnings = build(value)
    project = next(row for row in tables['project'] if row['key'] == 'recorded')
    assert project['label'] == 'recorded label'
    assert project['spend_by_facet']['jobs'] == 4
    assert project['spend_by_facet']['desktops'] is None
    assert project['coverage']['jobs']['status'] == 'partial'
    assert tiles['top_project']['key'] == 'recorded'
    assert any(row['label'] == 'Unassigned' for row in tables['project'])
    assert (
        next(
            row for row in tables['project'] if row['label'] == 'Unallocated to project'
        )['spend_total']
        == 4
    )
    assert tiles['total']['spend_total'] == 5
    assert tiles['job_spend_difference']['spend_total'] == -7
    assert any(
        'by recorded job spend; other facets unallocated' in warning
        for warning in warnings
    )


def test_desktop_history_wins_and_keeps_raw_project():
    value = data()
    source = dict(
        idea_session_id='session',
        owner='former',
        project_id='retained',
        state='READY',
        created_on=1706832000000,
        stopped_on=1706839200000,
    )
    history = dict(
        source, stopped_on=1706835600000, state='DELETED', project_id='historic'
    )
    value['desktops'] = [
        {'_source': source},
        {'_source': history, '_history': True},
        {'_source': source},
    ]
    tables = build(value)[0]
    assert tables['user'][0]['desktop_hours'] == 1
    assert tables['user'][0]['idle_stops'] is None
    assert (
        next(row for row in tables['project'] if row['key'] == 'historic')[
            'desktop_hours'
        ]
        == 1
    )


def test_desktop_hours_are_the_recorded_runs_not_creation_to_stop():
    value = data()
    hour = 3600000
    created = 1706832000000  # 2024-02-02
    second = created + 10 * 24 * hour
    value['desktops'] = [
        {
            '_source': dict(
                idea_session_id='session',
                owner='former',
                state='STOPPED',
                created_on=created,
                updated_on=second + 3 * hour,
                stopped_on=second + 3 * hour,
            )
        },
    ] + [
        {
            '_history': True,
            '_source': dict(
                owner='former',
                idea_session_id=f'session#run#{started}',
                run_of='session',
                started_on=started,
                stopped_on=started + hours * hour,
            ),
        }
        for started, hours in ((created + 1000, 2), (second, 3))
    ]
    row = build(value)[0]['user'][0]

    # five hours of running, as on the cost pages, not ten days from creation
    assert row['desktop_hours'] == pytest.approx(5, abs=0.01)
    assert row['coverage']['desktop_hours']['total_count'] == 1


def test_a_desktop_with_unknown_usage_is_a_missing_record_not_a_guess():
    value = data()
    value['desktops'] = [
        {
            '_history': True,
            '_source': dict(
                idea_session_id='session',
                owner='former',
                state='DELETED',
                created_on=1706832000000,
                stopped_on=1707436800000,
                deleted_on=1707436800000,
                instance_unknown=True,
            ),
        }
    ]
    row = build(value)[0]['user'][0]

    # unknown, not a guessed seven days
    assert row['desktop_hours'] is None
    assert row['coverage']['desktop_hours']['missing_records'] == 1


def test_source_failures_preserve_money_and_missing_optional_metrics():
    value = data()
    value['coverage'].update(
        jobs='unavailable', desktops='unavailable', desktop_history='unavailable'
    )
    value['projections']['former'] = projection(
        [dict(date='2024-02-01', amount=2, status='ready')]
    )
    row = build(value)[0]['user'][0]
    assert row['spend_total'] == 10
    assert row['job_count'] is None and row['desktop_hours'] is None
    value['coverage'].update(
        jobs='not_applicable',
        desktops='not_applicable',
        desktop_history='not_applicable',
    )
    value['projections'] = {}
    assert build(value)[0]['user'][0]['coverage']['jobs']['status'] == 'not_applicable'


def test_pruned_head_retries_and_pins_replacement_generation():
    costs = projection([])['costs']
    head = dict(generation='new', parts={'costs': 2})
    encoded = json.dumps(costs)
    storage = SimpleNamespace(
        get=Mock(side_effect=[None, head, encoded[:10], encoded[10:]])
    )
    source = ReportingSources(SimpleNamespace(personal_costs_store=storage))
    result = source.projection(
        'former', dict(generation='old', parts={'costs': 1}), time.monotonic() + 30
    )
    assert result['head']['generation'] == 'new'
    assert result['costs'] == costs
    assert [call.args[1] for call in storage.get.call_args_list] == [
        'g:old:costs:0',
        'head',
        'g:new:costs:0',
        'g:new:costs:1',
    ]


def test_dynamodb_and_accounts_pagination_have_no_fixed_page_cap():
    table = Mock()
    table.scan.side_effect = [
        dict(Items=[{'key': i}], LastEvaluatedKey={'key': i}) for i in range(1100)
    ] + [dict(Items=[{'key': 1100}])]
    assert len(list(ReportingSources.scan(table, time.monotonic() + 30))) == 1101
    read = Mock(
        side_effect=[
            SimpleNamespace(
                listing=[
                    SimpleNamespace(model_dump=lambda **kwargs: {'username': 'user'})
                ],
                paginator=SimpleNamespace(cursor=str(i)),
            )
            for i in range(1100)
        ]
        + [SimpleNamespace(listing=[], paginator=None)]
    )
    assert (
        len(
            list(
                ReportingSources.listing(
                    read, lambda **kwargs: kwargs, time.monotonic() + 30
                )
            )
        )
        == 1100
    )


def test_opensearch_scroll_is_consistent_and_cleared_after_large_read():
    client = Mock()
    client.search.return_value = dict(
        _scroll_id='context', hits=dict(hits=[{'_id': 'first'}])
    )
    client.scroll.side_effect = [
        dict(
            _scroll_id='context', hits=dict(hits=[{'_id': str(i)} for i in range(1000)])
        )
        for _ in range(11)
    ] + [dict(_scroll_id='context', hits=dict(hits=[]))]
    table = Mock()
    table.scan.return_value = {'Items': []}
    source = ReportingSources(
        SimpleNamespace(
            analytics_service=lambda: SimpleNamespace(
                os_client=SimpleNamespace(os_client=client)
            ),
            accounts=SimpleNamespace(
                list_users=lambda request: SimpleNamespace(listing=[], paginator=None)
            ),
            projects=SimpleNamespace(
                list_projects=lambda request: SimpleNamespace(
                    listing=[], paginator=None
                )
            ),
            personal_costs_store=SimpleNamespace(table=table),
            cluster_name=lambda: 'test',
            config=lambda: SimpleNamespace(
                is_module_enabled=lambda module: module == constants.MODULE_SCHEDULER,
                get_module_id=lambda module: module,
            ),
        )
    )
    selected = period(zone='America/New_York')
    result = source.read(selected, time.monotonic() + 30)
    assert len(result['jobs']) == 11001
    body = client.search.call_args.kwargs['body']
    assert body['sort'] == ['_doc']
    assert body['query'] == {
        'bool': {
            'filter': [
                {'range': {'end_time': {'gte': selected.start, 'lt': selected.end}}}
            ]
        }
    }
    assert set(body['_source']) == {
        'job_uid',
        'job_id',
        'name',
        'queue',
        'execution_hosts',
        'owner',
        'state',
        'start_time',
        'end_time',
        'total_time_secs',
        'params',
        'scaling_mode',
        'provisioning_options',
        'estimated_bom_cost',
        'project_id',
        'project',
        'project_title',
        'project_name',
    }
    assert client.scroll.call_count == 12
    client.clear_scroll.assert_called_once()


def test_retained_heads_include_former_users_and_exclude_reserved_subjects():
    costs = projection([])['costs']
    table = Mock()
    table.scan.return_value = dict(
        Items=[
            dict(
                subject='former',
                record='head',
                payload=json.dumps({'generation': 'pinned', 'parts': {'costs': 1}}),
            ),
            dict(subject='!collector', record='head', payload='{}'),
        ]
    )
    context = SimpleNamespace(
        accounts=SimpleNamespace(
            list_users=lambda request: SimpleNamespace(listing=[], paginator=None)
        ),
        projects=SimpleNamespace(
            list_projects=lambda request: SimpleNamespace(listing=[], paginator=None)
        ),
        personal_costs_store=SimpleNamespace(
            table=table,
            get=lambda *args: json.dumps(costs),
            head_subjects=lambda: None,
        ),
        config=lambda: SimpleNamespace(is_module_enabled=lambda module: False),
    )
    result = ReportingSources(context).read(period(), time.monotonic() + 30)
    assert set(result['users']) == {'former'}
    assert result['projections']['former']['head']['generation'] == 'pinned'
    assert result['coverage']['jobs'] == 'not_applicable'


def test_a_failed_read_of_empty_desktop_rows_keeps_the_desktops_that_were_read():
    sources = ReportingSources(SimpleNamespace())
    sources.desktop_shapes = Mock(side_effect=RuntimeError('unavailable'))
    result = dict(coverage=dict(desktops='ready'), warnings=[], desktops=[{'kept': 1}])
    sources.add_desktop_shapes(result, 'index', time.monotonic() + 30)
    assert result['desktop_shapes'] == []
    assert result['coverage']['desktops'] == 'ready'
    assert result['desktops'] == [{'kept': 1}]
    assert result['warnings']


def test_reporting_sources_have_no_fresh_collection_dependencies():
    import inspect
    from ideaclustermanager.app.reporting import reporting_sources

    text = inspect.getsource(reporting_sources)
    for forbidden in (
        'cost_explorer(',
        'get_cost_and_usage(',
        'pricing(',
        'MyCostsService',
        'request_refresh(',
        'sqlite',
        'describe_instances(',
        'list_bedrock_projects',
    ):
        assert forbidden not in text


def test_summary_publishes_all_tables_with_pinned_bounds_and_decimal_totals(
    monkeypatch,
):
    from ideaclustermanagertests.test_reporting_snapshot_store import store
    from ideadatamodel import locale
    from ideaclustermanager.app.reporting.reporting_service import ReportingSummary

    monkeypatch.setattr(locale, 'get_currency_code', lambda: 'USD')
    cache = store()
    value = data()
    value['projections']['former'] = projection(
        [dict(date='2024-02-01', amount='0.10', status='ready')]
    )
    context = SimpleNamespace(
        config=lambda: SimpleNamespace(get_string=lambda *args, **kwargs: 'UTC')
    )
    service = ReportingService(
        context,
        store=cache,
        sources=SimpleNamespace(read=lambda *args, **kwargs: value),
    )
    result = service.get_summary(
        'reader',
        ReportingPeriodRequest(
            period='custom', start_date='2024-02-01', end_date='2024-02-01'
        ),
        lambda: True,
    )
    assert isinstance(result, ReportingSummary)
    assert result.tiles['total'].spend_total == Decimal('0.50')
    assert result.model_dump(mode='json')['tiles']['total']['spend_total'] == '0.5000'
    metadata = cache.lookup(result.snapshot_id, 'reader', lambda: True)
    assert set(metadata['parts']) == {'user', 'project', 'facet'}
    assert metadata['summary']['period']['end'] == '2024-02-02T00:00:00+00:00'
    assert result.as_of == '2024-03-01T00:00:00+00:00'


def test_missing_sources_and_failed_heads_remain_explicit():
    table = Mock()
    table.scan.side_effect = RuntimeError('unavailable')
    context = SimpleNamespace(
        accounts=SimpleNamespace(
            list_users=lambda request: SimpleNamespace(listing=[], paginator=None)
        ),
        projects=SimpleNamespace(
            list_projects=lambda request: SimpleNamespace(listing=[], paginator=None)
        ),
        personal_costs_store=SimpleNamespace(table=table),
        config=lambda: SimpleNamespace(is_module_enabled=lambda module: False),
    )
    result = ReportingSources(context).read(period(), time.monotonic() + 30)
    assert result['coverage']['projections'] == 'unavailable'
    assert result['warnings'] == ['projections source unavailable.']
    head = dict(generation='new', parts={'costs': 1})
    context.personal_costs_store.get = Mock(side_effect=[None, head, None, head, None])
    failed = ReportingSources(context).projection(
        'former', dict(generation='old', parts={'costs': 1}), time.monotonic() + 30
    )
    assert failed['costs'] is None and failed['state'] == 'unavailable'
    assert context.personal_costs_store.get.call_count == 5


def test_oldest_head_and_freshness_spread_are_exposed():
    value = data()
    value['users']['other'] = 'other'
    first = projection([dict(date='2024-02-01', amount=1, status='ready')])
    second = projection([dict(date='2024-02-01', amount=1, status='ready')])
    second['head']['as_of'] = '2024-03-01T01:00:00+00:00'
    value['projections'] = {'former': first, 'other': second}
    cover = build(value)[2]['source_projections']
    assert cover['source_as_of'] == '2024-03-01T00:00:00+00:00'
    assert cover['freshness_spread_seconds'] == 3600


def test_missing_desktop_stop_zero_does_not_drop_live_session():
    value = data()
    value['desktops'] = [
        {
            '_source': dict(
                idea_session_id='session',
                owner='former',
                state='READY',
                created_on=1706832000000,
                stopped_on=0,
            )
        }
    ]
    assert build(value)[0]['user'][0]['desktop_hours'] > 0


def test_no_priced_projects_keeps_top_unavailable_and_covered_absence_zero():
    value = data()
    value['projects'] = {'empty': 'empty'}
    tables, tiles, _, _ = build(value)
    assert tables['project'][0]['spend_by_facet']['jobs'] == 0
    assert tiles['top_project']['spend_total'] is None


def test_job_fallback_duration_and_invalid_nodes_do_not_use_queue_wait():
    values = job_values(
        job(
            total_time_secs=-1,
            queue_time='2024-01-01T00:00:00+00:00',
            params={'walltime': '01:00:00', 'nodes': None},
        )['_source'],
        'USD',
    )
    assert values['elapsed'] == 2
    assert values['node_hours'] is None
    values = job_values(
        job(start_time='2024-02-03T00:00:00+00:00', total_time_secs=None)['_source'],
        'USD',
    )
    assert values['elapsed'] is None


def test_failed_search_shards_never_return_complete_capped_results():
    client = Mock()
    client.search.return_value = dict(
        _scroll_id='context', _shards={'failed': 1}, hits={'hits': [{'_id': 'partial'}]}
    )
    source = ReportingSources(
        SimpleNamespace(
            analytics_service=lambda: SimpleNamespace(
                os_client=SimpleNamespace(os_client=client)
            )
        )
    )
    with pytest.raises(ValueError, match='Incomplete'):
        list(source.search('index', {'match_all': {}}, time.monotonic() + 30))
    client.clear_scroll.assert_called_once()


def test_projection_coverage_includes_missing_and_failed_heads():
    value = data()
    value['projections']['former'] = dict(state='unavailable', costs=None, head=None)
    covers = build(value)[2]
    assert covers['source_projections']['status'] == 'unavailable'
    assert covers['source_projections']['missing_records'] == 1
    value['users']['other'] = 'other'
    value['projections']['other'] = projection(
        [dict(date='2024-02-01', amount=0, status='ready')]
    )
    covers = build(value)[2]
    assert covers['source_projections']['status'] == 'partial'
    assert covers['source_projections']['eligible_count'] == 1


def test_build_timeout_bounds_blocked_source_reads_without_publication(monkeypatch):
    import threading
    from ideaclustermanager.app.reporting import reporting_service
    from ideadatamodel import locale
    from ideaclustermanagertests.test_reporting_snapshot_store import store

    monkeypatch.setattr(reporting_service, 'BUILD_SECONDS', 0.05)
    monkeypatch.setattr(locale, 'get_currency_code', lambda: 'USD')
    entered, release = threading.Event(), threading.Event()

    def blocked(*args, **kwargs):
        entered.set()
        release.wait(5)
        return data()

    cache = store()
    context = SimpleNamespace(
        config=lambda: SimpleNamespace(get_string=lambda *args, **kwargs: 'UTC')
    )
    service = ReportingService(
        context, store=cache, sources=SimpleNamespace(read=blocked)
    )
    try:
        with pytest.raises(exceptions.SocaException) as error:
            service.get_summary(
                'reader', ReportingPeriodRequest(period='this_month'), lambda: True
            )
        assert error.value.error_code == 'REPORT_TIMEOUT'
        assert entered.is_set() and not release.is_set()
        assert not cache.table.writes
    finally:
        release.set()
        service._builds.shutdown(wait=True)
    assert not cache.table.writes


@pytest.mark.parametrize('kind', ['users', 'projects'])
@pytest.mark.parametrize('through_adapter', [False, True])
def test_real_listing_models_continue_two_dao_pages(kind, through_adapter):
    from ideadatamodel import ListUsersRequest, ListProjectsRequest
    from ideaclustermanager.app.accounts.db.user_dao import UserDAO
    from ideaclustermanager.app.projects.db.projects_dao import ProjectsDAO

    field = 'username' if kind == 'users' else 'project_id'
    request_type = ListUsersRequest if kind == 'users' else ListProjectsRequest
    dao = object.__new__(UserDAO if kind == 'users' else ProjectsDAO)
    dao.logger = Mock()
    calls = []

    def scan(**request):
        calls.append(request)
        assert len(calls) <= 2, 'listing repeated the first page'
        if len(calls) == 1:
            assert request == {}
            return dict(
                Items=[
                    {
                        field: 'first',
                        'created_on': 1706832000000,
                        'updated_on': 1706832000000,
                    }
                ],
                LastEvaluatedKey={field: 'first'},
            )
        assert request == {'ExclusiveStartKey': {field: 'first'}}
        return dict(
            Items=[
                {
                    field: 'second',
                    'created_on': 1706832000000,
                    'updated_on': 1706832000000,
                }
            ]
        )

    dao.table = SimpleNamespace(scan=scan)
    read = dao.list_users if kind == 'users' else dao.list_projects
    if through_adapter:
        rows = list(ReportingSources.listing(read, request_type, time.monotonic() + 30))
    else:
        # the DAO reads every scan page itself, so one call is the whole listing
        result = read(request_type())
        assert result.paginator.cursor is None
        rows = [row.model_dump() for row in result.listing]
    assert [row[field] for row in rows] == ['first', 'second']
    assert len(calls) == 2


def test_project_names_resolve_to_ids_from_source_listing():
    from ideadatamodel import ListProjectsResult, Project

    config = Mock()
    config.is_module_enabled.return_value = False
    context = SimpleNamespace(
        config=lambda: config,
        accounts=SimpleNamespace(
            list_users=lambda request: SimpleNamespace(listing=[], paginator=None)
        ),
        projects=SimpleNamespace(
            list_projects=lambda request: ListProjectsResult(
                listing=[
                    Project(
                        project_id='project-id',
                        name='project-name',
                        title='Project title',
                    )
                ]
            )
        ),
        personal_costs_store=SimpleNamespace(
            table=Mock(scan=Mock(return_value={'Items': []}))
        ),
    )
    value = ReportingSources(context).read(period(), time.monotonic() + 30)
    value['coverage'].update(jobs='ready', desktops='ready')
    value['users'] = {'former': 'former'}
    value['jobs'] = [job(project='project-name')]
    value['desktops'] = [
        {
            '_source': dict(
                idea_session_id='desktop',
                owner='former',
                project_id='project-id',
                created_on=1706832000000,
                stopped_on=1706835600000,
                state='STOPPED',
            )
        }
    ]
    tables, _, _, _ = build(value)
    rows = [row for row in tables['project'] if not row['key'].startswith('!')]
    assert len(rows) == 1
    assert rows[0]['project_id'] == 'project-id'
    assert rows[0]['label'] == 'Project title'
    assert rows[0]['job_count'] == 1
    assert rows[0]['desktop_hours'] == 1


def test_unresolved_project_name_is_distinct_from_historical_id():
    value = data()
    value['jobs'] = [job(project='retired')]
    value['desktops'] = [
        {
            '_source': dict(
                idea_session_id='desktop',
                owner='former',
                project_id='retired',
                created_on=1706832000000,
                stopped_on=1706835600000,
                state='STOPPED',
            )
        }
    ]
    rows = build(value)[0]['project']
    historical = next(row for row in rows if row['key'] == '!historical-name:retired')
    assert historical['label'] == 'Historical project name: retired'
    assert historical['project_id'] is None
    assert any(row['project_id'] == 'retired' for row in rows)


@pytest.mark.parametrize('start,missing', [('2024-01-01', 59), ('2023-03-02', 364)])
def test_custom_period_retains_stored_spend_and_explains_unstored_dates(start, missing):
    import csv
    import io
    from ideaclustermanager.app.reporting.csv_export import export_csv

    value = data()
    value['projections']['former'] = projection(
        [
            dict(date='2024-02-02', amount=4, status='ready'),
            dict(date='2024-03-01', amount=3, status='ready'),
        ]
    )
    value['projections']['former']['costs']['current'].update(
        start_date='2024-02-01', end_date='2024-03-01'
    )
    value['jobs'] = [job()]
    selected = period(start, '2024-03-01')
    tables, _, _, _ = build(value, selected)
    row = tables['user'][0]
    assert row['spend_by_facet']['jobs'] == 7
    assert row['coverage']['jobs']['status'] == 'partial'
    assert 'not stored' in row['coverage']['jobs']['reason']
    assert row['coverage']['jobs']['missing_days'] == missing
    result = export_csv(
        dict(period=selected.model_dump(), currency='USD', as_of=None),
        [row],
        'user',
        ['jobs'],
    )
    exported = list(csv.DictReader(io.StringIO(result.content.lstrip('\ufeff'))))[0]
    assert Decimal(exported['Job spend']) == row['spend_by_facet']['jobs']
    # calendar days of the period, not one count per facet added up
    assert exported['Complete'] == f'Partial: missing at least {missing} days'
    assert row['coverage']['spend_total']['missing_days'] == missing


def test_csv_says_complete_for_a_fully_counted_period():
    import csv
    import io
    from datetime import date, timedelta
    from ideaclustermanager.app.reporting.csv_export import export_csv

    value = data()
    days = [date(2024, 2, 1) + timedelta(days=n) for n in range(29)]
    value['projections']['former'] = projection(
        [dict(date=day.isoformat(), amount=5, status='ready') for day in days]
    )
    value['jobs'] = [job()]
    selected = period()
    tables, _, _, _ = build(value, selected)
    for table, rows in tables.items():
        result = export_csv(
            dict(period=selected.model_dump(), currency='USD', as_of=None),
            rows,
            table,
            ['key', 'spend_total'],
        )
        exported = csv.DictReader(io.StringIO(result.content.lstrip('\ufeff')))
        assert {line['Key']: line['Complete'] for line in exported} == {
            row['key']: 'Complete' for row in rows
        }


def test_saturated_report_workers_fail_busy_and_recover():
    import threading
    from concurrent.futures import ThreadPoolExecutor

    service = ReportingService(SimpleNamespace(), store=Mock(), sources=Mock())
    entered = threading.Barrier(3)
    release = threading.Event()

    def blocked(*args, **kwargs):
        entered.wait(timeout=5)
        release.wait(timeout=5)
        return 'done'

    service._get_summary = blocked
    try:
        with ThreadPoolExecutor(max_workers=2) as callers:
            futures = [
                callers.submit(service.get_summary, 'reader', None, lambda: True)
                for _ in range(2)
            ]
            entered.wait(timeout=5)
            try:
                with pytest.raises(exceptions.SocaException) as error:
                    service.get_summary('reader', None, lambda: True)
                assert error.value.error_code == 'REPORT_BUSY'
            finally:
                release.set()
            assert [future.result() for future in futures] == ['done', 'done']
        service._get_summary = lambda *args: 'recovered'
        assert service.get_summary('reader', None, lambda: True) == 'recovered'
    finally:
        release.set()
        service._builds.shutdown(wait=True)


def test_timed_out_report_keeps_worker_slot_until_finished(monkeypatch):
    import threading
    from concurrent.futures import ThreadPoolExecutor
    from ideaclustermanager.app.reporting import reporting_service

    monkeypatch.setattr(reporting_service, 'BUILD_SECONDS', 0.1)
    service = ReportingService(SimpleNamespace(), store=Mock(), sources=Mock())
    release = threading.Event()
    entered = threading.Barrier(3)

    def blocked(*args, **kwargs):
        entered.wait(timeout=5)
        release.wait(timeout=5)

    service._get_summary = blocked
    try:
        with ThreadPoolExecutor(max_workers=2) as callers:
            futures = [
                callers.submit(service.get_summary, 'reader', None, lambda: True)
                for _ in range(2)
            ]
            entered.wait(timeout=5)
            for future in futures:
                with pytest.raises(exceptions.SocaException) as error:
                    future.result()
                assert error.value.error_code == 'REPORT_TIMEOUT'
            with pytest.raises(exceptions.SocaException) as error:
                service.get_summary('reader', None, lambda: True)
            assert error.value.error_code == 'REPORT_BUSY'
    finally:
        release.set()
        service._builds.shutdown(wait=True)


def test_breakdown_combines_system_users_without_changing_total_spend():
    value = data()
    value['users'] = {
        name: name for name in ['root', 'uid:1001', '1002', 'scientist-a']
    }
    value['projections'] = {
        name: projection([dict(date='2024-02-01', amount='1', status='ready')])
        for name in value['users']
    }
    tables, tiles, _, _ = ReportingService.build(
        value, period(), 'USD', 'UTC', time.monotonic() + 30
    )
    system = next(row for row in tables['user'] if row['label'] == 'System')
    assert len(tables['user']) == 2
    assert system['spend_total'] == 15
    assert tiles['total']['spend_total'] == 20


def test_summary_users_include_all_activity_without_spend_rankings(monkeypatch):
    from ideaclustermanagertests.test_reporting_snapshot_store import store
    from ideadatamodel import locale

    monkeypatch.setattr(locale, 'get_currency_code', lambda: 'USD')
    value = data()
    names = [f'user-{i:02}' for i in range(20)]
    value['users'] = dict.fromkeys(
        names
        + [
            'inactive',
            'old-job',
            'old-desktop',
            'unpriced',
            'desktop',
            'storage',
            'recorded',
            'root',
        ]
    )
    value['users'] = {name: name for name in value['users']}
    value['jobs'] = [job(identity=name, owner=name) for name in names]
    value['jobs'] += [
        job(identity='unpriced', owner='unpriced', estimated_bom_cost={}),
        job(identity='old', owner='old-job', end_time='2024-01-01T00:00:00Z'),
    ]
    value['desktops'] = [
        {
            '_source': dict(
                idea_session_id='active',
                owner='desktop',
                created_on='2024-02-01T00:00:00Z',
                stopped_on='2024-02-02T00:00:00Z',
            )
        },
        {
            '_source': dict(
                idea_session_id='old',
                owner='old-desktop',
                created_on='2024-01-01T00:00:00Z',
                stopped_on='2024-01-02T00:00:00Z',
            )
        },
    ]
    value['storage'] = [
        dict(date='2024-02-01', users={'storage': 100, 'root': 200}),
        dict(date='2024-01-01', users={'inactive': 100}),
    ]
    value['projections']['recorded'] = projection(
        [dict(date='2024-02-01', amount='1', status='ready')]
    )
    value['projections']['inactive'] = projection(
        [
            dict(date='2024-01-01', amount='1', status='ready'),
            dict(date='2024-02-01', amount='0', status='ready'),
        ]
    )
    service = ReportingService(
        SimpleNamespace(
            config=lambda: SimpleNamespace(get_string=lambda *args, **kwargs: 'UTC')
        ),
        store=store(),
        sources=SimpleNamespace(read=Mock(return_value=value)),
    )
    try:
        result = service.get_summary(
            'reader',
            ReportingPeriodRequest(
                period='custom', start_date='2024-02-01', end_date='2024-02-29'
            ),
            lambda: True,
        )
        assert result.users == sorted(
            names + ['unpriced', 'desktop', 'storage', 'recorded']
        )
        assert service.sources.read.call_args.kwargs == {'include_storage': True}
        assert result.model_dump(mode='json')['users'] == result.users
    finally:
        service._builds.shutdown(wait=True)


def test_summary_sources_include_storage_only_users_in_selected_period():
    costs = SimpleNamespace(
        table=Mock(scan=Mock(return_value={'Items': []})),
        records=Mock(
            return_value=[
                dict(
                    record='share:2024-02-01:volume',
                    payload='{"users": {"storage-only": 100}}',
                ),
                dict(
                    record='share:2024-01-01:volume',
                    payload='{"users": {"old-storage": 100}}',
                ),
            ]
        ),
        resolve_source=lambda subject, value: value,
    )
    context = SimpleNamespace(
        accounts=SimpleNamespace(
            list_users=lambda request: SimpleNamespace(listing=[], paginator=None)
        ),
        projects=SimpleNamespace(
            list_projects=lambda request: SimpleNamespace(listing=[], paginator=None)
        ),
        personal_costs_store=costs,
        config=lambda: SimpleNamespace(is_module_enabled=lambda module: False),
    )
    result = ReportingSources(context).read(
        period(), time.monotonic() + 30, include_storage=True
    )
    assert result['users'] == {'storage-only': 'storage-only'}
    assert result['storage'] == [dict(date='2024-02-01', users={'storage-only': 100})]
    assert result['coverage']['storage'] == 'ready'


def test_storage_reads_only_the_period_share_rows_with_the_same_result():
    days = ['2023-12-31', '2024-01-31', '2024-02-01', '2024-02-15', '2024-02-29']
    days += ['2024-03-01', '2024-11-02']
    stored = sorted(
        (
            dict(
                record=f'share:{day}:{fs_id}',
                payload=json.dumps({'users': {f'{fs_id}@{day}': 1}}),
            )
            for day in days
            for fs_id in ('fs-0a1', 'fs-zz9', 'volume')
        ),
        key=lambda row: row['record'],
    )
    read = []

    def records(subject, prefix, last=None):
        # the store's key condition: begins_with, or between inclusive
        for row in stored:
            key = row['record']
            if key.startswith(prefix) if last is None else prefix <= key <= last:
                read.append(key)
                yield row

    costs = SimpleNamespace(
        table=Mock(scan=Mock(return_value={'Items': []})),
        records=records,
        resolve_source=lambda subject, value: value,
    )
    context = SimpleNamespace(
        accounts=SimpleNamespace(
            list_users=lambda request: SimpleNamespace(listing=[], paginator=None)
        ),
        projects=SimpleNamespace(
            list_projects=lambda request: SimpleNamespace(listing=[], paginator=None)
        ),
        personal_costs_store=costs,
        config=lambda: SimpleNamespace(is_module_enabled=lambda module: False),
    )
    selected = period()
    result = ReportingSources(context).read(
        selected, time.monotonic() + 30, include_storage=True
    )
    # what a read of every share row filtered to the period returns
    expected = [
        dict(json.loads(row['payload']), date=row['record'].split(':')[1])
        for row in stored
        if selected.start_date <= row['record'].split(':')[1] <= selected.end_date
    ]
    assert len(expected) == 9
    assert result['storage'] == expected
    assert read == [
        row['record']
        for row in stored
        if row['record'].split(':')[1] in ('2024-02-01', '2024-02-15', '2024-02-29')
    ]


def test_an_unreadable_source_is_logged(caplog):
    import logging

    def boom(request):
        raise RuntimeError('opensearch unreachable')

    context = SimpleNamespace(
        accounts=SimpleNamespace(list_users=boom),
        projects=SimpleNamespace(
            list_projects=lambda request: SimpleNamespace(listing=[], paginator=None)
        ),
        personal_costs_store=SimpleNamespace(
            table=Mock(scan=Mock(return_value={'Items': []}))
        ),
        config=lambda: SimpleNamespace(is_module_enabled=lambda module: False),
    )
    with caplog.at_level(logging.WARNING):
        result = ReportingSources(context).read(period(), time.monotonic() + 30)
    assert result['coverage']['accounts'] == 'unavailable'
    assert 'report source accounts unavailable' in caplog.text


def test_a_source_not_created_yet_is_empty_not_unavailable():
    from botocore.exceptions import ClientError
    from ideaclustermanager.app.reporting.reporting_sources import source_not_created

    missing_table = ClientError(
        {'Error': {'Code': 'ResourceNotFoundException', 'Message': 'no table'}}, 'Scan'
    )
    assert source_not_created(missing_table)
    assert source_not_created(
        Exception("NotFoundError(404, 'index_not_found_exception')")
    )
    assert not source_not_created(
        ClientError(
            {'Error': {'Code': 'AccessDeniedException', 'Message': 'no'}}, 'Scan'
        )
    )
    assert not source_not_created(RuntimeError('opensearch unreachable'))


@pytest.mark.parametrize('attempt', range(2))
def test_report_without_cached_hours_finishes_without_cloudwatch(attempt):
    value = data()
    value['desktops'] = [
        {
            '_source': dict(
                idea_session_id='session',
                owner='former',
                state='STOPPED',
                created_on=1706832000000,
                updated_on=1706918400000,
                server=dict(instance_id='i-uncached'),
            )
        }
    ]
    pricing = Mock()
    pricing.return_value._prefetch_running_hours.side_effect = TimeoutError(
        'slow CloudWatch'
    )
    tables, *_ = ReportingService.build(
        value, period(), 'USD', 'UTC', time.monotonic() + 30, pricing=pricing
    )
    row = tables['user'][0]
    assert row['desktop_hours'] == 24
    assert row['coverage']['desktop_hours']['status'] == 'estimated'
    pricing.return_value._prefetch_running_hours.assert_not_called()


# Period-bounded reads: the same report from far fewer reads


class PeriodIndex:
    """a session index that applies the query it is given, or every document when it
    plays the old unfiltered read"""

    def __init__(self, docs, unfiltered=False):
        self.docs, self.unfiltered = docs, unfiltered
        self.searches = []
        self.returned = 0

    def matches(self, query, doc):
        if 'match_all' in query:
            return True
        if 'bool' in query:
            clause = query['bool']
            return (
                all(self.matches(q, doc) for q in clause.get('filter', []))
                and not any(self.matches(q, doc) for q in clause.get('must_not', []))
                and (
                    not clause.get('should')
                    or any(self.matches(q, doc) for q in clause['should'])
                )
            )
        if 'exists' in query:
            return self.value(doc, query['exists']['field']) is not None
        if 'term' in query:
            ((field, value),) = query['term'].items()
            return self.value(doc, field) == value
        if 'terms' in query:
            ((field, values),) = query['terms'].items()
            return self.value(doc, field) in values
        ((field, bounds),) = query['range'].items()
        value = self.value(doc, field)
        return value is not None and all(
            {'lt': value < limit, 'lte': value <= limit, 'gte': value >= limit}[name]
            for name, limit in bounds.items()
        )

    @staticmethod
    def value(doc, field):
        value = doc
        for part in field.removesuffix('.raw').split('.'):
            value = value.get(part) if isinstance(value, dict) else None
        return value

    def search(self, index, body, **kwargs):
        self.searches.append(body)
        if 'aggs' in body:
            composite = body['aggs']['shapes']['composite']
            if composite.get('after'):
                return dict(aggregations=dict(shapes=dict(buckets=[])))
            keys = {
                (
                    doc.get('owner'),
                    (doc.get('project') or {}).get('project_id'),
                    (doc.get('project') or {}).get('name'),
                )
                for doc in self.docs
            }
            buckets = [
                dict(key=dict(owner=owner, project_id=project, name=name))
                for owner, project, name in keys
            ]
            return dict(
                aggregations=dict(shapes=dict(buckets=buckets, after_key=dict(a=1)))
            )
        hits = [
            dict(_index='sessions', _id=str(position), _source=doc)
            for position, doc in enumerate(self.docs)
            if self.unfiltered or self.matches(body['query'], doc)
        ]
        self.returned += len(hits)
        return dict(hits=dict(hits=hits), _scroll_id='s')

    def scroll(self, **kwargs):
        return dict(hits=dict(hits=[]), _scroll_id='s')

    def clear_scroll(self, **kwargs):
        pass


class CostsTableStub:
    """personal-costs at report scale: mostly inventory and generation rows"""

    name = 'costs'

    def __init__(self, heads, other_rows):
        self.heads, self.other = heads, other_rows
        self.calls = {'Scan': 0, 'BatchGetItem': 0, 'RCU': 0}

    def scan(self, Segment=0, TotalSegments=1, **kwargs):
        # 1 MB pages of 1 KB rows, the whole table read whatever the filter keeps
        pages = max(1, self.other // TotalSegments // 1000)
        self.calls['Scan'] += 1
        self.calls['RCU'] += 1000 // 4
        page = kwargs.get('ExclusiveStartKey', {}).get('page', 0)
        if page + 1 < pages:
            return dict(Items=[], LastEvaluatedKey=dict(page=page + 1))
        return dict(Items=list(self.heads) if Segment == 0 else [])

    def batch_get_item(self, RequestItems):
        self.calls['BatchGetItem'] += 1
        keys = RequestItems[self.name]['Keys']
        self.calls['RCU'] += len(keys)
        names = {key['subject'] for key in keys}
        return dict(
            Responses={self.name: [h for h in self.heads if h['subject'] in names]}
        )


def report_sessions():
    start = int(datetime(2024, 2, 1, tzinfo=timezone.utc).timestamp() * 1000)
    end = int(datetime(2024, 3, 1, tzinfo=timezone.utc).timestamp() * 1000)
    day = 86400000

    def doc(identity, owner, state, created, updated, project='p1', **fields):
        return dict(
            idea_session_id=identity,
            owner=owner,
            state=state,
            created_on=created,
            updated_on=updated,
            server=dict(instance_type='m5.large', instance_id=f'i-{identity}'),
            project=dict(project_id=project, name=f'name-{project}')
            if project
            else None,
            **fields,
        )

    return (
        start,
        end,
        [
            # ran inside the period
            doc(
                'in',
                'user-a',
                'STOPPED',
                start + day,
                start + 2 * day,
                stopped_on=start + 2 * day,
            ),
            # running throughout, its last write long before the period: the whole period
            doc('forever', 'user-a', 'READY', start - 90 * day, start - 80 * day),
            # an old index generation still says READY; the newer one stopped before the period
            doc('reindexed', 'user-b', 'READY', start - 60 * day, start - 50 * day),
            doc(
                'reindexed',
                'user-b',
                'STOPPED',
                start - 60 * day,
                start - 40 * day,
                stopped_on=start - 40 * day,
            ),
            # stopped before the period, but a run the document never heard of overlaps it
            doc(
                'late-run',
                'user-b',
                'STOPPED',
                start - 60 * day,
                start - 30 * day,
                stopped_on=start - 30 * day,
            ),
            # each ended an hour into the period on one date only, every other date it gives is
            # from before it, and no run on record brings it back: only that date's half of the
            # filter's lower bound keeps it
            doc(
                'edge-stopped',
                'user-d',
                'STOPPED',
                start - 10 * day,
                start - 5 * day,
                stopped_on=start + day // 24,
            ),
            doc(
                'edge-updated', 'user-d', 'STOPPED', start - 10 * day, start + day // 24
            ),
            doc(
                'edge-deleted',
                'user-d',
                'STOPPED',
                start - 10 * day,
                start - 5 * day,
                deleted_on=start + day // 24,
            ),
            doc(
                'edge-warned',
                'user-d',
                'STOPPED',
                start - 10 * day,
                start - 5 * day,
                cleanup_warning_stop_time=start + day // 24,
            ),
            # created in the period's last minute and stopped after it: only an upper bound at
            # the period's very end keeps it
            doc(
                'late',
                'user-e',
                'STOPPED',
                end - 60000,
                end + day // 24,
                stopped_on=end + day // 24,
            ),
            # counted with unknown hours whatever the period
            doc('undated', 'user-c', 'STOPPED', None, None),
            doc('zero', 'user-c', 'STOPPED', start + day, 0),
            # no part in this period's numbers, but the old report kept their rows
            doc(
                'old',
                'former',
                'STOPPED',
                start - 300 * day,
                start - 290 * day,
                'deleted-project',
                stopped_on=start - 290 * day,
            ),
            doc(
                'old-unassigned',
                'user-a',
                'DELETED',
                start - 300 * day,
                start - 290 * day,
                None,
                stopped_on=start - 290 * day,
            ),
            doc('future', 'future-user', 'READY', end + day, end + day),
        ]
        + [
            # what a time filter is for: years of desktops long gone
            doc(
                f'gone-{n}',
                'user-a',
                'DELETED',
                start - 500 * day,
                start - 400 * day,
                stopped_on=start - 400 * day,
            )
            for n in range(100)
        ],
    )


def read_report(docs, unfiltered, history, heads, activity=None, insights=False):
    index = PeriodIndex(docs, unfiltered)
    table = CostsTableStub(heads, 192000)
    store = SimpleNamespace(
        table=table,
        get=lambda *args: json.dumps(projection([])['costs']),
        head_subjects=lambda: None if unfiltered else [h['subject'] for h in heads],
        records=lambda *args: [
            dict(record=f'idle:{date}', payload=json.dumps(dict(sessions=sessions)))
            for date, sessions in (activity or {}).items()
        ],
        resolve_source=lambda subject, value: value,
    )
    store.batch_heads = lambda subjects, check=lambda: None: (
        PersonalCostsStore.batch_heads(
            SimpleNamespace(
                table=table,
                context=SimpleNamespace(
                    aws=lambda: SimpleNamespace(dynamodb_table=lambda: table)
                ),
            ),
            subjects,
            check,
        )
    )
    history_table = SimpleNamespace(scan=lambda **kwargs: dict(Items=history))
    context = SimpleNamespace(
        cluster_name=lambda: 'test',
        logger=lambda *args: Mock(),
        accounts=SimpleNamespace(
            list_users=lambda request: SimpleNamespace(
                listing=[
                    SimpleNamespace(model_dump=lambda mode: dict(username='user-a'))
                ],
                paginator=None,
            )
        ),
        projects=SimpleNamespace(
            list_projects=lambda request: SimpleNamespace(
                listing=[
                    SimpleNamespace(
                        model_dump=lambda mode: dict(
                            project_id='p1', name='name-p1', title='P1'
                        )
                    )
                ],
                paginator=None,
            )
        ),
        personal_costs_store=store,
        analytics_service=lambda: SimpleNamespace(
            os_client=SimpleNamespace(os_client=index)
        ),
        config=lambda: SimpleNamespace(
            is_module_enabled=lambda module: (
                module == constants.MODULE_VIRTUAL_DESKTOP_CONTROLLER
            ),
            get_string=lambda key, required=False: 'sessions',
            get_module_id=lambda module: 'vdc',
        ),
        aws=lambda: SimpleNamespace(
            dynamodb_table=lambda: SimpleNamespace(Table=lambda name: history_table)
        ),
    )
    data = ReportingSources(context).read(
        period(), time.monotonic() + 30, include_storage=not insights, insights=insights
    )
    return data, table, index, context


def period_fixture():
    start, end, docs = report_sessions()
    day = 86400000
    history = [
        dict(
            run_of='late-run',
            owner='user-b',
            started_on=start - 2 * day,
            stopped_on=start + 3 * day,
        ),
        dict(
            run_of='in',
            owner='user-a',
            started_on=start + day,
            stopped_on=start + 2 * day,
        ),
    ]
    heads = [
        dict(
            subject=name,
            record='head',
            payload=json.dumps({'generation': 'g', 'parts': {'costs': 1}}),
        )
        for name in ('user-a', 'user-b', 'departed')
    ]
    return docs, history, heads


def built(data):
    tables, tiles, covers, warnings = ReportingService.build(
        data, period(), 'USD', 'UTC', time.monotonic() + 30
    )
    return (
        {
            name: sorted(rows, key=lambda row: row['key'])
            for name, rows in tables.items()
        },
        tiles,
        covers,
        warnings,
    )


def test_period_bounded_read_builds_the_same_report_as_the_full_read(capsys):
    docs, history, heads = period_fixture()
    old, old_table, old_index, _ = read_report(docs, True, history, heads)
    new, new_table, new_index, _ = read_report(docs, False, history, heads)
    expected, actual = built(old), built(new)
    assert actual == expected
    rows = {row['key']: row for row in expected[0]['user']}
    # not vacuous: every case above landed where it should
    assert set(rows) >= {
        'user-a',
        'user-b',
        'user-c',
        'former',
        'future-user',
        'departed',
    }
    assert rows['user-a']['desktop_hours'] > 24 * 28  # the desktop running throughout
    assert rows['user-b']['desktop_hours'] == Decimal(3 * 24)  # only the late run
    assert rows['user-c']['coverage']['desktop_hours']['missing_records'] == 2
    # an hour each, by the stop, the last write, the deletion and the stop it was warned of
    assert rows['user-d']['desktop_hours'] == Decimal(4)
    assert (
        rows['user-e']['desktop_hours'] == Decimal(1) / 60
    )  # the period's last minute
    projects = {row['key'] for row in expected[0]['project']}
    assert {'deleted-project', '!unassigned'} <= projects
    assert new_index.returned < 25
    assert new_table.calls['Scan'] == 0 and old_table.calls['Scan'] >= 8
    assert new_table.calls['RCU'] * 100 < old_table.calls['RCU']
    with capsys.disabled():
        print(
            f'\nreport heads, 192k rows: Scan {old_table.calls["Scan"]} -> {new_table.calls["Scan"]}, '
            f'BatchGetItem {old_table.calls["BatchGetItem"]} -> {new_table.calls["BatchGetItem"]}, '
            f'RCU {old_table.calls["RCU"]} -> {new_table.calls["RCU"]}; '
            f'session documents {len(docs)} -> {new_index.returned}'
        )


def test_period_bounded_read_gives_the_same_insights_as_the_full_read(monkeypatch):
    from ideaclustermanager.app.reporting.insights_service import InsightsService
    from ideaclustermanager.app.costs.my_costs_service import MyCostsService

    monkeypatch.setattr(
        MyCostsService, '_ondemand_price', lambda self, kind, base_os=None: 0.1
    )
    monkeypatch.setattr(
        MyCostsService, '_prefetch_running_hours', lambda self, *args: None
    )
    docs, history, heads = period_fixture()
    activity = {
        '2024-02-05': {
            'late-run': dict(
                owner='user-b', checks=10, idle=5, instance_type='m5.large'
            ),
            'old': dict(owner='former', checks=2, idle=1),
        }
    }
    results = []
    for unfiltered in (True, False):
        data, _, _, context = read_report(
            docs, unfiltered, history, heads, activity, True
        )
        service = InsightsService(context, Mock())
        results.append(
            service.build(data, period(), 'USD', 'UTC', time.monotonic() + 30, None)
        )
    first, second = (result.model_dump(exclude={'updated_at'}) for result in results)
    assert second == first
    assert results[0].desktops.hours and results[0].desktops.idle_hours


# bound here: the test below replaces the method, and a wrong filter that called it by name
# would call itself, fail the desktop read, and differ for that reason alone
REAL_PERIOD_QUERY = ReportingSources.desktop_period_query


def without_lower_bound(dropped):
    """the real filter with one half of its lower bound left out"""

    def wrong(selected, scope):
        query = REAL_PERIOD_QUERY(selected, scope)
        lower = query['bool']['filter'][-1]['bool']
        kept = [
            clause
            for clause in lower['should']
            if dropped not in clause and dropped not in clause.get('range', {})
        ]
        # not vacuous: the half named is one the real filter has
        assert len(kept) < len(lower['should'])
        lower['should'] = kept
        return query

    return wrong


def with_upper_bound(moved):
    """the real filter with its upper bound somewhere else in the period"""

    def wrong(selected, scope):
        query = REAL_PERIOD_QUERY(selected, scope)
        (created,) = (
            clause['range']['created_on']
            for clause in query['bool']['filter'][-2]['bool']['should']
            if 'range' in clause
        )
        created['lt'] = moved(created['lt'])
        return query

    return wrong


DAY_MS = 86400000
WRONG_PERIOD_FILTERS = {
    'no documents': lambda selected, scope: {'bool': {'must_not': [{'match_all': {}}]}},
    # the upper bound: a period that ended before any of these desktops was created. The month
    # before is no control: it keeps the live desktops, and the runs bring back the rest.
    'a period years before': lambda selected, scope: REAL_PERIOD_QUERY(
        period('2020-01-01', '2020-01-31'), scope
    ),
    # the upper bound again, inside the period: a desktop created on its last day is in it
    'a period that ends a day early': lambda selected, scope: REAL_PERIOD_QUERY(
        period('2024-02-01', '2024-02-28'), scope
    ),
    'an upper bound a day early': with_upper_bound(lambda end: end - DAY_MS),
    'an upper bound twenty days early': with_upper_bound(lambda end: end - 20 * DAY_MS),
    # the lower bound: what ended inside the period, by each date that can say so, and what is
    # still running on a last write from before it
    'a lower bound a day late': lambda selected, scope: REAL_PERIOD_QUERY(
        period('2024-02-02', '2024-02-29'), scope
    ),
    'stopped inside the period left out': without_lower_bound('stopped_on'),
    'last written inside the period left out': without_lower_bound('updated_on'),
    'deleted inside the period left out': without_lower_bound('deleted_on'),
    'due to stop inside the period left out': without_lower_bound(
        'cleanup_warning_stop_time'
    ),
    'live desktops written before the period left out': without_lower_bound('terms'),
}


@pytest.mark.parametrize('wrong', sorted(WRONG_PERIOD_FILTERS))
def test_a_wrong_period_filter_changes_the_report_and_insights(monkeypatch, wrong):
    """the control for the two tests above: their equality can fail"""
    from ideaclustermanager.app.reporting.insights_service import InsightsService
    from ideaclustermanager.app.costs.my_costs_service import MyCostsService

    monkeypatch.setattr(
        MyCostsService, '_ondemand_price', lambda self, kind, base_os=None: 0.1
    )
    monkeypatch.setattr(
        MyCostsService, '_prefetch_running_hours', lambda self, *args: None
    )
    docs, history, heads = period_fixture()

    def both(unfiltered):
        data = read_report(docs, unfiltered, history, heads)[0]
        report = built(data)
        data, _, _, context = read_report(docs, unfiltered, history, heads, {}, True)
        insights = InsightsService(context, Mock()).build(
            data, period(), 'USD', 'UTC', time.monotonic() + 30, None
        )
        return report, insights.model_dump(exclude={'updated_at'}), data['warnings']

    full = both(True)
    assert both(False) == full
    monkeypatch.setattr(
        ReportingSources,
        'desktop_period_query',
        staticmethod(WRONG_PERIOD_FILTERS[wrong]),
    )
    report, insights, warnings = both(False)
    assert report != full[0]
    assert insights != full[1]
    # the read worked and returned other documents: a read that failed differs too
    assert warnings == full[2]
    assert report[3] == full[0][3]


def test_heads_scan_until_the_index_is_seeded_then_never():
    from ideaclustermanagertests.test_personal_costs_collector import Table

    table = Table()
    table.name = 'costs'

    def batch_get_item(RequestItems):
        keys = RequestItems['costs']['Keys']
        return dict(
            Responses=dict(
                costs=[
                    table.rows[(k['subject'], k['record'])]
                    for k in keys
                    if (k['subject'], k['record']) in table.rows
                ]
            )
        )

    table.scan = Mock(
        side_effect=lambda **kwargs: dict(
            Items=[
                row
                for row in table.rows.values()
                if row['record'] == 'head' and kwargs['Segment'] == 0
            ]
        )
    )
    context = SimpleNamespace(
        aws=lambda: SimpleNamespace(
            dynamodb_table=lambda: SimpleNamespace(batch_get_item=batch_get_item)
        )
    )
    store = PersonalCostsStore(context)
    store.table = table
    sources = ReportingSources(SimpleNamespace(personal_costs_store=store))
    # an existing cluster: a head from before the index, for a deleted account
    table.put_item(Item=dict(subject='former', record='head', payload='{}'))
    assert {r['subject'] for r in sources.read_heads([], time.monotonic() + 5)} == {
        'former'
    }
    assert table.scan.call_count == 8
    assert store.seed_head_subjects() is True
    assert store.head_subjects() == ['former']
    assert store.seed_head_subjects() is False
    table.scan.reset_mock()
    table.put_item(Item=dict(subject='user-a', record='head', payload='{}'))
    store.register_head_subject('user-a')
    assert {
        r['subject'] for r in sources.read_heads(['no-head'], time.monotonic() + 5)
    } == {'former', 'user-a'}
    table.scan.assert_not_called()


def test_a_published_head_is_indexed_before_it_exists():
    from ideadatamodel import GetMyCostsSummaryResult
    from ideaclustermanagertests.test_personal_costs_collector import Table, costs

    store = PersonalCostsStore(SimpleNamespace())
    store.table = Table()
    order = []
    store.table.before_put = lambda item: order.append(item['record'])
    store.publish(
        'user-a', costs(), GetMyCostsSummaryResult(username='user-a', window='w')
    )
    assert order.index('head-subject:user-a') < order.index('head')
    order.clear()
    store.publish(
        'user-a', costs(), GetMyCostsSummaryResult(username='user-a', window='w')
    )
    assert 'head-subject:user-a' not in order


def test_unprocessed_heads_are_retried_and_never_read_as_missing(monkeypatch):
    monkeypatch.setattr(
        'ideaclustermanager.app.costs.personal_costs_store.time.sleep', lambda *a: None
    )
    answers = [
        dict(
            Responses=dict(costs=[dict(subject='a')]),
            UnprocessedKeys=dict(costs=dict(Keys=[dict(subject='b', record='head')])),
        ),
        dict(Responses=dict(costs=[dict(subject='b')])),
    ]
    batch = Mock(side_effect=answers)
    store = PersonalCostsStore(
        SimpleNamespace(
            aws=lambda: SimpleNamespace(
                dynamodb_table=lambda: SimpleNamespace(batch_get_item=batch)
            )
        )
    )
    store.table = SimpleNamespace(name='costs')
    assert [row['subject'] for row in store.batch_heads(['a', 'b'])] == ['a', 'b']
    batch.side_effect = lambda RequestItems: dict(UnprocessedKeys=RequestItems)
    with pytest.raises(RuntimeError):
        store.batch_heads(['a'])


def test_project_job_spend_is_the_billed_spend_tagged_with_the_project():
    value = data()
    value['projects'] = {'project-id': 'Project title'}
    value['project_names'] = {'Research Team': 'project-id'}
    value['jobs'] = [job(project='Research Team')]
    value['bills'] = dict(
        storage={},
        compute={
            period().start_date: {
                'rows': [
                    ['scheduler', 'research_team', 'former', 4.0],
                    ['scheduler', 'gone', 'former', 1.0],
                    ['scheduler', 'unknown', 'former', 2.0],
                    # the scheduler host: no owner, no project's spend
                    ['scheduler', 'research_team', 'unknown', 50.0],
                    ['vdc', 'research_team', 'former', 9.0],
                ]
            }
        },
        billed_through=period().start_date,
        modules={'jobs': 'scheduler'},
    )
    tables, _, _, _ = build(value)
    spend = {row['key']: row['spend_by_facet']['jobs'] for row in tables['project']}
    assert spend['project-id'] == 4
    assert spend['!historical-name:gone'] == 1
    assert spend['!unassigned'] == 2
    row = next(row for row in tables['project'] if row['key'] == 'project-id')
    assert row['spend_total'] == 4
    assert row['coverage']['jobs']['status'] == 'partial'
