"""Selected-period insights built from retained activity and current budgets."""

import logging
import threading
import time
from concurrent.futures import Future, TimeoutError as FutureTimeout
from collections import defaultdict, OrderedDict
from calendar import monthrange
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from threading import RLock
from functools import lru_cache
from zoneinfo import ZoneInfo

import arrow

from ideadatamodel import (
    ReportingInsights,
    ReportingPeriodRequest,
    GetUserProjectsRequest,
    constants,
    exceptions,
    locale,
)
from ideadatamodel.reporting.efficiency import job_efficiency, DESKTOP_CHECK_HOURS
from ideadatamodel.reporting.job_cost import job_spend
from ideaclustermanager.app.costs.my_costs_service import MyCostsService
from ideaclustermanager.app.costs.personal_costs_store import SYSTEM
from ideaclustermanager.app.costs.monthly_costs_service import (
    MonthlyCostsService,
    month_fraction,
)
from ideaclustermanager.app.costs.cost_explorer_bill import (
    CATEGORIES,
    calibration,
    compute_spend,
    cost_explorer_active,
    fallback_multiplier,
    ontap_filesystems,
    storage_allocation,
)
from .reporting_service import resolve_period, known_sum, selected_money
from .reporting_sources import ReportingSources, number, timestamp, subject, user_label
from .snapshot_store import BUILD_SECONDS, TTL_SECONDS, check_deadline

REFRESH_FLOOR_SECONDS = 30

FINISHED = {'finished', 'exit', 'success', 'failed', 'failure', 'cancelled', 'canceled'}


def ranked(groups, limit=15):
    """Keep the largest entries and combine the remainder without losing spend."""
    entries = sorted(groups.items(), key=lambda item: (-item[1][0], item[0]))
    total = sum((value[0] for _, value in entries), Decimal(0))
    if len(entries) > limit:
        tail = entries[limit - 1 :]
        entries = entries[: limit - 1] + [
            (
                'Other',
                (
                    sum((v[0] for _, v in tail), Decimal(0)),
                    sum(v[1] for _, v in tail)
                    if all(v[1] is not None for _, v in tail)
                    else None,
                ),
            )
        ]
    entries.sort(key=lambda item: (-item[1][0], item[0]))
    return [
        dict(
            name=name,
            cost=cost,
            count=count,
            share_pct=float(100 * cost / total) if total else 0,
        )
        for name, (cost, count) in entries
    ]


def scaled(value, ratio):
    """an estimate scaled to the bill, to the hundredth of a cent"""
    if value is None or ratio is None:
        return value
    return (value * ratio).quantize(Decimal('0.0001'))


def add_group(groups, name, cost, count=1):
    if cost is None:
        return
    old_cost, old_count = groups.get(name, (Decimal(0), 0))
    groups[name] = (
        old_cost + cost,
        old_count + count if count is not None and old_count is not None else None,
    )


def amount(value, currency):
    value = value or {}
    return (
        number(value.get('amount')) if value.get('unit', currency) == currency else None
    )


BUDGET_UNITS = ('DAILY', 'MONTHLY', 'QUARTERLY', 'ANNUALLY', 'CUSTOM')
BUDGET_MONTHS = {'MONTHLY': 1, 'QUARTERLY': 3, 'ANNUALLY': 12}
# what one month holds of each unit; a custom period has no regular length
MONTHLY_FACTOR = {
    'DAILY': Decimal(365) / 12,
    'MONTHLY': Decimal(1),
    'QUARTERLY': Decimal(1) / 3,
    'ANNUALLY': Decimal(1) / 12,
}


def monthly_equivalent(value, time_unit):
    """a budget amount over one period of its unit, as a monthly amount; None unknown"""
    factor = MONTHLY_FACTOR.get(time_unit)
    if value is None or factor is None:
        return None
    return (value * factor).quantize(Decimal('0.0001'))


def add_months(day, months):
    year, month = divmod(day.month - 1 + months, 12)
    year += day.year
    return date(year, month + 1, min(day.day, monthrange(year, month + 1)[1]))


def budget_period(time_unit, first, last, today):
    """
    the budget period holding today, UTC dates. Periods repeat from the budget's start
    date, which AWS Budgets sets to the start of the unit when none is given.
    """
    first = date.fromisoformat(first) if first else None
    last = date.fromisoformat(last) if last else None
    if time_unit == 'CUSTOM':
        return first, last
    if time_unit == 'DAILY':
        return today, today
    step = BUDGET_MONTHS.get(time_unit)
    if step is None:
        return None, None
    # AWS Budgets user guide, creating a cost budget: Quarterly resets "for every three months" and Annually "for every 12 months" from the chosen start, not on calendar quarters or years
    anchor = first or date(today.year, 1, 1)
    months = (today.year - anchor.year) * 12 + today.month - anchor.month
    if today.day < anchor.day:
        months -= 1
    count = max(months, 0) // step
    start = add_months(anchor, count * step)
    end = add_months(anchor, (count + 1) * step) - timedelta(days=1)
    return start, min(end, last) if last else end


def budget_row(project, budget, currency, today=None, project_id=None):
    if budget.get('is_missing'):
        return None
    limit = amount(budget.get('budget_limit'), currency)
    spent = amount(budget.get('actual_spend'), currency)
    forecast = amount(budget.get('forecasted_spend'), currency)
    if limit is None or spent is None or not budget.get('budget_name'):
        return None
    # the budget read reports a missing forecast as 0, and a real forecast is never below spend
    if forecast == 0 and spent > 0:
        forecast = None
    pct = float(100 * forecast / limit) if forecast is not None and limit > 0 else None
    # no forecast yet: what has been spent is the best signal there is
    near = pct if pct is not None else float(100 * spent / limit) if limit > 0 else None
    unit = budget.get('time_unit') if budget.get('time_unit') in BUDGET_UNITS else None
    period_start, period_end = budget_period(
        unit,
        budget.get('time_period_start'),
        budget.get('time_period_end'),
        today or datetime.now(timezone.utc).date(),
    )
    return dict(
        time_unit=unit,
        period_start=period_start,
        period_end=period_end,
        monthly_limit=monthly_equivalent(limit, unit),
        monthly_forecast=monthly_equivalent(forecast, unit),
        project=project,
        # the reporting key of the project (its project row and the project filter use it)
        project_id=project_id,
        budget_name=budget['budget_name'],
        limit=limit,
        spent=spent,
        forecast=forecast,
        pct_at_forecast=pct,
        headroom=limit - forecast if forecast is not None else None,
        status='over'
        if spent >= limit or (pct is not None and pct >= 100)
        else 'watch'
        if near is not None and near >= 85
        else 'ok',
    )


def project_key(source, data):
    """the project id a record charges to, or its recorded name when no project has it"""
    raw = source.get('project')
    if isinstance(raw, dict):
        key = raw.get('project_id') or raw.get('name')
    else:
        key = source.get('project_id') or raw
    return data.get('project_names', {}).get(key, key)


def project_name(source, data):
    key = project_key(source, data)
    return data.get('projects', {}).get(key, key) or 'Unassigned'


# the cluster's billed-over-estimate ratios by period, from the last fleet build. Shared
# by every service in the process, so All costs' build serves each person's page.
_FLEET_RATIOS = {}
_FLEET_LOCK = RLock()
# the fleet build running for a period, so concurrent cold requests share one
_FLEET_BUILDS = {}
# how long a person's page waits on a cold build before it shows list prices, labelled
FLEET_WAIT_SECONDS = 2
# the ratios the leader keeps warm in the cost store, read by every replica
RATIO_RECORD = 'fleet-ratio:'
STORED_RATIO_SECONDS = 3600
WARM_PERIODS = ('this_month', 'last_month', 'last_30_days')
# the unavailable entry of a person's report whose rows are at list price because the
# cluster's ratio is not ready: never their own ratio in its place
CLUSTER_RATE = 'cluster_rate'

# the sources a fleet ratio is made of: without one, a person's rows are scaled wrong
RATIO_SOURCES = {
    'accounts',
    'bills',
    'jobs',
    'desktops',
    'desktop_history',
    'projections',
}

# the daily series that takes a scope's job rows to its bill (the client's ADJUSTMENT_LABEL)
ADJUSTMENT = 'Adjustment to billed'
PROJECT_NOTE = (
    'Only job spend is attributed to projects, so desktop and storage figures are '
    'left out of a project.'
)


class InsightsService:
    def __init__(self, context, sources=None):
        self.context = context
        self.sources = sources or ReportingSources(context)
        self._cache = OrderedDict()
        self._lock = RLock()
        # one pricing reader, so the volume prices it caches outlive a build
        self._disk_pricing = None

    def get_insights(self, request, authorize, username=None, fresh=False):
        deadline = time.monotonic() + BUILD_SECONDS
        if not authorize():
            raise exceptions.unauthorized_access()
        zone = self.context.config().get_string('cluster.timezone', required=True)
        currency = locale.get_currency_code()
        now = datetime.now(timezone.utc)
        period = resolve_period(request, zone, now)
        project = getattr(request, 'project', None)
        projects = None
        if username is not None:
            projects = (
                self.context.projects.get_user_projects(
                    GetUserProjectsRequest(username=username)
                ).projects
                or []
            )
            projects = [p.model_dump(mode='json') for p in projects]
        membership = (
            tuple(sorted(p['project_id'] for p in projects))
            if projects is not None
            else ()
        )
        key = (
            username,
            membership,
            project,
            period.start_date,
            period.end_date,
            zone,
            currency,
        )
        with self._lock:
            check_deadline(deadline)
            cached = self._cache.get(key)
            result = (
                cached[1]
                if cached
                and time.monotonic()
                < (
                    # a refresh rebuilds, but one every so often is all anyone can ask for
                    cached[0] - (TTL_SECONDS - REFRESH_FLOOR_SECONDS)
                    if fresh
                    else cached[0]
                )
                else None
            )
        if result is not None:
            result = result.model_copy(deep=True)
        else:
            data = self.sources.read(period, deadline, username=username, insights=True)
            ratios, missing = None, []
            if username is None and project is None:
                ratios = {}
            elif username is not None and not self.fallback(data):
                ratios, missing = self.fleet_ratios(period, currency, zone)
                if ratios is None or missing:
                    # no ratio to trust yet: rows at list price, said so, not kept
                    ratios, missing = {'jobs': None, 'desktops': None}, [CLUSTER_RATE]
            result = self.build(
                data, period, currency, zone, deadline, username, project, ratios
            )
            if username is None and project is None and not result.unavailable:
                self.keep_ratios(period, currency, zone, ratios)
            # rows scaled by a ratio missing a source are as incomplete as that source
            result.unavailable = sorted(set(result.unavailable) | set(missing))
            budget_projects = (
                projects if projects is not None else data.get('project_records', [])
            )
            if project is not None:
                budget_projects = [
                    p for p in budget_projects if p.get('project_id') == project
                ]
            result.budgets = self.budgets(budget_projects, currency, deadline, result)
            check_deadline(deadline)
            # a report missing a source is not kept: the next try should read it again
            if not result.unavailable:
                cached_result = result.model_copy(deep=True)
                with self._lock:
                    check_deadline(deadline)
                    self._cache[key] = (time.monotonic() + TTL_SECONDS, cached_result)
                    self._cache.move_to_end(key)
                    while len(self._cache) > 128:
                        self._cache.popitem(last=False)
        if not authorize():
            raise exceptions.unauthorized_access()
        return result

    def keep_ratios(self, period, currency, zone, ratios):
        key = (period.start_date, period.end_date, zone, currency)
        with _FLEET_LOCK:
            _FLEET_RATIOS[key] = (time.monotonic() + TTL_SECONDS, dict(ratios))
            while len(_FLEET_RATIOS) > 32:
                _FLEET_RATIOS.pop(next(iter(_FLEET_RATIOS)))
        try:
            self.context.personal_costs_store.put(
                SYSTEM,
                RATIO_RECORD + ':'.join(key),
                dict(
                    as_of=time.time(),
                    **{
                        facet: None if value is None else str(value)
                        for facet, value in ratios.items()
                    },
                ),
            )
        except Exception:
            logging.getLogger(__name__).warning(
                'could not store the fleet ratios', exc_info=True
            )

    def stored_ratios(self, key):
        """the ratios a fleet build stored in the last hour, from any replica, or None"""
        try:
            value = self.context.personal_costs_store.get(
                SYSTEM, RATIO_RECORD + ':'.join(key)
            )
        except Exception:
            logging.getLogger(__name__).warning(
                'could not read the fleet ratios', exc_info=True
            )
            return None
        if not isinstance(value, dict) or not isinstance(
            value.get('as_of'), (int, float)
        ):
            return None
        if time.time() - value['as_of'] > STORED_RATIO_SECONDS:
            return None
        return {
            facet: None if value.get(facet) is None else Decimal(value[facet])
            for facet in ('jobs', 'desktops')
            if facet in value
        }

    def job_ratio(self, period):
        """
        the cluster's job ratio for a period, so a personal summary's job rows match
        every report's. None without a bill; 1.0, list price, when the ratio is not
        ready, as the person's insights show then.
        """
        if not cost_explorer_active(self.context):
            return None
        zone = self.context.config().get_string('cluster.timezone', required=True)
        ratios, missing = self.fleet_ratios(period, locale.get_currency_code(), zone)
        if ratios is None or missing:
            return 1.0
        return None if ratios.get('jobs') is None else float(ratios['jobs'])

    def fleet_ratios(self, period, currency, zone, wait=None):
        """
        the cluster's ratios for the period and the sources they could not read: this
        process's, the stored ones, or the fleet build's if it ends within the wait.
        (None, [CLUSTER_RATE]) when it does not: the build goes on for the next page.
        """
        key = (period.start_date, period.end_date, zone, currency)
        with _FLEET_LOCK:
            cached = _FLEET_RATIOS.get(key)
        if cached and time.monotonic() < cached[0]:
            return dict(cached[1]), []
        stored = self.stored_ratios(key)
        if stored is not None:
            with _FLEET_LOCK:
                _FLEET_RATIOS[key] = (time.monotonic() + TTL_SECONDS, dict(stored))
            return stored, []
        try:
            return self.fleet_build(period, currency, zone).result(
                timeout=FLEET_WAIT_SECONDS if wait is None else wait
            )
        except FutureTimeout:
            return None, [CLUSTER_RATE]
        except Exception:
            logging.getLogger(__name__).warning(
                'fleet ratio build failed', exc_info=True
            )
            return None, [CLUSTER_RATE]

    def fleet_build(self, period, currency, zone):
        """the running fleet build of the period, or one started now: one at a time"""
        key = (period.start_date, period.end_date, zone, currency)
        with _FLEET_LOCK:
            future = _FLEET_BUILDS.get(key)
            if future is None:
                future = _FLEET_BUILDS[key] = Future()
                threading.Thread(
                    target=self._fleet_build,
                    args=(key, future, period, currency, zone),
                    name='fleet-ratios',
                    daemon=True,
                ).start()
        return future

    def _fleet_build(self, key, future, period, currency, zone):
        try:
            deadline = time.monotonic() + BUILD_SECONDS
            data = self.sources.read(period, deadline, insights=True)
            ratios = {}
            fleet = self.build(data, period, currency, zone, deadline, ratios=ratios)
            missing = sorted(set(fleet.unavailable) & RATIO_SOURCES)
            if not fleet.unavailable:
                self.keep_ratios(period, currency, zone, ratios)
            outcome = (ratios, missing)
        except Exception as error:
            outcome = error
        with _FLEET_LOCK:
            _FLEET_BUILDS.pop(key, None)
        if isinstance(outcome, Exception):
            future.set_exception(outcome)
        else:
            future.set_result(outcome)

    def warm_ratios(self):
        """
        build and store the cluster's ratios of the usual periods, off any request, so a
        person's page reads them instead of building the fleet
        """
        if not cost_explorer_active(self.context):
            return
        zone = self.context.config().get_string('cluster.timezone', required=True)
        currency = locale.get_currency_code()
        now = datetime.now(timezone.utc)
        for name in WARM_PERIODS:
            period = resolve_period(ReportingPeriodRequest(period=name), zone, now)
            try:
                self.fleet_build(period, currency, zone).result()
            except Exception:
                logging.getLogger(__name__).warning(
                    'fleet ratios for %s not warmed', name, exc_info=True
                )

    def budgets(self, projects, currency, deadline, result=None):
        rows, fetched = [], {}
        for project in projects:
            check_deadline(deadline)
            reference = project.get('budget') or {}
            name = reference.get('budget_name')
            # turning budgets off keeps the budget reference on the project
            if (
                not project.get('enable_budgets')
                or not name
                or reference.get('is_missing')
            ):
                continue
            if name not in fetched:
                try:
                    fetched[name] = (
                        self.context.aws_util()
                        .budgets_get_budget(budget_name=name)
                        .model_dump(mode='json')
                    )
                except Exception as error:
                    if getattr(error, 'error_code', None) == 'BUDGET_NOT_FOUND':
                        fetched[name] = {'is_missing': True}
                    else:
                        # one Budgets error must not take the whole report with it
                        logging.getLogger(__name__).warning(
                            'budget read failed', exc_info=True
                        )
                        if result is not None and 'budgets' not in result.unavailable:
                            result.unavailable.append('budgets')
                        continue
            row = budget_row(
                project.get('title') or project.get('name') or project['project_id'],
                fetched[name],
                currency,
                project_id=project.get('project_id'),
            )
            if row is not None:
                rows.append(row)
        rows.sort(
            key=lambda row: (
                -(row['pct_at_forecast'] if row['pct_at_forecast'] is not None else -1),
                row['project'],
            )
        )
        from ideadatamodel.reporting.insights import BudgetInsight

        return [BudgetInsight(**row) for row in rows]

    def build(
        self,
        data,
        period,
        currency,
        zone,
        deadline,
        username=None,
        project=None,
        ratios=None,
    ):
        """
        ratios: the billed-over-estimate ratios rows are scaled by, by facet ('jobs',
        'desktops'). A facet missing from it is computed from this data and written
        back, so a fleet build hands its ratios to every person's report.
        """
        ratios = {} if ratios is None else ratios
        result = ReportingInsights(
            period=dict(
                start=period.start_date,
                end=period.end_date,
                label=f'{date.fromisoformat(period.start_date):%b %d, %Y} to {date.fromisoformat(period.end_date):%b %d, %Y}',
            ),
            currency=currency,
            updated_at=datetime.now(timezone.utc),
        )
        jobs = result.jobs
        groups = {key: {} for key in ('user', 'project', 'queue', 'instance_family')}
        daily, seen = defaultdict(Decimal), set()
        totals = {
            key: []
            for key in (
                'cost',
                'cpu_efficiency_pct',
                'memory_efficiency_pct',
                'walltime_efficiency_pct',
                'wasted_core_hours',
                'wasted_cost',
                'efficiency_cost',
            )
        }
        rows, weighted, weights = [], 0, 0
        start, end = timestamp(period.start), timestamp(period.end)
        bills = data.get('bills') or {}
        fallback = self.fallback(data)
        result.fallback_estimate = fallback
        billed_days = set(bills.get('compute') or {})
        entries = []
        for hit in data.get('jobs', []):
            check_deadline(deadline)
            job = hit.get('_source', {})
            identity = job.get('job_uid') or hit.get('_id')
            ended = timestamp(job.get('end_time'))
            if (
                not identity
                or identity in seen
                or not subject(job.get('owner'))
                or (username is not None and job['owner'] != username)
                or job.get('state') not in FINISHED
                or ended is None
                or not start <= ended < end
            ):
                continue
            seen.add(identity)
            # every job sets the bill's ratio; a project filter only narrows what is shown
            scoped = project is None or project_key(job, data) == project
            jobs.count += scoped
            efficiency = job_efficiency(job)
            cost = job_spend(job.get('estimated_bom_cost'), currency)
            if cost is None:
                jobs.unpriced += scoped
            cpu = efficiency['cpu_efficiency_pct']
            values = dict(
                efficiency,
                cost=cost,
                wasted_cost=cost * (1 - Decimal(str(cpu)) / 100)
                if cost is not None and cpu is not None
                else None,
                # spend of the jobs the unused-core estimate covers, so the sentence
                # compares like with like
                efficiency_cost=cost if cpu is not None else None,
            )
            instance = next(
                (
                    h['instance_type']
                    for h in job.get('execution_hosts') or []
                    if h.get('instance_type')
                ),
                None,
            )
            instance = instance or next(
                iter((job.get('params') or {}).get('instance_types') or []), None
            )
            project_label = project_name(job, data)
            # the bill's days are UTC days: a job pairs with the bill of the UTC day it ended
            day = datetime.fromtimestamp(ended, timezone.utc).date()
            entries.append(
                dict(
                    values=values,
                    scoped=scoped,
                    project=project_label,
                    day=day,
                    # a day Cost Explorer has not billed is pending: its jobs keep their
                    # estimate and stay out of the totals
                    billed=fallback or day.isoformat() in billed_days,
                    groups=dict(
                        user=user_label(job['owner']),
                        project=project_label,
                        queue=job.get('queue') or 'Unassigned',
                        instance_family=instance.split('.')[0]
                        if instance
                        else 'Unknown',
                    ),
                    row=dict(
                        job_id=str(job.get('job_id') or identity),
                        name=str(job['name']) if job.get('name') is not None else None,
                        owner=job['owner'],
                        project=project_label,
                        queue=job.get('queue'),
                        instance_type=instance,
                        finished_at=datetime.fromtimestamp(ended, ZoneInfo(zone)),
                        cost=cost,
                        **{
                            key: value
                            for key, value in efficiency.items()
                            if key != 'core_hours'
                        },
                    ),
                )
            )
        # each job stays a list-price estimate, scaled by the billed job spend over the
        # estimates of the same billed days. A person's report takes the cluster's ratio,
        # so a job costs the same on every page
        if fallback:
            ratio = self.fallback_ratio()
        else:
            if 'jobs' not in ratios:
                ratios['jobs'] = self.ratio(
                    self.billed_spend(data, 'jobs', currency, username),
                    known_sum(
                        entry['values']['cost'] for entry in entries if entry['billed']
                    ),
                )
            ratio = ratios['jobs']
        for entry in entries:
            if not entry['scoped']:
                continue
            values, cost = entry['values'], None
            if entry['billed']:
                for key in ('cost', 'wasted_cost', 'efficiency_cost'):
                    values[key] = scaled(values[key], ratio)
                # every total is over the billed jobs, so the unused-core share of their
                # spend and the efficiency beside it describe the same jobs
                cpu = values['cpu_efficiency_pct']
                if cpu is not None:
                    jobs.jobs_with_efficiency += 1
                    weighted += cpu * values['core_hours']
                    weights += values['core_hours']
                for key in totals:
                    if values.get(key) is not None:
                        totals[key].append(values[key])
            cost = values['cost']
            if entry['billed']:
                for key, name in entry['groups'].items():
                    add_group(groups[key], name, cost)
            if cost is not None:
                daily[(entry['day'], entry['project'])] += cost
            entry['row']['cost'] = cost
            rows.append(entry['row'])
        for key, values in totals.items():
            if key.endswith('efficiency_pct'):
                setattr(jobs, key, sum(values) / len(values) if values else None)
            elif key == 'wasted_core_hours':
                jobs.wasted_core_hours = sum(values) if values else None
            else:
                setattr(jobs, key, known_sum(values))
        if (username is None) != (project is None) and not fallback:
            tag = None
            if project is not None:
                # the bill tags a job with its project's name, not its id
                tag = next(
                    (
                        name
                        for name, key in (data.get('project_names') or {}).items()
                        if key == project
                    ),
                    project,
                )
            days = self.billed_by_day(data, 'jobs', currency, username, tag)
            if days is not None:
                # the total stays what was billed to the person or project; this line is
                # the gap between it and their rows at the cluster's ratio, day by day too,
                # so a project's daily sum is its bar and the days add up to the total
                listed = defaultdict(Decimal)
                for entry in entries:
                    if entry['scoped'] and entry['billed']:
                        listed[entry['day'].isoformat()] += entry['values']['cost'] or 0
                for day, value in days.items():
                    if value - listed[day]:
                        daily[(date.fromisoformat(day), ADJUSTMENT)] += (
                            value - listed[day]
                        )
                billed = sum(days.values(), Decimal(0))
                jobs.billed_adjustment = billed - (jobs.cost or 0)
                jobs.cost = billed
        jobs.cpu_efficiency_weighted_pct = weighted / weights if weights else None
        for key, group in groups.items():
            setattr(
                jobs,
                f'by_{key}',
                ranked(group) if key != 'user' or username is None else [],
            )
        jobs.daily_by_project = [
            dict(date=day, project=project, cost=cost)
            for (day, project), cost in sorted(daily.items())
        ]
        jobs.costliest = sorted(
            (r for r in rows if r['cost'] is not None),
            key=lambda r: (-r['cost'], r['job_id']),
        )[:50]
        jobs.least_efficient = sorted(
            (r for r in rows if r['wasted_core_hours'] is not None),
            key=lambda r: (-r['wasted_core_hours'], r['job_id']),
        )[:25]
        if project is None:
            self.desktops(
                result, data, period, currency, zone, deadline, username, ratios
            )
            self.storage(result, data, period, currency, zone, deadline, username)
            self.daily_facets(result, data, period, currency, zone, deadline, username)
        else:
            result.notes.append(PROJECT_NOTE)
        result.billed_through = (data.get('bills') or {}).get('billed_through')
        result.unavailable = sorted(
            name
            for name, value in data.get('coverage', {}).items()
            if value == 'unavailable'
        )
        # Validate assigned rows as well as constructor fields.
        return ReportingInsights.model_validate(result.model_dump(warnings=False))

    def billed_by_day(self, data, facet, currency, username=None, project=None):
        """{day: billed spend} of a module's owned resources, or None unbilled"""
        bills = data.get('bills') or {}
        module = (bills.get('modules') or {}).get(facet)
        if not bills.get('compute') or module is None:
            return None
        days = {
            day: self.usd_amount(
                Decimal(
                    str(compute_spend(bill, module, owner=username, project=project))
                ),
                currency,
            )
            for day, bill in bills['compute'].items()
        }
        # no exchange rate: no figure, rather than a dollar one
        return None if None in days.values() else days

    def billed_spend(self, data, facet, currency, username=None):
        """the period's billed spend of a module's owned resources, or None unbilled"""
        days = self.billed_by_day(data, facet, currency, username)
        return None if days is None else sum(days.values(), Decimal(0))

    @staticmethod
    def ratio(actual, estimate):
        value = calibration(actual, estimate)
        return Decimal(str(value)) if value is not None else None

    def fallback(self, data):
        """no Cost Explorer bill for the period, or none kept: list-price estimates"""
        # the sources read the bill only where the cluster keeps it (cost_explorer_active)
        bills = data.get('bills') or {}
        return not (bills.get('compute') or bills.get('storage'))

    def fallback_ratio(self):
        """the effective compute rate where list-price rows stand in for the bill"""
        rate = fallback_multiplier(self.context)
        return Decimal(str(rate)) if rate != 1.0 else None

    def desktops(
        self, result, data, period, currency, zone, deadline, username, ratios=None
    ):
        users, projects, daily = {}, {}, []
        stored_days, missing_days = set(), set()
        for owner, projection in data.get('projections', {}).items():
            check_deadline(deadline)
            if username is not None and owner != username:
                continue
            costs = projection.get('costs') or {}
            if costs.get('currency') != currency or costs.get('timezone') != zone:
                continue
            points = {}
            for month in ('previous', 'current'):
                for point in ((costs.get(month) or {}).get('desktops') or {}).get(
                    'daily'
                ) or []:
                    points[point['date']] = point
            for day, point in points.items():
                cost = number(point.get('amount'))
                stored_days.add(day)
                if cost is None and period.start_date <= day <= period.end_date:
                    if point.get('status') != 'not_applicable':
                        missing_days.add(day)
                if (
                    period.start_date <= day <= period.end_date
                    and cost is not None
                    and point.get('status') not in ('unavailable', 'not_applicable')
                ):
                    add_group(users, user_label(owner), cost, None)
                    daily.append(dict(date=day, user=user_label(owner), cost=cost))
        result.desktops.cost = known_sum(v[0] for v in users.values())
        result.desktops.available_from = min(stored_days) if stored_days else None
        result.desktops.missing_days = len(missing_days)
        top = {
            name
            for name, _ in sorted(
                users.items(), key=lambda item: (-item[1][0], item[0])
            )[:10]
        }
        result.desktops.by_user = ranked(users) if username is None else []
        # everyone outside the top ten is one daily Other, so the chart adds up to the total
        others = defaultdict(Decimal)
        for point in daily:
            if point['user'] not in top:
                others[point['date']] += point['cost']
        result.desktops.daily_top_users = sorted(
            [p for p in daily if p['user'] in top]
            + [dict(date=day, user='Other', cost=cost) for day, cost in others.items()],
            key=lambda p: (p['date'], p['user']),
        )
        pricing = MyCostsService(self.context)
        pricing._ondemand_price = lru_cache(maxsize=128)(pricing._ondemand_price)
        hours, sources, priced = [], {}, []
        runs = pricing._runs_by_session(data.get('desktops', []))
        start_ms = int(timestamp(period.start) * 1000)
        end_ms = int(timestamp(period.end) * 1000)
        for source in pricing._newest_per_session(data.get('desktops', [])):
            check_deadline(deadline)
            if not subject(source.get('owner')) or (
                username is not None and source.get('owner') != username
            ):
                continue
            sources[source.get('idea_session_id')] = source
            source = dict(source)
            for key in ('created_on', 'updated_on', 'stopped_on', 'deleted_on'):
                source[key] = int((timestamp(source.get(key)) or 0) * 1000)
            if not source['created_on']:
                continue
            if source.get('deleted_on'):
                source['state'] = 'DELETED'
                source['updated_on'] = source['deleted_on']
            source.setdefault(
                'server',
                dict(
                    instance_type=source.get('instance_type'),
                    instance_id=source.get('instance_id'),
                ),
            )
            priced.append(source)
        pricing._prefetch_running_hours(priced, runs, start_ms, end_ms, deadline)
        # the desktop totals above are billed days only. Each session is a list-price
        # estimate over the same billed UTC days, scaled by the totals over their sum;
        # time after the last billed day is pending and in no total
        fallback = self.fallback(data)
        through = (data.get('bills') or {}).get('billed_through')
        billed_ms = end_ms
        if not fallback:
            billed_ms = (
                min(
                    end_ms,
                    int(
                        datetime.combine(
                            date.fromisoformat(through),
                            datetime.min.time(),
                            timezone.utc,
                        ).timestamp()
                        * 1000
                    )
                    + 86400 * 1000,
                )
                if through
                else start_ms
            )
        for source in priced:
            check_deadline(deadline)
            identity = source.get('idea_session_id')
            session = pricing._desktop_session(
                source, start_ms, end_ms, runs.get(identity)
            )
            if session:
                hours.append(session.hours)
                if billed_ms < end_ms:
                    session = (
                        pricing._desktop_session(
                            source, start_ms, billed_ms, runs.get(identity)
                        )
                        if billed_ms > start_ms
                        else None
                    )
                if session:
                    cost = self.usd_amount(number(session.cost), currency)
                    add_group(projects, project_name(source, data), cost)
        result.desktops.hours = sum(hours) if hours else None
        result.desktops.count = len(hours)
        ratios = {} if ratios is None else ratios
        if fallback:
            ratio = self.fallback_ratio()
        else:
            if 'desktops' not in ratios:
                ratios['desktops'] = self.ratio(
                    result.desktops.cost,
                    known_sum(value[0] for value in projects.values()),
                )
            ratio = ratios['desktops']
        for name, (cost, count) in projects.items():
            projects[name] = (scaled(cost, ratio), count)
        result.desktops.by_project = ranked(projects)
        if username is not None and not fallback and result.desktops.cost is not None:
            result.desktops.billed_adjustment = result.desktops.cost - (
                known_sum(value[0] for value in projects.values()) or 0
            )
        self.desktop_idle(
            result,
            data,
            period,
            currency,
            deadline,
            username,
            sources,
            pricing,
            ratio,
            None if fallback else (through or ''),
        )

    def daily_facets(self, result, data, period, currency, zone, deadline, username):
        """desktop disk and AI spend by day, from the stored days the summary also sums"""
        daily = defaultdict(Decimal)
        for owner, projection in data.get('projections', {}).items():
            check_deadline(deadline)
            if username is not None and owner != username:
                continue
            costs = projection.get('costs') or {}
            if costs.get('currency') != currency or costs.get('timezone') != zone:
                continue
            for facet in ('desktop_disks', 'ai'):
                points = {}
                for month in ('previous', 'current'):
                    line = (costs.get(month) or {}).get(facet) or {}
                    for point in line.get('daily') or []:
                        points[point['date']] = point
                for day, point in points.items():
                    cost = number(point.get('amount'))
                    if (
                        period.start_date <= day <= period.end_date
                        and cost is not None
                        and point.get('status') not in ('unavailable', 'not_applicable')
                    ):
                        daily[(day, facet)] += cost
        result.daily_by_facet = [
            dict(date=day, facet=facet, cost=cost.quantize(Decimal('0.0001')))
            for (day, facet), cost in sorted(daily.items())
        ]

    def desktop_idle(
        self,
        result,
        data,
        period,
        currency,
        deadline,
        username,
        sources,
        pricing,
        ratio=None,
        through=None,
    ):
        """
        idle time from the idle stop's checks; a desktop without checks is left out. The
        ratio scales billed days (through and before; every day when through is None), and
        a pending day's idle cost stays at its estimate.
        """
        checks, details = defaultdict(lambda: [0, 0, 0]), {}
        for row in data.get('desktop_activity', []):
            check_deadline(deadline)
            if not period.start_date <= row.get('date', '') <= period.end_date:
                continue
            for session_id, entry in (row.get('sessions') or {}).items():
                owner = entry.get('owner')
                if not subject(owner) or (username is not None and owner != username):
                    continue
                total = checks[session_id]
                total[0] += int(entry.get('checks') or 0)
                total[1] += int(entry.get('idle') or 0)
                if through is not None and row.get('date', '') > through:
                    total[2] += int(entry.get('idle') or 0)
                details[session_id] = entry
        users, projects, rows = {}, {}, []
        for session_id, (checked, idle, pending) in checks.items():
            check_deadline(deadline)
            if not checked:
                continue
            entry, source = details[session_id], sources.get(session_id) or {}
            instance = entry.get('instance_type') or (source.get('server') or {}).get(
                'instance_type'
            )
            base_os = entry.get('base_os') or source.get('base_os')
            price = self.usd_amount(
                number(
                    pricing._ondemand_price(instance, base_os)
                    if base_os
                    else pricing._ondemand_price(instance)
                ),
                currency,
            )
            idle_hours = idle * DESKTOP_CHECK_HOURS
            cost = (
                scaled(
                    price * Decimal(str((idle - pending) * DESKTOP_CHECK_HOURS)), ratio
                )
                + price * Decimal(str(pending * DESKTOP_CHECK_HOURS))
                if price is not None
                else None
            )
            project = project_name(source, data) if source else 'Unassigned'
            add_group(users, user_label(entry['owner']), cost, None)
            add_group(projects, project, cost, None)
            rows.append(
                dict(
                    idea_session_id=session_id,
                    name=source.get('name'),
                    owner=entry['owner'],
                    project=project,
                    instance_type=instance,
                    checked_hours=checked * DESKTOP_CHECK_HOURS,
                    idle_hours=idle_hours,
                    idle_pct=100 * idle / checked,
                    idle_cost=cost,
                )
            )
        if not rows:
            return
        desktops = result.desktops
        desktops.desktops_with_activity = len(rows)
        desktops.checked_hours = sum(row['checked_hours'] for row in rows)
        desktops.idle_hours = sum(row['idle_hours'] for row in rows)
        desktops.idle_cost = known_sum(row['idle_cost'] for row in rows)
        desktops.idle_by_user = ranked(users) if username is None else []
        desktops.idle_by_project = ranked(projects)
        idle_rows = [row for row in rows if row['idle_hours'] > 0]
        desktops.idle_desktops = len(idle_rows)
        desktops.least_efficient = sorted(
            idle_rows,
            key=lambda row: (-row['idle_hours'], row['idea_session_id']),
        )[:25]

    def usd_amount(self, cost, currency):
        if cost is None or currency == 'USD':
            return cost
        rate = number(
            self.context.config().get_float('cluster.costs.usd_exchange_rate', None)
        )
        return cost * rate if rate else None

    def storage(self, result, data, period, currency, zone, deadline, username):
        """
        the period's storage bill allocated by quota share, the same allocation My costs and
        idea.storage.cost use (cost_explorer_bill). Days not billed yet are pending. A period
        without the bill is the list-price estimate: each share row's daily rate times the
        user's byte share, as before 26.12.2.
        """
        fallback = self.fallback(data)
        latest, tiers, shares = {}, defaultdict(int), defaultdict(list)
        estimates = defaultdict(list)
        for row in data.get('storage', []):
            check_deadline(deadline)
            day = row.get('date', '')
            if not period.start_date <= day <= period.end_date:
                continue
            fs = row.get('filesystem_id')
            if not fs or not row.get('complete'):
                continue
            shares[day].append(row)
            if fs not in latest or day > latest[fs]['date']:
                latest[fs] = row
            total = number(row.get('total_bytes'))
            rate = self.usd_amount(number(row.get('daily_rate')), currency)
            if fallback and total and rate is not None:
                for owner, value in (row.get('users') or {}).items():
                    used_bytes = number(value)
                    if (
                        subject(owner)
                        and used_bytes is not None
                        and used_bytes <= total
                        and (username is None or owner == username)
                    ):
                        estimates[owner].append(rate * used_bytes / total)
            if username is None:
                for tier in ('ssd', 'capacity_pool'):
                    value = number(row.get(f'{tier}_bytes'))
                    if value is not None:
                        tiers[(day, tier)] += int(value)
        user_costs, categories = defaultdict(list), defaultdict(Decimal)
        daily = defaultdict(Decimal)
        bills = {} if fallback else (data.get('bills') or {}).get('storage') or {}
        if fallback:
            user_costs = estimates
            # a user without a dated share row keeps My costs' figure for the period
            for owner, projection in data.get('projections', {}).items():
                check_deadline(deadline)
                if username is not None and owner != username:
                    continue
                cost, _ = selected_money(
                    projection, 'shared_storage', period, currency, zone
                )
                if cost is not None and owner not in user_costs:
                    user_costs[owner].append(cost)
        ontap = ontap_filesystems(self.context) if bills else set()
        for day, bill in sorted(bills.items()):
            check_deadline(deadline)
            allocated = storage_allocation(bill, shares.get(day, []), ontap) or {}
            for owner, values in allocated.items():
                if not subject(owner) or (username is not None and owner != username):
                    continue
                for category, value in values.items():
                    cost = self.usd_amount(Decimal(str(value)), currency)
                    if cost is None:
                        continue
                    user_costs[owner].append(cost)
                    categories[category] += cost
                    daily[(day, category)] += cost
        used = defaultdict(int)
        for row in latest.values():
            for owner, value in (row.get('users') or {}).items():
                value = number(value)
                if (
                    subject(owner)
                    and value is not None
                    and (username is None or owner == username)
                ):
                    used[owner] += int(value)
        result.storage.cost = known_sum(
            cost for values in user_costs.values() for cost in values
        )
        quantum = Decimal('0.0001')
        result.storage.by_category = [
            dict(category=category, cost=categories[category].quantize(quantum))
            for category in CATEGORIES
            if category in categories
        ]
        result.storage.daily_by_category = [
            dict(date=day, category=category, cost=cost.quantize(quantum))
            for (day, category), cost in sorted(daily.items())
        ]
        result.storage.used_bytes = sum(used.values()) if used else None
        grouped_used, grouped_costs = defaultdict(int), defaultdict(list)
        for owner in set(used) | set(user_costs):
            grouped_used[user_label(owner)] += used.get(owner, 0)
            grouped_costs[user_label(owner)].extend(user_costs[owner])
        result.storage.by_user = (
            [
                dict(name=name, bytes=value, cost=known_sum(grouped_costs[name]))
                for name, value in sorted(
                    grouped_used.items(), key=lambda item: (-item[1], item[0])
                )
            ]
            if username is None
            else []
        )
        if (
            username is None
            and latest
            and all(
                number(row.get('ssd_bytes')) is not None
                and number(row.get('capacity_pool_bytes')) is not None
                for row in latest.values()
            )
        ):
            result.storage.used_bytes = sum(
                int(number(row['ssd_bytes']) + number(row['capacity_pool_bytes']))
                for row in latest.values()
            )
        result.storage.tier_daily = [
            dict(date=day, tier=tier, bytes=value)
            for (day, tier), value in sorted(tiers.items())
        ]
        result.storage.orphaned = self.orphaned(
            data, period, deadline, username, user_costs, used, fallback
        )

    def orphaned(self, data, period, deadline, username, user_costs, used, fallback):
        """
        storage still paid for with nobody to use it: desktop disks attached to nothing,
        and the stored data of deleted or disabled accounts. None when either part cannot
        be read: a partial answer would read as the whole.
        """
        if (data.get('coverage') or {}).get('accounts') != 'ready':
            return None
        accounts = data.get('users') or {}
        disabled = data.get('disabled_users') or set()
        items = [
            dict(
                kind='user_storage',
                name=owner,
                owner=owner,
                bytes=used.get(owner),
                cost=known_sum(user_costs.get(owner) or []),
                estimate=fallback,
            )
            for owner in sorted(set(used) | set(user_costs))
            if subject(owner)
            and user_label(owner) != 'System'
            and (username is None or owner == username)
            and (owner not in accounts or owner in disabled)
        ]
        try:
            disks = self.detached_disks(period, deadline)
        except exceptions.SocaException as error:
            if error.error_code == 'REPORT_TIMEOUT':
                raise
            logging.getLogger(__name__).warning('disk inventory unavailable: %s', error)
            return None
        except Exception:
            logging.getLogger(__name__).warning(
                'disk inventory unavailable', exc_info=True
            )
            return None
        items += [d for d in disks if username is None or d['owner'] == username]
        items.sort(key=lambda item: (-(item['cost'] or 0), item['name']))
        return dict(
            cost=known_sum(item['cost'] for item in items),
            bytes=sum(item['bytes'] or 0 for item in items),
            items=items,
        )

    def detached_disks(self, period, deadline):
        """
        the cluster's desktop disks attached to nothing, priced at the list rate over the
        part of the period each existed. A disk is billed attached or not.
        """
        if self._disk_pricing is None:
            self._disk_pricing = MonthlyCostsService(self.context)
        filters = [
            {
                'Name': f'tag:{constants.IDEA_TAG_CLUSTER_NAME}',
                'Values': [self.context.cluster_name()],
            },
            {
                'Name': f'tag:{constants.IDEA_TAG_NODE_TYPE}',
                'Values': [constants.NODE_TYPE_DCV_HOST],
            },
            {'Name': 'status', 'Values': ['available']},
        ]
        start, end = arrow.get(period.start), arrow.get(period.end)
        rows = []
        paginator = self.context.aws().ec2().get_paginator('describe_volumes')
        for page in paginator.paginate(Filters=filters):
            for volume in page.get('Volumes', []):
                check_deadline(deadline)
                created = arrow.get(volume['CreateTime'])
                if created >= end:
                    continue
                tags = {tag['Key']: tag['Value'] for tag in volume.get('Tags', [])}
                # the price list read keeps its partition guard
                rate = self._disk_pricing._volume_price(volume['VolumeType'])
                rows.append(
                    dict(
                        kind='desktop_disk',
                        name=tags.get('Name') or volume['VolumeId'],
                        owner=tags.get(constants.IDEA_TAG_JOB_OWNER),
                        bytes=int(volume['Size']) * 1024**3,
                        cost=Decimal(
                            str(
                                volume['Size']
                                * rate
                                * month_fraction(max(start, created), end)
                            )
                        ).quantize(Decimal('0.0001'))
                        if rate is not None
                        else None,
                        estimate=True,
                    )
                )
        return rows
