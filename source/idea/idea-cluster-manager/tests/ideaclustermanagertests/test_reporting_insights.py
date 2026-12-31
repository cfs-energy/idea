"""Insights aggregation, source boundaries, caching and authorization."""

import copy
import threading
import time
from datetime import date, datetime, timezone
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from ideadatamodel import (
    GetReportingInsightsRequest,
    ReportingPeriodRequest,
    exceptions,
)
from ideaclustermanager.app.reporting import insights_service
from ideaclustermanager.app.reporting.insights_service import (
    InsightsService,
    ranked,
    budget_row,
)
from ideaclustermanager.app.reporting.reporting_service import (
    resolve_period,
    selected_money,
)
from ideaclustermanager.app.api.reporting_api import ReportingAPI
from ideaclustermanager.app.api.my_costs_api import MyCostsAPI
from ideaclustermanagertests.test_reporting_api import invocation


@pytest.fixture(autouse=True)
def currency(monkeypatch):
    monkeypatch.setattr('ideadatamodel.locale.get_currency_code', lambda: 'USD')


def period():
    return resolve_period(request(), 'UTC', datetime(2024, 3, 1, tzinfo=timezone.utc))


def request():
    return ReportingPeriodRequest(
        period='custom', start_date='2024-02-01', end_date='2024-02-29'
    )


def job(identity='1', owner='user-a', cpus=4, used=7200, cost='10'):
    return {
        '_id': identity,
        '_source': dict(
            job_id=identity,
            job_uid=identity,
            owner=owner,
            state='finished',
            project='project-a',
            queue='batch',
            start_time='2024-02-01T00:00:00Z',
            end_time='2024-02-01T01:00:00Z',
            params=dict(
                cpus=cpus, nodes=1, walltime='02:00:00', instance_types=['c7i.large']
            ),
            execution_hosts=[
                dict(
                    execution=dict(runs=[dict(resources_used=dict(cpu_time_secs=used))])
                )
            ],
            # a record written before 26.10.1: total subtracts a reserved-instance
            # discount nobody paid; spend is the line items.
            estimated_bom_cost=dict(
                line_items=[
                    dict(service='aws.ec2', total_price=dict(amount=cost, unit='USD'))
                ],
                total=dict(amount=str(Decimal(cost) - 2), unit='USD'),
                savings_total=dict(amount='2', unit='USD'),
            ),
        ),
    }


def data():
    return dict(
        jobs=[job(), job('2', 'user-b', cpus=12, used=43200, cost='30')],
        desktops=[],
        projections={},
        storage=[],
        projects={},
        project_names={},
        coverage={},
    )


def build(value=None, username=None, context=None):
    return InsightsService(context or Mock()).build(
        value or data(), period(), 'USD', 'UTC', time.monotonic() + 30, username
    )


def test_a_refresh_right_after_a_build_does_not_build_again(monkeypatch):
    context = Mock()
    context.config().get_string.return_value = 'UTC'
    context.projects.get_user_projects.return_value = SimpleNamespace(projects=[])
    sources = Mock()
    sources.read.return_value = data()
    service = InsightsService(context, sources)
    clock = [1000.0]
    monkeypatch.setattr(insights_service.time, 'monotonic', lambda: clock[0])
    service.get_insights(request(), lambda: True, 'user-a')
    assert sources.read.call_count == 1
    service.get_insights(request(), lambda: True, 'user-a', fresh=True)
    assert sources.read.call_count == 1
    clock[0] += insights_service.REFRESH_FLOOR_SECONDS + 1
    service.get_insights(request(), lambda: True, 'user-a', fresh=True)
    assert sources.read.call_count == 2


def test_mean_weighting_and_waste_cost():
    result = build().jobs
    assert result.count == 2
    assert result.cost == Decimal('40')
    assert result.savings is None
    assert result.cpu_efficiency_pct == 75
    assert result.cpu_efficiency_weighted_pct == 87.5
    assert result.wasted_core_hours == 2
    assert result.wasted_cost == Decimal('5')
    assert result.efficiency_cost == 40
    assert result.jobs_with_efficiency == 2
    assert result.by_user[0].name == 'user-b'
    assert result.by_instance_family[0].name == 'c7i'
    assert result.costliest[0].job_id == '2'
    assert result.least_efficient[0].job_id == '1'
    assert result.daily_by_project[0].cost == 40


def test_period_owner_dedup_and_state_filters():
    value = data()
    value['jobs'].append(copy.deepcopy(value['jobs'][0]))
    for identity, end, state in [
        ('3', '2024-03-01T00:00:00Z', 'finished'),
        ('4', '2024-02-01T01:00:00Z', 'running'),
        ('5', '2024-01-31T23:59:59Z', 'finished'),
    ]:
        extra = job(identity)
        extra['_source'].update(end_time=end, state=state)
        value['jobs'].append(extra)
    result = build(value, 'user-a')
    assert result.jobs.count == 1
    assert result.jobs.by_user == []
    assert result.jobs.cost == 10
    assert {row.owner for row in result.jobs.costliest} == {'user-a'}


def test_invalid_efficiency_does_not_contribute_to_weight_or_waste():
    value = data()
    value['jobs'][1]['_source']['execution_hosts'][0]['execution']['runs'][0][
        'resources_used'
    ]['cpu_time_secs'] = 1000000
    result = build(value).jobs
    assert result.cpu_efficiency_pct == result.cpu_efficiency_weighted_pct == 50
    assert result.wasted_core_hours == 2
    assert result.wasted_cost == 5
    assert result.jobs_with_efficiency == 1


def test_unused_core_spend_is_a_share_of_the_measured_jobs_only():
    value = data()
    value['jobs'][1]['_source']['execution_hosts'] = []
    result = build(value).jobs
    assert result.cost == 40
    assert result.jobs_with_efficiency == 1
    assert result.wasted_cost == 5
    # the sentence compares wasted_cost with this, not with the cost of every job
    assert result.efficiency_cost == 10


def test_top_n_other_and_job_limits():
    groups = {f'group-{i:02}': (Decimal(i), 1) for i in range(20)}
    rows = ranked(groups)
    assert len(rows) == 15
    assert rows[0]['name'] == 'group-19'
    other = next(row for row in rows if row['name'] == 'Other')
    assert other['cost'] == 15
    assert other['count'] == 6
    assert [row['cost'] for row in rows] == sorted(
        (row['cost'] for row in rows), reverse=True
    )
    assert sum(row['share_pct'] for row in rows) == pytest.approx(100)
    value = data()
    value['jobs'] = [job(str(i), cost=str(i)) for i in range(60)]
    result = build(value).jobs
    assert len(result.costliest) == 50
    assert len(result.least_efficient) == 25
    assert result.costliest[0].cost == 59


@pytest.mark.parametrize(
    'forecast,status',
    [
        ('84.99', 'ok'),
        ('85', 'watch'),
        ('99.99', 'watch'),
        ('100', 'over'),
        ('120', 'over'),
        (None, 'ok'),
    ],
)
def test_budget_thresholds(forecast, status):
    value = dict(
        budget_name='budget-a',
        budget_limit=dict(amount='100'),
        actual_spend=dict(amount='20'),
        forecasted_spend=dict(amount=forecast),
    )
    row = budget_row('project-a', value, 'USD')
    assert row['status'] == status
    assert row['headroom'] == (
        100 - Decimal(forecast) if forecast is not None else None
    )
    assert budget_row('project-a', dict(value, is_missing=True), 'USD') is None
    value['budget_limit']['amount'] = 0
    assert budget_row('project-a', value, 'USD')['pct_at_forecast'] is None


def projection(cost):
    points = [
        dict(date='2024-02-01', amount=cost),
        dict(date='2024-01-31', amount='999'),
    ]
    return dict(
        costs=dict(
            currency='USD',
            timezone='UTC',
            current=dict(
                desktops=dict(daily=points), shared_storage=dict(daily=points)
            ),
        )
    )


def test_desktops_storage_scope_and_unknown_tiers():
    value = data()
    value['projections'] = {'user-a': projection('5'), 'user-b': projection('10')}
    value['storage'] = [
        dict(
            date='2024-02-01',
            filesystem_id='fs-a',
            complete=True,
            users={'user-a': 10, 'user-b': 20},
            ssd_bytes=50,
        ),
        dict(
            date='2024-02-02',
            filesystem_id='fs-a',
            complete=True,
            users={'user-a': 15, 'user-b': 25},
            capacity_pool_bytes=80,
        ),
    ]
    result = build(value)
    assert result.desktops.cost == 15
    assert len(result.desktops.daily_top_users) == 2
    # no Cost Explorer bill kept: the list-price estimate, marked as one. These rows
    # carry no daily rate, so each user keeps My costs' figure for the period
    assert result.fallback_estimate is True
    assert result.storage.cost == 15
    assert result.storage.used_bytes == 40
    assert result.storage.by_user[0].name == 'user-b'
    assert [(r.tier, r.bytes) for r in result.storage.tier_daily] == [
        ('ssd', 50),
        ('capacity_pool', 80),
    ]
    personal = build(value, 'user-a')
    assert personal.desktops.cost == 5 and personal.storage.cost == 5
    assert personal.storage.used_bytes == 15
    assert personal.storage.by_user == personal.storage.tier_daily == []
    assert {p.user for p in personal.desktops.daily_top_users} == {'user-a'}


def test_desktop_history_project_cost_and_overlap():
    value = data()
    value['desktops'] = [
        {
            '_history': True,
            '_source': dict(
                idea_session_id='session-a',
                owner='user-a',
                project_id='project-a',
                instance_type='c7i.large',
                created_on='2024-01-31T23:00:00Z',
                stopped_on='2024-02-01T02:00:00Z',
                deleted_on='2024-02-01T03:00:00Z',
            ),
        }
    ]
    context = Mock()
    context.aws_util().get_ec2_instance_type_unit_price.return_value = SimpleNamespace(
        ondemand=2
    )
    result = build(value, context=context)
    assert result.desktops.hours == 2
    assert result.desktops.by_project[0].cost == 4


def test_cache_scope_expiry_membership_and_budget_filter(monkeypatch):
    context, sources = Mock(), Mock()
    context.config().get_string.return_value = 'UTC'
    project = Mock()
    project.model_dump.return_value = dict(
        project_id='project-a',
        name='project-a',
        title='Project A',
        enable_budgets=True,
        budget={'budget_name': 'budget-a'},
    )
    context.projects.get_user_projects.return_value = SimpleNamespace(
        projects=[project]
    )
    context.aws_util().budgets_get_budget.return_value.model_dump.return_value = dict(
        budget_name='budget-a',
        budget_limit=dict(amount=100),
        actual_spend=dict(amount=10),
        forecasted_spend=dict(amount=90),
    )
    sources.read.return_value = dict(
        data(),
        project_records=[
            dict(
                project_id='project-b',
                enable_budgets=True,
                budget={'budget_name': 'budget-b'},
            )
        ],
    )
    service = InsightsService(context, sources)
    result = service.get_insights(request(), lambda: True, 'user-a')
    assert [r.project for r in result.budgets] == ['Project A']
    # the budget carries the reporting key, so a client can match it to the project row
    assert [r.project_id for r in result.budgets] == ['project-a']
    context.aws_util().budgets_get_budget.assert_called_once_with(
        budget_name='budget-a'
    )
    result.jobs.count = 999
    assert service.get_insights(request(), lambda: True, 'user-a').jobs.count == 1
    assert sources.read.call_count == 1
    service.get_insights(request(), lambda: True, 'user-b')
    assert sources.read.call_count == 2
    context.projects.get_user_projects.return_value = SimpleNamespace(projects=[])
    assert service.get_insights(request(), lambda: True, 'user-a').budgets == []
    assert sources.read.call_count == 3
    for key, (_, cached) in list(service._cache.items()):
        service._cache[key] = (0, cached)
    service.get_insights(request(), lambda: True, 'user-a')
    assert sources.read.call_count == 4
    with pytest.raises(exceptions.SocaException):
        service.get_insights(request(), lambda: False, 'user-a')
    assert sources.read.call_count == 4


@pytest.mark.parametrize('personal', [False, True])
def test_api_auth_and_identity(personal):
    cls = MyCostsAPI if personal else ReportingAPI
    api = cls.__new__(cls)
    api.insights = Mock()
    api.insights.get_insights.return_value = build(
        username='reader' if personal else None
    )
    call = invocation(
        'MyCosts.GetInsights' if personal else 'Reporting.GetInsights',
        allowed=True,
        payload=request().model_dump(),
    )
    call.is_authorized_user = lambda: True
    api.invoke(call)
    if personal:
        assert api.insights.get_insights.call_args.kwargs['username'] == 'reader'
        payload = call.success.call_args.args[0]
        assert all(
            'by_user' not in payload[section]
            for section in ('jobs', 'desktops', 'storage')
        )
    call.is_authenticated_user = lambda: False
    with pytest.raises(exceptions.SocaException):
        api.invoke(call)
    call.is_authenticated_user = lambda: True
    call.request_payload['username'] = 'user-b'
    if personal:
        with pytest.raises(exceptions.SocaException):
            api.invoke(call)
    else:
        api.invoke(call)
        assert api.insights.get_insights.call_args.kwargs['username'] == 'user-b'
        payload = call.success.call_args.args[0]
        assert all(
            'by_user' not in payload[section]
            for section in ('jobs', 'desktops', 'storage')
        )


def test_reporting_denies_non_reporting_user():
    api = ReportingAPI.__new__(ReportingAPI)
    api.insights = Mock()
    with pytest.raises(exceptions.SocaException):
        api.invoke(
            invocation('Reporting.GetInsights', payload={'period': 'this_month'})
        )
    api.insights.get_insights.assert_not_called()


def billed_context():
    config = SimpleNamespace(
        get_config=lambda key, default=None: (
            {
                'home': {
                    'provider': 'fsx_netapp_ontap',
                    'fsx_netapp_ontap': {'file_system_id': 'fs-a'},
                }
            }
            if key == 'shared-storage'
            else default
        ),
        get_float=lambda key, default=None: default,
    )
    context = Mock()
    context.config.return_value = config
    return context


def test_storage_is_the_billed_days_allocated_by_quota_share():
    value = data()
    value['projections'] = {'user-a': projection('99')}
    value['storage'] = [
        dict(
            date=day,
            filesystem_id='fs-a',
            complete=True,
            users=users,
            total_bytes=100,
        )
        for day, users in (
            ('2024-02-01', {'user-a': 20, 'user-b': 30}),
            ('2024-02-02', {'user-a': 40, 'user-b': 10}),
            ('2024-02-03', {'user-a': 50}),
            ('2024-01-31', {'user-a': 100}),
        )
    ]
    value['bills'] = dict(
        storage={
            '2024-02-01': {'use2-storage.saz_2n:ssd': 6, 'use2-backupusage': 4},
            '2024-02-02': {'use2-storage.saz_2n:ssd': 10},
        },
        compute={},
        billed_through='2024-02-02',
        modules={},
    )
    result = build(value, context=billed_context())
    # 2024-02-03 is not billed: pending, not estimated
    assert result.storage.cost == 10
    assert result.billed_through.isoformat() == '2024-02-02'
    assert {(c.category, c.cost) for c in result.storage.by_category} == {
        ('ssd', Decimal('8')),
        ('backups', Decimal('2')),
    }
    assert sum(d.cost for d in result.storage.daily_by_category) == 10
    assert result.storage.used_bytes == 50
    assert result.storage.by_user[0].cost == Decimal('6')
    assert build(value, 'user-a', billed_context()).storage.cost == 6


def test_job_and_desktop_rows_are_scaled_to_the_billed_spend():
    value = data()
    value['projections'] = {'user-a': projection('5'), 'user-b': projection('10')}
    value['bills'] = dict(
        storage={},
        compute={
            '2024-02-01': {
                'rows': [
                    ['scheduler', 'project-a', 'user-a', 2.0],
                    ['scheduler', 'project-a', 'user-b', 18.0],
                    # the scheduler host carries no owner: no one's job spend
                    ['scheduler', 'unknown', 'unknown', 100.0],
                ]
            }
        },
        billed_through='2024-02-01',
        modules={'jobs': 'scheduler', 'desktops': 'vdc'},
    )
    value['desktops'] = [
        {
            '_history': True,
            '_source': dict(
                idea_session_id='session-a',
                owner='user-a',
                project_id='project-a',
                instance_type='c7i.large',
                created_on='2024-01-31T23:00:00Z',
                stopped_on='2024-02-01T02:00:00Z',
                deleted_on='2024-02-01T03:00:00Z',
            ),
        }
    ]
    context = billed_context()
    context.aws_util().get_ec2_instance_type_unit_price.return_value = SimpleNamespace(
        ondemand=2
    )
    result = build(value, context=context)
    # two hours at 2 is the estimate; the billed desktop spend is 15
    assert result.desktops.by_project[0].cost == 15
    # the estimates (10 + 30) are scaled by 20 / 40
    assert result.jobs.cost == 20
    assert [r.cost for r in result.jobs.by_user] == [15, 5]
    assert result.jobs.costliest[0].cost == 15
    personal = build(value, 'user-a', billed_context())
    # user-a's estimate of 10 is scaled to their own billed 2
    assert personal.jobs.cost == 2


def owner_and_fleet(fleet_gate=None):
    """a cluster of user-a and user-b with a bill, served as the sources serve it"""
    value = data()
    value['projections'] = {'user-a': projection('5'), 'user-b': projection('10')}
    value['bills'] = dict(
        storage={},
        compute={
            '2024-02-01': {
                'rows': [
                    ['scheduler', 'project-a', 'user-a', 2.0],
                    ['scheduler', 'project-a', 'user-b', 18.0],
                ]
            }
        },
        billed_through='2024-02-01',
        modules={'jobs': 'scheduler', 'desktops': 'vdc'},
    )
    value['desktops'] = [
        {
            '_history': True,
            '_source': dict(
                idea_session_id='session-a',
                owner='user-a',
                project_id='project-a',
                instance_type='c7i.large',
                created_on='2024-01-31T23:00:00Z',
                stopped_on='2024-02-01T02:00:00Z',
                deleted_on='2024-02-01T03:00:00Z',
            ),
        }
    ]
    context = billed_context()
    context.config.return_value.get_string = lambda *args, **kwargs: 'UTC'
    context.aws_util().get_ec2_instance_type_unit_price.return_value = SimpleNamespace(
        ondemand=2
    )
    context.projects.get_user_projects.return_value = SimpleNamespace(projects=[])

    def read(period, deadline, username=None, insights=False):
        # a person's read holds only their own jobs, desktops and costs, as the sources do
        if username is None:
            if fleet_gate is not None:
                fleet_gate.wait(5)
            return copy.deepcopy(value)
        mine = copy.deepcopy(value)
        mine['jobs'] = [j for j in mine['jobs'] if j['_source']['owner'] == username]
        mine['desktops'] = [
            d for d in mine['desktops'] if d['_source']['owner'] == username
        ]
        mine['projections'] = {username: mine['projections'][username]}
        return mine

    stored = {}
    context.personal_costs_store.get.side_effect = lambda subject, record: stored.get(
        (subject, record)
    )
    context.personal_costs_store.put.side_effect = lambda subject, record, value: (
        stored.__setitem__((subject, record), value)
    )
    sources = Mock()
    sources.read.side_effect = read
    service = InsightsService(context, sources)
    service.budgets = lambda *args, **kwargs: []
    return service, sources, context, stored


def test_a_job_costs_the_same_for_its_owner_and_the_fleet(monkeypatch):
    """one cluster ratio scales every scope's rows; a person's gap to their bill is a line"""
    service, sources, context, _ = owner_and_fleet()
    mine = service.get_insights(request(), lambda: True, 'user-a')
    everyone = service.get_insights(request(), lambda: True)
    cost = {row.job_id: row.cost for row in everyone.jobs.costliest}
    # the fleet's ratio is 20 over 40: user-a's estimate of 10 is 5 on both pages
    assert [(row.job_id, row.cost) for row in mine.jobs.costliest] == [('1', cost['1'])]
    assert cost['1'] == 5
    # the total stays user-a's bill of 2; the line takes the rows to it
    assert mine.jobs.cost == 2
    assert (
        sum(row.cost for row in mine.jobs.by_project) + mine.jobs.billed_adjustment == 2
    )
    assert everyone.jobs.billed_adjustment is None
    # desktops follow the same rule: the session's project row matches the fleet's
    assert [r.cost for r in mine.desktops.by_project] == [
        r.cost for r in everyone.desktops.by_project
    ]
    assert (
        sum(r.cost for r in mine.desktops.by_project) + mine.desktops.billed_adjustment
        == mine.desktops.cost
        == 5
    )
    # the fleet build that answered the person's page is reused, not read again
    reads = sources.read.call_count
    service.get_insights(request(), lambda: True, 'user-b')
    assert sources.read.call_count == reads + 1
    # a personal summary's job rows take the same ratio, from the same build
    monkeypatch.setattr(insights_service, 'cost_explorer_active', lambda context: True)
    assert InsightsService(context, sources).job_ratio(period()) == 0.5
    assert sources.read.call_count == reads + 1


def fleet_reads(sources):
    return sum(
        1 for call in sources.read.call_args_list if not call.kwargs.get('username')
    )


def test_cold_pages_share_one_fleet_build_and_show_list_prices_meanwhile(monkeypatch):
    gate = threading.Event()
    service, sources, context, _ = owner_and_fleet(gate)
    monkeypatch.setattr(insights_service, 'FLEET_WAIT_SECONDS', 0.05)
    mine = service.get_insights(request(), lambda: True, 'user-a')
    # the page did not wait for the fleet: list prices, labelled, and never user-a's
    # own ratio (2 over 10) in place of the cluster's
    assert insights_service.CLUSTER_RATE in mine.unavailable
    assert [(row.job_id, row.cost) for row in mine.jobs.costliest] == [('1', 10)]
    assert mine.jobs.cost == 2 and mine.jobs.billed_adjustment == -8
    again = InsightsService(context, sources)
    again.budgets = service.budgets
    again.get_insights(request(), lambda: True, 'user-a')
    # a second cold page, from another service, shares the build still running
    assert fleet_reads(sources) == 1
    build = next(iter(insights_service._FLEET_BUILDS.values()))
    gate.set()
    build.result(timeout=5)
    warm = service.get_insights(request(), lambda: True, 'user-a')
    assert insights_service.CLUSTER_RATE not in warm.unavailable
    assert [(row.job_id, row.cost) for row in warm.jobs.costliest] == [('1', 5)]
    assert fleet_reads(sources) == 1


def test_a_warmed_ratio_serves_another_replica_without_a_fleet_build(monkeypatch):
    service, sources, context, stored = owner_and_fleet()
    monkeypatch.setattr(insights_service, 'cost_explorer_active', lambda context: True)
    service.warm_ratios()
    # the leader keeps the usual periods built and stored; on the 30th of a month, this month
    # and the last 30 days are the same dates and so one row
    now = datetime.now(timezone.utc)
    usual = {
        (found.start_date, found.end_date)
        for found in (
            resolve_period(ReportingPeriodRequest(period=name), 'UTC', now)
            for name in insights_service.WARM_PERIODS
        )
    }
    assert len(stored) == len(usual)
    service.fleet_build(period(), 'USD', 'UTC').result(timeout=5)
    builds = fleet_reads(sources)
    # another replica: nothing in its process, the stored ratio is read
    insights_service._FLEET_RATIOS.clear()
    replica = InsightsService(context, sources)
    replica.budgets = service.budgets
    mine = replica.get_insights(request(), lambda: True, 'user-a')
    assert [(row.job_id, row.cost) for row in mine.jobs.costliest] == [('1', 5)]
    assert replica.job_ratio(period()) == 0.5
    assert fleet_reads(sources) == builds
    # a stored ratio older than an hour is not trusted
    for value in stored.values():
        value['as_of'] -= insights_service.STORED_RATIO_SECONDS + 1
    insights_service._FLEET_RATIOS.clear()
    assert replica.stored_ratios(('2024-02-01', '2024-02-29', 'UTC', 'USD')) is None


def test_period_bounds_are_cluster_timezone_days():
    """A job that ended 20:09 on Nov 30 in Los Angeles (04:09 Dec 1 UTC) is not a December job"""
    value = data()
    december = resolve_period(
        ReportingPeriodRequest(period='this_month'),
        'America/Los_Angeles',
        datetime(2026, 12, 16, 20, tzinfo=timezone.utc),
    )
    value['jobs'] = [job('nov30'), job('dec1')]
    value['jobs'][0]['_source'].update(end_time='2026-12-01T04:09:00Z')
    value['jobs'][1]['_source'].update(end_time='2026-12-01T08:00:00Z')
    result = InsightsService(Mock()).build(
        value, december, 'USD', 'America/Los_Angeles', time.monotonic() + 30
    )
    assert [row.job_id for row in result.jobs.costliest] == ['dec1']
    assert result.jobs.count == 1


def test_us_cluster_keys_jobs_on_the_utc_day_of_their_bill():
    """20:00 in New York on Feb 1 is Feb 2 UTC: the job pairs with Feb 2's bill"""
    value = data()
    selected = resolve_period(
        request(), 'America/New_York', datetime(2024, 3, 1, 12, tzinfo=timezone.utc)
    )
    value['jobs'] = value['jobs'][:1]
    value['jobs'][0]['_source'].update(
        start_time='2024-02-02T00:00:00Z', end_time='2024-02-02T01:00:00Z'
    )
    value['bills'] = dict(
        compute={'2024-02-01': {'rows': [['scheduler', 'p', 'user-a', 4.0]]}},
        storage={},
        billed_through='2024-02-01',
        modules={'jobs': 'scheduler'},
    )
    result = InsightsService(Mock()).build(
        value, selected, 'USD', 'America/New_York', time.monotonic() + 30
    )
    assert result.jobs.count == 1
    assert result.jobs.daily_by_project[0].date.isoformat() == '2024-02-02'
    # Feb 2 is not billed: the job is pending, so it is in no total and keeps its estimate
    assert result.jobs.cost is None
    assert result.jobs.daily_by_project[0].cost == result.jobs.costliest[0].cost == 10
    value['bills']['compute']['2024-02-02'] = {
        'rows': [['scheduler', 'p', 'user-a', 5.0]]
    }
    value['bills']['billed_through'] = '2024-02-02'
    result = InsightsService(Mock()).build(
        value, selected, 'USD', 'America/New_York', time.monotonic() + 30
    )
    # the ratio is the billed spend (4 + 5) over the billed days' estimate (10)
    assert result.jobs.cost == 9


def test_desktop_top_ten_users_uses_period_totals():
    value = data()
    value['projections'] = {f'user-{i:02}': projection(str(i)) for i in range(12)}
    result = build(value)
    named = [p for p in result.desktops.daily_top_users if p.user != 'Other']
    assert len(named) == 10
    assert {p.user for p in named} == {f'user-{i:02}' for i in range(2, 12)}


def test_budget_sort_missing_and_shared_budget_fetch_once():
    context = Mock()
    values = [
        dict(
            budget_name='budget-a',
            budget_limit=dict(amount=100),
            actual_spend=dict(amount=10),
            forecasted_spend=dict(amount=90),
        ),
        dict(
            budget_name='budget-b',
            budget_limit=dict(amount=100),
            actual_spend=dict(amount=10),
            forecasted_spend=dict(amount=120),
        ),
        dict(budget_name='budget-c', is_missing=True),
    ]
    context.aws_util().budgets_get_budget.side_effect = [
        Mock(model_dump=Mock(return_value=v)) for v in values
    ]
    projects = [
        dict(
            project_id=f'project-{i}',
            enable_budgets=True,
            budget=dict(budget_name=name),
        )
        for i, name in enumerate(['budget-a', 'budget-b', 'budget-c', 'budget-a'])
    ]
    rows = InsightsService(context).budgets(projects, 'USD', time.monotonic() + 30)
    assert [r.pct_at_forecast for r in rows] == [120, 90, 90]
    assert context.aws_util().budgets_get_budget.call_count == 3


def test_sources_fetch_retained_storage_and_scope_job_query():
    import json
    from ideadatamodel import constants
    from ideaclustermanager.app.reporting.reporting_sources import ReportingSources

    context = Mock()
    context.config().is_module_enabled.side_effect = lambda module: (
        module == constants.MODULE_SCHEDULER
    )
    context.accounts.list_users.return_value = SimpleNamespace(
        listing=[], paginator=None
    )
    context.projects.list_projects.return_value = SimpleNamespace(
        listing=[], paginator=None
    )
    context.personal_costs_store.table.scan.return_value = {'Items': []}
    context.personal_costs_store.records.return_value = [
        dict(
            record='share:2024-02-01:fs-a',
            payload=json.dumps(dict(filesystem_id='fs-a', total_bytes=100)),
        ),
        dict(record='share:2024-01-31:fs-a', payload='{}'),
    ]
    context.personal_costs_store.resolve_source.side_effect = lambda subject, value: (
        value
    )
    sources = ReportingSources(context)
    sources.search = Mock(return_value=[])
    result = sources.read(
        period(), time.monotonic() + 30, username='user-a', insights=True
    )
    query = sources.search.call_args.args[1]
    assert {'term': {'owner.raw': 'user-a'}} in query['bool']['filter']
    assert {
        'params',
        'execution_hosts',
        'estimated_bom_cost',
        'scaling_mode',
        'provisioning_options',
    } <= set(sources.search.call_args.kwargs['fields'])
    assert result['storage'] == [
        dict(date='2024-02-01', filesystem_id='fs-a', total_bytes=100)
    ]


def test_missing_job_cost_stays_null_and_excludes_cost_rankings():
    value = data()
    value['jobs'] = [job()]
    value['jobs'][0]['_source']['estimated_bom_cost']['price_unavailable'] = True
    result = build(value).jobs
    assert result.count == 1
    assert result.cost is result.savings is result.wasted_cost is None
    assert result.costliest == result.by_queue == []
    assert len(result.least_efficient) == 1


def test_system_users_group_before_ranking_without_affecting_personal_scope():
    value = data()
    owners = ['root', 'uid:1001', '1002', 'scientist-a']
    value['jobs'] = [
        job(str(i), owner=owner, cost='10') for i, owner in enumerate(owners)
    ]
    value['projections'] = {owner: projection('5') for owner in owners}
    value['storage'] = [
        dict(
            date='2024-02-02',
            filesystem_id='fs-a',
            complete=True,
            users={owner: 10 for owner in owners},
        )
    ]
    result = build(value)
    assert [(r.name, r.cost, r.count) for r in result.jobs.by_user] == [
        ('System', 30, 3),
        ('scientist-a', 10, 1),
    ]
    assert result.desktops.by_user[0].name == 'System'
    assert result.desktops.by_user[0].cost == 15
    assert result.storage.by_user[0].name == 'System'
    assert result.storage.by_user[0].bytes == 30
    personal = build(value, 'root')
    assert personal.jobs.count == 1
    assert personal.jobs.costliest[0].owner == 'root'
    assert personal.jobs.costliest[0].requested_cores == 4
    assert personal.jobs.costliest[0].used_cores == 2


def test_storage_total_matches_latest_measured_tiers():
    value = data()
    value['storage'] = [
        dict(
            date='2024-02-02',
            filesystem_id='fs-a',
            complete=True,
            users={'scientist-a': 10},
            ssd_bytes=20,
            capacity_pool_bytes=30,
        )
    ]
    result = build(value)
    assert (
        result.storage.used_bytes
        == sum(row.bytes for row in result.storage.tier_daily)
        == 50
    )


def test_a_zero_forecast_with_spend_is_no_forecast():
    row = budget_row(
        'project-a',
        dict(
            budget_name='budget-a',
            budget_limit=dict(amount=100.0),
            actual_spend=dict(amount=90.0),
            forecasted_spend=dict(amount=0.0),
        ),
        'USD',
    )
    assert row['status'] == 'watch'
    assert row['forecast'] is None
    assert row['headroom'] is None


@pytest.mark.parametrize('spent,limit', [(100, 100), (101, 100), (0, 0)])
@pytest.mark.parametrize('forecast', [None, 0, 90])
def test_actual_budget_limit_is_over_without_forecast_support(spent, limit, forecast):
    row = budget_row(
        'project-a',
        dict(
            budget_name='budget-a',
            budget_limit=dict(amount=limit),
            actual_spend=dict(amount=spent),
            forecasted_spend=dict(amount=forecast),
        ),
        'USD',
    )
    assert row['status'] == 'over'


@pytest.mark.parametrize('stage', ['read', 'build', 'budgets'])
def test_insights_builds_do_not_hold_the_cache_lock(stage):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    context, sources = Mock(), Mock()
    context.config().get_string.return_value = 'UTC'
    context.projects.get_user_projects.return_value = SimpleNamespace(projects=[])
    sources.read.return_value = data()
    service = InsightsService(context, sources)
    entered, release = Event(), Event()
    target = sources if stage == 'read' else service
    original = getattr(target, stage)

    def blocked(*args, **kwargs):
        if not entered.is_set():
            entered.set()
            assert release.wait(5)
        return original(*args, **kwargs)

    setattr(target, stage, blocked)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(service.get_insights, request(), lambda: True, 'user-a')
        try:
            assert entered.wait(5)
            second = pool.submit(
                service.get_insights, request(), lambda: True, 'user-b'
            )
            assert second.result(timeout=2).jobs.count == 1
        finally:
            release.set()
        assert first.result(timeout=2).jobs.count == 1


@pytest.mark.parametrize('wait', ['membership', 'cache'])
def test_insights_deadline_includes_membership_and_cache_wait(monkeypatch, wait):
    context, sources = Mock(), Mock()
    context.config().get_string.return_value = 'UTC'
    clock = [0]
    monkeypatch.setattr(time, 'monotonic', lambda: clock[0])

    def memberships(*args):
        if wait == 'membership':
            clock[0] = 1000
        return SimpleNamespace(projects=[])

    class WaitingLock:
        def __enter__(self):
            clock[0] = 1000

        def __exit__(self, *args):
            pass

    context.projects.get_user_projects.side_effect = memberships
    service = InsightsService(context, sources)
    if wait == 'cache':
        service._lock = WaitingLock()
    with pytest.raises(exceptions.SocaException) as error:
        service.get_insights(request(), lambda: True, 'user-a')
    assert error.value.error_code == 'REPORT_TIMEOUT'
    sources.read.assert_not_called()


@pytest.mark.parametrize('username', ['user-a', None])
def test_sources_scope_projection_desktop_and_history_reads(username):
    import json
    from boto3.dynamodb.conditions import Key
    from ideaclustermanager.app.reporting.reporting_sources import ReportingSources

    context = Mock()
    context.config().is_module_enabled.return_value = True
    context.accounts.list_users.return_value = SimpleNamespace(
        listing=[], paginator=None
    )
    context.projects.list_projects.return_value = SimpleNamespace(
        listing=[], paginator=None
    )
    head = dict(
        subject='user-a', record='head', payload=json.dumps({'parts': {'costs': 0}})
    )
    context.personal_costs_store.records.return_value = [head]
    context.personal_costs_store.head_subjects.return_value = None
    context.personal_costs_store.table.scan.return_value = {'Items': [head]}
    history = context.aws().dynamodb_table().Table.return_value
    read = history.query if username else history.scan
    read.side_effect = [
        {
            'Items': [{'owner': 'user-a'}],
            'LastEvaluatedKey': {'owner': 'user-a', 'session_id': '1'},
        },
        {'Items': [{'owner': 'user-a'}]},
    ]
    sources = ReportingSources(context)
    sources.search = Mock(return_value=[])
    sources.projection = Mock(return_value=projection('5'))
    result = sources.read(period(), time.monotonic() + 30, username=username)
    assert result['coverage']['projections'] == 'ready'
    assert len(result['desktops']) == 2
    assert read.call_count == 2
    assert read.call_args.kwargs['ExclusiveStartKey']['session_id'] == '1'
    query = sources.search.call_args_list[1].args[1]
    if username:
        context.personal_costs_store.records.assert_called_once_with(username, 'head')
        context.personal_costs_store.table.scan.assert_not_called()
        history.scan.assert_not_called()
        assert read.call_args.kwargs['KeyConditionExpression'] == Key('owner').eq(
            username
        )
        assert {'term': {'owner.raw': username}} in query['bool']['filter']
    else:
        context.personal_costs_store.records.assert_not_called()
        history.query.assert_not_called()
        assert 'match_all' not in str(query)


@pytest.mark.parametrize('allowed', [False, True])
def test_reporting_filter_uses_shared_capability_and_scoped_cache(allowed):
    context, sources = Mock(), Mock()
    context.config().get_string.return_value = 'UTC'
    context.projects.get_user_projects.return_value = SimpleNamespace(projects=[])
    sources.read.return_value = dict(
        data(),
        projections={
            'user-a': projection('5'),
            'user-b': projection('10'),
        },
    )
    api = ReportingAPI.__new__(ReportingAPI)
    api.insights = InsightsService(context, sources)
    call = invocation(
        'Reporting.GetInsights',
        allowed=allowed,
        payload=dict(request().model_dump(), username='user-a'),
    )
    call.is_administrator = Mock(side_effect=AssertionError('Secondary role decision'))
    call.is_manager = Mock(side_effect=AssertionError('Secondary role decision'))
    if not allowed:
        with pytest.raises(exceptions.SocaException) as error:
            api.invoke(call)
        assert error.value.error_code == 'UNAUTHORIZED_ACCESS'
        sources.read.assert_not_called()
        return
    for username, cost, count in [
        ('user-a', '10.0000', 1),
        ('user-b', '30.0000', 2),
        ('user-a', '10.0000', 2),
        (None, '40.0000', 3),
        ('unknown-user', None, 4),
    ]:
        call.request_payload['username'] = username
        api.invoke(call)
        payload = call.success.call_args.args[0]
        assert payload['jobs']['cost'] == cost
        assert sources.read.call_count == count
        assert all(
            ('by_user' in payload[section]) == (username is None)
            for section in ('jobs', 'desktops', 'storage')
        )
    assert payload['jobs']['count'] == 0
    assert payload['jobs']['costliest'] == payload['budgets'] == []
    assert payload['desktops']['cost'] is payload['storage']['cost'] is None
    assert sources.read.call_args.kwargs['username'] == 'unknown-user'
    call.can_read_reporting.return_value = False
    with pytest.raises(exceptions.SocaException):
        api.invoke(call)
    assert sources.read.call_count == 4


def desktop(identity, owner, instance='g6.xlarge', project='project-a'):
    return {
        '_id': identity,
        '_source': dict(
            idea_session_id=identity,
            name=f'Desktop {identity}',
            owner=owner,
            project_id=project,
            state='READY',
            server=dict(instance_type=instance),
            created_on='2024-02-01T00:00:00Z',
            updated_on='2024-02-01T00:00:00Z',
        ),
    }


def activity(day, **sessions):
    return dict(
        date=day,
        sessions={
            key: dict(owner=owner, instance_type=instance, checks=checks, idle=idle)
            for key, (owner, instance, checks, idle) in sessions.items()
        },
    )


def idle_data():
    value = data()
    value['desktops'] = [
        desktop('a', 'user-a'),
        desktop('b', 'user-b', instance='t3.unpriced'),
        desktop('c', 'user-a'),
    ]
    value['desktop_activity'] = [
        activity('2024-02-01', a=('user-a', 'g6.xlarge', 8, 6)),
        activity(
            '2024-02-02',
            a=('user-a', 'g6.xlarge', 4, 0),
            b=('user-b', 't3.unpriced', 4, 4),
        ),
        # outside the period
        activity('2024-03-01', a=('user-a', 'g6.xlarge', 48, 48)),
    ]
    return value


def priced_context():
    context = Mock()
    context.aws_util().get_ec2_instance_type_unit_price.side_effect = lambda instance: (
        SimpleNamespace(ondemand=2) if instance == 'g6.xlarge' else None
    )
    return context


def test_desktop_idle_time_cost_and_rows():
    result = build(idle_data(), context=priced_context()).desktops
    # c has no checks: unknown, never counted as in use
    assert result.desktops_with_activity == 2
    assert result.count == 3
    assert result.checked_hours == 8
    assert result.idle_hours == 5
    # 3 idle hours of a at 2/hour; b has no price, so its hours count and its cost does not
    assert result.idle_cost == Decimal('6')
    assert [(r.name, r.cost) for r in result.idle_by_user] == [('user-a', 6)]
    assert [(r.name, r.cost) for r in result.idle_by_project] == [('project-a', 6)]
    rows = {row.idea_session_id: row for row in result.least_efficient}
    assert rows['a'].checked_hours == 6 and rows['a'].idle_hours == 3
    assert rows['a'].idle_pct == 50 and rows['a'].name == 'Desktop a'
    assert rows['b'].idle_cost is None and rows['b'].idle_pct == 100
    assert 'c' not in rows


def test_desktop_idle_count_is_taken_before_the_list_is_cut():
    value = idle_data()
    names = [f'd{i}' for i in range(30)]
    value['desktops'] = [desktop(name, 'user-a') for name in names]
    value['desktop_activity'] = [
        activity(
            '2024-02-01', **{name: ('user-a', 'g6.xlarge', 4, 2) for name in names}
        )
    ]
    result = build(value, context=priced_context()).desktops
    assert len(result.least_efficient) == 25
    assert result.idle_desktops == 30


def test_desktop_idle_scope_hides_other_users():
    personal = build(idle_data(), 'user-a', context=priced_context()).desktops
    assert personal.desktops_with_activity == 1
    assert personal.idle_hours == 3
    assert personal.idle_by_user == []
    assert {row.owner for row in personal.least_efficient} == {'user-a'}


def test_desktop_idle_absent_without_checks():
    value = idle_data()
    value['desktop_activity'] = []
    result = build(value, context=priced_context())
    desktops = result.desktops
    assert desktops.desktops_with_activity == 0
    assert desktops.idle_hours is desktops.checked_hours is desktops.idle_cost is None
    assert desktops.least_efficient == desktops.idle_by_project == []
    wire = result.model_dump(mode='json')['desktops']
    assert wire['idle_cost'] is None and wire['least_efficient'] == []


def test_desktop_idle_wire_shape():
    wire = build(idle_data(), context=priced_context()).model_dump(mode='json')[
        'desktops'
    ]
    assert wire['idle_cost'] == '6.0000'
    assert set(wire['least_efficient'][0]) == {
        'idea_session_id',
        'name',
        'owner',
        'project',
        'instance_type',
        'checked_hours',
        'idle_hours',
        'idle_pct',
        'idle_cost',
    }


def test_sources_read_desktop_activity_for_the_period_and_owner_only():
    import json
    from ideaclustermanager.app.reporting.reporting_sources import ReportingSources

    context = Mock()
    context.config().is_module_enabled.return_value = True
    context.accounts.list_users.return_value = SimpleNamespace(
        listing=[], paginator=None
    )
    context.projects.list_projects.return_value = SimpleNamespace(
        listing=[], paginator=None
    )
    context.aws().dynamodb_table().Table.return_value.query.return_value = {'Items': []}
    store = context.personal_costs_store
    sessions = dict(
        a=dict(owner='user-a', checks=2, idle=1),
        b=dict(owner='user-b', checks=2, idle=2),
    )

    def records(subject, first, last=None):
        if first.startswith('idle:'):
            return [
                dict(
                    record='idle:2024-02-03',
                    payload=json.dumps(dict(sessions=sessions)),
                )
            ]
        return []

    store.records.side_effect = records
    store.resolve_source.side_effect = lambda subject, value: value
    sources = ReportingSources(context)
    sources.search = Mock(return_value=[])
    sources.projection = Mock(return_value=projection('5'))
    result = sources.read(
        period(), time.monotonic() + 30, username='user-a', insights=True
    )
    assert result['coverage']['desktop_activity'] == 'ready'
    assert result['desktop_activity'] == [
        dict(date='2024-02-03', sessions=dict(a=sessions['a']))
    ]
    store.records.assert_any_call('!collector', 'idle:2024-02-01', 'idle:2024-02-29')


def test_insights_job_cost_agrees_with_the_reporting_summary():
    """the Summary tile and Insights read the same spend for the same jobs"""
    from ideaclustermanager.app.reporting.reporting_service import job_values

    value = data()
    value['jobs'][1]['_source']['estimated_bom_cost']['line_items'].append(
        dict(service='aws.ebs', total_price=dict(amount='1.5', unit='USD'))
    )
    summary = sum(job_values(hit['_source'], 'USD')['cost'] for hit in value['jobs'])
    assert build(value).jobs.cost == summary == Decimal('41.5')


def test_a_source_that_failed_is_named_and_a_priceless_job_is_counted():
    value = data()
    value['coverage'] = {'jobs': 'unavailable', 'storage': 'ready'}
    priceless = job('2')
    priceless['_source']['estimated_bom_cost'] = None
    value['jobs'] = [job('1'), priceless]
    result = build(value)
    assert result.unavailable == ['jobs']
    assert result.jobs.count == 2
    assert result.jobs.unpriced == 1


def test_desktop_costs_say_how_far_back_they_go_and_which_days_are_missing():
    value = data()
    value['projections'] = {
        'user-a': dict(
            costs=dict(
                currency='USD',
                timezone='UTC',
                current=dict(
                    desktops=dict(
                        daily=[
                            dict(date='2024-02-10', amount=5.0, status='ready'),
                            dict(date='2024-02-11', amount=None, status='unavailable'),
                        ]
                    )
                ),
            )
        )
    }
    result = build(value)
    assert str(result.desktops.available_from) == '2024-02-10'
    assert result.desktops.missing_days == 1


def budget_service(budgets_get_budget):
    context = Mock()
    context.aws_util.return_value.budgets_get_budget = budgets_get_budget
    return InsightsService(context, sources=Mock())


def test_a_project_with_budgets_turned_off_is_not_reported():
    read = Mock(
        return_value=Mock(
            model_dump=Mock(
                return_value=dict(
                    budget_name='b',
                    budget_limit=dict(amount=100.0, unit='USD'),
                    actual_spend=dict(amount=10.0, unit='USD'),
                    forecasted_spend=dict(amount=20.0, unit='USD'),
                )
            )
        )
    )
    service = budget_service(read)
    rows = service.budgets(
        [dict(project_id='p', enable_budgets=False, budget=dict(budget_name='b'))],
        'USD',
        time.monotonic() + 60,
    )
    assert rows == []
    read.assert_not_called()


def test_one_budget_read_failure_does_not_take_the_report_down():
    service = budget_service(Mock(side_effect=RuntimeError('ThrottlingException')))
    result = SimpleNamespace(unavailable=[])
    rows = service.budgets(
        [dict(project_id='p', enable_budgets=True, budget=dict(budget_name='b'))],
        'USD',
        time.monotonic() + 60,
        result,
    )
    assert rows == []
    assert result.unavailable == ['budgets']


def test_no_forecast_near_the_limit_is_not_within_budget():
    value = dict(
        budget_name='b',
        budget_limit=dict(amount=100, unit='USD'),
        actual_spend=dict(amount=99, unit='USD'),
    )
    assert budget_row('project-a', value, 'USD')['status'] == 'watch'


def test_daily_desktop_chart_adds_up_when_more_than_ten_people_have_costs():
    value = data()
    value['projections'] = {
        f'user-{index:02d}': dict(
            costs=dict(
                currency='USD',
                timezone='UTC',
                current=dict(
                    desktops=dict(
                        daily=[dict(date='2024-02-10', amount=1.0, status='ready')]
                    )
                ),
            )
        )
        for index in range(30)
    }
    result = build(value)
    assert (
        sum(point.cost for point in result.desktops.daily_top_users)
        == result.desktops.cost
    )
    assert any(point.user == 'Other' for point in result.desktops.daily_top_users)


def test_desktop_ratio_is_the_billed_days_over_their_own_estimate():
    value = data()
    value['projections'] = {'user-a': projection('15')}
    value['bills'] = dict(
        storage={},
        compute={'2024-02-01': {'rows': []}},
        billed_through='2024-02-01',
        modules={'jobs': 'scheduler', 'desktops': 'vdc'},
    )
    value['desktops'] = [
        {
            '_history': True,
            '_source': dict(
                idea_session_id='session-a',
                owner='user-a',
                project_id='project-a',
                instance_type='c7i.large',
                created_on='2024-02-01T00:00:00Z',
                stopped_on='2024-02-03T00:00:00Z',
                deleted_on='2024-02-03T01:00:00Z',
            ),
        }
    ]
    context = billed_context()
    context.aws_util().get_ec2_instance_type_unit_price.return_value = SimpleNamespace(
        ondemand=2
    )
    result = build(value, context=context)
    assert result.desktops.hours == 48
    # billed 15 over the billed day's estimate (24 h at 2), applied to that day only:
    # Feb 2 is pending and in no total
    assert result.desktops.by_project[0].cost == 15


def test_without_a_bill_rows_take_the_effective_rate_and_are_marked(monkeypatch):
    monkeypatch.setattr(insights_service, 'fallback_multiplier', lambda context: 0.5)
    result = build(data())
    assert result.fallback_estimate is True
    # the list-price estimates (10 + 30) at half the rate
    assert result.jobs.cost == 20
    monkeypatch.setattr(insights_service, 'fallback_multiplier', lambda context: 1.0)
    value = data()
    value['bills'] = dict(
        storage={},
        compute={'2024-02-01': {'rows': [['scheduler', 'p', 'user-a', 8.0]]}},
        billed_through='2024-02-01',
        modules={'jobs': 'scheduler'},
    )
    billed = build(value)
    # with the bill, the bill wins and nothing is marked
    assert billed.fallback_estimate is False and billed.jobs.cost == 8


def budget(unit, limit='300', forecast='240', first=None, last=None):
    return dict(
        budget_name='budget-a',
        budget_limit=dict(amount=limit),
        actual_spend=dict(amount='100'),
        forecasted_spend=dict(amount=forecast),
        time_unit=unit,
        time_period_start=first,
        time_period_end=last,
    )


@pytest.mark.parametrize(
    'unit,monthly_limit,monthly_forecast,start,end',
    [
        ('MONTHLY', '300', '240', '2024-02-01', '2024-02-29'),
        ('QUARTERLY', '100', '80', '2024-01-01', '2024-03-31'),
        ('ANNUALLY', '25', '20', '2024-01-01', '2024-12-31'),
    ],
)
def test_budgets_carry_their_time_unit_and_a_monthly_equivalent(
    unit, monthly_limit, monthly_forecast, start, end
):
    row = budget_row(
        'project-a', budget(unit, first='2020-01-01'), 'USD', today=date(2024, 2, 15)
    )
    assert row['time_unit'] == unit
    assert row['monthly_limit'] == Decimal(monthly_limit)
    assert row['monthly_forecast'] == Decimal(monthly_forecast)
    assert (row['period_start'].isoformat(), row['period_end'].isoformat()) == (
        start,
        end,
    )
    # 1200 a period is 1200, 400 or 100 a month
    assert (
        insights_service.monthly_equivalent(Decimal(1200), unit)
        == Decimal(1200) * Decimal(monthly_limit) / 300
    )


def test_budget_periods_repeat_from_the_budget_start():
    today = date(2024, 2, 15)
    period = insights_service.budget_period
    # an annual budget started mid year runs July to June
    assert period('ANNUALLY', '2023-07-01', None, today) == (
        date(2023, 7, 1),
        date(2024, 6, 30),
    )
    assert period('QUARTERLY', '2023-11-01', None, today) == (
        date(2024, 2, 1),
        date(2024, 4, 30),
    )
    # the budget's own end date caps the period
    assert period('MONTHLY', '2024-01-01', '2024-02-20', today)[1] == date(2024, 2, 20)
    assert period('CUSTOM', '2024-01-10', '2024-03-10', today) == (
        date(2024, 1, 10),
        date(2024, 3, 10),
    )
    assert period(None, None, None, today) == (None, None)


def test_a_budget_without_a_known_unit_has_no_monthly_equivalent():
    for unit in (None, 'CUSTOM', 'FORTNIGHTLY'):
        row = budget_row('project-a', budget(unit), 'USD', today=date(2024, 2, 15))
        assert row['monthly_limit'] is None and row['monthly_forecast'] is None
        # the budget is still reported, as before
        assert row['limit'] == 300 and row['status'] == 'ok'
    assert budget_row('project-a', budget('FORTNIGHTLY'), 'USD')['time_unit'] is None


def test_efficiency_and_unused_core_spend_cover_the_same_jobs():
    """a pending job in the efficiency tile and not in the waste sentence read as X of X"""
    value = data()
    # user-a's job (50% CPU) ends on the billed day; user-b's (100%) on a pending one
    value['jobs'][1]['_source'].update(
        start_time='2024-02-02T00:00:00Z', end_time='2024-02-02T01:00:00Z'
    )
    value['bills'] = dict(
        storage={},
        compute={'2024-02-01': {'rows': [['scheduler', 'project-a', 'user-a', 10.0]]}},
        billed_through='2024-02-01',
        modules={'jobs': 'scheduler'},
    )
    jobs = build(value).jobs
    assert jobs.count == 2
    assert jobs.jobs_with_efficiency == 1
    assert jobs.wasted_cost == 5 and jobs.efficiency_cost == 10
    assert jobs.wasted_cost < jobs.efficiency_cost
    # the share of spend on unused cores is what the efficiency tile leaves over
    assert 1 - jobs.wasted_cost / jobs.efficiency_cost == Decimal(
        str(jobs.cpu_efficiency_pct / 100)
    )
    assert jobs.cpu_efficiency_pct == jobs.cpu_efficiency_weighted_pct == 50
    assert jobs.wasted_core_hours == 2
    # the pending job is still listed, at its estimate
    assert {row.job_id for row in jobs.costliest} == {'1', '2'}


def orphan_data():
    value = data()
    value['coverage'] = {'accounts': 'ready'}
    value['users'] = {'user-a': 'user-a', 'user-off': 'user-off'}
    value['accounts'] = {'user-a', 'user-off'}
    value['disabled_users'] = {'user-off'}
    value['storage'] = [
        dict(
            date='2024-02-01',
            filesystem_id='fs-a',
            complete=True,
            total_bytes=100,
            daily_rate=1,
            users={'user-a': 10, 'user-gone': 20, 'user-off': 30, 'root': 5},
        )
    ]
    return value


def volume(identity, owner, created, size=100):
    return dict(
        VolumeId=identity,
        VolumeType='gp3',
        Size=size,
        CreateTime=created,
        Tags=[
            dict(Key='Name', Value=f'{owner} desktop'),
            dict(Key='idea:JobOwner', Value=owner),
        ],
    )


def orphan_context(volumes=(), fails=False):
    context = Mock()
    paginate = context.aws().ec2().get_paginator().paginate
    if fails:
        paginate.side_effect = RuntimeError('AccessDenied')
    else:
        paginate.return_value = [dict(Volumes=list(volumes))]
    return context


def build_orphans(context, value=None, username=None):
    service = InsightsService(context)
    service._disk_pricing = SimpleNamespace(_volume_price=lambda volume_type: 0.08)
    return service.build(
        value or orphan_data(), period(), 'USD', 'UTC', time.monotonic() + 30, username
    )


def test_orphaned_storage_is_detached_disks_and_departed_accounts_data():
    context = orphan_context(
        [
            volume('vol-1', 'user-gone', '2024-01-01T00:00:00Z'),
            volume('vol-2', 'user-a', '2024-02-15T00:00:00Z'),
            # created after the period: it cost nothing in it
            volume('vol-3', 'user-a', '2024-03-02T00:00:00Z'),
        ]
    )
    orphaned = build_orphans(context).storage.orphaned
    assert [(item.kind, item.name) for item in orphaned.items] == [
        ('desktop_disk', 'user-gone desktop'),
        ('desktop_disk', 'user-a desktop'),
        ('user_storage', 'user-off'),
        ('user_storage', 'user-gone'),
    ]
    disks = {item.name: item for item in orphaned.items if item.kind == 'desktop_disk'}
    # 100 GB at 0.08 a GB-month: the whole of February, then its last 15 of 29 days
    assert disks['user-gone desktop'].cost == Decimal('8')
    assert disks['user-a desktop'].cost == Decimal('4.1379')
    assert all(item.estimate for item in disks.values())
    stored = {
        item.owner: item for item in orphaned.items if item.kind == 'user_storage'
    }
    # no bill: user storage is the list-price estimate too
    assert stored['user-off'].bytes == 30 and stored['user-off'].estimate is True
    assert stored['user-gone'].cost == Decimal('0.2')
    assert orphaned.cost == Decimal('12.6379')
    assert orphaned.bytes == 2 * 100 * 1024**3 + 50
    # active accounts and system owners are not orphaned
    assert {item.owner for item in orphaned.items} == {
        'user-gone',
        'user-a',
        'user-off',
    }
    filter_ = context.aws().ec2().get_paginator().paginate.call_args.kwargs['Filters']
    assert {'Name': 'status', 'Values': ['available']} in filter_


def test_orphaned_storage_is_scoped_to_the_user_asked_about():
    context = orphan_context([volume('vol-1', 'user-gone', '2024-01-01T00:00:00Z')])
    value = orphan_data()
    # the sources add a deleted owner of stored costs to the names, never to the accounts
    value['users'] = {'user-gone': 'user-gone'}
    value['accounts'] = set()
    orphaned = build_orphans(context, value, 'user-gone').storage.orphaned
    assert {item.owner for item in orphaned.items} == {'user-gone'}
    assert {item.kind for item in orphaned.items} == {'desktop_disk', 'user_storage'}


def test_orphaned_storage_is_unknown_when_a_source_cannot_be_read():
    assert build_orphans(orphan_context(fails=True)).storage.orphaned is None
    value = orphan_data()
    value['coverage'] = {'accounts': 'unavailable'}
    # without the accounts list everyone would look deleted
    assert build_orphans(orphan_context(), value).storage.orphaned is None
    # nothing orphaned is an empty answer, not an unknown one
    value = orphan_data()
    value['storage'] = []
    empty = build_orphans(orphan_context(), value).storage.orphaned
    assert empty.items == [] and empty.cost is None and empty.bytes == 0


def test_a_project_filter_narrows_jobs_and_keeps_the_bill_ratio():
    value = data()
    value['jobs'][1]['_source']['project'] = 'project-b'
    value['projections'] = {'user-a': projection('5')}
    value['bills'] = dict(
        storage={},
        compute={
            '2024-02-01': {
                'rows': [
                    ['scheduler', 'project-a', 'user-a', 8.0],
                    ['scheduler', 'project-b', 'user-b', 12.0],
                ]
            }
        },
        billed_through='2024-02-01',
        modules={'jobs': 'scheduler'},
    )
    whole = build(value)
    scoped = InsightsService(Mock()).build(
        value, period(), 'USD', 'UTC', time.monotonic() + 30, project='project-b'
    )
    assert scoped.jobs.count == 1
    # project-b's job at the ratio of the whole bill (20 over the estimates of 40)
    assert [r.cost for r in scoped.jobs.by_project] == [15]
    assert scoped.jobs.costliest[0].cost == 15
    assert [(r.name, r.cost) for r in whole.jobs.by_project] == [
        ('project-b', 15),
        ('project-a', 5),
    ]
    assert [r.job_id for r in scoped.jobs.costliest] == ['2']
    # desktop and storage spend is not attributed to projects yet
    assert scoped.desktops.cost is None and whole.desktops.cost == 5
    assert scoped.storage.cost is None
    assert scoped.notes == [insights_service.PROJECT_NOTE]
    assert whole.notes == []


def test_a_project_and_a_person_reconcile_their_job_rows_to_the_bill():
    """rows keep the cluster's ratio; an Adjustment to billed takes them to the bill"""
    value = data()
    value['jobs'][1]['_source']['project'] = 'project-b'
    # project-b's job on a second, billed day; its id is not its tag in the bill
    value['jobs'][1]['_source']['end_time'] = '2024-02-02T01:00:00Z'
    value['project_names'] = {'Project B': 'project-b'}
    value['projects'] = {'project-b': 'Project B'}
    value['bills'] = dict(
        storage={},
        compute={
            '2024-02-01': {'rows': [['scheduler', 'project-a', 'user-a', 8.0]]},
            '2024-02-02': {
                'rows': [
                    ['scheduler', 'project_b', 'user-b', 12.0],
                    ['scheduler', 'project_b', 'user-a', 1.0],
                ]
            },
        },
        billed_through='2024-02-02',
        modules={'jobs': 'scheduler'},
    )
    service = InsightsService(Mock())
    project = service.build(
        value, period(), 'USD', 'UTC', time.monotonic() + 30, project='project-b'
    )
    # 21 over 40: project-b's job of 30 is 15.75, its bill 13
    assert project.jobs.cost == 13
    assert project.jobs.billed_adjustment == Decimal('-2.75')
    for split in ('by_user', 'by_project', 'by_queue', 'by_instance_family'):
        rows = getattr(project.jobs, split)
        assert sum(r.cost for r in rows) + project.jobs.billed_adjustment == 13
    # the unused-core share is of the measured rows, so never over 100% of them
    assert project.jobs.wasted_cost <= project.jobs.efficiency_cost
    daily = {}
    for row in project.jobs.daily_by_project:
        daily[row.project] = daily.get(row.project, 0) + row.cost
    assert daily == {
        'Project B': Decimal('15.75'),
        'Adjustment to billed': Decimal('-2.75'),
    }
    person = service.build(
        value, period(), 'USD', 'UTC', time.monotonic() + 30, 'user-a', ratios={}
    )
    bars = {r.name: r.cost for r in person.jobs.by_project}
    # user-a's bill is 9; their one row, at the cluster's ratio, 5.25
    assert person.jobs.cost == 9
    daily = {}
    for row in person.jobs.daily_by_project:
        daily[row.project] = daily.get(row.project, 0) + row.cost
    adjustment = daily.pop('Adjustment to billed')
    # each project's days add up to its bar, and the days add up to the bill
    assert daily == bars
    assert adjustment == person.jobs.billed_adjustment
    assert sum(daily.values()) + adjustment == person.jobs.cost


def test_a_project_filter_scopes_the_cache_and_the_budgets():
    context, sources = Mock(), Mock()
    context.config().get_string.return_value = 'UTC'
    value = data()
    value['project_records'] = [
        dict(project_id=name, name=name, enable_budgets=True, budget={})
        for name in ('project-a', 'project-b')
    ]
    sources.read.return_value = value
    service = InsightsService(context, sources)
    seen = []
    service.budgets = lambda projects, *args: (
        seen.append([p['project_id'] for p in projects]) or []
    )
    request = GetReportingInsightsRequest(
        period='custom', start_date='2024-02-01', end_date='2024-02-29'
    )
    service.get_insights(request, lambda: True)
    service.get_insights(
        request.model_copy(update=dict(project='project-a')), lambda: True
    )
    assert sources.read.call_count == 2
    assert seen == [['project-a', 'project-b'], ['project-a']]


def test_disk_and_ai_days_add_up_to_the_summary_totals():
    def line(*amounts, status='ready'):
        return dict(
            daily=[
                dict(date=f'2024-02-0{index + 1}', amount=amount, status=status)
                for index, amount in enumerate(amounts)
            ]
            + [dict(date='2024-01-31', amount='999', status='ready')]
        )

    value = data()
    for owner, disks, ai in (('user-a', ('1', '2'), ('0.5',)), ('user-b', ('3',), ())):
        value['projections'][owner] = dict(
            costs=dict(
                currency='USD',
                timezone='UTC',
                previous=dict(desktop_disks=line()),
                current=dict(desktop_disks=line(*disks), ai=line(*ai)),
            )
        )
    value['projections']['user-c'] = dict(
        costs=dict(
            currency='USD',
            timezone='UTC',
            current=dict(ai=line('7', status='unavailable')),
        )
    )
    result = build(value)
    assert [(p.date.isoformat(), p.facet, p.cost) for p in result.daily_by_facet] == [
        ('2024-02-01', 'ai', Decimal('0.5')),
        ('2024-02-01', 'desktop_disks', Decimal('4')),
        ('2024-02-02', 'desktop_disks', Decimal('2')),
    ]
    # the same days and the same rule as the summary's facet totals
    period_ = period()
    for facet, expected in (('desktop_disks', 6), ('ai', Decimal('0.5'))):
        total = sum(
            (
                selected_money(projection, facet, period_, 'USD', 'UTC')[0] or 0
                for projection in value['projections'].values()
            ),
            Decimal(0),
        )
        assert (
            total
            == expected
            == sum(p.cost for p in result.daily_by_facet if p.facet == facet)
        )
    personal = build(value, 'user-b')
    assert [(p.facet, p.cost) for p in personal.daily_by_facet] == [
        ('desktop_disks', Decimal('3'))
    ]
