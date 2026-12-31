"""
Test Cases for CostsAPI and MyCostsAPI ACL dispatch

These isolate the authorization routing from token decoding and OpenSearch by faking
the AppContext/ApiInvocationContext collaborators. What is under test is who is allowed
to ask about whom, which is the whole reason the admin API is a separate class.
"""

from ideaclustermanager.app.api.costs_api import CostsAPI
from ideaclustermanager.app.api.my_costs_api import MyCostsAPI
from types import SimpleNamespace
from unittest.mock import Mock
from pydantic import ValidationError
from ideadatamodel import (
    exceptions,
    GetMyCostsResult,
    GetMyCostsSummaryResult,
    ListUserCostsResult,
    MyCostsAmount,
    MyCostsDaily,
    MyCostsMonth,
    MyCostsStorageShare,
    UserCosts,
)

import pytest


class FakeLogger:
    def warning(self, *_args, **_kwargs):
        pass


class FakeConfig:
    def get_string(self, key, default=None, **_kwargs):
        return 'UTC' if key == 'cluster.timezone' else default


class FakeAppContext:
    def module_id(self) -> str:
        return 'cluster-manager'

    def config(self):
        return FakeConfig()

    def logger(self, _name=None):
        return FakeLogger()

    def aws_util(self):
        return SimpleNamespace(read_ec2_unit_prices=self.listings.append)

    def __init__(self):
        self.listings = []


class FakeApiInvocationContext:
    """
    Minimal stand-in for ideasdk.api.ApiInvocationContext, implementing only the
    surface the two invoke() methods touch.
    """

    def __init__(
        self,
        namespace,
        username,
        payload=None,
        elevated=False,
        authorized_user=True,
        reporting=False,
    ):
        self.namespace = namespace
        self._username = username
        self._payload = payload if payload is not None else {}
        self._elevated = elevated
        self._authorized_user = authorized_user
        self._reporting = reporting
        self.response_payload = None

    def can_read_reporting(self) -> bool:
        return self._reporting

    def is_authorized(self, elevated_access: bool, scopes=None) -> bool:
        return elevated_access and self._elevated

    def is_authenticated_user(self) -> bool:
        return True

    def is_authorized_user(self) -> bool:
        return self._authorized_user

    def get_username(self) -> str:
        return self._username

    def get_request_payload_as(self, payload_type):
        return payload_type(**self._payload)

    def success(self, payload):
        self.response_payload = payload


class RecordingService:
    """records who the service was asked about, which is what these tests assert on."""

    def __init__(self):
        self.summary_calls = []
        self.list_calls = 0
        self.list_periods = []

    def get_summary(self, username):
        self.summary_calls.append(username)
        return GetMyCostsSummaryResult(username=username)

    def list_user_costs(self, heads=None, period=None):
        self.list_calls += 1
        self.list_periods.append(period)
        return ListUserCostsResult(listing=[])


def stored_costs():
    # no head index yet: listing_heads answers None, as before the collector seeds it
    return Mock(**{'listing_heads.return_value': None})


def build_costs_api():
    api = CostsAPI(context=FakeAppContext())
    service = RecordingService()
    api.my_costs = service
    api.context.storage_metrics = Mock()
    api.context.storage_metrics.configuration_status.return_value = {
        'status': 'enabled',
        'reason': 'configured',
        'provider': 'cloudwatch',
        'has_efs': False,
    }
    api.context.storage_metrics.is_enabled.return_value = True
    api.context.storage_metrics.targets.return_value = [object()]
    return api, service


def build_my_costs_api():
    api = MyCostsAPI(context=FakeAppContext())
    service = RecordingService()
    api.my_costs = service
    return api, service


# admin api


def test_get_user_summary_rejects_a_non_elevated_caller():
    api, service = build_costs_api()
    context = FakeApiInvocationContext(
        'Costs.GetUserSummary', 'user-a', {'username': 'user-b'}, elevated=False
    )

    with pytest.raises(exceptions.SocaException):
        api.invoke(context)

    # the read must not have happened at all
    assert service.summary_calls == []


def test_list_user_costs_rejects_a_non_elevated_caller():
    api, service = build_costs_api()
    context = FakeApiInvocationContext('Costs.ListUserCosts', 'user-a', elevated=False)

    with pytest.raises(exceptions.SocaException):
        api.invoke(context)

    assert service.list_calls == 0


def test_get_user_summary_serves_the_named_user_to_an_elevated_caller(
    period_summaries,
):
    api, service = build_costs_api()
    context = FakeApiInvocationContext(
        'Costs.GetUserSummary', 'admin', {'username': 'user-b'}, elevated=True
    )

    api.invoke(context)

    # the trailing window, calibrated the same way as a period
    assert [(u, p) for u, p, _ in period_summaries] == [('user-b', None)]
    assert context.response_payload.username == 'user-b'


def test_get_user_summary_requires_a_username():
    api, _ = build_costs_api()
    context = FakeApiInvocationContext(
        'Costs.GetUserSummary', 'admin', {}, elevated=True
    )

    with pytest.raises(exceptions.SocaException):
        api.invoke(context)


def storage_days(start, amounts):
    return [
        MyCostsDaily(
            date=f'{start[:8]}{int(start[8:]) + index:02d}',
            day=int(start[8:]) + index,
            amount=amount,
            status='ready' if amount is not None else 'unavailable',
        )
        for index, amount in enumerate(amounts)
    ]


def stored_month(start_date, end_date, daily, storage=None):
    known = [day.amount for day in daily if day.amount is not None]
    return MyCostsMonth(
        start_date=start_date,
        end_date=end_date,
        incomplete=False,
        jobs=MyCostsAmount(status='ready'),
        desktops=MyCostsAmount(status='ready'),
        desktop_disks=MyCostsAmount(status='ready'),
        shared_storage=MyCostsAmount(
            cost=sum(known) if known else None, status='ready', daily=daily
        ),
        ai=MyCostsAmount(status='ready'),
        storage=storage or [],
    )


def listing_for_window(start_date='2026-08-24', end_date='2026-09-22', total=4.0):
    return lambda heads=None: ListUserCostsResult(
        start_date=start_date,
        end_date=end_date,
        listing=[UserCosts(username='user-a', total_cost=total)],
    )


def test_listing_storage_covers_the_same_30_days_as_jobs_and_desktops():
    """
    the listing's jobs and desktops cover the trailing 30 days; storage used to add the
    calendar month to date on top. it now sums the stored daily amounts in that window,
    reaching into last month and leaving out the days before the window.
    """
    api, _ = build_costs_api()
    api.my_costs.list_user_costs = listing_for_window('2026-08-24', '2026-09-22')
    api.monthly_costs = stored_costs()
    api.monthly_costs.get_costs.return_value = GetMyCostsResult(
        currency='USD',
        state='ready',
        # 2026-08-01..08-31 at 1.0 a day: only 08-24..08-31 (8 days) are in the window
        previous=stored_month(
            '2026-08-01', '2026-08-31', storage_days('2026-08-01', [1.0] * 31)
        ),
        # 2026-09-01..09-22 at 0.5 a day, all in the window, one day not measured
        current=stored_month(
            '2026-09-01',
            '2026-09-22',
            storage_days('2026-09-01', [0.5] * 21 + [None]),
        ),
    )
    context = FakeApiInvocationContext('Costs.ListUserCosts', 'admin', elevated=True)

    api.invoke(context)

    row = context.response_payload.listing[0]
    assert row.storage_cost == pytest.approx(8 * 1.0 + 21 * 0.5)
    assert row.storage_cost_period == '2026-08-24 through 2026-09-22'
    assert row.total_cost == pytest.approx(4.0 + 18.5)
    assert row.total_cost_excludes_storage is False


@pytest.mark.parametrize('has_items', [True, False])
def test_list_user_costs_adds_cached_shared_storage_to_each_row(has_items):
    api, _ = build_costs_api()
    api.my_costs.list_user_costs = listing_for_window('2026-08-24', '2026-09-22')
    api.monthly_costs = stored_costs()
    api.monthly_costs.get_costs.return_value = GetMyCostsResult(
        currency='USD',
        state='ready',
        current=MyCostsMonth(
            start_date='2026-09-01',
            end_date='2026-09-22',
            incomplete=False,
            jobs=MyCostsAmount(status='ready'),
            desktops=MyCostsAmount(status='ready'),
            desktop_disks=MyCostsAmount(status='ready'),
            shared_storage=MyCostsAmount(
                cost=2.5, status='ready', daily=storage_days('2026-09-01', [1.0, 1.5])
            ),
            ai=MyCostsAmount(status='ready'),
            storage=[
                MyCostsStorageShare(
                    filesystem='shared', used_bytes=3 * 1024**3, status='ready'
                )
            ]
            if has_items
            else [],
        ),
    )
    context = FakeApiInvocationContext('Costs.ListUserCosts', 'admin', elevated=True)

    api.invoke(context)

    row = context.response_payload.listing[0]
    assert row.storage_cost == 2.5
    assert row.storage_gb == (3.0 if has_items else 0.0)
    assert row.storage_cost_period == '2026-08-24 through 2026-09-22'
    assert row.total_cost == 6.5
    assert row.total_cost_excludes_storage is False
    assert context.response_payload.storage_data_available is True


@pytest.mark.parametrize('enabled,targets', [(False, [object()]), (True, [])])
def test_disabled_storage_skips_reads_even_for_an_empty_listing(enabled, targets):
    api, _ = build_costs_api()
    api.my_costs.list_user_costs = lambda heads=None: ListUserCostsResult(listing=[])
    api.context.storage_metrics.is_enabled.return_value = enabled
    api.context.storage_metrics.targets.return_value = targets
    api.monthly_costs = stored_costs()
    context = FakeApiInvocationContext('Costs.ListUserCosts', 'admin', elevated=True)

    api.invoke(context)

    assert context.response_payload.storage_disabled is True
    assert context.response_payload.storage_unavailable is False
    api.monthly_costs.get_costs.assert_not_called()


def test_disabled_storage_preserves_history_and_labels_the_current_subtotal():
    api, _ = build_costs_api()
    historical = UserCosts(username='user-a', storage_cost=3.0, total_cost=7.0)
    api.my_costs.list_user_costs = lambda heads=None: ListUserCostsResult(
        listing=[historical]
    )
    api.context.storage_metrics.is_enabled.return_value = False
    api.monthly_costs = stored_costs()
    context = FakeApiInvocationContext('Costs.ListUserCosts', 'admin', elevated=True)

    api.invoke(context)

    row = context.response_payload.listing[0]
    assert row.storage_cost == 3.0
    assert row.total_cost == 7.0
    assert row.total_cost_excludes_storage is True
    api.monthly_costs.get_costs.assert_not_called()


def test_enabled_storage_without_collected_data_is_not_a_read_failure():
    api, _ = build_costs_api()
    api.my_costs.list_user_costs = lambda heads=None: ListUserCostsResult(
        listing=[UserCosts(username='user-a', total_cost=4.0)]
    )
    api.monthly_costs = stored_costs()
    api.monthly_costs.get_costs.return_value = GetMyCostsResult(
        currency='USD', state='collecting'
    )
    context = FakeApiInvocationContext('Costs.ListUserCosts', 'admin', elevated=True)

    api.invoke(context)

    row = context.response_payload.listing[0]
    assert context.response_payload.storage_unavailable is False
    assert context.response_payload.storage_data_available is False
    assert row.storage_cost is None
    assert row.total_cost_excludes_storage is True


def test_no_usage_data_is_missing_not_measured_zero():
    api, _ = build_costs_api()
    api.my_costs.list_user_costs = lambda heads=None: ListUserCostsResult(
        listing=[UserCosts(username='user-a', total_cost=4.0)]
    )
    api.monthly_costs = stored_costs()
    api.monthly_costs.get_costs.return_value = GetMyCostsResult(
        currency='USD',
        state='ready',
        current=MyCostsMonth(
            start_date='2026-09-01',
            end_date='2026-09-22',
            incomplete=True,
            jobs=MyCostsAmount(status='ready'),
            desktops=MyCostsAmount(status='ready'),
            desktop_disks=MyCostsAmount(status='ready'),
            shared_storage=MyCostsAmount(cost=None, status='no_usage_data'),
            ai=MyCostsAmount(status='ready'),
        ),
    )
    context = FakeApiInvocationContext('Costs.ListUserCosts', 'admin', elevated=True)

    api.invoke(context)

    row = context.response_payload.listing[0]
    assert context.response_payload.storage_data_available is False
    assert context.response_payload.storage_unavailable is False
    assert row.storage_cost is None
    assert row.total_cost_excludes_storage is True


def test_storage_read_failure_is_unavailable_not_zero():
    api, _ = build_costs_api()
    api.my_costs.list_user_costs = lambda heads=None: ListUserCostsResult(
        listing=[UserCosts(username='user-a', total_cost=4.0)]
    )
    api.monthly_costs = stored_costs()
    api.monthly_costs.get_costs.side_effect = RuntimeError('read failed')
    context = FakeApiInvocationContext('Costs.ListUserCosts', 'admin', elevated=True)

    api.invoke(context)

    row = context.response_payload.listing[0]
    assert context.response_payload.storage_unavailable is True
    assert row.storage_cost is None
    assert row.total_cost == 4.0
    assert row.total_cost_excludes_storage is True


def test_measured_storage_zero_remains_a_known_zero():
    api, _ = build_costs_api()
    api.my_costs.list_user_costs = listing_for_window('2026-08-24', '2026-09-22')
    api.monthly_costs = stored_costs()
    api.monthly_costs.get_costs.return_value = GetMyCostsResult(
        currency='USD',
        state='ready',
        current=stored_month(
            '2026-09-01', '2026-09-22', storage_days('2026-09-01', [0.0, 0.0])
        ),
    )
    context = FakeApiInvocationContext('Costs.ListUserCosts', 'admin', elevated=True)

    api.invoke(context)

    row = context.response_payload.listing[0]
    assert row.storage_cost == 0.0
    assert row.storage_gb == 0.0
    assert row.total_cost == 4.0
    assert row.total_cost_excludes_storage is False


def test_get_user_costs_uses_the_personal_billboard_service_for_the_named_user():
    api, _ = build_costs_api()
    api.monthly_costs = stored_costs()
    api.monthly_costs.get_costs.return_value = GetMyCostsResult(
        currency='USD', state='ready'
    )
    context = FakeApiInvocationContext(
        'Costs.GetUserCosts', 'admin', {'username': 'user-b'}, elevated=True
    )

    api.invoke(context)

    api.monthly_costs.get_costs.assert_called_once_with('user-b')


def test_costs_api_rejects_an_unknown_namespace():
    api, _ = build_costs_api()
    context = FakeApiInvocationContext('Costs.Whatever', 'admin', elevated=True)

    with pytest.raises(exceptions.SocaException):
        api.invoke(context)


def reporting_reader(namespace, payload=None, reporting=True):
    return FakeApiInvocationContext(
        namespace, 'lead-a', payload, elevated=False, reporting=reporting
    )


def test_a_reporting_reader_may_read_every_costs_method(period_summaries):
    api, service = build_costs_api()
    api.monthly_costs = stored_costs()
    api.monthly_costs.get_costs.return_value = GetMyCostsResult(
        currency='USD', state='ready'
    )

    api.invoke(reporting_reader('Costs.ListUserCosts'))
    api.invoke(reporting_reader('Costs.GetUserSummary', {'username': 'user-b'}))
    api.invoke(reporting_reader('Costs.GetUserCosts', {'username': 'user-b'}))

    assert service.list_calls == 1
    assert [u for u, _, _ in period_summaries] == ['user-b']
    api.monthly_costs.get_costs.assert_called_once_with('user-b')


@pytest.mark.parametrize(
    'namespace,payload',
    [
        ('Costs.ListUserCosts', None),
        ('Costs.GetUserSummary', {'username': 'user-b'}),
        ('Costs.GetUserCosts', {'username': 'user-b'}),
    ],
)
def test_a_user_without_the_reporting_capability_is_refused(namespace, payload):
    api, service = build_costs_api()
    api.monthly_costs = stored_costs()

    with pytest.raises(exceptions.SocaException):
        api.invoke(reporting_reader(namespace, payload, reporting=False))

    assert service.list_calls == 0 and service.summary_calls == []
    api.monthly_costs.get_costs.assert_not_called()


def test_the_reporting_capability_opens_no_unknown_namespace():
    api, _ = build_costs_api()
    with pytest.raises(exceptions.SocaException):
        api.invoke(reporting_reader('Costs.UpdateUserCosts'))


def test_costs_api_holds_reads_only():
    # the reporting capability is read only: a write method here would inherit it
    api, _ = build_costs_api()
    assert set(api.acl) == {
        'Costs.ListUserCosts',
        'Costs.GetUserSummary',
        'Costs.GetUserCosts',
    }
    assert {entry['scope'] for entry in api.acl.values()} == {api.SCOPE_READ}


def test_my_costs_ignores_the_reporting_capability_for_admin_namespaces():
    api, service = build_my_costs_api()
    with pytest.raises(exceptions.SocaException):
        api.invoke(reporting_reader('Costs.ListUserCosts'))
    assert service.list_calls == 0


# self scoped api


def test_my_costs_serves_the_caller_and_ignores_any_username_in_the_payload():
    api, service = build_my_costs_api()
    # a caller-supplied username must not change whose costs come back. the request
    # model has no such field, so this pins the dispatch itself.
    context = FakeApiInvocationContext(
        'MyCosts.GetSummary', 'user-a', {'username': 'user-b'}, elevated=False
    )

    api.invoke(context)

    assert service.summary_calls == ['user-a']
    assert context.response_payload.username == 'user-a'


def test_my_costs_rejects_the_admin_namespaces():
    api, service = build_my_costs_api()
    # the self scoped class must not answer for the admin namespace even if the
    # invoker ever routed one to it by mistake.
    for namespace in ('Costs.ListUserCosts', 'Costs.GetUserSummary'):
        context = FakeApiInvocationContext(namespace, 'user-a', elevated=True)
        with pytest.raises(exceptions.SocaException):
            api.invoke(context)

    assert service.summary_calls == []


def test_my_costs_rejects_a_user_who_is_not_in_the_module_group():
    api, service = build_my_costs_api()
    # authenticated but no longer authorized: taking someone out of the users group
    # has to take the page with it
    context = FakeApiInvocationContext(
        'MyCosts.GetSummary', 'user-a', elevated=False, authorized_user=False
    )

    with pytest.raises(exceptions.SocaException):
        api.invoke(context)

    assert service.summary_calls == []


def test_monthly_costs_uses_token_identity_even_with_a_username_in_payload():
    api, _ = build_my_costs_api()
    from unittest.mock import Mock

    api.monthly_costs = Mock()
    invocation = FakeApiInvocationContext(
        'MyCosts.GetCosts', 'user-a', {'username': 'user-b'}
    )
    api.invoke(invocation)
    api.monthly_costs.get_costs.assert_called_once_with('user-a')


def test_monthly_costs_requires_authorized_membership():
    api, _ = build_my_costs_api()
    with pytest.raises(Exception):
        api.invoke(
            FakeApiInvocationContext(
                'MyCosts.GetCosts', 'user-a', authorized_user=False
            )
        )


@pytest.mark.parametrize('amount', [2.5, 0.0, None])
def test_collector_storage_estimate_is_available_when_amount_is_known(amount):
    api, _ = build_costs_api()
    api.my_costs.list_user_costs = listing_for_window('2026-08-04', '2026-09-02')
    api.monthly_costs = stored_costs()
    api.monthly_costs.get_costs.return_value = GetMyCostsResult.model_validate(
        {
            'currency': 'USD',
            'timezone': 'UTC',
            'state': 'ready',
            'current': {
                'start_date': '2026-09-01',
                'end_date': '2026-09-02',
                **{
                    facet: {'status': 'ready', 'cost': 0}
                    for facet in ('jobs', 'desktops', 'desktop_disks', 'ai')
                },
                'shared_storage': {
                    'cost': amount,
                    'status': 'estimated_share',
                    'source_as_of': '2026-09-01T00:00:00+00:00',
                    'daily': [
                        {
                            'date': '2026-09-01',
                            'day': 1,
                            'amount': amount,
                            'status': 'estimated_share',
                        }
                    ],
                },
            },
        }
    )
    context = FakeApiInvocationContext('Costs.ListUserCosts', 'admin', elevated=True)
    api.invoke(context)
    row = context.response_payload.listing[0]
    assert context.response_payload.storage_data_available is (amount is not None)
    assert row.storage_cost == amount
    assert row.total_cost == 4.0 + (amount or 0)
    assert row.total_cost_excludes_storage is (amount is None)


# a reporting period instead of the trailing window


@pytest.fixture(autouse=True)
def period_summaries(monkeypatch):
    # what the APIs hand to the calibrated summary; read_costs is called only when asked
    calls = []

    def record(context, username, period, read_costs, job_ratio=None):
        calls.append((username, period, read_costs))
        return GetMyCostsSummaryResult(
            username=username, window=period.period if period else None
        )

    from ideaclustermanager.app.api import costs_api, my_costs_api

    monkeypatch.setattr(my_costs_api, 'period_summary', record)
    monkeypatch.setattr(costs_api, 'period_summary', record)
    return calls


def test_my_costs_summary_for_a_period_is_measured_and_calibrated(period_summaries):
    api, service = build_my_costs_api()
    api.monthly_costs = stored_costs()
    api.monthly_costs.get_costs.return_value = 'stored'
    context = FakeApiInvocationContext(
        'MyCosts.GetSummary', 'user-a', {'period': 'last_month', 'username': 'user-b'}
    )

    api.invoke(context)

    # still the caller's own, whatever the payload says
    assert [(u, p.period, c()) for u, p, c in period_summaries] == [
        ('user-a', 'last_month', 'stored')
    ]
    api.monthly_costs.get_costs.assert_called_once_with('user-a')
    assert service.summary_calls == []
    assert context.response_payload.window == 'last_month'


@pytest.mark.parametrize(
    'payload',
    [
        {'start_date': '2024-01-01'},
        {'period': 'this_month', 'end_date': '2024-01-01'},
        {'period': 'custom', 'start_date': '2024-01-02', 'end_date': '2024-01-01'},
        {'period': 'custom', 'start_date': '2024-01-01'},
        {'period': 'next_month'},
    ],
)
def test_a_summary_period_is_validated_as_reporting_validates_it(
    payload, period_summaries
):
    api, service = build_my_costs_api()
    # the invocation context turns a ValidationError into invalid params
    with pytest.raises((exceptions.SocaException, ValidationError)):
        api.invoke(FakeApiInvocationContext('MyCosts.GetSummary', 'user-a', payload))
    assert period_summaries == [] and service.summary_calls == []


def test_admin_summary_and_listing_take_a_period(period_summaries):
    api, service = build_costs_api()
    api.monthly_costs = stored_costs()
    api.monthly_costs.get_costs.return_value = 'stored'
    payload = {'period': 'custom', 'start_date': '2024-01-01', 'end_date': '2024-01-31'}

    api.invoke(
        reporting_reader('Costs.GetUserSummary', dict(payload, username='user-b'))
    )
    api.invoke(reporting_reader('Costs.ListUserCosts', payload))
    api.invoke(reporting_reader('Costs.ListUserCosts'))

    assert [(u, p.start_date, p.end_date, c()) for u, p, c in period_summaries] == [
        ('user-b', '2024-01-01', '2024-01-31', 'stored')
    ]
    api.monthly_costs.get_costs.assert_called_once_with('user-b')
    assert service.summary_calls == []
    first, default = service.list_periods
    assert (first.start_date, first.end_date) == ('2024-01-01', '2024-01-31')
    # no period is the trailing window, as before
    assert default is None


def test_instance_type_rates_price_unrun_sizes_and_leave_out_unpriced(monkeypatch):
    from ideaclustermanager.app.costs.my_costs_service import MyCostsService

    prices = {'m7i.xlarge': 0.2016, 'g6.xlarge': 0.8048}
    monkeypatch.setattr(
        MyCostsService, '_ondemand_price', lambda self, t, base_os=None: prices.get(t)
    )
    api, _ = build_my_costs_api()
    ctx = FakeApiInvocationContext(
        'MyCosts.GetInstanceTypeRates',
        'alice',
        payload={'instance_types': ['m7i.xlarge', 'g6.xlarge', 'x9z.huge']},
    )
    api.invoke(ctx)
    assert ctx.response_payload.rates == prices
    assert ctx.response_payload.currency == 'USD'


@pytest.mark.parametrize(
    'types', [['../etc'], ['M7I.XLARGE'], [f'm7i.size{i}' for i in range(201)]]
)
def test_instance_type_rates_refuse_anything_but_size_names(types):
    api, _ = build_my_costs_api()
    ctx = FakeApiInvocationContext(
        'MyCosts.GetInstanceTypeRates', 'alice', payload={'instance_types': types}
    )
    with pytest.raises(exceptions.SocaException):
        api.invoke(ctx)


def test_instance_type_rates_price_windows_sizes_at_the_windows_rate(monkeypatch):
    from ideaclustermanager.app.costs.my_costs_service import MyCostsService

    asked = []

    def price(self, kind, base_os=None):
        asked.append(base_os)
        return {None: 0.2016, 'windows2022': 0.3856}[base_os]

    monkeypatch.setattr(MyCostsService, '_ondemand_price', price)
    api, _ = build_my_costs_api()
    ctx = FakeApiInvocationContext(
        'MyCosts.GetInstanceTypeRates',
        'alice',
        payload={'instance_types': ['m7i.xlarge'], 'base_os': 'windows2022'},
    )
    api.invoke(ctx)
    assert ctx.response_payload.rates == {'m7i.xlarge': 0.3856}
    assert asked == ['windows2022']
    # one listing for the whole request, for the OS the desktop runs
    assert api.context.listings == ['Windows']


def test_instance_type_rates_refuse_a_malformed_base_os():
    api, _ = build_my_costs_api()
    ctx = FakeApiInvocationContext(
        'MyCosts.GetInstanceTypeRates',
        'alice',
        payload={'instance_types': ['m7i.xlarge'], 'base_os': '../Windows'},
    )
    with pytest.raises(exceptions.SocaException):
        api.invoke(ctx)
