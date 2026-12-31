"""
Test Cases for the per user cost summary

The service runs against fakes for the projects service, the opensearch client and the
pricing helper. The bedrock read path is the real one, so the usage rows are filtered by
username by the same code the projects page uses.
"""

from ideaclustermanager.app.costs.my_costs_service import MyCostsService
from ideaclustermanager.app.projects.bedrock_usage_service import (
    get_project_window_usage,
    usage_window_dates,
)
from ideaclustermanager.app.projects.db.bedrock_usage_dao import build_day_key

from ideadatamodel import (
    exceptions,
    ListProjectsResult,
    Project,
    ProjectBedrockConfig,
    SocaAmount,
)

from datetime import datetime, timezone

from ideadatamodel import ReportingPeriodRequest
from ideaclustermanager.app.reporting.reporting_service import resolve_period

import time

import arrow
import pytest

from ideaclustermanager.app.costs import my_costs_service

USER = 'user-a'
OTHER_USER = 'user-b'
PROJECT_ID = 'a1b2c3d4-0000-4000-8000-000000000001'
PROJECT_NAME = 'project-a'
MODEL_A = 'vendor-a.model-1'
MODEL_B = 'vendor-b.model-9'


@pytest.fixture(autouse=True)
def empty_running_hours_cache():
    # the CloudWatch hours are cached for the process; no test may see another's
    getattr(my_costs_service, '_cpu_hours_cache', {}).clear()
    yield
    getattr(my_costs_service, '_cpu_hours_cache', {}).clear()


pytestmark = pytest.mark.usefixtures('initialized_locale')


class FakeUsageDAO:
    """day rows keyed the way the real dao keys them, queried by date range."""

    def __init__(self):
        self.rows = []
        self.table = 'fake-usage-table'
        # the self scoped path must read the window once per project, not twice
        self.query_calls = 0

    def add(self, username, model_id, invocations, input_tokens, output_tokens, day):
        self.rows.append(
            {
                'project_id': PROJECT_ID,
                'usage_id': build_day_key(day, username, model_id),
                'usage_date': day,
                'username': username,
                'model_id': model_id,
                'invocations': invocations,
                'input_tokens': input_tokens,
                'output_tokens': output_tokens,
                'updated_on': 0,
            }
        )

    def query_day_rows(self, project_id, start_date, end_date):
        self.query_calls += 1
        return [
            row
            for row in self.rows
            if row['project_id'] == project_id
            and start_date <= row['usage_date'] <= end_date
        ]


class FakeProjectsDAO:
    def __init__(self, projects):
        self.projects = projects

    def list_projects(self, request):
        return ListProjectsResult(listing=self.projects, paginator=None)


class FakeBedrockProvisioner:
    @staticmethod
    def is_enabled():
        return True


class FakeProjectsService:
    """
    stands in for the projects service. get_project_bedrock_usage delegates to the real
    window read so the username filter under test is the shipped one.
    """

    def __init__(self, usage_dao, projects, spend=None):
        self.usage_dao = usage_dao
        # the self scoped path reads the dao itself so one page serves both views
        self.bedrock_usage_dao = usage_dao
        self.bedrock_provisioner = FakeBedrockProvisioner()
        self.projects = projects
        self.spend = spend
        self.projects_dao = FakeProjectsDAO(projects)
        # the dates each spend read asked for; None is the trailing window
        self.spend_dates = []

    def apply_bedrock_spend(self, usage, project_name, start_date=None, end_date=None):
        self.spend_dates.append((start_date, end_date) if start_date else None)
        if self.spend is not None:
            usage.spend = SocaAmount(amount=self.spend)
        else:
            usage.spend_is_unavailable = True

    def get_user_projects(self, request):
        assert request.username == USER
        return type('Result', (), {'projects': self.projects})()

    def get_project_bedrock_usage(
        self,
        project_id,
        username=None,
        project_name=None,
        start_date=None,
        end_date=None,
    ):
        self.spend_dates.append((start_date, end_date) if start_date else None)
        if start_date is None:
            start_date, end_date = usage_window_dates()
        usage = get_project_window_usage(
            self.usage_dao, project_id, start_date, end_date, username=username
        )
        if usage is None or username is not None:
            return usage
        if self.spend is not None:
            usage.spend = SocaAmount(amount=self.spend)
        else:
            usage.spend_is_unavailable = True
        return usage


class FakeConfig:
    def __init__(self, values, scheduler_enabled=True):
        self.values = dict(values)
        self.scheduler_enabled = scheduler_enabled

    def get_string(self, key, default=None, required=False, module_id=None):
        return self.values.get(key, default)

    def is_module_enabled(self, module_name):
        return self.scheduler_enabled

    def get_module_id(self, module_name):
        return module_name


class FakeOsClient:
    def __init__(self, responses):
        self.responses = responses
        self.queries = []

    def search(self, index, body):
        self.queries.append((index, body))
        for prefix, response in self.responses.items():
            if index.startswith(prefix) or prefix in index:
                if isinstance(response, Exception):
                    raise response
                return response
        return {'hits': {'total': {'value': 0}, 'hits': []}, 'aggregations': {}}


class FakeAnalyticsService:
    def __init__(self, os_client):
        self.os_client = type('Wrapper', (), {'os_client': os_client})()


class FakeAwsUtil:
    def __init__(self, prices):
        self.prices = prices

    def get_ec2_instance_type_unit_price(self, instance_type, operating_system='Linux'):
        # the shipped helper reports an unanswered lookup as 0.0, not as an error.
        # a windows rate is keyed 'windows:<type>'
        key = (
            instance_type if operating_system == 'Linux' else f'windows:{instance_type}'
        )
        return type('Price', (), {'ondemand': self.prices.get(key, 0.0)})()


class FakeLogger:
    def warning(self, *_args, **_kwargs):
        pass

    def info(self, *_args, **_kwargs):
        pass


class FakeHistoryTable:
    def __init__(self, rows):
        self.rows = rows

    def query(self, **kwargs):
        return {'Items': list(self.rows)}

    def scan(self, **kwargs):
        return {'Items': list(self.rows)}


class FakeDynamoDB:
    def __init__(self, rows):
        self.rows = rows

    def Table(self, _name):
        return FakeHistoryTable(self.rows)


class FakeAws:
    def __init__(self, rows, cloudwatch=None):
        self._rows = rows
        self._cloudwatch = cloudwatch

    def dynamodb_table(self):
        return FakeDynamoDB(self._rows)

    def cloudwatch(self):
        # unwired, as on a cluster manager role without cloudwatch:GetMetricData
        if self._cloudwatch is None:
            raise RuntimeError('AccessDenied')
        return self._cloudwatch


class FakeContext:
    def __init__(
        self,
        projects,
        config,
        analytics_service,
        aws_util,
        history_rows=None,
        cloudwatch=None,
    ):
        self.projects = projects
        self._config = config
        self._analytics_service = analytics_service
        self._aws_util = aws_util
        self._aws = FakeAws(
            history_rows if history_rows is not None else [], cloudwatch=cloudwatch
        )

    def aws(self):
        return self._aws

    def config(self):
        return self._config

    def analytics_service(self):
        return self._analytics_service

    def aws_util(self):
        return self._aws_util

    def cluster_name(self):
        return 'idea-test'

    def module_id(self):
        return 'cluster-manager'

    def logger(self, _name=None):
        return FakeLogger()


def build_project():
    return Project(
        project_id=PROJECT_ID,
        name=PROJECT_NAME,
        title='Project A',
        bedrock=ProjectBedrockConfig(),
    )


def build_service(
    usage_dao=None,
    projects=None,
    spend=None,
    os_responses=None,
    prices=None,
    config_values=None,
    scheduler_enabled=True,
    history_rows=None,
    cloudwatch=None,
):
    usage_dao = usage_dao if usage_dao is not None else FakeUsageDAO()
    projects = projects if projects is not None else [build_project()]
    os_client = FakeOsClient(os_responses or {})
    context = FakeContext(
        projects=FakeProjectsService(usage_dao, projects, spend=spend),
        config=FakeConfig(
            config_values
            if config_values is not None
            else {
                'virtual-desktop-controller.opensearch.dcv_session.alias': 'idea-test_vdc_user_sessions'
            },
            scheduler_enabled=scheduler_enabled,
        ),
        analytics_service=FakeAnalyticsService(os_client),
        aws_util=FakeAwsUtil(prices or {}),
        history_rows=history_rows,
        cloudwatch=cloudwatch,
    )
    return MyCostsService(context), os_client


def today():
    return arrow.utcnow().format('YYYY-MM-DD')


# ai


def test_ai_sums_only_the_callers_rows():
    usage_dao = FakeUsageDAO()
    usage_dao.add(USER, MODEL_A, 2, 100, 50, today())
    usage_dao.add(OTHER_USER, MODEL_A, 8, 700, 350, today())

    service, _ = build_service(usage_dao=usage_dao, spend=120.0)
    ai = service.get_summary(USER).ai

    assert len(ai.projects) == 1
    row = ai.projects[0]
    assert row.total_tokens == 150
    assert row.invocations == 2
    assert ai.total_tokens == 150
    # the other user's 1050 tokens are in the project total but not in the caller's
    assert row.cost == pytest.approx(120.0 * 150 / 1200)
    assert row.estimated is True
    assert ai.estimated is True


def test_ai_apportions_per_model_within_the_project():
    usage_dao = FakeUsageDAO()
    usage_dao.add(USER, MODEL_A, 1, 100, 100, today())
    usage_dao.add(USER, MODEL_B, 1, 50, 50, today())

    service, _ = build_service(usage_dao=usage_dao, spend=60.0)
    row = service.get_summary(USER).ai.projects[0]

    by_model = {model.model_id: model for model in row.by_model}
    assert by_model[MODEL_A].total_tokens == 200
    assert by_model[MODEL_B].total_tokens == 100
    assert by_model[MODEL_A].cost == pytest.approx(40.0)
    assert by_model[MODEL_B].cost == pytest.approx(20.0)
    assert row.cost == pytest.approx(60.0)


def test_ai_marks_cost_unavailable_rather_than_zero_when_spend_is_missing():
    usage_dao = FakeUsageDAO()
    usage_dao.add(USER, MODEL_A, 1, 10, 10, today())

    service, _ = build_service(usage_dao=usage_dao, spend=None)
    row = service.get_summary(USER).ai.projects[0]

    assert row.cost_unavailable is True
    assert row.total_tokens == 20
    assert row.by_model[0].cost is None


def test_ai_skips_projects_the_caller_never_used():
    usage_dao = FakeUsageDAO()
    usage_dao.add(OTHER_USER, MODEL_A, 5, 500, 500, today())

    service, _ = build_service(usage_dao=usage_dao, spend=10.0)
    ai = service.get_summary(USER).ai

    assert ai.projects == []
    assert ai.total_tokens == 0


# jobs


JOBS_RESPONSE = {
    'hits': {
        'total': {'value': 3},
        'hits': [
            {
                '_source': {
                    'job_id': '101',
                    'name': 'solve',
                    'queue': 'normal',
                    'project': PROJECT_NAME,
                    'end_time': '2026-08-30T10:00:00+00:00',
                    'estimated_bom_cost': {
                        'line_items': [
                            {'total_price': {'amount': 4.5, 'unit': 'USD'}},
                        ],
                        'line_items_total': {'amount': 4.5, 'unit': 'USD'},
                        'total': {'amount': 1.5, 'unit': 'USD'},
                    },
                }
            }
        ],
    },
    'aggregations': {
        'cost': {'value': 12.75},
        'by_project': {
            'buckets': [{'key': PROJECT_NAME, 'doc_count': 3, 'cost': {'value': 12.75}}]
        },
        'by_queue': {
            'buckets': [
                {'key': 'normal', 'doc_count': 2, 'cost': {'value': 9.0}},
                {'key': 'high', 'doc_count': 1, 'cost': {'value': 3.75}},
            ]
        },
    },
}


def test_jobs_reports_totals_breakdowns_and_recent_jobs():
    service, os_client = build_service(os_responses={'_scheduler_jobs': JOBS_RESPONSE})
    jobs = service.get_summary(USER).jobs

    assert jobs.job_count == 3
    assert jobs.cost == pytest.approx(12.75)
    assert jobs.estimated is True
    assert [group.name for group in jobs.by_queue] == ['normal', 'high']
    assert jobs.by_project[0].job_count == 3
    assert jobs.recent_jobs[0].job_id == '101'
    assert jobs.recent_jobs[0].cost == pytest.approx(4.5)


def test_jobs_query_is_scoped_to_the_caller():
    service, os_client = build_service(os_responses={'_scheduler_jobs': JOBS_RESPONSE})
    service.get_summary(USER)

    index, body = next(
        query for query in os_client.queries if query[0].endswith('_jobs')
    )
    assert index == 'idea-test_scheduler_jobs'
    filters = body['query']['bool']['filter']
    assert {'term': {'owner.raw': USER}} in filters
    # spend sums the line items, never total (which subtracts a reserved discount)
    assert body['aggs']['cost'] == {
        'sum': {'field': 'estimated_bom_cost.line_items_total.amount'}
    }


def test_jobs_unavailable_when_the_scheduler_is_not_deployed():
    service, _ = build_service(scheduler_enabled=False)
    assert service.get_summary(USER).jobs.is_unavailable is True


def test_jobs_unavailable_when_the_search_fails():
    service, _ = build_service(
        os_responses={'_scheduler_jobs': RuntimeError('index_not_found_exception')}
    )
    assert service.get_summary(USER).jobs.is_unavailable is True


# desktops


def session_hit(
    session_id,
    state,
    instance_type,
    created_on,
    updated_on,
    stopped_on=None,
    cleanup_warning_stop_time=None,
):
    source = {
        'idea_session_id': session_id,
        'name': session_id,
        'base_os': 'amazonlinux2023',
        'state': state,
        'created_on': created_on,
        'updated_on': updated_on,
        'server': {'instance_type': instance_type},
    }
    if stopped_on is not None:
        source['stopped_on'] = stopped_on
    if cleanup_warning_stop_time is not None:
        source['cleanup_warning_stop_time'] = cleanup_warning_stop_time
    return {'_source': source}


def test_desktops_prices_recorded_hours_at_the_ondemand_rate():
    now = arrow.utcnow()
    created = now.shift(hours=-4).int_timestamp * 1000
    updated = now.shift(hours=-2).int_timestamp * 1000

    service, _ = build_service(
        os_responses={
            'user_sessions': {
                'hits': {
                    'hits': [
                        session_hit('sess-1', 'STOPPED', 'm5.large', created, updated)
                    ]
                }
            }
        },
        prices={'m5.large': 0.1},
    )
    desktops = service.get_summary(USER).desktops

    assert desktops.session_count == 1
    session = desktops.sessions[0]
    assert session.hours == pytest.approx(2.0, abs=0.01)
    assert session.cost == pytest.approx(0.2, abs=0.01)
    assert session.estimated is True
    assert session.price_unavailable is None
    assert desktops.hours == pytest.approx(2.0, abs=0.01)


def test_desktops_running_session_is_measured_to_now():
    now = arrow.utcnow()
    created = now.shift(hours=-3).int_timestamp * 1000
    updated = now.shift(hours=-3).int_timestamp * 1000

    service, _ = build_service(
        os_responses={
            'user_sessions': {
                'hits': {
                    'hits': [
                        session_hit('sess-2', 'READY', 'm5.large', created, updated)
                    ]
                }
            }
        },
        prices={'m5.large': 0.1},
    )
    session = service.get_summary(USER).desktops.sessions[0]

    assert session.hours == pytest.approx(3.0, abs=0.01)


def test_desktops_report_hours_without_cost_when_the_price_is_unavailable():
    now = arrow.utcnow()
    created = now.shift(hours=-5).int_timestamp * 1000
    updated = now.shift(hours=-4).int_timestamp * 1000

    service, _ = build_service(
        os_responses={
            'user_sessions': {
                'hits': {
                    'hits': [
                        session_hit('sess-3', 'STOPPED', 'zz.unknown', created, updated)
                    ]
                }
            }
        },
        prices={},
    )
    desktops = service.get_summary(USER).desktops
    session = desktops.sessions[0]

    assert session.price_unavailable is True
    assert session.cost is None
    assert session.hours == pytest.approx(1.0, abs=0.01)
    assert desktops.cost == 0.0


def windows_session(prices):
    now = arrow.utcnow()
    hit = session_hit(
        'sess-w',
        'STOPPED',
        'm5.large',
        now.shift(hours=-4).int_timestamp * 1000,
        now.shift(hours=-2).int_timestamp * 1000,
    )
    hit['_source']['base_os'] = 'windows2022'
    service, _ = build_service(
        os_responses={'user_sessions': {'hits': {'hits': [hit]}}}, prices=prices
    )
    return service.get_summary(USER).desktops.sessions[0]


def test_a_windows_desktop_is_priced_at_the_windows_rate():
    session = windows_session({'m5.large': 0.1, 'windows:m5.large': 0.19})
    # 2 hours at the license-included windows rate, not the linux one
    assert session.cost == pytest.approx(0.38, abs=0.01)


def test_a_windows_desktop_without_a_windows_rate_is_unpriced_not_free():
    session = windows_session({'m5.large': 0.1})
    assert session.price_unavailable is True
    assert session.cost is None


def test_desktops_query_is_scoped_to_the_caller():
    service, os_client = build_service(
        os_responses={'user_sessions': {'hits': {'hits': []}}}
    )
    service.get_summary(USER)

    index, body = next(
        query for query in os_client.queries if 'user_sessions' in query[0]
    )
    filters = body['query']['bool']['filter']
    assert {'term': {'owner.raw': USER}} in filters


def test_desktops_unavailable_when_the_alias_is_not_configured():
    service, _ = build_service(config_values={})
    assert service.get_summary(USER).desktops.is_unavailable is True


# summary


def test_summary_reports_the_trailing_window_and_the_caller():
    service, _ = build_service()
    result = service.get_summary(USER)

    start_date, end_date = usage_window_dates()
    assert result.username == USER
    assert result.window == 'last_30_days'
    assert result.start_date == start_date
    assert result.end_date == end_date
    assert result.ai is not None
    assert result.jobs is not None
    assert result.desktops is not None


# unpriced rules


def test_desktops_counts_sessions_that_could_not_be_priced():
    now = arrow.utcnow()
    created = now.shift(hours=-4).int_timestamp * 1000
    updated = now.shift(hours=-2).int_timestamp * 1000

    service, _ = build_service(
        os_responses={
            'user_sessions': {
                'hits': {
                    'hits': [
                        session_hit('sess-1', 'STOPPED', 'm5.large', created, updated),
                        session_hit(
                            'sess-2', 'STOPPED', 'zz.unknown', created, updated
                        ),
                    ]
                }
            }
        },
        prices={'m5.large': 0.1},
    )
    desktops = service.get_summary(USER).desktops

    assert desktops.session_count == 2
    assert desktops.unpriced_sessions == 1
    # the subtotal covers only the session that had a price
    assert desktops.cost == pytest.approx(0.2, abs=0.01)


def test_desktops_report_every_session_unpriced_when_no_price_is_known():
    now = arrow.utcnow()
    created = now.shift(hours=-4).int_timestamp * 1000
    updated = now.shift(hours=-2).int_timestamp * 1000

    service, _ = build_service(
        os_responses={
            'user_sessions': {
                'hits': {
                    'hits': [
                        session_hit(
                            'sess-1', 'STOPPED', 'm6g.xlarge', created, updated
                        ),
                        session_hit(
                            'sess-2', 'STOPPED', 'g4dn.2xlarge', created, updated
                        ),
                    ]
                }
            }
        },
        prices={},
    )
    desktops = service.get_summary(USER).desktops

    # real hours with no prices: the caller must be able to tell that from a genuine
    # zero.
    assert desktops.session_count == 2
    assert desktops.unpriced_sessions == 2
    assert desktops.hours > 0


def test_jobs_counts_jobs_the_scheduler_never_priced():
    response = dict(JOBS_RESPONSE)
    response['aggregations'] = dict(JOBS_RESPONSE['aggregations'])
    response['aggregations']['priced'] = {'value': 2}

    service, _ = build_service(os_responses={'_scheduler_jobs': response})
    jobs = service.get_summary(USER).jobs

    assert jobs.job_count == 3
    assert jobs.unpriced_jobs == 1


def test_a_job_whose_instance_hours_could_not_be_priced_is_not_reported_as_free():
    """
    the scheduler still records an estimate, it is just missing the compute. the amount
    it carries has to read as unavailable rather than as what the job cost.
    """
    response = dict(JOBS_RESPONSE)
    response['hits'] = {
        'total': {'value': 1},
        'hits': [
            {
                '_source': {
                    'job_id': '102',
                    'name': 'solve',
                    'queue': 'normal',
                    'project': PROJECT_NAME,
                    'end_time': '2026-08-30T10:00:00+00:00',
                    'estimated_bom_cost': {
                        'total': {'amount': 0.8, 'unit': 'USD'},
                        'price_unavailable': True,
                    },
                }
            }
        ],
    }
    response['aggregations'] = dict(JOBS_RESPONSE['aggregations'])
    response['aggregations']['unavailable'] = {'doc_count': 1}

    service, _ = build_service(os_responses={'_scheduler_jobs': response})
    jobs = service.get_summary(USER).jobs

    assert jobs.recent_jobs[0].cost_unavailable is True
    assert jobs.cost_unavailable is True


def test_a_job_that_really_cost_nothing_still_reads_as_zero():
    """
    a job cancelled or failed before it ran was priced normally. unavailability is read
    from the flag the scheduler wrote, never inferred from a zero amount.
    """
    response = dict(JOBS_RESPONSE)
    response['hits'] = {
        'total': {'value': 1},
        'hits': [
            {
                '_source': {
                    'job_id': '103',
                    'name': 'cancelled',
                    'queue': 'normal',
                    'project': PROJECT_NAME,
                    'end_time': '2026-08-30T10:00:00+00:00',
                    'estimated_bom_cost': {'total': {'amount': 0.0, 'unit': 'USD'}},
                }
            }
        ],
    }

    service, _ = build_service(os_responses={'_scheduler_jobs': response})
    jobs = service.get_summary(USER).jobs

    assert jobs.recent_jobs[0].cost == 0.0
    assert jobs.recent_jobs[0].cost_unavailable is False
    assert jobs.cost_unavailable is False


def test_the_jobs_query_counts_the_estimates_that_are_missing_their_compute():
    """
    such a job does carry an amount, so the existing priced count finds nothing wrong
    with it and only this aggregation can.
    """
    service, os_client = build_service(os_responses={'_scheduler_jobs': JOBS_RESPONSE})
    service.get_summary(USER)

    _, body = next(query for query in os_client.queries if query[0].endswith('_jobs'))
    assert body['aggs']['unavailable'] == {
        'filter': {'term': {'estimated_bom_cost.price_unavailable': True}}
    }


# admin listing


def test_the_admin_listing_marks_a_user_whose_job_cost_is_incomplete():
    jobs = {
        'hits': {'total': {'value': 0}, 'hits': []},
        'aggregations': {
            'by_user': {
                'buckets': [
                    {
                        'key': USER,
                        'doc_count': 2,
                        'cost': {'value': 1.5},
                        'priced': {'value': 2},
                        'unavailable': {'doc_count': 1},
                    },
                    {
                        'key': OTHER_USER,
                        'doc_count': 2,
                        'cost': {'value': 9.0},
                        'priced': {'value': 2},
                        'unavailable': {'doc_count': 0},
                    },
                ]
            }
        },
    }

    service, _ = build_service(os_responses={'_scheduler_jobs': jobs}, config_values={})
    rows = {row.username: row for row in service.list_user_costs().listing}

    assert rows[USER].job_cost_unavailable is True
    # every job of theirs was priced, so their total is the whole story
    assert rows[OTHER_USER].job_cost_unavailable is None
    assert rows[OTHER_USER].job_cost == pytest.approx(9.0)


def test_list_user_costs_aggregates_across_the_three_sources():
    usage_dao = FakeUsageDAO()
    usage_dao.add(USER, MODEL_A, 2, 100, 50, today())
    usage_dao.add(OTHER_USER, MODEL_A, 8, 700, 350, today())

    now = arrow.utcnow()
    created = now.shift(hours=-4).int_timestamp * 1000
    updated = now.shift(hours=-2).int_timestamp * 1000
    sessions = {
        'hits': {
            'hits': [
                dict(
                    session_hit('sess-1', 'STOPPED', 'm5.large', created, updated),
                    _source=dict(
                        session_hit('sess-1', 'STOPPED', 'm5.large', created, updated)[
                            '_source'
                        ],
                        owner=USER,
                    ),
                )
            ]
        }
    }
    jobs = {
        'hits': {'total': {'value': 0}, 'hits': []},
        'aggregations': {
            'by_user': {
                'buckets': [
                    {
                        'key': OTHER_USER,
                        'doc_count': 4,
                        'cost': {'value': 10.0},
                        'priced': {'value': 4},
                    }
                ]
            }
        },
    }

    service, _ = build_service(
        usage_dao=usage_dao,
        spend=120.0,
        os_responses={'_scheduler_jobs': jobs, 'user_sessions': sessions},
        prices={'m5.large': 0.1},
    )
    result = service.list_user_costs()
    rows = {row.username: row for row in result.listing}

    # both users appear: one from bedrock and desktops, one from bedrock and jobs
    assert set(rows) == {USER, OTHER_USER}
    assert rows[USER].ai_tokens == 150
    assert rows[USER].desktop_hours == pytest.approx(2.0, abs=0.01)
    assert rows[USER].desktop_cost == pytest.approx(0.2, abs=0.01)
    assert rows[USER].job_count == 0
    assert rows[OTHER_USER].ai_tokens == 1050
    assert rows[OTHER_USER].job_count == 4
    assert rows[OTHER_USER].job_cost == pytest.approx(10.0)
    # the ai split follows token share of the project spend
    assert rows[USER].ai_cost == pytest.approx(120.0 * 150 / 1200)
    assert rows[OTHER_USER].ai_cost == pytest.approx(120.0 * 1050 / 1200)
    # total is the sum of the three, and the listing leads with the biggest spender
    assert rows[OTHER_USER].total_cost == pytest.approx(
        rows[OTHER_USER].ai_cost + rows[OTHER_USER].job_cost
    )
    assert result.listing[0].username == OTHER_USER


def test_list_user_costs_reports_a_source_it_could_not_read():
    usage_dao = FakeUsageDAO()
    usage_dao.add(USER, MODEL_A, 1, 10, 10, today())

    service, _ = build_service(
        usage_dao=usage_dao,
        spend=10.0,
        os_responses={'_scheduler_jobs': RuntimeError('index_not_found_exception')},
        config_values={},
    )
    result = service.list_user_costs()

    # a read that failed is flagged, never silently rendered as nobody spending
    assert result.jobs_unavailable is True
    assert result.desktops_unavailable is True
    assert result.ai_unavailable is False
    assert result.listing[0].username == USER


# username guard


def test_get_summary_refuses_a_missing_username():
    service, _ = build_service()

    # get_username() is Optional, and an empty owner filter would read as every user.
    for missing in (None, ''):
        with pytest.raises(exceptions.SocaException):
            service.get_summary(missing)


def test_desktop_hits_refuses_a_missing_username_unless_all_users_is_asked_for():
    service, os_client = build_service(
        os_responses={'user_sessions': {'hits': {'hits': []}}}
    )

    with pytest.raises(exceptions.SocaException):
        service._desktop_hits(None, 0, 1)

    # the admin listing gets the same query by saying so explicitly
    service._desktop_hits(None, 0, 1, all_users=True)
    _, body = next(query for query in os_client.queries if 'user_sessions' in query[0])
    assert not any('term' in entry for entry in body['query']['bool']['filter'])


# one scoped read per project


def test_ai_reads_the_window_once_per_project():
    usage_dao = FakeUsageDAO()
    usage_dao.add(USER, MODEL_A, 2, 100, 50, today())
    usage_dao.add(OTHER_USER, MODEL_A, 8, 700, 350, today())

    service, _ = build_service(usage_dao=usage_dao, spend=120.0)
    service.get_summary(USER)

    # one project in play: the caller's totals and the project total come off the
    # same page, so the apportionment costs no extra read
    assert usage_dao.query_calls == 1


def test_ai_response_never_carries_another_username():
    usage_dao = FakeUsageDAO()
    usage_dao.add(USER, MODEL_A, 2, 100, 50, today())
    usage_dao.add(OTHER_USER, MODEL_A, 8, 700, 350, today())

    service, _ = build_service(usage_dao=usage_dao, spend=120.0)
    result = service.get_summary(USER)

    # the apportionment needs the project total, not a per user split. nobody else's
    # name may reach the caller.
    assert OTHER_USER not in result.model_dump_json()
    assert result.ai.projects[0].total_tokens == 150
    assert result.ai.projects[0].cost == pytest.approx(120.0 * 150 / 1200)


# stop time


def test_desktop_bills_to_the_recorded_stop_time_not_the_last_write():
    now = arrow.utcnow()
    created = now.shift(days=-26).int_timestamp * 1000
    stopped = now.shift(days=-25).int_timestamp * 1000
    # renamed on day 25: updated_on moved, the desktop did not start costing again
    touched = now.shift(days=-1).int_timestamp * 1000

    service, _ = build_service(
        os_responses={
            'user_sessions': {
                'hits': {
                    'hits': [
                        session_hit(
                            'sess-1',
                            'STOPPED',
                            'm5.large',
                            created,
                            touched,
                            stopped_on=stopped,
                        )
                    ]
                }
            }
        },
        prices={'m5.large': 0.1},
    )
    session = service.get_summary(USER).desktops.sessions[0]

    # one day of running, not the twenty four days of sitting stopped
    assert session.hours == pytest.approx(24.0, abs=0.1)
    # no recorded runs: the one interval is an estimate now, and says so
    assert session.stop_time_estimated is True
    assert session.cost == pytest.approx(2.4, abs=0.05)


def test_live_desktop_still_bills_to_now():
    now = arrow.utcnow()
    created = now.shift(hours=-3).int_timestamp * 1000

    service, _ = build_service(
        os_responses={
            'user_sessions': {
                'hits': {
                    'hits': [
                        session_hit('sess-2', 'READY', 'm5.large', created, created)
                    ]
                }
            }
        },
        prices={'m5.large': 0.1},
    )
    session = service.get_summary(USER).desktops.sessions[0]

    # a running desktop has no stop time and must not be cut short by one
    assert session.hours == pytest.approx(3.0, abs=0.01)
    # no recorded runs: the one interval is an estimate now, and says so
    assert session.stop_time_estimated is True


def test_legacy_desktop_falls_back_to_the_last_write_and_says_so():
    now = arrow.utcnow()
    created = now.shift(hours=-5).int_timestamp * 1000
    touched = now.shift(hours=-4).int_timestamp * 1000

    service, _ = build_service(
        os_responses={
            'user_sessions': {
                'hits': {
                    'hits': [
                        session_hit('sess-3', 'STOPPED', 'm5.large', created, touched)
                    ]
                }
            }
        },
        prices={'m5.large': 0.1},
    )
    session = service.get_summary(USER).desktops.sessions[0]

    # stopped before the stop time was recorded: still an upper bound, and flagged
    assert session.hours == pytest.approx(1.0, abs=0.01)
    assert session.stop_time_estimated is True


def test_legacy_desktop_prefers_the_cleanup_notice_stop_time_to_the_last_write():
    now = arrow.utcnow()
    created = now.shift(days=-10).int_timestamp * 1000
    real_stop = now.shift(days=-9).int_timestamp * 1000
    touched = now.shift(days=-1).int_timestamp * 1000

    service, _ = build_service(
        os_responses={
            'user_sessions': {
                'hits': {
                    'hits': [
                        session_hit(
                            'sess-4',
                            'STOPPED',
                            'm5.large',
                            created,
                            touched,
                            cleanup_warning_stop_time=real_stop,
                        )
                    ]
                }
            }
        },
        prices={'m5.large': 0.1},
    )
    session = service.get_summary(USER).desktops.sessions[0]

    # the cleanup notice carries a real ec2 stop time, which beats the last write
    assert session.hours == pytest.approx(24.0, abs=0.1)
    assert session.stop_time_estimated is True


# terminated desktops


def test_terminated_desktop_inside_the_window_is_billed_to_its_stop_time():
    now = arrow.utcnow()
    created = now.shift(days=-10).int_timestamp * 1000
    stopped = now.shift(days=-9).int_timestamp * 1000
    # the deletion wrote the record again, days after the desktop stopped costing
    deleted = now.shift(days=-2).int_timestamp * 1000

    service, _ = build_service(
        os_responses={
            'user_sessions': {
                'hits': {
                    'hits': [
                        session_hit(
                            'sess-1',
                            'DELETED',
                            'm5.large',
                            created,
                            deleted,
                            stopped_on=stopped,
                        )
                    ]
                }
            }
        },
        prices={'m5.large': 0.1},
    )
    desktops = service.get_summary(USER).desktops
    session = desktops.sessions[0]

    # a desktop that ran and was later deleted still cost what it cost while running
    assert desktops.session_count == 1
    assert session.hours == pytest.approx(24.0, abs=0.1)
    assert session.cost == pytest.approx(2.4, abs=0.05)
    # no recorded runs: the one interval is an estimate now, and says so
    assert session.stop_time_estimated is True
    # the controller's word is DELETED; what a cost reader wants is Terminated
    assert session.state == 'Terminated'


def test_a_desktop_terminated_from_running_bills_to_the_deletion():
    now = arrow.utcnow()
    created = now.shift(hours=-6).int_timestamp * 1000
    deleted = now.shift(hours=-4).int_timestamp * 1000

    service, _ = build_service(
        os_responses={
            'user_sessions': {
                'hits': {
                    'hits': [
                        session_hit('sess-2', 'DELETED', 'm5.large', created, deleted)
                    ]
                }
            }
        },
        prices={'m5.large': 0.1},
    )
    session = service.get_summary(USER).desktops.sessions[0]

    # no recorded stop time on an older row: the deletion write is the best answer
    # there is, and it is reported as an estimate rather than as a measurement
    assert session.hours == pytest.approx(2.0, abs=0.01)
    assert session.stop_time_estimated is True
    assert session.state == 'Terminated'


def test_a_desktop_deleted_before_the_window_is_excluded():
    now = arrow.utcnow()
    created = now.shift(days=-60).int_timestamp * 1000
    deleted = now.shift(days=-45).int_timestamp * 1000

    service, os_client = build_service(
        os_responses={'user_sessions': {'hits': {'hits': []}}},
        prices={'m5.large': 0.1},
    )
    service.get_summary(USER)

    # the query itself excludes it: nothing that stopped before the window starts is
    # asked for unless it is still live, so a long dead desktop never reaches the page
    _, body = next(query for query in os_client.queries if 'user_sessions' in query[0])
    clause = body['query']['bool']
    assert clause['minimum_should_match'] == 1
    live = next(
        entry['terms']['state.raw'] for entry in clause['should'] if 'terms' in entry
    )
    assert 'DELETED' not in live
    ranges = [entry for entry in clause['should'] if 'range' in entry]
    updated_lower_bound = next(
        entry['range']['updated_on']['gte']
        for entry in ranges
        if 'updated_on' in entry['range']
    )
    assert deleted < updated_lower_bound
    assert created < updated_lower_bound


def test_a_terminating_desktop_reads_as_terminated_too():
    now = arrow.utcnow()
    created = now.shift(hours=-3).int_timestamp * 1000
    deleting = now.shift(hours=-1).int_timestamp * 1000

    service, _ = build_service(
        os_responses={
            'user_sessions': {
                'hits': {
                    'hits': [
                        session_hit('sess-3', 'DELETING', 'm5.large', created, deleting)
                    ]
                }
            }
        },
        prices={'m5.large': 0.1},
    )
    session = service.get_summary(USER).desktops.sessions[0]

    assert session.state == 'Terminated'
    assert session.hours == pytest.approx(2.0, abs=0.01)


def test_terminated_desktops_count_toward_the_admin_listing():
    now = arrow.utcnow()
    created = now.shift(hours=-5).int_timestamp * 1000
    stopped = now.shift(hours=-3).int_timestamp * 1000
    hit = session_hit(
        'sess-4', 'DELETED', 'm5.large', created, created, stopped_on=stopped
    )
    hit['_source']['owner'] = USER

    service, _ = build_service(
        os_responses={
            'user_sessions': {'hits': {'hits': [hit]}},
            '_scheduler_jobs': {
                'hits': {'total': {'value': 0}, 'hits': []},
                'aggregations': {'by_user': {'buckets': []}},
            },
        },
        prices={'m5.large': 0.1},
    )
    rows = {row.username: row for row in service.list_user_costs().listing}

    # the admin view reads the same sessions, so a terminated desktop counts there too
    assert rows[USER].desktop_session_count == 1
    assert rows[USER].desktop_hours == pytest.approx(2.0, abs=0.01)


def test_a_session_indexed_under_two_generations_is_counted_once():
    """
    the controller writes and deletes under a versioned index name while this reads the
    alias, which spans every generation of it. a reindexed desktop has a document under
    more than one, and billing both would double its hours.
    """
    now = arrow.utcnow()
    created = now.shift(hours=-4).int_timestamp * 1000
    stopped = now.shift(hours=-2).int_timestamp * 1000

    stale = session_hit('sess-1', 'STOPPED', 'm5.large', created, created)
    current = session_hit(
        'sess-1', 'STOPPED', 'm5.large', created, stopped, stopped_on=stopped
    )

    service, _ = build_service(
        os_responses={'user_sessions': {'hits': {'hits': [stale, current]}}},
        prices={'m5.large': 0.1},
    )
    desktops = service.get_summary(USER).desktops

    assert desktops.session_count == 1
    # the newer document wins, so the recorded stop time is the one that counts
    assert desktops.sessions[0].hours == pytest.approx(2.0, abs=0.01)
    assert desktops.sessions[0].stop_time_estimated is True


# terminated desktops kept as history


def history_row(
    session_id,
    owner,
    created_on,
    stopped_on,
    deleted_on,
    instance_type='m5.large',
    stop_time_estimated=False,
):
    return {
        'owner': owner,
        'idea_session_id': session_id,
        'name': session_id,
        'base_os': 'amazonlinux2023',
        'instance_type': instance_type,
        'project_id': 'project-1',
        'created_on': created_on,
        'stopped_on': stopped_on,
        'stop_time_estimated': stop_time_estimated,
        'deleted_on': deleted_on,
    }


def test_a_terminated_desktop_is_costed_from_its_history_record():
    now = arrow.utcnow()
    created = now.shift(hours=-6).int_timestamp * 1000
    stopped = now.shift(hours=-4).int_timestamp * 1000
    deleted = now.shift(hours=-1).int_timestamp * 1000

    service, _ = build_service(
        os_responses={'user_sessions': {'hits': {'hits': []}}},
        prices={'m5.large': 0.1},
        history_rows=[history_row('sess-1', USER, created, stopped, deleted)],
    )
    desktops = service.get_summary(USER).desktops

    # the session row and its search document are both long gone
    assert desktops.session_count == 1
    session = desktops.sessions[0]
    assert session.state == 'Terminated'
    assert session.hours == pytest.approx(2.0, abs=0.01)
    assert session.cost == pytest.approx(0.2, abs=0.01)
    # no recorded runs: the one interval is an estimate now, and says so
    assert session.stop_time_estimated is True


def test_an_estimated_history_stop_is_reported_as_estimated():
    now = arrow.utcnow()
    created = now.shift(hours=-8).int_timestamp * 1000
    stopped = now.shift(hours=-4).int_timestamp * 1000
    deleted = now.shift(hours=-1).int_timestamp * 1000
    start_ms = now.shift(hours=-5).int_timestamp * 1000
    end_ms = now.int_timestamp * 1000

    service, _ = build_service(
        os_responses={'user_sessions': {'hits': {'hits': []}}},
        prices={'m5.large': 0.1},
        history_rows=[
            history_row(
                'sess-1',
                USER,
                created,
                stopped,
                deleted,
                stop_time_estimated=True,
            )
        ],
    )
    hits = service._history_hits(USER, start_ms, end_ms)
    session = service._sessions_from(hits, start_ms, end_ms)[0]

    assert session.hours == pytest.approx(1.0, abs=0.01)
    assert session.stop_time_estimated is True


def test_a_legacy_history_deletion_time_is_reported_as_estimated():
    now = arrow.utcnow()
    created = now.shift(hours=-8).int_timestamp * 1000
    deleted = now.shift(hours=-1).int_timestamp * 1000
    start_ms = now.shift(hours=-5).int_timestamp * 1000
    end_ms = now.int_timestamp * 1000

    service, _ = build_service(
        os_responses={'user_sessions': {'hits': {'hits': []}}},
        prices={'m5.large': 0.1},
        history_rows=[history_row('sess-1', USER, created, deleted, deleted)],
    )
    hits = service._history_hits(USER, start_ms, end_ms)
    session = service._sessions_from(hits, start_ms, end_ms)[0]

    assert session.hours == pytest.approx(4.0, abs=0.01)
    assert session.stop_time_estimated is True


def test_a_desktop_deleted_before_the_window_is_left_out_of_history():
    now = arrow.utcnow()
    created = now.shift(days=-90).int_timestamp * 1000
    stopped = now.shift(days=-89).int_timestamp * 1000
    deleted = now.shift(days=-88).int_timestamp * 1000

    service, _ = build_service(
        os_responses={'user_sessions': {'hits': {'hits': []}}},
        prices={'m5.large': 0.1},
        history_rows=[history_row('sess-old', USER, created, stopped, deleted)],
    )
    desktops = service.get_summary(USER).desktops

    # the retention window is far longer than the costing window, so old rows are read
    # and then dropped rather than billed
    assert desktops.session_count == 0


def test_history_wins_over_a_search_document_that_was_never_removed():
    now = arrow.utcnow()
    created = now.shift(hours=-8).int_timestamp * 1000
    stopped = now.shift(hours=-6).int_timestamp * 1000
    deleted = now.shift(hours=-5).int_timestamp * 1000

    # the leaked document says the desktop is still stopped and was written later
    leaked = session_hit('sess-1', 'STOPPED', 'm5.large', created, deleted)

    service, _ = build_service(
        os_responses={'user_sessions': {'hits': {'hits': [leaked]}}},
        prices={'m5.large': 0.1},
        history_rows=[history_row('sess-1', USER, created, stopped, deleted)],
    )
    desktops = service.get_summary(USER).desktops

    # counted once, and the record written at the deletion is the one believed
    assert desktops.session_count == 1
    assert desktops.sessions[0].state == 'Terminated'
    assert desktops.sessions[0].hours == pytest.approx(2.0, abs=0.01)


def test_terminated_desktops_reach_the_administrator_listing():
    now = arrow.utcnow()
    created = now.shift(hours=-5).int_timestamp * 1000
    stopped = now.shift(hours=-3).int_timestamp * 1000
    deleted = now.shift(hours=-2).int_timestamp * 1000

    service, _ = build_service(
        os_responses={
            'user_sessions': {'hits': {'hits': []}},
            '_scheduler_jobs': {
                'hits': {'total': {'value': 0}, 'hits': []},
                'aggregations': {'by_user': {'buckets': []}},
            },
        },
        prices={'m5.large': 0.1},
        history_rows=[history_row('sess-1', OTHER_USER, created, stopped, deleted)],
    )
    rows = {row.username: row for row in service.list_user_costs().listing}

    assert rows[OTHER_USER].desktop_session_count == 1
    assert rows[OTHER_USER].desktop_hours == pytest.approx(2.0, abs=0.01)


def test_a_history_read_that_fails_leaves_the_live_desktops_alone():
    now = arrow.utcnow()
    created = now.shift(hours=-3).int_timestamp * 1000

    service, _ = build_service(
        os_responses={
            'user_sessions': {
                'hits': {
                    'hits': [
                        session_hit('sess-live', 'READY', 'm5.large', created, created)
                    ]
                }
            }
        },
        prices={'m5.large': 0.1},
    )
    # the page stays up with what is known, and says it is not the whole figure
    service._history_table = lambda: (_ for _ in ()).throw(RuntimeError('throttled'))
    desktops = service.get_summary(USER).desktops

    assert desktops.session_count == 1
    assert desktops.sessions[0].name == 'sess-live'
    assert desktops.is_unavailable is True
    assert service.desktops_complete is False
    assert service.desktop_records is None


@pytest.mark.parametrize('real_stop_hours', [24, None, 96])
def test_cleanup_warning_live_cost_matches_controller_history(real_stop_hours):
    import importlib.util
    from pathlib import Path
    from types import SimpleNamespace

    path = (
        Path(__file__).resolve().parents[3]
        / 'idea-virtual-desktop-controller/src/ideavirtualdesktopcontroller/app/sessions'
        / 'virtual_desktop_session_history_db.py'
    )
    spec = importlib.util.spec_from_file_location('session_history_regression', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    created = arrow.get('2026-09-01').int_timestamp * 1000
    warning = created + 72 * 3600000
    real_stop = (
        created + real_stop_hours * 3600000 if real_stop_hours is not None else None
    )
    deleted = created + 120 * 3600000
    hit = session_hit(
        'session-test',
        'STOPPED',
        'm5.large',
        created,
        warning,
        stopped_on=warning,
        cleanup_warning_stop_time=real_stop,
    )
    session = SimpleNamespace(
        **dict(hit['_source'], owner=USER, project=None, hibernation_enabled=False)
    )
    session.cleanup_warning_stop_time = real_stop
    session.server = SimpleNamespace(instance_type='m5.large', instance_id='i-0abc')
    history = module.VirtualDesktopSessionHistoryDB(None, logger=object())
    history.get_retention_days = lambda: 400
    row = history.build_entry(session, deleted_on=deleted)
    service, _ = build_service(prices={'m5.large': 0.1}, history_rows=[row])
    live = service._sessions_from([hit], created, deleted)[0]
    saved = service._sessions_from(
        service._history_hits(USER, created, deleted), created, deleted
    )[0]
    assert live.hours == saved.hours == min(real_stop_hours or 72, 72)
    assert live.cost == saved.cost
    assert live.stop_time_estimated == saved.stop_time_estimated


# recorded runs


def run_row(session_id, owner, started_on, stopped_on=None, reconciled=False):
    row = {
        'owner': owner,
        'idea_session_id': f'{session_id}#run#{started_on}',
        'run_of': session_id,
        'instance_id': 'i-0abc',
        'instance_type': 'm5.large',
        'started_on': started_on,
    }
    if stopped_on is not None:
        row['stopped_on'] = stopped_on
    if reconciled:
        row['reconciled'] = True
    return row


def live_hit(session_id, state, created, updated, instance_id=None, **kwargs):
    hit = session_hit(session_id, state, 'm5.large', created, updated, **kwargs)
    if instance_id is not None:
        hit['_source']['server']['instance_id'] = instance_id
    return hit


def ms(moment):
    return moment.int_timestamp * 1000


def summary_session(hits, history_rows, cloudwatch=None):
    service, _ = build_service(
        os_responses={'user_sessions': {'hits': {'hits': hits}}},
        prices={'m5.large': 0.1},
        history_rows=history_rows,
        cloudwatch=cloudwatch,
    )
    sessions = service.get_summary(USER).desktops.sessions
    return sessions[0] if sessions else None


def test_a_desktop_with_two_runs_in_the_window_bills_only_the_run_time():
    now = arrow.utcnow()
    created = now.shift(days=-10)
    first = created.shift(seconds=1)
    second = now.shift(days=-2)
    session = summary_session(
        [
            live_hit(
                'sess-1',
                'STOPPED',
                ms(created),
                ms(second.shift(hours=3)),
                stopped_on=ms(second.shift(hours=3)),
            )
        ],
        [
            run_row('sess-1', USER, ms(first), ms(first.shift(hours=2))),
            run_row('sess-1', USER, ms(second), ms(second.shift(hours=3))),
        ],
    )

    # five hours of running, not eight days from creation to the last stop
    assert session.hours == pytest.approx(5.0, abs=0.01)
    assert session.cost == pytest.approx(0.5, abs=0.01)
    assert session.stop_time_estimated is None


def test_a_live_desktop_bills_its_open_run_to_now():
    now = arrow.utcnow()
    created = now.shift(days=-20)
    started = now.shift(hours=-1)
    session = summary_session(
        [live_hit('sess-1', 'READY', ms(created), ms(started))],
        [
            run_row('sess-1', USER, ms(created), ms(created.shift(hours=2))),
            run_row('sess-1', USER, ms(started)),
        ],
    )

    # started an hour ago after sitting stopped: three hours, not twenty days
    assert session.hours == pytest.approx(3.0, abs=0.01)
    assert session.stop_time_estimated is None


def test_a_desktop_stopped_all_window_bills_nothing():
    now = arrow.utcnow()
    created = now.shift(days=-60)
    # renamed two days ago; the row was written before stops were stamped
    session = summary_session(
        [live_hit('sess-1', 'STOPPED', ms(created), ms(now.shift(days=-2)))],
        [run_row('sess-1', USER, ms(created), ms(created.shift(days=1)))],
    )

    assert session is None


class FakeCloudWatch:
    def __init__(self, hours=None, raises=None):
        self.hours = hours or {}
        self.raises = raises
        self.calls = []

    def get_metric_data(self, **request):
        self.calls.append(request)
        if self.raises is not None:
            raise self.raises
        results = []
        for query in request['MetricDataQueries']:
            stat = query['MetricStat']
            assert stat['Metric']['MetricName'] == 'CPUUtilization'
            assert stat['Period'] == 3600 and stat['Stat'] == 'SampleCount'
            instance_id = stat['Metric']['Dimensions'][0]['Value']
            stamps = self.hours.get(instance_id, [])
            results.append(
                {
                    'Id': query['Id'],
                    'Timestamps': [stamp.datetime for stamp in stamps],
                    'Values': [12.0 for _ in stamps],
                }
            )
        return {'MetricDataResults': results}


def test_a_desktop_from_before_runs_were_recorded_is_estimated_from_cloudwatch():
    now = arrow.utcnow()
    created = now.shift(days=-20)
    ran = now.shift(days=-5).floor('hour')
    cloudwatch = FakeCloudWatch(
        hours={
            'i-0abc': [ran.shift(hours=n) for n in range(4)],
            'i-0def': [ran.shift(hours=1)],
        }
    )
    service, _ = build_service(
        os_responses={
            'user_sessions': {
                'hits': {
                    'hits': [
                        live_hit('sess-1', 'READY', ms(created), ms(created), 'i-0abc'),
                        live_hit('sess-2', 'READY', ms(created), ms(created), 'i-0def'),
                    ]
                }
            }
        },
        prices={'m5.large': 0.1},
        cloudwatch=cloudwatch,
    )
    sessions = {
        s.idea_session_id: s for s in service.get_summary(USER).desktops.sessions
    }

    # the hours CloudWatch saw the instance report, not twenty days, and said to be estimated
    assert sessions['sess-1'].hours == pytest.approx(4.0, abs=0.01)
    assert sessions['sess-1'].stop_time_estimated is True
    assert sessions['sess-2'].hours == pytest.approx(1.0, abs=0.01)
    # one batched read for both desktops
    assert len(cloudwatch.calls) == 1
    assert len(cloudwatch.calls[0]['MetricDataQueries']) == 2

    # cached: a second page does not read CloudWatch again
    service.get_summary(USER)
    assert len(cloudwatch.calls) == 1


def test_an_unreadable_cloudwatch_falls_back_to_the_whole_interval_and_says_so():
    now = arrow.utcnow()
    created = now.shift(days=-20)
    session = summary_session(
        [live_hit('sess-1', 'READY', ms(created), ms(created), 'i-0abc')],
        [],
        cloudwatch=FakeCloudWatch(raises=RuntimeError('AccessDenied')),
    )

    assert session.hours == pytest.approx(20 * 24, abs=0.01)
    assert session.stop_time_estimated is True


def test_only_the_time_before_the_first_run_is_estimated():
    now = arrow.utcnow()
    created = now.shift(days=-20)
    started = now.shift(days=-2)
    ran = now.shift(days=-10).floor('hour')
    session = summary_session(
        [live_hit('sess-1', 'READY', ms(created), ms(started), 'i-0abc')],
        [run_row('sess-1', USER, ms(started))],
        cloudwatch=FakeCloudWatch(hours={'i-0abc': [ran, ran.shift(hours=1)]}),
    )

    # two hours seen before the upgrade plus the two days running since
    assert session.hours == pytest.approx(2 + 48, abs=0.01)
    assert session.stop_time_estimated is True


def test_the_admin_listing_bills_the_recorded_runs():
    now = arrow.utcnow()
    created = now.shift(days=-20)
    started = now.shift(hours=-2)
    service, _ = build_service(
        os_responses={
            'user_sessions': {
                'hits': {
                    'hits': [
                        {
                            '_source': dict(
                                live_hit('sess-1', 'READY', ms(created), ms(started))[
                                    '_source'
                                ],
                                owner=OTHER_USER,
                            )
                        }
                    ]
                }
            },
            '_scheduler_jobs': {
                'hits': {'total': {'value': 0}, 'hits': []},
                'aggregations': {'by_user': {'buckets': []}},
            },
        },
        prices={'m5.large': 0.1},
        history_rows=[
            run_row('sess-1', OTHER_USER, ms(created), ms(created.shift(hours=1))),
            run_row('sess-1', OTHER_USER, ms(started)),
        ],
    )
    rows = {row.username: row for row in service.list_user_costs().listing}

    assert rows[OTHER_USER].desktop_hours == pytest.approx(3.0, abs=0.01)


def test_the_time_before_a_reconciled_run_is_still_estimated():
    now = arrow.utcnow()
    created = now.shift(days=-20)
    first = now.shift(days=-15)
    # the controller found the desktop running with no open run an hour ago
    reconciled = now.shift(hours=-1)
    ran = now.shift(days=-5).floor('hour')
    session = summary_session(
        [live_hit('sess-1', 'READY', ms(created), ms(reconciled), 'i-0abc')],
        [
            run_row('sess-1', USER, ms(created.shift(seconds=1)), ms(first)),
            run_row('sess-1', USER, ms(reconciled), reconciled=True),
        ],
        cloudwatch=FakeCloudWatch(hours={'i-0abc': [ran, ran.shift(hours=1)]}),
    )

    # five days of the first run, the two hours CloudWatch saw in the unrecorded gap,
    # and the hour since the reconciliation; not the fifteen days of the gap
    assert session.hours == pytest.approx(5 * 24 + 2 + 1, abs=0.01)
    assert session.stop_time_estimated is True


def test_two_runs_closed_together_bill_their_union_not_their_sum():
    now = arrow.utcnow()
    created = now.shift(days=-3)
    first = created.shift(seconds=1)
    # running, to ERROR, back to READY: a second run opens while the first is still
    # open, and the stop closes both at once
    second = first.shift(hours=2)
    stop = first.shift(hours=5)
    session = summary_session(
        [live_hit('sess-1', 'STOPPED', ms(created), ms(stop), stopped_on=ms(stop))],
        [
            run_row('sess-1', USER, ms(first), ms(stop)),
            run_row('sess-1', USER, ms(second), ms(stop)),
        ],
    )

    assert session.hours == pytest.approx(5.0, abs=0.01)


def test_a_report_past_its_deadline_reads_no_cloudwatch_and_flags_the_fallback():
    import time

    now = arrow.utcnow()
    created = now.shift(days=-20)
    cloudwatch = FakeCloudWatch(hours={'i-0abc': [now.shift(days=-5).floor('hour')]})
    service, _ = build_service(prices={'m5.large': 0.1}, cloudwatch=cloudwatch)
    source = live_hit('sess-1', 'READY', ms(created), ms(created), 'i-0abc')['_source']

    service._prefetch_running_hours(
        [source], {}, ms(created), ms(now), deadline=time.monotonic() - 1
    )
    session = service._desktop_session(source, ms(created), ms(now))

    assert cloudwatch.calls == []
    assert session.hours == pytest.approx(20 * 24, abs=0.01)
    assert session.stop_time_estimated is True


def test_time_older_than_cloudwatch_retention_is_unknown_not_idle():
    now = arrow.utcnow()
    created = now.shift(days=-500)
    ran = now.shift(days=-5).floor('hour')
    service, _ = build_service(
        prices={'m5.large': 0.1},
        cloudwatch=FakeCloudWatch(hours={'i-0abc': [ran]}),
    )
    source = live_hit('sess-1', 'READY', ms(created), ms(created), 'i-0abc')['_source']
    start = ms(now.shift(days=-460))
    service._prefetch_running_hours([source], {}, start, ms(now))
    session = service._desktop_session(source, start, ms(now))

    # the five days CloudWatch no longer holds count whole, flagged; the rest is
    # the one hour it saw
    assert session.hours == pytest.approx(5 * 24 + 1, abs=0.05)
    assert session.stop_time_estimated is True


# window on cluster time zone days


def jobs_range(os_client):
    index, body = next(
        (index, body) for index, body in os_client.queries if '_scheduler_jobs' in index
    )
    return body['query']['bool']['filter'][0]['range']['end_time']


def test_listing_window_starts_at_local_midnight_in_the_cluster_time_zone(monkeypatch):
    """
    10 pm on 12 october in new york is already 13 october in utc. reporting draws days in
    the cluster time zone, so the listing's 30 days are 13 september..12 october, from new
    york midnight, not the utc days 14 september..13 october.
    """
    monkeypatch.setattr(arrow, 'utcnow', lambda: arrow.get('2026-10-13T02:00:00Z'))
    service, os_client = build_service(
        config_values={
            'cluster.timezone': 'America/New_York',
            'virtual-desktop-controller.opensearch.dcv_session.alias': 'idea-test_vdc_user_sessions',
        },
    )

    result = service.list_user_costs()

    assert result.start_date == '2026-09-13'
    assert result.end_date == '2026-10-12'
    window = jobs_range(os_client)
    assert arrow.get(window['gte']) == arrow.get('2026-09-13T04:00:00Z')
    assert arrow.get(window['lte']) == arrow.get('2026-10-13T02:00:00Z')


def test_summary_window_uses_the_cluster_time_zone_too(monkeypatch):
    monkeypatch.setattr(arrow, 'utcnow', lambda: arrow.get('2026-10-13T02:00:00Z'))
    service, _ = build_service(
        config_values={'cluster.timezone': 'America/New_York'},
    )

    result = service.get_summary(USER)

    assert (result.start_date, result.end_date) == ('2026-09-13', '2026-10-12')


def test_bedrock_usage_window_stays_on_utc_days(monkeypatch):
    """the bedrock day rows are keyed by utc date; the time zone change leaves them alone"""
    monkeypatch.setattr(arrow, 'utcnow', lambda: arrow.get('2026-10-13T02:00:00Z'))
    assert usage_window_dates() == ('2026-09-14', '2026-10-13')


# effective compute rate


class RateConfig(FakeConfig):
    def get(self, key, default=None, required=False, module_id=None):
        return self.values.get(key, default)

    def get_bool(self, key, default=None, required=False, module_id=None):
        return self.values.get(key, default)


def priced_session_service(multiplier, billed=False):
    now = arrow.utcnow()
    created = now.shift(hours=-4).int_timestamp * 1000
    updated = now.shift(hours=-2).int_timestamp * 1000
    values = {
        'virtual-desktop-controller.opensearch.dcv_session.alias': 'idea-test_vdc_user_sessions',
    }
    if multiplier is not None:
        values['cluster.costs.compute_rate_multiplier'] = multiplier
    if billed:
        values['cluster-manager.metrics.cost.enabled'] = True
        values['metrics.provider'] = 'dogstatsd'
    service, _ = build_service(
        os_responses={
            'user_sessions': {
                'hits': {
                    'hits': [
                        {
                            '_source': dict(
                                session_hit(
                                    'sess-1', 'STOPPED', 'm5.large', created, updated
                                )['_source'],
                                owner=USER,
                            )
                        }
                    ]
                }
            }
        },
        prices={'m5.large': 0.1},
    )
    service.context._config = RateConfig(values)
    service.context._aws.aws_partition = lambda: 'aws'
    return service


@pytest.mark.parametrize(
    'multiplier,expected',
    [
        (None, 0.2),  # unset: list rate
        (1.0, 0.2),
        (0.72, 0.144),
        ('0.72', 0.144),
        (0, 0.2),  # invalid values are ignored, not applied
        (-1, 0.2),
        (1.6, 0.2),
        ('cheap', 0.2),
    ],
)
def test_without_the_bill_desktop_hours_are_priced_at_the_effective_rate(
    multiplier, expected
):
    session = priced_session_service(multiplier).get_summary(USER).desktops.sessions[0]
    assert session.cost == pytest.approx(expected, abs=0.002)


def test_with_the_bill_desktop_hours_are_priced_at_the_list_rate():
    # the Cost Explorer bill scales the rows, so the rate is not priced in
    service = priced_session_service(0.72, billed=True)
    session = service.get_summary(USER).desktops.sessions[0]
    assert session.cost == pytest.approx(0.2, abs=0.002)


def test_the_listing_applies_the_rate_once():
    service = priced_session_service(0.5)
    rows = {row.username: row for row in service.list_user_costs().listing}
    # 2 hours x 0.1 x 0.5, not x 0.25
    assert rows[USER].desktop_cost == pytest.approx(0.1, abs=0.002)


def test_a_backfilled_deleted_desktop_bills_what_cloudwatch_saw():
    now = arrow.utcnow()
    created = now.shift(days=-25)
    deleted = now.shift(days=-9)
    ran = now.shift(days=-20).floor('hour')
    row = history_row('sess-1', USER, ms(created), ms(deleted), ms(deleted))
    row['instance_id'] = 'i-0abc'
    session = summary_session(
        [],
        [row],
        cloudwatch=FakeCloudWatch(hours={'i-0abc': [ran, ran.shift(hours=1)]}),
    )

    # two hours, not the sixteen days from creation to deletion
    assert session.hours == pytest.approx(2.0, abs=0.01)
    assert session.stop_time_estimated is True


def test_a_deleted_desktop_with_unknown_usage_is_counted_not_priced():
    now = arrow.utcnow()
    created = now.shift(days=-25)
    deleted = now.shift(days=-9)
    row = history_row('sess-1', USER, ms(created), ms(deleted), ms(deleted))
    row['instance_unknown'] = True
    service, _ = build_service(
        os_responses={'user_sessions': {'hits': {'hits': []}}},
        prices={'m5.large': 0.1},
        history_rows=[row],
    )
    desktops = service.get_summary(USER).desktops

    assert desktops.session_count == 1
    assert desktops.cost == 0.0
    assert desktops.hours == 0.0
    assert desktops.unpriced_sessions == 1
    assert desktops.usage_unknown_sessions == 1
    assert desktops.sessions[0].usage_unknown is True
    assert desktops.sessions[0].cost is None


def test_an_unknown_desktop_deleted_before_the_window_is_left_out():
    now = arrow.utcnow()
    created = now.shift(days=-80)
    deleted = now.shift(days=-60)
    row = history_row('sess-1', USER, ms(created), ms(deleted), ms(deleted))
    row['instance_unknown'] = True
    assert summary_session([], [row]) is None


def test_a_desktop_deleted_before_it_had_an_instance_never_ran():
    now = arrow.utcnow()
    created = now.shift(days=-3)
    deleted = now.shift(days=-2)
    row = history_row('sess-1', USER, ms(created), ms(deleted), ms(deleted))
    row['never_ran'] = True
    # the provisioning run the controller opened at creation is not billed either
    session = summary_session(
        [], [row, run_row('sess-1', USER, ms(created), ms(deleted))]
    )
    assert session is None


@pytest.mark.parametrize('timeout', [False, True])
def test_admin_prefetch_is_batched_across_owners_with_one_deadline(
    monkeypatch, timeout
):
    from unittest.mock import Mock
    from ideadatamodel import UserCosts

    now = arrow.utcnow()
    created = now.shift(days=-20)
    hits = []
    for index, owner in enumerate((USER, OTHER_USER)):
        hit = live_hit(f'sess-{index}', 'READY', ms(created), ms(created), f'i-{index}')
        hit['_source']['owner'] = owner
        hits.append(hit)
    cloudwatch = FakeCloudWatch()
    service, _ = build_service(prices={'m5.large': 0.1}, cloudwatch=cloudwatch)
    service._desktop_hits = lambda *args, **kwargs: hits
    service._history_hits = lambda *args, **kwargs: []
    clock = [100.0]
    monkeypatch.setattr(my_costs_service.time, 'monotonic', lambda: clock[0])
    read = cloudwatch.get_metric_data

    def page(**request):
        result = read(**request)
        if len(cloudwatch.calls) > 1:
            raise RuntimeError('unexpected read after deadline')
        if timeout:
            clock[0] += 6
            result['NextToken'] = 'more'
        return result

    cloudwatch.get_metric_data = page
    prefetch = Mock(wraps=service._prefetch_running_hours)
    service._prefetch_running_hours = prefetch
    rows = {
        owner: UserCosts(
            username=owner,
            desktop_session_count=0,
            desktop_hours=0.0,
            desktop_cost=0.0,
            desktop_unpriced_sessions=0,
        )
        for owner in (USER, OTHER_USER)
    }
    assert service._desktops_by_user(rows.__getitem__, ms(created), ms(now)) is False
    assert prefetch.call_count == 1
    assert prefetch.call_args.args[-1] == 105.0
    assert len(cloudwatch.calls) == 1
    assert len(cloudwatch.calls[0]['MetricDataQueries']) == 2
    if timeout:
        assert all(row.desktop_hours == pytest.approx(480) for row in rows.values())


# a reporting period instead of the trailing window


def february():
    return resolve_period(
        ReportingPeriodRequest(
            period='custom', start_date='2024-02-01', end_date='2024-02-29'
        ),
        'UTC',
        datetime(2024, 3, 5, tzinfo=timezone.utc),
    )


def test_a_period_summary_reads_tokens_spend_and_jobs_for_the_same_days():
    usage_dao = FakeUsageDAO()
    usage_dao.add(USER, MODEL_A, 2, 100, 50, '2024-02-10')
    usage_dao.add(USER, MODEL_A, 1, 10, 10, '2024-03-02')
    service, os_client = build_service(usage_dao=usage_dao, spend=12.0)

    result = service.get_summary(USER, february())

    assert (result.window, result.start_date, result.end_date) == (
        'custom',
        '2024-02-01',
        '2024-02-29',
    )
    # March's tokens are outside the period
    assert result.ai.total_tokens == 150
    # the spend the tokens are a share of covers the same days
    assert service.context.projects.spend_dates == [('2024-02-01', '2024-02-29')]
    assert result.ai.cost == pytest.approx(12.0)
    window = next(
        clause['range']['end_time']
        for index, body in os_client.queries
        if 'jobs' in index
        for clause in body['query']['bool']['filter']
        if 'range' in clause
    )
    assert arrow.get(window['gte']) == arrow.get('2024-02-01T00:00:00+00:00')
    assert arrow.get(window['lte']) == arrow.get('2024-03-01T00:00:00+00:00')


def test_without_a_period_the_summary_keeps_its_trailing_window():
    service, _ = build_service(spend=1.0)
    service.get_summary(USER)
    assert set(service.context.projects.spend_dates) <= {None}


def test_a_period_listing_reads_each_project_for_the_period():
    usage_dao = FakeUsageDAO()
    usage_dao.add(USER, MODEL_A, 2, 100, 50, '2024-02-10')
    usage_dao.add(OTHER_USER, MODEL_A, 8, 700, 350, '2024-03-02')
    service, _ = build_service(usage_dao=usage_dao, spend=10.0)

    result = service.list_user_costs(period=february())

    assert (result.window, result.start_date, result.end_date) == (
        'custom',
        '2024-02-01',
        '2024-02-29',
    )
    rows = {row.username: row for row in result.listing}
    assert rows[USER].ai_tokens == 150 and OTHER_USER not in rows
    assert service.context.projects.spend_dates == [('2024-02-01', '2024-02-29')]


def test_a_period_summary_is_calibrated_like_the_stored_one(monkeypatch):
    from ideaclustermanager.app.costs import personal_costs_collector as collector

    calibrated = []
    monkeypatch.setattr(
        collector.MyCostsService,
        'get_summary',
        lambda self, username, period=None: collector.GetMyCostsSummaryResult(
            username=username
        ),
    )
    monkeypatch.setattr(
        collector,
        'calibrate_summary',
        lambda summary, costs, context, job_ratio=None: calibrated.append(costs),
    )
    service, _ = build_service()
    monkeypatch.setattr(collector, '_period_summaries', fresh_period_cache())
    monkeypatch.setattr(collector, 'cost_explorer_active', lambda context: True)
    summary = collector.period_summary(
        service.context, USER, february(), lambda: 'stored'
    )
    assert calibrated == ['stored'] and summary.fallback_estimate is None
    # a cluster that keeps no bill marks the summary an estimate, as the collector does
    monkeypatch.setattr(collector, '_period_summaries', fresh_period_cache())
    monkeypatch.setattr(collector, 'cost_explorer_active', lambda context: False)
    summary = collector.period_summary(
        service.context, USER, february(), lambda: 'stored'
    )
    assert summary.fallback_estimate is True and calibrated == ['stored']


def fresh_period_cache():
    from ideasdk.ttl_cache import Cache
    from ideaclustermanager.app.costs import personal_costs_collector as collector

    return Cache(
        maxsize=collector.PERIOD_SUMMARY_ENTRIES, ttl=collector.PERIOD_SUMMARY_SECONDS
    )


def stored_february(jobs_per_day, desktops_per_day, billed_days):
    """a stored projection whose first billed_days of February are billed, the rest pending"""
    from ideadatamodel import (
        GetMyCostsResult,
        MyCostsAmount,
        MyCostsDaily,
        MyCostsMonth,
    )

    def amount(per_day):
        return MyCostsAmount(
            daily=[
                MyCostsDaily(
                    date=f'2024-02-{day:02d}',
                    day=day,
                    amount=per_day,
                    status='ready' if day <= billed_days else 'pending',
                )
                for day in range(1, 30)
            ]
        )

    return GetMyCostsResult(
        currency='USD',
        state='ready',
        current=MyCostsMonth(
            start_date='2024-02-01',
            end_date='2024-02-29',
            jobs=amount(jobs_per_day),
            desktops=amount(desktops_per_day),
            desktop_disks=MyCostsAmount(),
            shared_storage=MyCostsAmount(),
            ai=MyCostsAmount(),
        ),
    )


def test_listing_rows_add_up_to_each_users_calibrated_summary(monkeypatch):
    from ideadatamodel import MyCostsAi, MyCostsDesktops, MyCostsJobs
    from ideaclustermanager.app.costs import personal_costs_collector as collector

    # list-price estimates a day, per user; both readers measure the same way, as the
    # per-user and all-user searches do
    rates = {USER: (4.0, 1.0, 2.5), OTHER_USER: (5.0, 0.5, 0.0)}

    def days(lower, upper):
        return (arrow.get(upper) - arrow.get(lower)).total_seconds() / 86400

    def jobs(self, username, lower, upper):
        return MyCostsJobs(cost=rates[username][0] * days(lower, upper))

    def desktops(self, username, lower, upper):
        return MyCostsDesktops(cost=rates[username][1] * days(lower, upper))

    def jobs_by_user(self, row_for, lower, upper):
        for name, (rate, _, _) in rates.items():
            row_for(name).job_cost += rate * days(lower, upper)
        return False

    def desktops_by_user(self, row_for, start_ms, end_ms):
        for name, (_, rate, _) in rates.items():
            row_for(name).desktop_cost += rate * days(start_ms / 1000, end_ms / 1000)
        return False

    def ai_by_user(self, row_for, *dates):
        for name, (_, _, cost) in rates.items():
            row_for(name).ai_cost += cost
        return False

    service_class = collector.MyCostsService
    monkeypatch.setattr(service_class, '_jobs', jobs)
    monkeypatch.setattr(service_class, '_desktops', desktops)
    monkeypatch.setattr(service_class, '_jobs_by_user', jobs_by_user)
    monkeypatch.setattr(service_class, '_desktops_by_user', desktops_by_user)
    monkeypatch.setattr(service_class, '_ai_by_user', ai_by_user)
    monkeypatch.setattr(
        service_class,
        '_ai',
        lambda self, name, *args, **kw: MyCostsAi(cost=rates[name][2]),
    )
    monkeypatch.setattr(collector, 'cost_explorer_active', lambda context: True)
    monkeypatch.setattr(collector, 'fallback_multiplier', lambda context: 0.8)
    monkeypatch.setattr(collector, '_period_summaries', fresh_period_cache())
    # the bill has user-a's first 20 days; user-b has nothing stored yet
    stored = {
        USER: stored_february(3.0, 2.0, 20),
        OTHER_USER: stored_february(None, None, 0),
    }
    service, _ = build_service()
    period = february()

    summaries = {
        name: collector.period_summary(
            service.context, name, period, lambda name=name: stored[name]
        )
        for name in stored
    }
    listing = service.list_user_costs(None, period)
    collector.calibrate_listing(listing, stored.get, service.context)
    rows = {row.username: row for row in listing.listing}

    for name, summary in summaries.items():
        row = rows[name]
        assert row.job_cost == pytest.approx(summary.jobs.cost)
        assert row.desktop_cost == pytest.approx(summary.desktops.cost)
        assert row.ai_cost == pytest.approx(summary.ai.cost)
        assert row.fallback_estimate is bool(summary.fallback_estimate)
    assert sum(row.total_cost for row in listing.listing) == pytest.approx(
        sum(s.ai.cost + s.jobs.cost + s.desktops.cost for s in summaries.values())
    )
    # billed days take the bill and pending days stay out; no bill is an estimate
    assert rows[USER].job_cost == pytest.approx(60.0)
    assert rows[USER].desktop_cost == pytest.approx(40.0)
    assert rows[USER].fallback_estimate is False
    whole = days(period.start, period.end)
    assert rows[OTHER_USER].job_cost == pytest.approx(5.0 * whole * 0.8)
    assert rows[OTHER_USER].fallback_estimate is True
    assert listing.fallback_estimate is True


def test_a_period_summary_is_measured_once_per_user_and_dates(monkeypatch):
    from ideaclustermanager.app.costs import personal_costs_collector as collector

    measured = []
    monkeypatch.setattr(collector, '_period_summaries', fresh_period_cache())
    monkeypatch.setattr(collector, 'cost_explorer_active', lambda context: False)
    monkeypatch.setattr(
        collector.MyCostsService,
        'get_summary',
        lambda self, username, period=None: (
            measured.append(username)
            or collector.GetMyCostsSummaryResult(username=username)
        ),
    )
    service, _ = build_service()
    first = collector.period_summary(service.context, USER, february(), None)
    first.username = 'changed by a caller'
    again = collector.period_summary(service.context, USER, february(), None)
    collector.period_summary(service.context, USER, None, None)
    assert measured == [USER, USER] and again.username == USER
    # past its lifetime the entry is measured again
    from ideasdk import ttl_cache

    later = time.time() + collector.PERIOD_SUMMARY_SECONDS + 1
    monkeypatch.setattr(ttl_cache.time, 'time', lambda: later)
    collector.period_summary(service.context, USER, february(), None)
    assert measured == [USER, USER, USER]
