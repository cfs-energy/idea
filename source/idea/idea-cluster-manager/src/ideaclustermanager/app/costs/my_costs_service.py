"""
what one user cost the cluster over the trailing usage window, from what IDEA itself
recorded: attributed bedrock tokens, scheduler job cost estimates and indexed desktop
uptime. the only billed figure read here is the project's bedrock spend, by cost
allocation tag, and it is only ever used to apportion, never shown whole.
"""

__all__ = (
    'MyCostsService',
    'LIVE_SESSION_STATES',
    'RECENT_JOBS',
    'MAX_SESSIONS',
    'MAX_ADMIN_SESSIONS',
    'SESSION_FIELDS',
    'TERMINATED_DISPLAY_STATE',
    'TERMINATED_SESSION_STATES',
    'USER_BUCKETS',
)

from ideadatamodel import (
    constants,
    exceptions,
    locale,
    GetUserProjectsRequest,
    ProjectBedrockUsage,
    MyCostsAi,
    MyCostsAiModel,
    MyCostsAiProject,
    MyCostsDesktopSession,
    MyCostsDesktops,
    MyCostsJob,
    MyCostsJobGroup,
    MyCostsJobs,
    GetMyCostsSummaryResult,
    ListUserCostsResult,
    UserCosts,
)
from ideadatamodel.reporting.job_cost import job_spend
from ideasdk.aws.compute_rate import list_rate_multiplier
from ideasdk.aws.ec2_price_list import operating_system_of
from ideasdk.utils import Utils

from boto3.dynamodb.conditions import Key

from ideaclustermanager.app.reporting.reporting_sources import source_not_created
from ideaclustermanager.app.projects.bedrock_usage_service import (
    USAGE_WINDOW,
    USAGE_WINDOW_DAYS,
    get_project_window_usage,
    list_bedrock_projects,
    usage_window_dates,
)

import arrow
import time
from typing import Dict, Iterable, List, Optional, Tuple

# states in which the instance behind a desktop is still running and still costing
LIVE_SESSION_STATES = frozenset(
    {'PROVISIONING', 'CREATING', 'INITIALIZING', 'READY', 'RESUMING'}
)

# a deleted desktop still cost what it cost while it ran. the controller hard deletes
# the table row, so the session index is the only remaining record of it.
TERMINATED_SESSION_STATES = frozenset({'DELETING', 'DELETED'})

# "DELETED" is the controller's word for a row that is gone; a cost page reader wants
# to know the desktop was terminated.
TERMINATED_DISPLAY_STATE = 'Terminated'

# Known limitation: the administrator view scans the history table. a cluster that
# outgrows one row per terminated desktop wants an index on the deletion time.
HISTORY_SCAN_PAGES = 1000

RECENT_JOBS = 20
GROUP_BUCKETS = 50
# Known limitation: one bucket per user in the admin listing. a larger cluster loses the
# tail of the listing and wants a composite aggregation instead.
USER_BUCKETS = 1000
# Known limitation: one page of sessions; paginate the search if a user ever exceeds it.
MAX_SESSIONS = 200
# every desktop session in the window across every user. only the fields the hours are
# computed from are fetched, so a page this size stays small.
MAX_ADMIN_SESSIONS = 10000
CPU_PREFETCH_SECONDS = 5

# the fields a session's hours and price are computed from; without this the query
# returns whole session documents, none of the rest of which is read.
SESSION_FIELDS = [
    'idea_session_id',
    'name',
    'owner',
    'base_os',
    'state',
    'created_on',
    'updated_on',
    'stopped_on',
    'cleanup_warning_stop_time',
    'server.instance_type',
    'server.instance_id',
]

# a run row in the session history: one interval the instance ran, pointing back at its
# desktop. the controller writes one per start, from 26.10.6.
RUN_OF = 'run_of'

# CloudWatch keeps hourly datapoints for 455 days; time older than that is unknown to
# it, not idle, and falls back to the whole interval
CPU_RETENTION_MS = 455 * 86400000
CPU_PERIOD = 3600
# one GetMetricData call takes at most 500 queries
CPU_QUERIES_PER_CALL = 500
# a day is settled, and its hours safe to keep, once CloudWatch has stopped filling it;
# an unsettled day is read again after CPU_RECENT_SECONDS
CPU_SETTLE_SECONDS = 3 * 3600
CPU_RECENT_SECONDS = 900
DAY_MS = 86400000
HOUR_MS = 3600000
# a run opened a moment after the desktop was created leaves no real gap to estimate
RUN_GRACE_MS = 60000
# the running hours of settled days, by (instance id, day) and shared by every reader in
# the process, so a backfill does not ask CloudWatch for the same day twice.
# ponytail: cleared whole when it reaches CPU_CACHE_DAYS; an LRU if that ever churns.
CPU_CACHE_DAYS = 100000
_cpu_hours_cache: Dict = {}

# spend is the sum of the line items, never total: records before 26.10.1 subtract a
# hypothetical reserved-instance discount from total. same figure as job_spend().
COST_FIELD = 'estimated_bom_cost.line_items_total.amount'
# the scheduler sets this when it could not price the instance hours. such a job still
# carries a real amount, so it cannot be detected from the amount being zero.
PRICE_UNAVAILABLE_FIELD = 'estimated_bom_cost.price_unavailable'
UNAVAILABLE_AGG = {'filter': {'term': {PRICE_UNAVAILABLE_FIELD: True}}}


def _round(value: float) -> float:
    return round(Utils.get_as_float(value, 0.0), 4)


def empty_user_costs(username: str) -> UserCosts:
    return UserCosts(
        username=username,
        ai_requests=0,
        ai_tokens=0,
        ai_cost=0.0,
        desktop_session_count=0,
        desktop_hours=0.0,
        desktop_cost=0.0,
        desktop_unpriced_sessions=0,
        job_count=0,
        job_cost=0.0,
        job_unpriced_jobs=0,
        total_cost=0.0,
    )


def _overlapping_sessions(start_ms: int) -> List[Dict]:
    # VDC writes updated_on only on a change, so a desktop running all window has none in it
    return [
        {'range': {'updated_on': {'gte': start_ms}}},
        {'terms': {'state.raw': sorted(LIVE_SESSION_STATES)}},
    ]


class MyCostsService:
    def __init__(self, context):
        self.context = context
        self.logger = context.logger('my-costs')
        # whether the last _desktops read found any record of the user's desktops
        self.desktop_records = None
        # False unless the last summary read every document it could have: the cap is on
        # documents, and a desktop can have several, so its session count cannot show this
        self.desktops_complete = False

    # opensearch

    def _os_client(self):
        analytics = self.context.analytics_service()
        if analytics is None:
            return None
        return analytics.os_client.os_client

    def _search(self, index: str, body: Dict) -> Optional[Dict]:
        os_client = self._os_client()
        if os_client is None:
            return None
        return os_client.search(index=index, body=body)

    # summary

    def get_summary(self, username: str, period=None) -> GetMyCostsSummaryResult:
        """
        the trailing window, or a resolved reporting period (resolve_period) when given.
        """
        # get_username() is Optional, and an empty owner filter reads as every user
        # further down. there is no sensible all-users answer to "what did I cost".
        if Utils.is_empty(username):
            raise exceptions.unauthorized_access()

        window, window_start, window_end, ai_start, ai_end = self.window(period)

        return GetMyCostsSummaryResult(
            username=username,
            window=window,
            start_date=window_start.format('YYYY-MM-DD'),
            end_date=window_end.format('YYYY-MM-DD')
            if period is None
            else period.end_date,
            currency=locale.get_currency_code(),
            ai=self._ai(username, ai_start, ai_end, dated=period is not None),
            jobs=self._jobs(username, window_start, window_end),
            desktops=self._desktops(username, window_start, window_end),
        )

    def window(self, period=None):
        """
        (name, start, end, ai start date, ai end date) of the trailing window or of a
        resolved period. bedrock day rows are keyed by utc date, so ai keeps utc days:
        a period's dates are read as utc dates.
        """
        if period is None:
            window_start, window_end = self.usage_window()
            return (USAGE_WINDOW, window_start, window_end, *usage_window_dates())
        return (
            period.period,
            arrow.get(period.start),
            arrow.get(period.end),
            period.start_date,
            period.end_date,
        )

    def usage_window(self) -> Tuple[arrow.Arrow, arrow.Arrow]:
        """
        the trailing window on cluster time zone days, the days reporting draws: from the
        start of the local day USAGE_WINDOW_DAYS - 1 days ago through now. bedrock usage
        rows stay keyed by utc date (usage_window_dates), so ai figures keep utc days.
        """
        timezone = self.context.config().get_string('cluster.timezone', 'UTC') or 'UTC'
        now = arrow.utcnow().to(timezone)
        return now.shift(days=-(USAGE_WINDOW_DAYS - 1)).floor('day'), now

    # ai

    def _user_projects(self, username: str):
        return self.context.projects.get_user_projects(
            GetUserProjectsRequest(username=username)
        ).projects

    def _ai(
        self, username: str, start_date: str, end_date: str, dated: bool = False
    ) -> MyCostsAi:
        try:
            projects = self._user_projects(username)
        except Exception as e:
            self.logger.warning(f'failed to list projects for {username}: {e}')
            return MyCostsAi(is_unavailable=True)

        rows: List[MyCostsAiProject] = []
        for project in Utils.get_as_list(projects, []):
            row = self._ai_project(username, project, start_date, end_date, dated)
            if row is not None:
                rows.append(row)
        rows.sort(key=lambda entry: entry.total_tokens, reverse=True)

        return MyCostsAi(
            invocations=sum(row.invocations for row in rows),
            total_tokens=sum(row.total_tokens for row in rows),
            cost=_round(sum(row.cost for row in rows)),
            estimated=True,
            projects=rows,
        )

    def _usage_rows(self, project_id: str, start_date: str, end_date: str):
        """
        the window's day rows for one project, read once: the same page answers both
        what the caller used and what the project used in total.
        """
        projects = self.context.projects
        if not projects.bedrock_provisioner.is_enabled():
            return None
        dao = projects.bedrock_usage_dao
        if dao.table is None:
            return None
        return dao.query_day_rows(project_id, start_date, end_date)

    @staticmethod
    def _total_tokens(rows) -> int:
        return sum(
            Utils.get_value_as_int('input_tokens', row, 0)
            + Utils.get_value_as_int('output_tokens', row, 0)
            for row in rows
        )

    def _project_spend(self, project_name: str, start_date=None, end_date=None):
        """
        the project's window spend on its own. not lifted off an unscoped usage read:
        that carries every user's totals, which do not belong on a per caller page.
        with dates, the spend of those days, the days the tokens cover.
        """
        scratch = ProjectBedrockUsage()
        if start_date is None:
            self.context.projects.apply_bedrock_spend(scratch, project_name)
        else:
            self.context.projects.apply_bedrock_spend(
                scratch, project_name, start_date, end_date
            )
        return scratch.spend

    def _ai_project(
        self, username: str, project, start_date: str, end_date: str, dated=False
    ) -> Optional[MyCostsAiProject]:
        try:
            rows = self._usage_rows(project.project_id, start_date, end_date)
            if rows is None:
                return None
            # the caller's own tokens, from the page already in hand. the aggregation
            # filters by username, so no other user's row or name reaches the response.
            mine = get_project_window_usage(
                self.context.projects.bedrock_usage_dao,
                project.project_id,
                start_date,
                end_date,
                username=username,
                rows=rows,
            )
        except Exception as e:
            self.logger.warning(
                f'failed to read bedrock usage for project {project.project_id}: {e}'
            )
            return None
        if mine is None or Utils.get_as_int(mine.total_tokens, 0) == 0:
            return None

        row = MyCostsAiProject(
            project_id=project.project_id,
            project_name=project.name,
            project_title=project.title,
            invocations=Utils.get_as_int(mine.invocations, 0),
            input_tokens=Utils.get_as_int(mine.input_tokens, 0),
            output_tokens=Utils.get_as_int(mine.output_tokens, 0),
            total_tokens=Utils.get_as_int(mine.total_tokens, 0),
            cost=0.0,
            estimated=True,
            by_model=[
                MyCostsAiModel(
                    model_id=model.model_id,
                    invocations=Utils.get_as_int(model.invocations, 0),
                    input_tokens=Utils.get_as_int(model.input_tokens, 0),
                    output_tokens=Utils.get_as_int(model.output_tokens, 0),
                    total_tokens=Utils.get_as_int(model.total_tokens, 0),
                    cost=0.0,
                    estimated=True,
                )
                for model in Utils.get_as_list(mine.by_model, [])
            ],
        )
        try:
            spend = (
                self._project_spend(project.name, start_date, end_date)
                if dated
                else self._project_spend(project.name)
            )
        except Exception as e:
            self.logger.warning(
                f'failed to read project bedrock spend for {project.project_id}: {e}'
            )
            spend = None

        self._apportion(row, self._total_tokens(rows), spend)
        return row

    @staticmethod
    def _apportion(row: MyCostsAiProject, project_tokens: int, spend):
        """
        the project's bedrock spend over the same window, split by the caller's token
        share and then by their share per model. a spend that cannot be read is marked
        unavailable rather than priced at zero: "no charge" must not follow a failed call.
        """
        if spend is None or project_tokens <= 0:
            row.cost_unavailable = True
            row.cost = 0.0
            for model in row.by_model:
                model.cost = None
            return

        share = row.total_tokens / project_tokens
        row.cost = _round(Utils.get_as_float(spend.amount, 0.0) * share)
        for model in row.by_model:
            model.cost = _round(
                Utils.get_as_float(spend.amount, 0.0)
                * (model.total_tokens / project_tokens)
            )

    # jobs

    def _jobs_index(self) -> Optional[str]:
        config = self.context.config()
        if not config.is_module_enabled(constants.MODULE_SCHEDULER):
            return None
        module_id = config.get_module_id(constants.MODULE_SCHEDULER)
        return f'{self.context.cluster_name()}_{module_id}_jobs'

    def _jobs(self, username: str, window_start, window_end) -> MyCostsJobs:
        """
        completed jobs the caller owns, from the index the scheduler writes. the per
        project and per queue totals are aggregated in opensearch so they cover every
        job in the window, not just the recent ones listed.
        """
        try:
            index = self._jobs_index()
            if index is None:
                return MyCostsJobs(is_unavailable=True)
            group = {
                'terms': {'field': 'project.raw', 'size': GROUP_BUCKETS},
                'aggs': {'cost': {'sum': {'field': COST_FIELD}}},
            }
            response = self._search(
                index,
                {
                    'size': RECENT_JOBS,
                    'track_total_hits': True,
                    'sort': [{'end_time': {'order': 'desc'}}],
                    '_source': [
                        'job_id',
                        'name',
                        'queue',
                        'project',
                        'end_time',
                        'estimated_bom_cost',
                    ],
                    'query': {
                        'bool': {
                            'filter': [
                                {'term': {'owner.raw': username}},
                                {
                                    'range': {
                                        'end_time': {
                                            'gte': window_start.isoformat(),
                                            'lte': window_end.isoformat(),
                                        }
                                    }
                                },
                            ]
                        }
                    },
                    'aggs': {
                        'cost': {'sum': {'field': COST_FIELD}},
                        # jobs that carry an estimate. a sum over a missing field is
                        # zero, so an unpriced job would otherwise look like a free one.
                        'priced': {'value_count': {'field': COST_FIELD}},
                        # jobs whose estimate is missing its compute. they carry an
                        # amount, so 'priced' counts them and only this finds them.
                        'unavailable': UNAVAILABLE_AGG,
                        'by_project': group,
                        'by_queue': {
                            'terms': {'field': 'queue.raw', 'size': GROUP_BUCKETS},
                            'aggs': {'cost': {'sum': {'field': COST_FIELD}}},
                        },
                    },
                },
            )
        except Exception as e:
            # a new cluster has no jobs or sessions index until its first job or desktop
            if not source_not_created(e):
                self.logger.warning(f'failed to read jobs for {username}: {e}')
            return MyCostsJobs(is_unavailable=True)

        if response is None:
            return MyCostsJobs(is_unavailable=True)

        hits = Utils.get_value_as_dict('hits', response, {})
        aggregations = Utils.get_value_as_dict('aggregations', response, {})
        job_count = Utils.get_value_as_int(
            'value', Utils.get_value_as_dict('total', hits, {}), 0
        )
        priced = Utils.get_value_as_int(
            'value', Utils.get_value_as_dict('priced', aggregations, {}), 0
        )
        unavailable = Utils.get_value_as_int(
            'doc_count', Utils.get_value_as_dict('unavailable', aggregations, {}), 0
        )
        return MyCostsJobs(
            job_count=job_count,
            cost=_round(
                Utils.get_value_as_float(
                    'value', Utils.get_value_as_dict('cost', aggregations, {}), 0.0
                )
            ),
            unpriced_jobs=max(job_count - priced, 0),
            cost_unavailable=unavailable > 0,
            estimated=True,
            by_project=self._job_groups(aggregations, 'by_project'),
            by_queue=self._job_groups(aggregations, 'by_queue'),
            recent_jobs=[
                self._job(Utils.get_value_as_dict('_source', hit, {}))
                for hit in Utils.get_value_as_list('hits', hits, [])
            ],
        )

    @staticmethod
    def _job_groups(aggregations: Dict, key: str) -> List[MyCostsJobGroup]:
        buckets = Utils.get_value_as_list(
            'buckets', Utils.get_value_as_dict(key, aggregations, {}), []
        )
        return [
            MyCostsJobGroup(
                name=Utils.get_value_as_string('key', bucket),
                job_count=Utils.get_value_as_int('doc_count', bucket, 0),
                cost=_round(
                    Utils.get_value_as_float(
                        'value', Utils.get_value_as_dict('cost', bucket, {}), 0.0
                    )
                ),
            )
            for bucket in buckets
        ]

    @staticmethod
    def _job(source: Dict) -> MyCostsJob:
        bom = Utils.get_value_as_dict('estimated_bom_cost', source, {})
        spend = job_spend(bom)
        return MyCostsJob(
            job_id=Utils.get_value_as_string('job_id', source),
            name=Utils.get_value_as_string('name', source),
            queue=Utils.get_value_as_string('queue', source),
            project=Utils.get_value_as_string('project', source),
            end_time=Utils.get_value_as_string('end_time', source),
            cost=_round(float(spend or 0)),
            # only from the flag: a job cancelled before it ran was priced normally,
            # and its zero is the real answer.
            cost_unavailable=Utils.get_value_as_bool('price_unavailable', bom, False),
        )

    # desktops

    def _desktop_hits(
        self,
        username: Optional[str],
        start_ms: int,
        end_ms: int,
        size: int = None,
        all_users: bool = False,
        owners: Optional[List[str]] = None,
    ):
        """
        raw session documents overlapping the window. the admin listing asks for every
        user, or a list of them, by saying so; a missing username is a bug, never a
        wildcard. no state is filtered: a desktop deleted after running in the window
        still cost what it cost.
        """
        if not all_users and not owners and Utils.is_empty(username):
            raise exceptions.unauthorized_access()
        index = self.context.config().get_string(
            'virtual-desktop-controller.opensearch.dcv_session.alias'
        )
        if Utils.is_empty(index):
            return None
        owner = (
            []
            if all_users
            else [{'terms': {'owner.raw': owners}}]
            if owners
            else [{'term': {'owner.raw': username}}]
        )
        response = self._search(
            index,
            {
                'size': size if size is not None else MAX_SESSIONS,
                '_source': SESSION_FIELDS,
                'sort': [{'created_on': {'order': 'desc'}}],
                'query': {
                    'bool': {
                        'filter': owner + [{'range': {'created_on': {'lte': end_ms}}}],
                        'should': _overlapping_sessions(start_ms),
                        'minimum_should_match': 1,
                    }
                },
            },
        )
        if response is None:
            return None
        return Utils.get_value_as_list(
            'hits', Utils.get_value_as_dict('hits', response, {}), []
        )

    @staticmethod
    def _desktop_totals(sessions: List[MyCostsDesktopSession]) -> MyCostsDesktops:
        """
        cost is the subtotal of the sessions that had a price. unpriced_sessions says
        how many are missing from it, so a partial subtotal is never read as the whole.
        """
        return MyCostsDesktops(
            session_count=len(sessions),
            hours=_round(sum(session.hours for session in sessions)),
            cost=_round(
                sum(Utils.get_as_float(session.cost, 0.0) for session in sessions)
            ),
            unpriced_sessions=sum(
                1 for session in sessions if session.price_unavailable
            ),
            usage_unknown_sessions=sum(
                1 for session in sessions if session.usage_unknown
            ),
            estimated=True,
            sessions=sessions,
        )

    def _desktops(self, username: str, window_start, window_end) -> MyCostsDesktops:
        """
        the caller's desktop sessions overlapping the window, priced at the recorded
        hours times the on-demand rate. an unpriced instance type reports hours only.
        """
        start_ms = window_start.int_timestamp * 1000
        end_ms = window_end.int_timestamp * 1000
        try:
            hits = self._desktop_hits(username, start_ms, end_ms)
        except Exception as e:
            # a new cluster has no jobs or sessions index until its first job or desktop
            if not source_not_created(e):
                self.logger.warning(
                    f'failed to read desktop sessions for {username}: {e}'
                )
            return MyCostsDesktops(is_unavailable=True)

        if hits is None:
            return MyCostsDesktops(is_unavailable=True)

        try:
            history = self._history_hits(username, start_ms, end_ms, strict=True)
        except Exception as e:
            # what is known still shows, marked: without the deleted desktops it is not a figure
            # to store or to read as complete
            self.logger.warning(f'failed to read desktop session history: {e}')
            totals = self._desktop_totals(
                self._sessions_from(list(hits), start_ms, end_ms)
            )
            totals.is_unavailable = True
            return totals
        self.desktops_complete = len(hits) < MAX_SESSIONS
        hits = list(hits) + history
        self.desktop_records = bool(hits)
        return self._desktop_totals(self._sessions_from(hits, start_ms, end_ms))

    def _history_table(self):
        """
        the controller's record of terminated desktops, absent until the controller
        writes one, which is not an error.
        """
        config = self.context.config()
        if not config.is_module_enabled(constants.MODULE_VIRTUAL_DESKTOP_CONTROLLER):
            return None
        module_id = config.get_module_id(constants.MODULE_VIRTUAL_DESKTOP_CONTROLLER)
        name = f'{self.context.cluster_name()}.{module_id}.controller.session-history'
        return self.context.aws().dynamodb_table().Table(name)

    def _history_hits(
        self,
        username: Optional[str],
        start_ms: int,
        end_ms: int,
        all_users: bool = False,
        strict: bool = False,
    ) -> List[Dict]:
        """
        desktops that ran in the window and have since been deleted; this record is the
        only evidence left of them. shaped like a search hit so one builder serves both.
        strict raises when it cannot be read: a total without it must not pass for complete.
        """
        if not all_users and Utils.is_empty(username):
            raise exceptions.unauthorized_access()
        try:
            table = self._history_table()
            if table is None:
                return []
            if all_users:
                rows = self._scan_history(table)
            else:
                rows = self._history_rows(table, username)
        except Exception as e:
            if source_not_created(e):
                return []
            if strict:
                raise
            # additive: a history read that fails leaves the live sessions intact
            self.logger.warning(f'failed to read desktop session history: {e}')
            return []

        hits = []
        for row in rows:
            if row.get(RUN_OF):
                # every run, not only the window's: the earliest one says from when on
                # the desktop's runs are known at all
                hits.append({'_source': row})
                continue
            created_on = Utils.get_value_as_int('created_on', row, 0)
            deleted_on = Utils.get_value_as_int('deleted_on', row, 0)
            stopped_on = Utils.get_value_as_int('stopped_on', row, 0)
            # the desktop has to have existed during the window to have cost anything
            if deleted_on < start_ms or (created_on > 0 and created_on > end_ms):
                continue
            hits.append(
                {
                    '_history': True,
                    '_source': {
                        'idea_session_id': Utils.get_value_as_string(
                            'idea_session_id', row
                        ),
                        'name': Utils.get_value_as_string('name', row),
                        'owner': Utils.get_value_as_string('owner', row),
                        'base_os': Utils.get_value_as_string('base_os', row),
                        # the record only exists because the desktop was terminated
                        'state': 'DELETED',
                        'created_on': created_on,
                        'updated_on': deleted_on,
                        'stopped_on': stopped_on,
                        'stop_time_estimated': Utils.get_value_as_bool(
                            'stop_time_estimated', row, False
                        )
                        or (
                            created_on > 0
                            and created_on < start_ms
                            and stopped_on == deleted_on
                        ),
                        'server': {
                            'instance_type': Utils.get_value_as_string(
                                'instance_type', row
                            ),
                            'instance_id': Utils.get_value_as_string(
                                'instance_id', row
                            ),
                        },
                        # deleted before 26.10.6 and no launch found for it in
                        # CloudTrail: how long it ran cannot be known
                        'instance_unknown': Utils.get_value_as_bool(
                            'instance_unknown', row, False
                        ),
                        'never_ran': Utils.get_value_as_bool('never_ran', row, False),
                    },
                }
            )
        return hits

    @staticmethod
    def _history_rows(table, username: str) -> List[Dict]:
        rows: List[Dict] = []
        request = {'KeyConditionExpression': Key('owner').eq(username)}
        while True:
            page = table.query(**request)
            rows.extend(Utils.get_value_as_list('Items', page, []))
            if not page.get('LastEvaluatedKey'):
                return rows
            request['ExclusiveStartKey'] = page['LastEvaluatedKey']

    @staticmethod
    def _scan_history(table) -> List[Dict]:
        rows: List[Dict] = []
        last_key = None
        for _ in range(HISTORY_SCAN_PAGES):
            kwargs = {} if last_key is None else {'ExclusiveStartKey': last_key}
            result = table.scan(**kwargs)
            rows.extend(Utils.get_value_as_list('Items', result, []))
            last_key = Utils.get_value_as_dict('LastEvaluatedKey', result, None)
            if last_key is None:
                break
        return rows

    def history_owners(self) -> set:
        """every owner in the history table. raises if it cannot be read in full."""
        table = self._history_table()
        if table is None:
            return set()
        request = {
            'ProjectionExpression': '#owner',
            'ExpressionAttributeNames': {'#owner': 'owner'},
        }
        owners = set()
        try:
            while True:
                page = table.scan(**request)
                owners.update(row['owner'] for row in page.get('Items', []))
                if not page.get('LastEvaluatedKey'):
                    return owners
                request['ExclusiveStartKey'] = page['LastEvaluatedKey']
        except Exception as e:
            if source_not_created(e):
                return set()
            raise

    @staticmethod
    def _newest_per_session(hits) -> List[Dict]:
        """
        one document per desktop, the most recently written.

        the alias spans every generation of the versioned index, so a reindexed desktop
        has a document under more than one and counting both would bill it twice. a
        history record always wins: it is written at the deletion and is complete.
        """
        newest: Dict[str, Dict] = {}
        from_history: Dict[str, bool] = {}
        for hit in hits:
            source = Utils.get_value_as_dict('_source', hit, {})
            session_id = Utils.get_value_as_string('idea_session_id', source, '')
            if Utils.is_empty(session_id) or source.get(RUN_OF):
                continue
            is_history = Utils.get_value_as_bool('_history', hit, False)
            seen = newest.get(session_id)
            if seen is None:
                newest[session_id] = source
                from_history[session_id] = is_history
                continue
            if from_history.get(session_id) and not is_history:
                continue
            if is_history and not from_history.get(session_id):
                newest[session_id] = source
                from_history[session_id] = True
                continue
            if Utils.get_value_as_int('updated_on', source, 0) >= (
                Utils.get_value_as_int('updated_on', seen, 0)
            ):
                newest[session_id] = source
                from_history[session_id] = is_history
        return list(newest.values())

    @staticmethod
    def _runs_by_session(hits) -> Dict[str, List[Tuple[int, Optional[int], bool]]]:
        """
        each desktop's recorded runs as (started, stopped or None while open,
        reconciled), oldest first. a reconciled run was opened for a desktop already
        running, so its start is not when the desktop started.
        """
        runs: Dict[str, List[Tuple[int, Optional[int], bool]]] = {}
        for hit in hits:
            source = Utils.get_value_as_dict('_source', hit, {})
            session_id = Utils.get_value_as_string(RUN_OF, source, '')
            started = Utils.get_value_as_int('started_on', source, 0)
            if Utils.is_empty(session_id) or started <= 0:
                continue
            stopped = Utils.get_value_as_int('stopped_on', source, 0)
            runs.setdefault(session_id, []).append(
                (
                    started,
                    stopped or None,
                    Utils.get_value_as_bool('reconciled', source, False),
                )
            )
        for entries in runs.values():
            entries.sort()
        return runs

    def _sessions_from(
        self, hits, start_ms: int, end_ms: int, *, prefetch: bool = True
    ) -> List[MyCostsDesktopSession]:
        runs = self._runs_by_session(hits)
        sources = self._newest_per_session(hits)
        if prefetch:
            self._prefetch_running_hours(
                sources, runs, start_ms, end_ms, time.monotonic() + CPU_PREFETCH_SECONDS
            )
        sessions = [
            self._desktop_session(
                source,
                start_ms,
                end_ms,
                runs.get(Utils.get_value_as_string('idea_session_id', source, '')),
            )
            for source in sources
        ]
        return [session for session in sessions if session is not None]

    @staticmethod
    def _unrecorded(source: Dict, runs, start_ms: int, end_ms: int):
        """
        the parts of the window no run records, which only an estimate can fill: all
        of it for a desktop with no runs (history from before the controller recorded
        them), else the time before the first run and before each reconciled run.
        bounded by when it was created and, failing a later run, by when it last
        stopped.
        """
        created_on = Utils.get_value_as_int('created_on', source, 0)
        updated_on = Utils.get_value_as_int('updated_on', source, 0)
        state = Utils.get_value_as_string('state', source, '')
        stopped_at, _ = MyCostsService._stop_time(source, state, updated_on, end_ms)
        start = max(created_on, start_ms)
        end = min(stopped_at, end_ms)
        if not runs:
            return [(start, end)] if end > start else []
        gaps = [(start, min(end, runs[0][0]))]
        for previous, run in zip(runs, runs[1:]):
            if run[2]:
                gaps.append((max(start, previous[1] or run[0]), min(end, run[0])))
        return [(a, b) for a, b in gaps if b - a >= RUN_GRACE_MS]

    # running hours from CloudWatch, for the time before runs were recorded

    @staticmethod
    def _days(start_ms: int, end_ms: int) -> Iterable[int]:
        return range(start_ms - start_ms % DAY_MS, end_ms, DAY_MS)

    def _prefetch_running_hours(
        self, sources, runs, start_ms: int, end_ms: int, deadline: float = None
    ):
        """
        one batched read for every desktop that needs an estimate, so pricing a page of
        desktops costs a handful of GetMetricData calls rather than one per desktop.
        a report's deadline (time.monotonic) stops the reads; what was not read falls
        back to the whole interval, flagged.
        """
        retained = Utils.current_time_ms() - CPU_RETENTION_MS
        wanted: Dict[str, List[int]] = {}
        for source in sources:
            instance_id = Utils.get_value_as_string(
                'instance_id', Utils.get_value_as_dict('server', source, {})
            )
            if Utils.is_empty(instance_id):
                continue
            gaps = self._unrecorded(
                source,
                runs.get(Utils.get_value_as_string('idea_session_id', source, '')),
                start_ms,
                end_ms,
            )
            missing = [
                day
                for start, end in gaps
                for day in self._days(max(start, retained), end)
                if self._cached_hours(instance_id, day) is None
            ]
            if missing:
                wanted.setdefault(instance_id, []).extend(missing)
        if not wanted:
            return
        first = min(min(days) for days in wanted.values())
        last = max(max(days) for days in wanted.values()) + DAY_MS
        instance_ids = sorted(wanted)
        try:
            for offset in range(0, len(instance_ids), CPU_QUERIES_PER_CALL):
                self._read_running_hours(
                    instance_ids[offset : offset + CPU_QUERIES_PER_CALL],
                    first,
                    last,
                    deadline,
                )
        except Exception as e:
            # the estimate degrades to the whole interval; the page still renders
            self.logger.warning(f'failed to read desktop running hours: {e}')

    def _read_running_hours(
        self, instance_ids: List[str], first: int, last: int, deadline: float = None
    ):
        """
        an hour with a CPUUtilization datapoint is an hour the instance ran: a stopped
        instance reports nothing.
        """
        now_ms = Utils.current_time_ms()
        request = {
            'MetricDataQueries': [
                {
                    'Id': f'i{index}',
                    'MetricStat': {
                        'Metric': {
                            'Namespace': 'AWS/EC2',
                            'MetricName': 'CPUUtilization',
                            'Dimensions': [
                                {'Name': 'InstanceId', 'Value': instance_id}
                            ],
                        },
                        'Period': CPU_PERIOD,
                        'Stat': 'SampleCount',
                    },
                    'ReturnData': True,
                }
                for index, instance_id in enumerate(instance_ids)
            ],
            'StartTime': arrow.get(first / 1000).datetime,
            'EndTime': arrow.get(min(last, now_ms) / 1000).datetime,
            'ScanBy': 'TimestampAscending',
        }
        hours: Dict[str, set] = {instance_id: set() for instance_id in instance_ids}
        cloudwatch = self.context.aws().cloudwatch()
        while True:
            if deadline is not None and time.monotonic() >= deadline:
                raise TimeoutError('report deadline reached')
            page = cloudwatch.get_metric_data(**request)
            for result in page.get('MetricDataResults', []):
                instance_id = instance_ids[int(result['Id'][1:])]
                for stamp, value in zip(
                    result.get('Timestamps', []), result.get('Values', [])
                ):
                    if value > 0:
                        hours[instance_id].add(arrow.get(stamp).int_timestamp * 1000)
            if not page.get('NextToken'):
                break
            request['NextToken'] = page['NextToken']

        if len(_cpu_hours_cache) >= CPU_CACHE_DAYS:
            _cpu_hours_cache.clear()
        recent = Utils.current_time() + CPU_RECENT_SECONDS
        for instance_id, stamps in hours.items():
            for day in self._days(first, min(last, now_ms)):
                settled = day + DAY_MS <= now_ms - CPU_SETTLE_SECONDS * 1000
                _cpu_hours_cache[(instance_id, day)] = (
                    None if settled else recent,
                    frozenset(h for h in stamps if day <= h < day + DAY_MS),
                )

    @staticmethod
    def _cached_hours(instance_id: str, day: int):
        entry = _cpu_hours_cache.get((instance_id, day))
        if entry is None or (entry[0] is not None and entry[0] < Utils.current_time()):
            return None
        return entry[1]

    @staticmethod
    def _running_ms(instance_id: str, start: int, end: int) -> Optional[int]:
        """how long the instance ran between start and end, or None if that cannot be read."""
        if Utils.is_empty(instance_id):
            return None
        # beyond retention CloudWatch says nothing either way: the whole of that part
        retained = Utils.current_time_ms() - CPU_RETENTION_MS
        total = max(0, min(end, retained) - start)
        start = max(start, retained)
        for day in MyCostsService._days(start, end):
            hours = MyCostsService._cached_hours(instance_id, day)
            if hours is None:
                return None
            total += sum(
                max(0, min(hour + HOUR_MS, end) - max(hour, start)) for hour in hours
            )
        return total

    @staticmethod
    def _running_time(source: Dict, start_ms: int, end_ms: int, runs=None):
        """
        how long the instance ran in the window, and whether any of it is estimated:
        the recorded runs clipped to the window, an open run to now, and an estimate
        for whatever came before the first run. the cost pages and the reports both
        measure desktops here, so they agree.
        """
        updated_on = Utils.get_value_as_int('updated_on', source, 0)
        state = Utils.get_value_as_string('state', source, '')
        stopped_at, _ = MyCostsService._stop_time(source, state, updated_on, end_ms)
        server = Utils.get_value_as_dict('server', source, {})

        run_ms = 0
        runs = runs or []
        for index, (run_start, run_stop, _) in enumerate(runs):
            if run_stop is None:
                # still open: to the recorded stop of a desktop no longer live, else now
                run_stop = stopped_at
            if index + 1 < len(runs):
                # never past the next start: two runs left open (a missed stop, a
                # running state through ERROR and back) are closed together, and
                # summing them would bill the overlap twice
                run_stop = min(run_stop, runs[index + 1][0])
            run_ms += max(0, min(run_stop, end_ms) - max(run_start, start_ms))

        estimated_ms = 0
        stop_time_estimated = False
        for gap_start, gap_end in MyCostsService._unrecorded(
            source, runs, start_ms, end_ms
        ):
            stop_time_estimated = True
            running = MyCostsService._running_ms(
                Utils.get_value_as_string('instance_id', server), gap_start, gap_end
            )
            # no instance id or CloudWatch unreadable: the whole interval, as costed
            # before runs were recorded
            estimated_ms += gap_end - gap_start if running is None else running
        return run_ms + estimated_ms, stop_time_estimated

    def _desktop_session(
        self, source: Dict, start_ms: int, end_ms: int, runs=None
    ) -> Optional[MyCostsDesktopSession]:
        created_on = Utils.get_value_as_int('created_on', source, 0)
        updated_on = Utils.get_value_as_int('updated_on', source, 0)
        state = Utils.get_value_as_string('state', source, '')
        stopped_at, _ = self._stop_time(source, state, updated_on, end_ms)
        server = Utils.get_value_as_dict('server', source, {})
        if Utils.get_value_as_bool('never_ran', source, False):
            # deleted before it was given an instance: it cost nothing
            return None
        # no runs and no instance to ask CloudWatch about: counted, never guessed
        unknown = not runs and Utils.get_value_as_bool(
            'instance_unknown', source, False
        )
        if unknown:
            if not self._unrecorded(source, None, start_ms, end_ms):
                return None
            running_ms, stop_time_estimated = 0, False
        else:
            running_ms, stop_time_estimated = self._running_time(
                source, start_ms, end_ms, runs
            )
            if running_ms <= 0:
                return None

        started = max(created_on, start_ms)
        stopped = max(min(stopped_at, end_ms), started)
        hours = running_ms / 3600000.0
        instance_type = Utils.get_value_as_string('instance_type', server)

        session = MyCostsDesktopSession(
            idea_session_id=Utils.get_value_as_string('idea_session_id', source),
            name=Utils.get_value_as_string('name', source),
            instance_type=instance_type,
            base_os=Utils.get_value_as_string('base_os', source),
            state=TERMINATED_DISPLAY_STATE
            if state in TERMINATED_SESSION_STATES
            else state,
            started_on=arrow.get(started / 1000).isoformat(),
            ended_on=arrow.get(stopped / 1000).isoformat(),
            hours=_round(hours),
            estimated=True,
        )
        if stop_time_estimated:
            session.stop_time_estimated = True
        if unknown:
            session.usage_unknown = True
            session.price_unavailable = True
            return session

        price = self._ondemand_price(
            instance_type, Utils.get_value_as_string('base_os', source)
        )
        if price is None:
            session.price_unavailable = True
        else:
            session.cost = _round(hours * price)
        return session

    # admin listing

    def list_user_costs(
        self, heads: Optional[Dict] = None, period=None
    ) -> ListUserCostsResult:
        """
        one row per user with any measured cost in the window, across the same three
        sources the per user summary reads. an unreadable source is reported as
        unavailable rather than leaving rows silently short. with the users' stored
        heads, desktops are only measured again for users whose stored figure can have moved.
        a resolved period replaces the trailing window; stored desktop figures are for the
        trailing window, so a period measures desktops again.
        """
        window, window_start, window_end, ai_start, ai_end = self.window(period)
        start_ms = window_start.int_timestamp * 1000
        end_ms = window_end.int_timestamp * 1000

        rows: Dict[str, UserCosts] = {}

        def row_for(username: str) -> UserCosts:
            return rows.setdefault(username, empty_user_costs(username))

        ai_unavailable = self._ai_by_user(
            row_for, *((ai_start, ai_end) if period is not None else ())
        )
        jobs_unavailable = self._jobs_by_user(row_for, window_start, window_end)
        desktops_unavailable = (
            heads is None
            or not self._desktops_from_heads(row_for, heads, window_start, window_end)
        ) and self._desktops_by_user(row_for, start_ms, end_ms)

        listing = list(rows.values())
        for row in listing:
            row.ai_cost = _round(row.ai_cost)
            row.desktop_cost = _round(row.desktop_cost)
            row.job_cost = _round(row.job_cost)
            row.total_cost = _round(row.ai_cost + row.desktop_cost + row.job_cost)
        listing.sort(key=lambda entry: entry.total_cost, reverse=True)

        return ListUserCostsResult(
            window=window,
            start_date=window_start.format('YYYY-MM-DD'),
            end_date=window_end.format('YYYY-MM-DD')
            if period is None
            else period.end_date,
            currency=locale.get_currency_code(),
            listing=listing,
            ai_unavailable=ai_unavailable,
            jobs_unavailable=jobs_unavailable,
            desktops_unavailable=desktops_unavailable,
        )

    def _ai_by_user(self, row_for, start_date=None, end_date=None) -> bool:
        try:
            projects = list_bedrock_projects(self.context.projects.projects_dao)
        except Exception as e:
            self.logger.warning(f'failed to list bedrock projects: {e}')
            return True

        for project in projects:
            try:
                # unscoped read: the per project total plus its by_user split, the
                # same call the projects page makes. Known limitation: by_user is
                # capped at max_users_per_project, so a larger project loses its tail.
                dates = (
                    dict(start_date=start_date, end_date=end_date)
                    if start_date is not None
                    else {}
                )
                usage = self.context.projects.get_project_bedrock_usage(
                    project_id=project.project_id, project_name=project.name, **dates
                )
            except Exception as e:
                self.logger.warning(
                    f'failed to read bedrock usage for project {project.project_id}: {e}'
                )
                continue
            if usage is None:
                continue

            project_tokens = Utils.get_as_int(usage.total_tokens, 0)
            spend = usage.spend
            for entry in Utils.get_as_list(usage.by_user, []):
                row = row_for(entry.username)
                row.ai_requests += Utils.get_as_int(entry.invocations, 0)
                row.ai_tokens += Utils.get_as_int(entry.total_tokens, 0)
                if spend is None or project_tokens <= 0:
                    row.ai_cost_unavailable = True
                    continue
                row.ai_cost += (
                    Utils.get_as_float(spend.amount, 0.0)
                    * Utils.get_as_int(entry.total_tokens, 0)
                    / project_tokens
                )
        return False

    def _jobs_by_user(self, row_for, window_start, window_end) -> bool:
        try:
            index = self._jobs_index()
            if index is None:
                return True
            response = self._search(
                index,
                {
                    'size': 0,
                    'query': {
                        'bool': {
                            'filter': [
                                {
                                    'range': {
                                        'end_time': {
                                            'gte': window_start.isoformat(),
                                            'lte': window_end.isoformat(),
                                        }
                                    }
                                }
                            ]
                        }
                    },
                    'aggs': {
                        'by_user': {
                            'terms': {'field': 'owner.raw', 'size': USER_BUCKETS},
                            'aggs': {
                                'cost': {'sum': {'field': COST_FIELD}},
                                'priced': {'value_count': {'field': COST_FIELD}},
                                'unavailable': UNAVAILABLE_AGG,
                            },
                        }
                    },
                },
            )
        except Exception as e:
            self.logger.warning(f'failed to aggregate jobs by user: {e}')
            return True

        if response is None:
            return True

        buckets = Utils.get_value_as_list(
            'buckets',
            Utils.get_value_as_dict(
                'by_user', Utils.get_value_as_dict('aggregations', response, {}), {}
            ),
            [],
        )
        for bucket in buckets:
            username = Utils.get_value_as_string('key', bucket)
            if Utils.is_empty(username):
                continue
            row = row_for(username)
            count = Utils.get_value_as_int('doc_count', bucket, 0)
            priced = Utils.get_value_as_int(
                'value', Utils.get_value_as_dict('priced', bucket, {}), 0
            )
            row.job_count += count
            row.job_unpriced_jobs += max(count - priced, 0)
            row.job_cost += Utils.get_value_as_float(
                'value', Utils.get_value_as_dict('cost', bucket, {}), 0.0
            )
            if (
                Utils.get_value_as_int(
                    'doc_count', Utils.get_value_as_dict('unavailable', bucket, {}), 0
                )
                > 0
            ):
                row.job_cost_unavailable = True
        return False

    def _desktops_by_user(self, row_for, start_ms: int, end_ms: int) -> bool:
        try:
            hits = self._desktop_hits(
                None, start_ms, end_ms, size=MAX_ADMIN_SESSIONS, all_users=True
            )
        except Exception as e:
            # a new cluster has no jobs or sessions index until its first job or desktop
            if not source_not_created(e):
                self.logger.warning(
                    f'failed to read desktop sessions for all users: {e}'
                )
            return True

        if hits is None:
            return True

        try:
            history = self._history_hits(
                None, start_ms, end_ms, all_users=True, strict=True
            )
        except Exception as e:
            self.logger.warning(f'failed to read desktop session history: {e}')
            return True
        hits = list(hits) + history

        self._prefetch_running_hours(
            self._newest_per_session(hits),
            self._runs_by_session(hits),
            start_ms,
            end_ms,
            time.monotonic() + CPU_PREFETCH_SECONDS,
        )
        by_owner: Dict[str, List] = {}
        for hit in hits:
            source = Utils.get_value_as_dict('_source', hit, {})
            owner = Utils.get_value_as_string('owner', source, '')
            if Utils.is_empty(owner):
                continue
            by_owner.setdefault(owner, []).append(hit)

        for owner, owner_hits in by_owner.items():
            totals = self._desktop_totals(
                self._sessions_from(owner_hits, start_ms, end_ms, prefetch=False)
            )
            row = row_for(owner)
            row.desktop_session_count += Utils.get_as_int(totals.session_count, 0)
            row.desktop_hours += Utils.get_as_float(totals.hours, 0.0)
            row.desktop_cost += Utils.get_as_float(totals.cost, 0.0)
            row.desktop_unpriced_sessions += Utils.get_as_int(
                totals.unpriced_sessions, 0
            )
        return False

    def _desktop_changes(self, start_ms: int, end_ms: int) -> Optional[Dict[str, int]]:
        """owner -> last write among the documents the listing's search would return"""
        index = self.context.config().get_string(
            'virtual-desktop-controller.opensearch.dcv_session.alias'
        )
        if Utils.is_empty(index):
            return None
        composite = dict(
            size=USER_BUCKETS,
            sources=[{'owner': {'terms': {'field': 'owner.raw'}}}],
        )
        latest: Dict[str, int] = {}
        while True:
            response = self._search(
                index,
                {
                    'size': 0,
                    'query': {
                        'bool': {
                            'filter': [{'range': {'created_on': {'lte': end_ms}}}],
                            'should': _overlapping_sessions(start_ms),
                            'minimum_should_match': 1,
                        }
                    },
                    'aggs': {
                        'owners': {
                            'composite': composite,
                            'aggs': {'latest': {'max': {'field': 'updated_on'}}},
                        }
                    },
                },
            )
            if response is None:
                return None
            owners = response.get('aggregations', {}).get('owners', {})
            for bucket in owners.get('buckets', []):
                latest[bucket['key']['owner']] = int(bucket['latest']['value'] or 0)
            if not owners.get('after_key') or not owners.get('buckets'):
                return latest
            composite['after'] = owners['after_key']

    def _desktops_from_heads(self, row_for, heads, window_start, window_end) -> bool:
        """
        each user's desktops from the figure the collector stored for this same window.
        it still holds unless a desktop is live or a document changed since; those users
        are measured now, the same way. False: too many of them to be worth it, or the
        search cannot say which: the caller reads everything.

        ponytail: a head with no listing for this window (a deleted account, a history-only
        owner) is measured on every view. Past half the heads this path gives way to the full
        read, with the same numbers. Add a stored marker for them if that read becomes slow.
        """
        start_ms = window_start.int_timestamp * 1000
        end_ms = window_end.int_timestamp * 1000
        start_date = window_start.format('YYYY-MM-DD')
        end_date = window_end.format('YYYY-MM-DD')
        try:
            changes = self._desktop_changes(start_ms, end_ms)
        except Exception as e:
            if not source_not_created(e):
                self.logger.warning(f'failed to read desktop session changes: {e}')
            return False
        if changes is None:
            return False

        stored: Dict[str, Dict] = {}
        measure = set()
        for owner, head in heads.items():
            entry = (head or {}).get('listing')
            if (
                entry
                and entry.get('start_date') == start_date
                and entry.get('end_date') == end_date
            ):
                stored[owner] = entry
            elif not entry or entry.get('has_records'):
                # a deleted account's head stays behind, for a window long gone
                measure.add(owner)
        for owner, entry in stored.items():
            # a figure stored before 26.11.2 does not say, so it is not trusted either
            if entry.get('live') or not entry.get('complete'):
                measure.add(owner)
        for owner, latest in changes.items():
            entry = stored.get(owner)
            if not entry or latest >= arrow.get(entry['as_of']).int_timestamp * 1000:
                measure.add(owner)
        if len(measure) * 2 > len(heads):
            # the first run after an upgrade or midnight: one read beats one per user
            return False

        for owner in measure:
            stored.pop(owner, None)
        try:
            found = (
                self._desktop_hits(
                    None,
                    start_ms,
                    end_ms,
                    size=MAX_ADMIN_SESSIONS,
                    owners=sorted(measure),
                )
                if measure
                else []
            )
        except Exception as e:
            if not source_not_created(e):
                self.logger.warning(f'failed to read desktop sessions: {e}')
            return False
        if found is None or len(found) >= MAX_ADMIN_SESSIONS:
            return False
        by_owner: Dict[str, List] = {owner: [] for owner in measure}
        for hit in found:
            owner = Utils.get_value_as_string(
                'owner', Utils.get_value_as_dict('_source', hit, {}), ''
            )
            if owner in by_owner:
                by_owner[owner].append(hit)
        try:
            for owner, hits in by_owner.items():
                hits.extend(self._history_hits(owner, start_ms, end_ms, strict=True))
        except Exception as e:
            self.logger.warning(f'failed to read desktop session history: {e}')
            return False
        # one bounded read for all of them, or this view waits a deadline per user
        every_hit = [hit for hits in by_owner.values() for hit in hits]
        self._prefetch_running_hours(
            self._newest_per_session(every_hit),
            self._runs_by_session(every_hit),
            start_ms,
            end_ms,
            time.monotonic() + CPU_PREFETCH_SECONDS,
        )
        for owner, hits in by_owner.items():
            if hits:
                totals = self._desktop_totals(
                    self._sessions_from(hits, start_ms, end_ms, prefetch=False)
                )
                stored[owner] = dict(
                    session_count=totals.session_count,
                    hours=totals.hours,
                    cost=totals.cost,
                    unpriced_sessions=totals.unpriced_sessions,
                    has_records=True,
                )
        for owner, entry in stored.items():
            if entry.get('has_records'):
                row = row_for(owner)
                row.desktop_session_count += Utils.get_as_int(entry['session_count'], 0)
                row.desktop_hours += Utils.get_as_float(entry['hours'], 0.0)
                row.desktop_cost += Utils.get_as_float(entry['cost'], 0.0)
                row.desktop_unpriced_sessions += Utils.get_as_int(
                    entry['unpriced_sessions'], 0
                )
        return True

    @staticmethod
    def _stop_time(source: Dict, state: str, updated_on: int, end_ms: int):
        """
        when the desktop stopped costing, and whether that had to be inferred.

        a live desktop bills to the end of the window; a stopped or terminated one to
        the recorded stop time. updated_on is a last resort because it moves on any
        write, so a desktop stopped on day one and renamed on day twenty five would
        otherwise bill the gap. it is reported as an estimate whenever it is used.
        """
        if state in LIVE_SESSION_STATES:
            return end_ms, False

        stopped_on = Utils.get_value_as_int('stopped_on', source, 0)
        cleanup_stop = Utils.get_value_as_int('cleanup_warning_stop_time', source, 0)
        # Older warning writes stamped stopped_on with the warning date.
        if cleanup_stop > 0 and (stopped_on <= 0 or cleanup_stop < stopped_on):
            return cleanup_stop, True
        if stopped_on > 0:
            return stopped_on, Utils.get_value_as_bool(
                'stop_time_estimated', source, False
            )

        return updated_on, True

    def _ondemand_price(
        self, instance_type: str, base_os: Optional[str] = None
    ) -> Optional[float]:
        """the hourly rate of the size running base_os: Windows desktops pay the
        license-included Windows rate, everything else the Linux one"""
        if Utils.is_empty(instance_type):
            return None
        operating_system = operating_system_of(base_os)
        # a Linux read keeps the one-argument call every job and report price makes
        try:
            unit_price = (
                self.context.aws_util().get_ec2_instance_type_unit_price(instance_type)
                if operating_system == 'Linux'
                else self.context.aws_util().get_ec2_instance_type_unit_price(
                    instance_type, operating_system
                )
            )
        except Exception as e:
            self.logger.warning(f'failed to price instance type {instance_type}: {e}')
            return None
        # no answer at all outside the commercial partition, or when the lookup failed.
        if unit_price is None:
            return None
        ondemand = Utils.get_as_float(getattr(unit_price, 'ondemand', None), 0.0)
        if ondemand <= 0:
            return None
        # every desktop hour (my costs, reporting, the admin listing, idle cost) is priced
        # through here. without the Cost Explorer bill the effective rate is applied here
        # and nowhere else; with it, the list price, which the bill then scales.
        try:
            partition = self.context.aws().aws_partition()
        except Exception:
            partition = None
        return ondemand * list_rate_multiplier(
            self.context.config(), partition, self.logger
        )
