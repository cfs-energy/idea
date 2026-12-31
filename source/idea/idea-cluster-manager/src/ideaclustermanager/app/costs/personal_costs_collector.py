"""Leader-owned personal cost collection, independent of metrics export settings."""

import base64
import json
import os
import threading
import time
import zlib

import arrow

from ideadatamodel import (
    ListUsersRequest,
    GetMyCostsResult,
    MyCostsMonth,
    MyCostsStorageShare,
    MyCostsAmount,
    MyCostsDaily,
    MyCostsCoverage,
    SocaAmount,
    GetMyCostsSummaryResult,
    MyCostsAi,
    MyCostsAiProject,
    MyCostsJobs,
    MyCostsDesktops,
    constants,
    locale,
)
from ideaclustermanager.app.costs.monthly_costs_service import (
    MonthlyCostsService,
    period_bounds,
    JOBS_NOTE,
    DESKTOP_NOTE,
    AI_NOTE,
)
from ideaclustermanager.app.costs.my_costs_service import (
    LIVE_SESSION_STATES,
    MyCostsService,
    empty_user_costs,
)
from ideaclustermanager.app.costs.personal_costs_store import (
    HEAD_SUBJECTS_SEEDED,
    SYSTEM,
    window_amount,
    window_storage,
)
from ideaclustermanager.app.costs.desktop_activity import DesktopActivity
from ideaclustermanager.app.costs.cost_explorer_bill import (
    COMPUTE_BILL,
    STORAGE_BILL,
    by_category,
    calibration,
    compute_spend,
    cost_explorer_active,
    fallback_multiplier,
    has_bills,
    ontap_filesystems,
    storage_allocation,
)
from ideaclustermanager.app.costs.storage_rates import daily_storage_rate
from ideaclustermanager.app.metrics.storage_metrics_service import normalize_user
from ideasdk.filesystem.filesystem_helper import FileSystemHelper
from ideasdk.ttl_cache import Cache
from ideaclustermanager.app.filesystem.storage_usage import walk_home

FACETS = ('jobs', 'desktops', 'desktop_disks', 'shared_storage', 'ai')
STORAGE_NOTE = (
    "The day's Cost Explorer storage bill (amortized: SSD, capacity pool, throughput, "
    'backups, Lustre scratch, data transfer and other file system charges) × your quota '
    'bytes over the total bytes of the ONTAP file systems that day. Lustre and data '
    'transfer have no per-user measurement and are split by the same share. Bytes no user '
    'holds stay unassigned. Days Cost Explorer has not billed yet are pending.'
)
CE_JOBS_NOTE = (
    'Cost Explorer amortized spend of resources the scheduler tagged with you as the job '
    'owner. Days Cost Explorer has not billed yet are pending.'
)
CE_DESKTOP_NOTE = (
    'Cost Explorer amortized spend of desktop instances tagged with you as the owner. '
    'Days Cost Explorer has not billed yet are pending.'
)
ESTIMATED_STORAGE_NOTE = (
    'Estimate: Cost Explorer data unavailable. Rate estimate × dated byte share: '
    'provisioned SSD, throughput, IOPS above the included 3 per GB, and capacity-pool '
    'bytes. With a default user quota rule, users without files count as zero. '
    'Unattributed quota bytes remain unassigned. Historical days without a dated share '
    'are missing.'
)
PENDING_REASON = 'Cost Explorer has not billed this day yet.'
DISKS_NOTE = (
    'Owned provisioned size × GB-month rate × calendar-month fraction, including stopped '
    'and retained disks and observed intervals before deletion. Inventory before collection, '
    'unobserved gaps, snapshots, extra IOPS and throughput are excluded.'
)
NOTES = (JOBS_NOTE, DESKTOP_NOTE, DISKS_NOTE, ESTIMATED_STORAGE_NOTE, AI_NOTE)

# The stored days' format; a new version computes every stored day again.
DAYS_VERSION = 2
# A day is computed once and stored when it ended more than SETTLE_DAYS days ago; today
# and the SETTLE_DAYS days before it are recomputed every run. Cost Explorer reports usage
# through the previous day and notes some current-period data lands later than 24 hours;
# job documents, the storage share (measured up to a day late) and CloudWatch running
# hours (settled after 3 h) all settle within a day. Three days covers the Cost Explorer lag.
SETTLE_DAYS = 3
# Cost Explorer and the CUR stay estimated until the month's bill is finalized after it
# ends, so every day of a month is recomputed once more on the 5th of the next month.
MONTH_CLOSE_DAYS = 4
# A sweep names the users it observed; their inventory record is only written when it
# changes and once a day, so disk_day rebuilds one sample per sweep from the two.
INVENTORY_SWEEP = 'inventory-sweep:'
# ponytail: a killed task loses at most this much of a run's sweep: those users get an
# unknown gap of about 13 minutes, never an invented interval. Write per user if that
# ever matters.
SWEEP_FLUSH_SECONDS = 60
# A disk observation holds until the next one, for at most this long: a run every 15
# minutes that starts up to a minute late, and a minute's margin. Held for only 15, a
# healthy day priced about 96% of itself.
SAMPLE_HOLD_MINUTES = 17
# A disk day is complete when its observations cover this much of it. Less is a real gap.
OBSERVED_DAY = 0.9


class _FaultLog:
    """The calculator's logger. A logged source failure marks the day being computed
    as unsettled, so it is computed again instead of being stored."""

    def __init__(self, logger, owner):
        self._logger, self._owner = logger, owner

    def __getattr__(self, name):
        return getattr(self._logger, name)

    def exception(self, *args, **kwargs):
        self._owner.faulted = True
        self._logger.exception(*args, **kwargs)

    def error(self, *args, **kwargs):
        self._owner.faulted = True
        self._logger.error(*args, **kwargs)

    def warning(self, message, *args, **kwargs):
        # The cost readers report a failed source read as 'failed to ...'. Other
        # warnings (a price falling back to the public list) are surfaced as coverage.
        if str(message).startswith('failed to'):
            self._owner.faulted = True
        self._logger.warning(message, *args, **kwargs)


class DailyCostsCalculator(MonthlyCostsService):
    """Keep the existing compute, runtime, disk proration and token apportionment rules.

    Shared billing queries fetch a whole calendar month at DAILY granularity once;
    day calculations select those source values rather than dividing monthly totals.
    """

    def __init__(self, context, store):
        super().__init__(context)
        self.store = store
        self.source_times = {}
        self._used_sources = set()
        self._reported = set()
        self.inventory_day = None
        self.inventory_subject = None
        self.inventory_value = None
        self._run_reads = {}
        self._inventory_all = None
        self._inventory_as_of = None
        self._log = self.logger
        self.logger = _FaultLog(self._log, self)
        self.faulted = False
        # Cached reads whose last fetch failed: every use marks the day unsettled.
        self._faulted_keys = set()
        self.computed_days = 0
        self.stored_days = 0
        self.settled = set()
        self._run_shared = {}
        # as_of -> this process's sweep. Kept until written, then for the rest of the run.
        self._sweeps = {}
        self._sweeps_flushed = None
        self.billed = False
        # whether the period being computed has any billed day (month())
        self.period_billed = True

    def begin(self):
        # Cost Explorer's bill, when this cluster keeps it, prices jobs, desktops and storage
        self.billed = cost_explorer_active(self.context)
        self.period_billed = True
        self._reads.pop(('storage-rates',), None)
        self.computed_days = 0
        self.stored_days = 0
        self.settled = set()
        self._run_shared = {}
        self._sweeps = {
            as_of: sweep for as_of, sweep in self._sweeps.items() if sweep['dirty']
        }
        self._sweeps_flushed = time.monotonic()
        self._run_reads.clear()
        self._reported = set()
        self._inventory_all = None
        self._inventory_as_of = None
        self._reads = {
            key: value
            for key, value in self._reads.items()
            if time.monotonic() - value[0] < 86400
        }

        self.source_times = {
            key: value for key, value in self.source_times.items() if key in self._reads
        }
        self._faulted_keys = {key for key in self._faulted_keys if key in self._reads}

    @property
    def fallback(self):
        """list-price estimates stand in: no bill kept, or none for the period"""
        return not self.billed or not self.period_billed

    def _tracked(self, key, read):
        def run():
            self._faulted_keys.discard(key)
            outer, self.faulted = self.faulted, False
            try:
                return read()
            except Exception:
                self.faulted = True
                raise
            finally:
                if self.faulted:
                    self._faulted_keys.add(key)
                self.faulted = self.faulted or outer

        return run

    def _remember(self, key, read):
        duration = 86400 if key[0] in ('volume-price', 'instance-price') else 3600
        cached = self._reads.get(key)
        if cached and time.monotonic() - cached[0] < duration:
            value = cached[1]
        else:
            value = super()._remember(key, self._tracked(key, read))
        if key in self._faulted_keys:
            self.faulted = True
        return value

    def _cache_source(self, key, read):
        if key not in self._run_reads:
            if len(self._run_reads) >= 64:
                self._run_reads.pop(next(iter(self._run_reads)))
            self._run_reads[key] = self._tracked(key, read)()
        if key in self._faulted_keys:
            self.faulted = True
        return self._run_reads[key]

    def _shared(self, key, read):
        # Once per run, not once per user-day: project lookups, a user's desktop
        # history and a project's token rows for a day. A failed read is not kept.
        if key not in self._run_shared:
            self._run_shared[key] = self._tracked(key, read)()
        if key in self._faulted_keys:
            self.faulted = True
        return self._run_shared[key]

    def _user_projects(self, username):
        return self._shared(
            ('user-projects', username),
            lambda: super(DailyCostsCalculator, self)._user_projects(username),
        )

    def _history_rows(self, table, username):
        return self._shared(
            ('history', username),
            lambda: MonthlyCostsService._history_rows(table, username),
        )

    def _search(self, index, body):
        key = ('search', index, json.dumps(body, sort_keys=True))
        return self._cache_source(
            key, lambda: super(DailyCostsCalculator, self)._search(index, body)
        )

    def _billing(self, start, end, filters, groups):
        month_start = start.floor('month')
        month_end = min(
            month_start.shift(months=1),
            arrow.utcnow().ceil('day').shift(microseconds=1),
        )
        request = dict(
            TimePeriod={
                'Start': month_start.format('YYYY-MM-DD'),
                'End': month_end.format('YYYY-MM-DD'),
            },
            Granularity='DAILY',
            Metrics=['UnblendedCost'],
            Filter={
                'And': [
                    {
                        'Tags': {
                            'Key': constants.IDEA_TAG_CLUSTER_NAME,
                            'Values': [self.context.cluster_name()],
                        }
                    },
                    *filters,
                ]
            },
            GroupBy=groups,
        )
        key = ('daily-billing', json.dumps(request, sort_keys=True))
        self._used_sources.add(key)
        cached = self._reads.get(key)
        if not cached or time.monotonic() - cached[0] >= 21600:
            values = None
            self._faulted_keys.discard(key)
            try:
                if self.context.aws().aws_partition() == 'aws':
                    values = {}
                    query = dict(request)
                    while True:
                        response = (
                            self.context.aws()
                            .cost_explorer()
                            .get_cost_and_usage(**query)
                        )
                        for period in response.get('ResultsByTime', []):
                            day = period['TimePeriod']['Start']
                            entries = values.setdefault(day, {})
                            for group in period.get('Groups', []):
                                keys = tuple(k.split('$', 1)[-1] for k in group['Keys'])
                                metric = group['Metrics']['UnblendedCost']
                                entries[keys] = entries.get(keys, 0) + self._convert(
                                    metric['Amount'], metric['Unit']
                                )
                        if not response.get('NextPageToken'):
                            break
                        query['NextPageToken'] = response['NextPageToken']
            except Exception:
                self.logger.exception('Daily billing unavailable')
                self._faulted_keys.add(key)
                values = None
            self._reads[key] = (time.monotonic(), values)
            self.source_times[key] = arrow.utcnow().isoformat()
        if key in self._faulted_keys:
            self.faulted = True
        values = self._reads[key][1]
        if values is None:
            return None
        selected = {}
        cursor = start.floor('day')
        while cursor < end:
            day = cursor.format('YYYY-MM-DD')
            if day not in values:
                return None
            for keys, value in values[day].items():
                selected[keys] = selected.get(keys, 0) + value
            cursor = cursor.shift(days=1)
        return selected

    def _ai_project(self, username, project, start_date, end_date, dated=False):
        # spend here is always read for these dates, so dated changes nothing
        try:
            return self._priced_ai_project(username, project, start_date, end_date)
        except Exception as error:
            if isinstance(error, ValueError):
                # An authored data condition (no billing, no token denominator), not a fault:
                # said once per run per cause, the users and days it covers at debug.
                key = ('ai-project', str(error))
                if key in self._reported:
                    self._log.debug(
                        f'Daily project attribution unavailable: {error} ({username}, {project.project_id}, {start_date})'
                    )
                else:
                    self._reported.add(key)
                    self._log.warning(f'Daily project attribution unavailable: {error}')
            else:
                self.logger.exception('Daily project attribution unavailable')
            return MyCostsAiProject(
                project_id=project.project_id,
                project_name=project.name,
                cost=0,
                cost_unavailable=True,
                invocations=0,
                total_tokens=0,
                by_model=[],
            )

    def _priced_ai_project(self, username, project, start_date, end_date):
        # The existing reader omits users with zero tokens. Check the denominator and
        # billing first so missing attribution, including spend without tokens, survives.
        key = ('tokens', project.project_id, start_date, end_date)
        rows = self._shared(
            key, lambda: self._usage_rows(project.project_id, start_date, end_date)
        )
        if rows is None:
            raise ValueError('Token attribution unavailable')
        spend = self._billing(
            arrow.get(start_date),
            arrow.get(end_date).shift(days=1),
            [{'Tags': {'Key': constants.IDEA_TAG_PROJECT, 'Values': [project.name]}}],
            [{'Type': 'DIMENSION', 'Key': 'SERVICE'}],
        )
        if spend is None:
            raise ValueError('Daily AI billing unavailable')
        amount = sum(
            value for (service,), value in spend.items() if 'bedrock' in service.lower()
        )
        if amount and self._total_tokens(rows) <= 0:
            raise ValueError('AI spend has no token denominator')
        reader = MyCostsService(self.context)
        reader.logger = self.logger
        reader._usage_rows = lambda *args: rows
        reader._project_spend = lambda *args: SocaAmount(amount=amount)
        return reader._ai_project(username, project, start_date, end_date)

    def _inventory(self, username):
        if self.inventory_subject == username:
            return self.inventory_value
        return super()._inventory(username)

    def _user_inventory(self, username):
        if (
            self._inventory_as_of
            and (arrow.utcnow() - self._inventory_as_of).total_seconds() >= 900
        ):
            self._inventory_all = None
            self._inventory_as_of = None
        if self._inventory_all is False:
            return None
        if self._inventory_all is None:
            self._inventory_all = False
            ec2 = self.context.aws().ec2()
            filters = [
                {
                    'Name': f'tag:{constants.IDEA_TAG_CLUSTER_NAME}',
                    'Values': [self.context.cluster_name()],
                },
                {
                    'Name': f'tag:{constants.IDEA_TAG_NODE_TYPE}',
                    'Values': [constants.NODE_TYPE_DCV_HOST],
                },
            ]
            instances, volumes = {}, {}
            for page in ec2.get_paginator('describe_instances').paginate(
                Filters=filters
            ):
                for reservation in page.get('Reservations', []):
                    for instance in reservation.get('Instances', []):
                        instances[instance['InstanceId']] = instance
            ids = list(instances)
            for offset in range(0, len(ids), 100):
                for page in ec2.get_paginator('describe_volumes').paginate(
                    Filters=[
                        {
                            'Name': 'attachment.instance-id',
                            'Values': ids[offset : offset + 100],
                        }
                    ]
                ):
                    for volume in page.get('Volumes', []):
                        volumes[volume['VolumeId']] = volume
            for page in ec2.get_paginator('describe_volumes').paginate(Filters=filters):
                for volume in page.get('Volumes', []):
                    volumes[volume['VolumeId']] = volume
            self._inventory_all = (instances, volumes)
            self._inventory_as_of = arrow.utcnow()

        def owner(item):
            return next(
                (
                    t['Value']
                    for t in item.get('Tags', [])
                    if t['Key'] == constants.IDEA_TAG_JOB_OWNER
                ),
                None,
            )

        instances, volumes = self._inventory_all
        mine = {
            key: instance
            for key, instance in instances.items()
            if owner(instance) == username
        }
        disks = [
            v
            for v in volumes.values()
            if owner(v) == username
            or any(a.get('InstanceId') in mine for a in v.get('Attachments', []))
        ]
        return mine, disks

    def _inventory_rows(self, username, day):
        key = ('disk-history', username, day)
        if key not in self._run_reads:
            if len(self._run_reads) >= 64:
                self._run_reads.pop(next(iter(self._run_reads)))
            self._run_reads[key] = [
                self.store.resolve_source(username, json.loads(row['payload']))
                for row in self.store.records(username, 'inventory:' + day + ':')
            ]
        return self._run_reads[key]

    def _inventory_body(self, snapshot):
        # What a disk's cost is computed from. EC2 does not promise a listing order, and
        # a false difference only costs one more record.
        body = json.loads(
            self.store.encode(
                {key: value for key, value in snapshot.items() if key != 'as_of'}
            )
        )
        body['volumes'] = sorted(body['volumes'], key=lambda v: v['VolumeId'])
        return json.dumps(body, sort_keys=True)

    def capture_inventory(self, username, now):
        # Retain each observed day. No current inventory is used to fabricate history.
        try:
            value = self._user_inventory(username)
        except Exception:
            self.logger.exception('Desktop inventory unavailable')
            value = None
        if value is not None:
            instances, volumes = value
            now = (self._inventory_as_of or now).to(now.tzinfo)
            day = now.format('YYYY-MM-DD')
            snapshot = {
                'as_of': now.isoformat(),
                'instances': {
                    key: {
                        'State': item.get('State', {}),
                        'Tags': item.get('Tags', []),
                    }
                    for key, item in instances.items()
                },
                'volumes': [
                    {
                        key: arrow.get(v[key]).isoformat()
                        if key == 'CreateTime'
                        else v[key]
                        for key in (
                            'VolumeId',
                            'VolumeType',
                            'Size',
                            'CreateTime',
                            'Attachments',
                            'Tags',
                        )
                        if key in v
                    }
                    for v in volumes
                ],
            }
            rows = self._inventory_rows(username, day)
            latest = max(
                rows,
                key=lambda row: arrow.get(row['as_of']).float_timestamp,
                default=None,
            )
            if latest is None or self._inventory_body(latest) != self._inventory_body(
                snapshot
            ):
                self.store.put_source(
                    username, f'inventory:{day}:{now.int_timestamp}', snapshot
                )
                rows.append(json.loads(self.store.encode(snapshot)))
            sweep = self._sweeps.setdefault(
                snapshot['as_of'], dict(day=day, users=set(), dirty=True)
            )
            sweep['users'].add(username)
            sweep['dirty'] = True
            if (
                self._sweeps_flushed is None
                or time.monotonic() - self._sweeps_flushed >= SWEEP_FLUSH_SECONDS
            ):
                self._sweeps_flushed = time.monotonic()
                self.flush_sweeps()

    def flush_sweeps(self):
        for as_of, sweep in self._sweeps.items():
            if not sweep['dirty']:
                continue
            try:
                self.store.put_source(
                    SYSTEM,
                    f'{INVENTORY_SWEEP}{sweep["day"]}:{arrow.get(as_of).int_timestamp}',
                    dict(as_of=as_of, users=sorted(sweep['users'])),
                )
                sweep['dirty'] = False
            except Exception:
                # Kept dirty: the next flush writes it, and this run still reads it here.
                self._log.exception('Inventory sweep not stored; retrying')

    def _observations(self, username, day):
        stored = self._shared(
            ('inventory-sweeps', day),
            lambda: [
                (value['as_of'], frozenset(value['users']))
                for value in (
                    self.store.resolve_source(SYSTEM, json.loads(row['payload']))
                    for row in self.store.records(SYSTEM, f'{INVENTORY_SWEEP}{day}:')
                )
            ],
        )
        seen = [as_of for as_of, users in stored if username in users]
        seen.extend(
            as_of
            for as_of, sweep in self._sweeps.items()
            if sweep['day'] == day and username in sweep['users']
        )
        return seen

    def _inventory_samples(self, username, start):
        # A record before 26.11.2 is one sample. Since then a record holds until the next
        # one and each sweep naming the user is a sample of it, so both read the same way
        # and one observation is one sample whichever way it was stored.
        changes, seen = [], {}
        for day in (start.shift(days=-1), start):
            day = day.format('YYYY-MM-DD')
            changes.extend(self._inventory_rows(username, day))
            for as_of in self._observations(username, day):
                seen[arrow.get(as_of).float_timestamp] = as_of
        changes.sort(key=lambda row: arrow.get(row['as_of']).float_timestamp)
        for row in changes:
            seen[arrow.get(row['as_of']).float_timestamp] = row['as_of']
        samples, current, index = [], None, 0
        for stamp in sorted(seen):
            while (
                index < len(changes)
                and arrow.get(changes[index]['as_of']).float_timestamp <= stamp
            ):
                current = changes[index]
                index += 1
            if current is not None:
                samples.append(dict(current, as_of=seen[stamp]))
        return samples

    def disk_day(self, username, start, end):
        snapshots = self._inventory_samples(username, start)
        amounts, missing, dates, observed_seconds = [], 0, [], 0
        for index, snapshot in enumerate(snapshots):
            observed = arrow.get(snapshot['as_of'])
            lower = max(start, observed)
            # Evidence has a bounded interval. Missed sweeps never extend an inventory
            # indefinitely, and a deleted disk retains the earlier observed intervals.
            upper = min(end, observed.shift(minutes=SAMPLE_HOLD_MINUTES))
            if index + 1 < len(snapshots):
                upper = min(upper, arrow.get(snapshots[index + 1]['as_of']))
            if lower >= upper:
                continue
            observed_seconds += (upper - lower).total_seconds()
            self.inventory_subject = username
            self.inventory_value = (snapshot['instances'], snapshot['volumes'])
            self._reads.pop(('inventory', username), None)
            rows, unavailable = self._disks(username, lower, upper)
            known = [row.cost for row in rows if row.cost is not None]
            if known or not rows:
                amounts.append(sum(known))
            missing += sum(row.cost is None for row in rows)
            dates.append(snapshot['as_of'])
        # Partial means the amount is a floor: observations missed part of the day, or a
        # disk had no price. Until 26.11.2 every disk day was stored partial.
        result = self._line(
            sum(amounts),
            not amounts,
            missing > 0
            or observed_seconds < OBSERVED_DAY * (end - start).total_seconds(),
            DISKS_NOTE
            + f' Dated observations cover at most {SAMPLE_HOLD_MINUTES} minutes each; gaps are unknown.',
            missing,
        )
        result.source_as_of = (
            max(dates, key=lambda value: arrow.get(value).float_timestamp)
            if dates
            else None
        )
        return result

    def _line(
        self,
        amount,
        missing=False,
        partial=False,
        reason='',
        missing_prices=0,
        inferred=0,
    ):
        return MyCostsAmount(
            cost=None if missing else round(amount or 0, 4),
            status='unavailable' if missing else ('partial' if partial else 'ready'),
            reason=reason,
            coverage=MyCostsCoverage(
                missing_prices=missing_prices, inferred_intervals=inferred
            ),
        )

    def _report(self, facet, error):
        # One entry per distinct failure per run: a systemic fault otherwise logs once per user-day.
        key = (facet, type(error).__name__, str(error)[:120])
        if key in self._reported:
            return
        self._reported.add(key)
        if isinstance(error, ValueError):
            self._log.warning(f'Personal facet {facet} unavailable: {error}')
        else:
            self.logger.exception(f'Personal facet {facet} source unavailable')

    def day(self, username, start, end, storage=None):
        lines = {}
        for facet in FACETS:
            self._used_sources = set()
            try:
                if facet in ('jobs', 'desktops') and not self.fallback:
                    lines[facet] = self.compute_day(username, start, facet)
                elif facet == 'jobs':
                    value = self._compute_jobs(username, start, end)
                    missing = value.unpriced_jobs or 0
                    lines[facet] = self._line(
                        value.cost,
                        value.is_unavailable
                        or (
                            missing > 0
                            and missing == value.job_count
                            and not value.cost
                        ),
                        bool(missing),
                        'Completed jobs at the rate charged plus job storage; missing prices remain excluded.',
                        missing,
                    )
                elif facet == 'desktops':
                    value = self._desktops(username, start, end)
                    missing = value.unpriced_sessions or 0
                    inferred = sum(
                        bool(s.stop_time_estimated) for s in value.sessions or []
                    )
                    lines[facet] = self._line(
                        self._convert(value.cost or 0),
                        value.is_unavailable
                        or (missing > 0 and missing == value.session_count),
                        bool(missing or inferred),
                        DESKTOP_NOTE,
                        missing,
                        inferred,
                    )
                elif facet == 'desktop_disks':
                    lines[facet] = self.disk_day(username, start, end)
                elif facet == 'shared_storage':
                    lines[facet] = (
                        self.estimated_storage_day(
                            username, start, end, storage=storage
                        )
                        if self.fallback
                        else self.storage_day(username, start, end, storage=storage)
                    )
                else:
                    value = self._ai(
                        username, start.format('YYYY-MM-DD'), start.format('YYYY-MM-DD')
                    )
                    projects = value.projects or []
                    unavailable = bool(projects) and all(
                        p.cost_unavailable for p in projects
                    )
                    lines[facet] = self._line(
                        value.cost,
                        value.is_unavailable or unavailable,
                        any(p.cost_unavailable for p in projects),
                        AI_NOTE,
                    )
            except Exception as error:
                # A ValueError is an authored data condition; anything else is a fault,
                # including the repeats _report does not log again.
                self.faulted |= not isinstance(error, ValueError)
                self._report(facet, error)
                reason = (
                    str(error)
                    if isinstance(error, ValueError) and str(error)
                    else 'Source unavailable.'
                )
                lines[facet] = self._line(None, True, reason=reason)
            if (
                self.fallback
                and self.billed
                and facet in ('jobs', 'desktops')
                and lines[facet].cost is not None
            ):
                # rows are at list rate where the cluster keeps the bill
                lines[facet].cost = round(
                    lines[facet].cost * fallback_multiplier(self.context), 4
                )
            dates = [
                self.source_times[key]
                for key in self._used_sources
                if key in self.source_times
            ]
            if lines[facet].source_as_of:
                dates.append(lines[facet].source_as_of)
            if dates:
                lines[facet].source_as_of = min(
                    dates, key=lambda value: arrow.get(value).float_timestamp
                )
        self.inventory_subject = None
        self.inventory_value = None
        self._reads.pop(('inventory', username), None)
        return lines

    def capture_storage(self, usernames, now):
        metrics = getattr(self.context, 'storage_metrics', None)
        snapshots = metrics.usage_by_filesystem() if metrics else {}
        entries = self.context.config().get_config('shared-storage', default={}) or {}
        if 'data' in entries:
            # A complete scan is useful measured evidence even when the allocation pool
            # cannot be separated from system space. It does not price the entire bill.
            homes = self._remember(('home-usage',), self._home_usage)
            if homes and all(
                normalize_user(user, None) in homes['users'] for user in usernames
            ):
                entry = entries['data']
                fs_id = (entry.get(entry.get('provider', None), None) or {}).get(
                    'file_system_id', None
                )
                mount = entry.get('mount_dir', None)
                if (
                    fs_id
                    and mount
                    and self._homes_on_filesystem(usernames, mount, fs_id)
                ):
                    day = (
                        arrow.get(homes['measured_at'])
                        .to(now.tzinfo)
                        .format('YYYY-MM-DD')
                    )
                    self.store.put_source(
                        SYSTEM, f'home-measurement:{day}:{fs_id}', homes
                    )
                    if entry.get('provider', None) == 'efs' and self._filesystem_root(
                        mount, fs_id
                    ):
                        root = self._remember(
                            ('filesystem-usage', fs_id), lambda: walk_home(mount)
                        )
                        if (
                            root
                            and root.get('state') == 'ready'
                            and not root.get('partial')
                            and root['total']['bytes'] > 0
                            and arrow.get(root['measured_at'])
                            .to(now.tzinfo)
                            .format('YYYY-MM-DD')
                            == day
                        ):
                            snapshots[fs_id] = dict(
                                filesystem_id=fs_id,
                                complete=True,
                                measured_at=min(
                                    homes['measured_at'], root['measured_at']
                                ),
                                users=homes['users'],
                                total_bytes=root['total']['bytes'],
                                allocation_pool='Home directories; other filesystem bytes remain unassigned',
                            )
        # Persist evidence by its actual measurement date, never by the requested month.
        providers = {
            (entry.get(entry.get('provider', None), None) or {}).get(
                'file_system_id', None
            ): entry.get('provider', None)
            for entry in entries.values()
            if hasattr(entry, 'get')
        }
        for fs_id, snapshot in snapshots.items():
            measured = arrow.get(snapshot.get('measured_at', 0))
            snapshot = dict(snapshot)
            users = dict(snapshot.get('users', {}))
            if snapshot.get('zero_when_absent'):
                for username in usernames:
                    users.setdefault(normalize_user(username, None), 0)
            snapshot['users'] = users
            complete = (
                snapshot.get('complete') is True
                and snapshot.get('filesystem_id') == fs_id
                and 0 <= (now - measured).total_seconds() <= 86400
            )
            denominator = snapshot.get('total_bytes', 0)
            if (
                complete
                and denominator > 0
                and all(value >= 0 for value in users.values())
                and sum(users.values()) <= denominator
            ):
                # the UTC date: the Cost Explorer bill it is allocated with is keyed by one
                day = measured.to('UTC').floor('day')
                record = f'share:{day.format("YYYY-MM-DD")}:{fs_id}'
                # the list-price rate, for a day the bill cannot price (estimated_storage_day)
                previous = (
                    self.store.resolve_source(SYSTEM, self.store.get(SYSTEM, record))
                    if day < now.to('UTC').floor('day')
                    else None
                )
                rate = (previous or {}).get('daily_rate')
                if rate is None:
                    rate = daily_storage_rate(
                        self.context,
                        providers.get(fs_id, 'fsx_netapp_ontap'),
                        fs_id,
                        day,
                        capacity_pool_bytes=snapshot.get('capacity_pool_bytes', 0),
                        cache=self._remember(('storage-rates',), dict),
                    )
                snapshot['daily_rate'] = rate
                self.store.put_source(
                    SYSTEM,
                    record,
                    snapshot,
                )

    @staticmethod
    def _filesystem_root(mount, fs_id):
        try:
            with open('/proc/mounts', encoding='utf-8') as stream:
                entries = [row.split() for row in stream if len(row.split()) >= 3]
            # A subdirectory mount cannot establish the filesystem denominator, nor
            # can a walk crossing another mounted filesystem. TLS proxy mounts without
            # a verifiable filesystem identity remain unavailable.
            return any(
                fs_id in row[0].split(':', 1)[0].split('.')
                and row[0].endswith(':/')
                and row[1] == mount
                for row in entries
            ) and not any(row[1].startswith(mount.rstrip('/') + '/') for row in entries)
        except OSError:
            return False

    def _homes_on_filesystem(self, usernames, mount, fs_id):
        try:
            # Config alone cannot establish which file system is actually mounted.
            with open('/proc/mounts', encoding='utf-8') as stream:
                mounted = any(
                    fs_id in row.split()[0] and row.split()[1] == mount
                    for row in stream
                    if len(row.split()) >= 2
                )
            if not mounted:
                return False
            for username in usernames:
                home = FileSystemHelper(self.context, username).get_user_home()
                if os.path.commonpath(
                    [os.path.realpath(home), os.path.realpath(mount)]
                ) != os.path.realpath(mount):
                    return False
                if os.stat(home).st_dev != os.stat(mount).st_dev:
                    return False
            return True
        except (OSError, ValueError):
            return False

    def _bill(self, prefix, day):
        return self._shared(
            (prefix, day),
            lambda: self.store.resolve_source(
                SYSTEM, self.store.get(SYSTEM, f'{prefix}{day}')
            ),
        )

    def _pending(self):
        line = self._line(None, True, reason=PENDING_REASON)
        line.status = 'pending'
        return line

    def compute_day(self, username, start, facet):
        """the owner's Cost Explorer spend for the day in the module the facet runs in"""
        module = (
            constants.MODULE_SCHEDULER
            if facet == 'jobs'
            else constants.MODULE_VIRTUAL_DESKTOP_CONTROLLER
        )
        config = self.context.config()
        if not config.is_module_enabled(module):
            line = self._line(None, True, reason='Module is not deployed.')
            line.status = 'not_applicable'
            return line
        bill = self._bill(COMPUTE_BILL, start.format('YYYY-MM-DD'))
        if bill is None:
            return self._pending()
        amount = compute_spend(bill, config.get_module_id(module), owner=username)
        return self._line(
            self._convert(amount),
            reason=CE_JOBS_NOTE if facet == 'jobs' else CE_DESKTOP_NOTE,
        )

    def storage_day(self, username, start, end, storage=None):
        """the day's storage bill allocated by quota share (cost_explorer_bill)"""
        ontap = ontap_filesystems(self.context)
        if not ontap:
            # no file system measures users, so no user is ever allocated storage
            return self._line(0, reason='No ONTAP file system measures user quotas.')
        day = start.format('YYYY-MM-DD')
        bill = self._bill(STORAGE_BILL, day)
        if bill is None:
            return self._pending()
        rows = [
            row
            for row in self._shared(
                ('shares', day),
                lambda: [
                    self.store.resolve_source(SYSTEM, json.loads(row['payload']))
                    for row in self.store.records(SYSTEM, f'share:{day}:')
                ],
            )
            if row and row.get('filesystem_id') in ontap
        ]
        user = normalize_user(username, None)
        allocated = storage_allocation(bill, rows, ontap)
        categories = (allocated or {}).get(user)
        amount = None
        if categories is not None:
            amount = self._convert(sum(categories.values()))
        if storage is not None:
            entries = self.context.config().get_config('shared-storage', default={})
            names = {}
            for name, entry in (entries or {}).items():
                if hasattr(entry, 'get'):
                    fs_id = (entry.get('fsx_netapp_ontap', None) or {}).get(
                        'file_system_id', None
                    )
                    names.setdefault(fs_id, []).append(name)
            # the headline's denominator (storage_allocation): complete rows only, so the
            # breakdown adds up to it
            total = sum(
                float(row.get('total_bytes') or 0)
                for row in rows
                if row.get('complete') is True
            )
            bill_total = sum(by_category(bill).values())
            for row in rows:
                used = (row.get('users') or {}).get(user)
                share = used / total if used is not None and total > 0 else None
                cost = (
                    self._convert(bill_total * share)
                    if share is not None and row.get('complete') is True
                    else None
                )
                storage.setdefault(row['filesystem_id'], []).append(
                    MyCostsStorageShare(
                        filesystem=', '.join(names.get(row['filesystem_id'], []))
                        or row['filesystem_id'],
                        used_bytes=used,
                        share=share,
                        measured_at=row.get('measured_at'),
                        cost=None if cost is None else round(cost, 4),
                        status='no_usage_data'
                        if share is None
                        else ('unavailable' if cost is None else 'ready'),
                        note=STORAGE_NOTE,
                    )
                )
        result = self._line(
            amount,
            amount is None,
            reason=STORAGE_NOTE
            if amount is not None
            else 'No complete quota measurement of you for this day.',
        )
        dates = [row['measured_at'] for row in rows if row.get('measured_at')]
        result.source_as_of = (
            arrow.get(
                min(dates, key=lambda value: arrow.get(value).float_timestamp)
            ).isoformat()
            if dates
            else None
        )
        return result

    def estimated_storage_day(self, username, start, end, storage=None):
        """
        a day the bill cannot price: the list-price daily rate of each ONTAP file system
        times the user's byte share, as before 26.12.2
        """
        entries = self.context.config().get_config('shared-storage', default={}) or {}
        filesystems = {}
        missing_mapping = False
        excluded = []
        for name, entry in entries.items():
            if not hasattr(entry, 'get'):
                continue
            provider = entry.get('provider', None)
            if provider not in (
                'efs',
                'fsx_netapp_ontap',
                'fsx_lustre',
                'fsx_windows_file_server',
            ):
                continue
            if provider != 'fsx_netapp_ontap':
                excluded.append(name)
                continue
            fs_id = (entry.get(provider, None) or {}).get('file_system_id', None)
            if fs_id:
                filesystem = filesystems.setdefault(
                    fs_id, dict(provider=provider, names=[])
                )
                filesystem['names'].append(name)
            else:
                missing_mapping = True
        reason = ESTIMATED_STORAGE_NOTE
        if excluded:
            reason += (
                ' Excluded without per-user quota measurements: '
                + ', '.join(sorted(excluded))
                + '.'
            )
        if not filesystems:
            return self._line(0, missing_mapping, reason=reason)
        cache = self._remember(('storage-rates',), dict)
        amounts, dates = [], []
        missing_prices = 0
        complete = not missing_mapping
        missing_usage = False
        for fs_id, filesystem in filesystems.items():
            snapshot = self.store.resolve_source(
                SYSTEM,
                self.store.get(SYSTEM, f'share:{start.format("YYYY-MM-DD")}:{fs_id}'),
            )
            used = (snapshot or {}).get('users', {}).get(normalize_user(username, None))
            complete &= (snapshot or {}).get('complete') is True
            missing_usage |= used is None
            daily = (snapshot or {}).get('daily_rate')
            if daily is None:
                daily = daily_storage_rate(
                    self.context,
                    filesystem['provider'],
                    fs_id,
                    start,
                    capacity_pool_bytes=(snapshot or {}).get('capacity_pool_bytes', 0),
                    cache=cache,
                )
            missing_prices += daily is None
            total = (snapshot or {}).get('total_bytes', 0)
            share = used / total if used is not None and total > 0 else None
            amount = None
            if share is not None and daily is not None:
                try:
                    amount = self._convert(daily * share)
                except ValueError as error:
                    self._report('shared_storage', error)
                if amount is not None:
                    amounts.append(amount)
                    dates.append(arrow.get(snapshot['measured_at']).isoformat())
            if storage is not None:
                storage.setdefault(fs_id, []).append(
                    MyCostsStorageShare(
                        filesystem=', '.join(filesystem['names']),
                        used_bytes=used,
                        share=share,
                        measured_at=(snapshot or {}).get('measured_at'),
                        cost=amount,
                        status='no_usage_data'
                        if share is None
                        else ('unavailable' if amount is None else 'estimated_share'),
                        note=ESTIMATED_STORAGE_NOTE,
                    )
                )
        result = self._line(
            sum(amounts),
            not amounts,
            missing_mapping or len(amounts) != len(filesystems),
            reason,
            missing_prices=missing_prices,
        )
        if amounts and result.status == 'ready':
            result.status = 'estimated_share'
        elif not amounts and complete and missing_usage and not missing_prices:
            result.status = 'partial'
        result.source_as_of = (
            min(dates, key=lambda value: arrow.get(value).float_timestamp)
            if dates
            else None
        )
        return result

    def _stored_days(self, username, key):
        try:
            value = self.store.get(username, f'days:{key}')
            # v2: jobs, desktops and storage from the Cost Explorer bill (26.12.2)
            if value and value.get('v') == DAYS_VERSION:
                return json.loads(zlib.decompress(base64.b64decode(value['z'])))
        except Exception:
            self._log.exception('Stored personal days unreadable; computing them again')
        return {}

    def _store_days(self, username, key, days):
        # The notes repeat on every day; compressed, a month is a few KB per user.
        try:
            packed = base64.b64encode(
                zlib.compress(self.store.encode(days).encode(), 9)
            )
            self.store.put(
                username,
                f'days:{key}',
                {'v': DAYS_VERSION, 'z': packed.decode()},
                source=True,
            )
        except Exception:
            self._log.exception(
                'Settled personal days not stored; computing them again'
            )

    def month(self, username, start, end):
        daily = {facet: [] for facet in FACETS}
        metadata = {facet: [] for facet in FACETS}
        storage = {}
        now = arrow.utcnow().to(start.tzinfo)
        open_from = now.floor('day').shift(days=-SETTLE_DAYS)
        # with no billed day in the period, Cost Explorer has nothing to say about it: fall
        # back to list-price estimates, marked as such, until a bill arrives
        first = start.format('YYYY-MM-DD')
        last = end.shift(microseconds=-1).format('YYYY-MM-DD')
        self.period_billed = not self.billed or self._shared(
            ('billed-period', first, last), lambda: has_bills(self.store, first, last)
        )
        stored, changed = {}, set()
        cursor = start
        while cursor < end:
            upper = min(cursor.shift(days=1), end)
            key, date = cursor.format('YYYY-MM'), cursor.format('YYYY-MM-DD')
            if key not in stored:
                stored[key] = self._stored_days(username, key)
            closed = now >= cursor.floor('month').shift(months=1, days=MONTH_CLOSE_DAYS)
            saved = stored[key].get(date)
            shares = {}
            if (
                saved
                and saved.get('start') == cursor.isoformat()
                and (saved.get('closed') or not closed)
            ):
                lines = {
                    facet: MyCostsAmount.model_validate(value)
                    for facet, value in saved['lines'].items()
                }
                for fs_id, rows in saved['shares'].items():
                    shares[fs_id] = [
                        MyCostsStorageShare.model_validate(r) for r in rows
                    ]
                # A disk day stored before 26.11.2 stays partial: it was priced on its
                # observed share, which is not kept, until the month close recomputes it.
                self.stored_days += 1
                self.settled.add(date)
            else:
                self.faulted = False
                lines = self.day(username, cursor, upper, storage=shares)
                self.computed_days += 1
                if (
                    upper == cursor.shift(days=1)
                    and cursor < open_from
                    and not self.faulted
                    # a day Cost Explorer has not billed is computed again until it is
                    and all(line.status != 'pending' for line in lines.values())
                    # and so is an estimate standing in for a bill that has not arrived
                    and not (self.billed and self.fallback)
                ):
                    self.settled.add(date)
                    stored[key][date] = dict(
                        start=cursor.isoformat(),
                        closed=closed,
                        lines={
                            facet: line.model_dump(mode='json')
                            for facet, line in lines.items()
                        },
                        shares={
                            fs_id: [row.model_dump(mode='json') for row in rows]
                            for fs_id, rows in shares.items()
                        },
                    )
                    changed.add(key)
            for fs_id, rows in shares.items():
                storage.setdefault(fs_id, []).extend(rows)
            for facet, line in lines.items():
                daily[facet].append(
                    MyCostsDaily(
                        date=cursor.format('YYYY-MM-DD'),
                        day=cursor.day,
                        amount=line.cost,
                        status=line.status,
                    )
                )
                metadata[facet].append(line)
            cursor = cursor.shift(days=1)
        for key in changed:
            self._store_days(username, key, stored[key])
        facets = {}
        notes = (
            NOTES
            if self.fallback
            else (CE_JOBS_NOTE, CE_DESKTOP_NOTE, DISKS_NOTE, STORAGE_NOTE, AI_NOTE)
        )
        for facet, note in zip(FACETS, notes):
            points = daily[facet]
            if facet == 'ai' and not self.context.config().get_bool(
                'cluster-manager.bedrock.enabled', False
            ):
                # With Bedrock off there is no AI cost to wait for: not a missing day.
                for point in points:
                    if point.amount is None:
                        point.status = 'not_applicable'
            known = [point.amount for point in points if point.amount is not None]
            missing = sum(
                p.amount is None and p.status != 'not_applicable' for p in points
            )
            partial = missing or any(p.status == 'partial' for p in points)
            status = (
                ('unavailable' if missing or not points else 'not_applicable')
                if not known
                else (
                    'partial'
                    if partial
                    else (
                        'estimated_share'
                        if any(p.status == 'estimated_share' for p in points)
                        else 'ready'
                    )
                )
            )
            dates = [line.source_as_of for line in metadata[facet] if line.source_as_of]
            amount = round(sum(known), 4) if known else None
            facets[facet] = MyCostsAmount(
                cost=amount,
                amount=amount,
                status=status,
                note=note,
                reason=' '.join(
                    sorted({line.reason for line in metadata[facet] if line.reason})
                ),
                daily=points,
                source_as_of=max(
                    dates, key=lambda value: arrow.get(value).float_timestamp
                )
                if dates
                else end.isoformat(),
                coverage=MyCostsCoverage(
                    known_days=len(known),
                    missing_days=missing,
                    missing_prices=sum(
                        line.coverage.missing_prices for line in metadata[facet]
                    ),
                    inferred_intervals=sum(
                        line.coverage.inferred_intervals for line in metadata[facet]
                    ),
                ),
            )
        shares = []
        for rows in storage.values():
            measured = [row for row in rows if row.measured_at is not None]
            if not measured:
                continue
            latest = max(measured, key=lambda row: row.measured_at)
            known_costs = [row.cost for row in rows if row.cost is not None]
            cost = round(sum(known_costs), 4) if known_costs else None
            shares.append(
                latest.model_copy(
                    update=dict(
                        cost=cost,
                        amount=cost,
                        status='unavailable'
                        if cost is None
                        else (
                            'partial'
                            if len(known_costs) != len(daily['shared_storage'])
                            else 'estimated_share'
                        ),
                        source_as_of=arrow.get(latest.measured_at).isoformat(),
                        coverage=MyCostsCoverage(
                            known_days=len(known_costs),
                            missing_days=len(daily['shared_storage'])
                            - len(known_costs),
                        ),
                    )
                )
            )
        known = [line.cost for line in facets.values() if line.cost is not None]
        return MyCostsMonth(
            start_date=start.format('YYYY-MM-DD'),
            end_date=end.shift(microseconds=-1).format('YYYY-MM-DD')
            if end == end.floor('day')
            else end.format('YYYY-MM-DD'),
            total=round(sum(known), 4) if known else None,
            incomplete=any(
                line.status in ('partial', 'unavailable') for line in facets.values()
            ),
            storage=shares,
            fallback_estimate=self.fallback,
            **facets,
        )


def billed_through(costs, facet, start_date, end_date):
    """
    the last day of the unbroken run of billed days a window starts with, or None. A day is
    billed when its month kept the bill and the day is not pending.
    """
    points = {
        point.date: point
        for month in (costs.previous, costs.current)
        if month is not None and not month.fallback_estimate
        for point in getattr(month, facet).daily
    }
    through, day = None, arrow.get(start_date)
    while day.format('YYYY-MM-DD') <= end_date:
        point = points.get(day.format('YYYY-MM-DD'))
        if point is None or point.amount is None or point.status == 'pending':
            break
        through = point.date
        day = day.shift(days=1)
    return through


def _scale(rows, ratio):
    for row in rows:
        if row.cost is not None:
            row.cost = round(row.cost * ratio, 4)


def calibrate_summary(summary, costs, context, reader=None, job_ratio=None):
    """
    scale the trailing window's job and desktop rows, list-price estimates, to Cost
    Explorer's spend. The ratio is the billed spend over the estimates of the same billed
    UTC days, and it applies to those days only: rows after the last billed day keep their
    estimate and stay out of the totals, as pending days do everywhere. A window with no
    billed day falls back to the effective compute rate and is marked an estimate.
    job_ratio, the cluster's, scales the job rows when given, so a job costs what every
    report says; the totals and groups stay the person's bill.
    """
    reader = reader or MyCostsService(context)
    for facet in ('jobs', 'desktops'):
        value = getattr(summary, facet, None)
        if value is None or value.cost is None:
            continue
        rows = (
            (value.by_project or [])
            + (value.by_queue or [])
            + (value.recent_jobs or [])
            if facet == 'jobs'
            else value.sessions or []
        )
        through = billed_through(costs, facet, summary.start_date, summary.end_date)
        if through is None:
            summary.fallback_estimate = True
            _scale([value, *rows], fallback_multiplier(context))
            continue
        # the bill's days are UTC days, so the estimate covers the same UTC days
        lower = arrow.get(summary.start_date)
        upper = arrow.get(through).shift(days=1)
        if facet == 'jobs':
            span = reader._jobs(summary.username, lower, upper)
        else:
            span = reader._desktops(summary.username, lower, upper)
        ratio = calibration(
            window_amount(costs, facet, summary.start_date, through),
            None if span is None or span.is_unavailable else span.cost,
        )
        if ratio is None:
            # nothing to scale by: the figure stays a list-price estimate, and says so
            summary.fallback_estimate = True
            continue
        value.cost = round(span.cost * ratio, 4)
        if facet == 'jobs':
            value.by_project = span.by_project
            value.by_queue = span.by_queue
            _scale((value.by_project or []) + (value.by_queue or []), ratio)
            _scale(
                [
                    job
                    for job in value.recent_jobs or []
                    if job.end_time and arrow.get(job.end_time) < upper
                ],
                ratio if job_ratio is None else job_ratio,
            )
        else:
            billed = {
                session.idea_session_id: session.cost
                for session in span.sessions or []
                if session.cost is not None
            }
            for session in value.sessions or []:
                part = billed.get(session.idea_session_id)
                if session.cost is not None and part is not None:
                    # the billed days scaled, the pending rest at its estimate
                    session.cost = round(part * ratio + (session.cost - part), 4)


LISTING_FACETS = (('jobs', 'job_cost'), ('desktops', 'desktop_cost'))


def calibrate_listing(result, costs_for, context, reader=None):
    """
    the admin listing's job and desktop costs on calibrate_summary's basis, user by user:
    the billed days scaled to the bill, a window with no billed day at the effective
    compute rate and marked an estimate. A row then matches that user's summary for the
    same window. The rows must hold fresh list-price estimates, never stored figures,
    which are calibrated already. costs_for(username) is the user's stored projection.
    """
    listing = result.listing or []
    if not cost_explorer_active(context):
        for row in listing:
            row.fallback_estimate = True
        result.fallback_estimate = bool(listing)
        return
    reader = reader or MyCostsService(context)
    spans, multiplier = {}, []

    def estimates(through):
        # every user's list-price estimate over the billed days, read once per end day
        if through not in spans:
            lower = arrow.get(result.start_date)
            upper = arrow.get(through).shift(days=1)
            found = {}

            def row_for(username):
                return found.setdefault(username, empty_user_costs(username))

            jobs_unavailable = reader._jobs_by_user(row_for, lower, upper)
            desktops_unavailable = reader._desktops_by_user(
                row_for, lower.int_timestamp * 1000, upper.int_timestamp * 1000
            )
            spans[through] = dict(
                jobs=None
                if jobs_unavailable
                else {name: row.job_cost for name, row in found.items()},
                desktops=None
                if desktops_unavailable
                else {name: row.desktop_cost for name, row in found.items()},
            )
        return spans[through]

    for row in listing:
        row.fallback_estimate = False
        try:
            costs = costs_for(row.username)
        except Exception as e:
            context.logger().warning(
                f'failed to read stored costs for {row.username}: {e}'
            )
            costs = None
        for facet, field in LISTING_FACETS:
            value = getattr(row, field)
            if value is None:
                continue
            through = (
                None
                if costs is None
                else billed_through(costs, facet, result.start_date, result.end_date)
            )
            if through is None:
                if not multiplier:
                    multiplier.append(fallback_multiplier(context))
                row.fallback_estimate = True
                setattr(row, field, round(value * multiplier[0], 4))
                continue
            known = estimates(through)[facet]
            estimate = None if known is None else known.get(row.username, 0.0)
            ratio = calibration(
                window_amount(costs, facet, result.start_date, through), estimate
            )
            if ratio is None:
                row.fallback_estimate = True
                continue
            setattr(row, field, round(estimate * ratio, 4))
        row.total_cost = round(
            (row.ai_cost or 0) + (row.desktop_cost or 0) + (row.job_cost or 0), 4
        )
    result.fallback_estimate = any(row.fallback_estimate for row in listing)


# shortcut: a per-process dict cleared whole when full, so replicas each measure once and
# a figure can lag a collector run by PERIOD_SUMMARY_SECONDS; share it if that shows.
PERIOD_SUMMARY_SECONDS = 300
# how often the leader rebuilds the stored fleet ratios; a stored ratio is read for an hour
RATIO_WARM_SECONDS = 600
PERIOD_SUMMARY_ENTRIES = 1000
_period_summaries = Cache(maxsize=PERIOD_SUMMARY_ENTRIES, ttl=PERIOD_SUMMARY_SECONDS)


def period_summary(context, username, period, read_costs, job_ratio=None):
    """
    one user's summary over a resolved reporting period, or the trailing window when
    period is None, measured now and calibrated to the bill the way the stored summary
    is. read_costs() gives the user's stored projection, whose billed days set the ratio.
    Kept a few minutes per user and dates, so a page of reads measures once.
    """
    key = (
        username,
        job_ratio,
        *(
            (period.period, period.start_date, period.end_date)
            if period is not None
            else (None, None, None)
        ),
    )
    cached = _period_summaries.get(key)
    if cached is not None:
        return cached.model_copy(deep=True)
    summary = MyCostsService(context).get_summary(username, period)
    if cost_explorer_active(context):
        calibrate_summary(summary, read_costs(), context, job_ratio=job_ratio)
    else:
        summary.fallback_estimate = True
    _period_summaries.set(key, summary)
    return summary.model_copy(deep=True)


def listing_entry(summary, records, costs, now, complete):
    """
    what the admin listing shows for this user over the summary's window. it goes in the
    head, which every run writes anyway, so it has to stay small.
    """
    desktops = summary.desktops
    if records is None or desktops is None or desktops.is_unavailable:
        return None
    storage_cost, storage_gb = window_storage(
        costs, summary.start_date, summary.end_date
    )
    return dict(
        as_of=now.isoformat(),
        start_date=summary.start_date,
        end_date=summary.end_date,
        has_records=records,
        complete=complete,
        session_count=desktops.session_count,
        hours=desktops.hours,
        cost=desktops.cost,
        unpriced_sessions=desktops.unpriced_sessions,
        live=any(s.state in LIVE_SESSION_STATES for s in desktops.sessions or []),
        storage_cost=storage_cost,
        storage_gb=storage_gb,
    )


class PersonalCostsCollector:
    def __init__(self, context, store, calculator=None):
        self.context, self.store = context, store
        self.calculator = calculator or DailyCostsCalculator(context, store)
        self.activity = DesktopActivity(context, store)
        self.logger = context.logger('personal-costs-collector')
        self._stop = threading.Event()
        self._thread = None
        self._startup = True
        self._requests_thread = None
        self._ratios_thread = None
        self._requests_lock = threading.Lock()
        self._refresh_users = set()

    def start(self):
        self._requests_thread = threading.Thread(
            target=self._minute_checks, name='personal-costs-requests', daemon=True
        )
        self._requests_thread.start()
        self._thread = threading.Thread(
            target=self._run, name='personal-costs-collector', daemon=True
        )
        self._thread.start()
        self._ratios_thread = threading.Thread(
            target=self._warm_ratios, name='fleet-ratios-warm', daemon=True
        )
        self._ratios_thread.start()

    def stop(self):
        self._stop.set()
        if self._requests_thread:
            self._requests_thread.join(timeout=5)
        if self._ratios_thread:
            self._ratios_thread.join(timeout=5)
        if self._thread:
            self._thread.join(timeout=30)
        self.calculator._workers.shutdown(wait=False)

    def check_requests(self):
        if not self.context.is_leader():
            return
        pending = {user for user in self.users() if self.store.get(user, 'refresh')}
        with self._requests_lock:
            self._refresh_users.update(pending)
        self.store.put(SYSTEM, 'heartbeat', {'as_of': arrow.utcnow().isoformat()})

    def _minute_checks(self):
        while not self._stop.is_set():
            try:
                self.check_requests()
            except Exception:
                self.logger.exception('Personal refresh request check failed')
            self._stop.wait(60)

    def warm_ratios(self):
        """the leader keeps the cluster's job and desktop ratios built and stored"""
        if not self.context.is_leader():
            return
        # imported here: reporting builds on the costs modules
        from ideaclustermanager.app.reporting.insights_service import InsightsService

        InsightsService(self.context).warm_ratios()

    def _warm_ratios(self):
        while not self._stop.is_set():
            try:
                self.warm_ratios()
            except Exception:
                self.logger.exception('Fleet ratio warm-up failed')
            self._stop.wait(RATIO_WARM_SECONDS)

    def _run(self):
        while not self._stop.is_set():
            try:
                self.check()
            except Exception:
                self.logger.exception(
                    'Personal cost collection failed; retaining published values'
                )
            self._stop.wait(60)

    def users(self):
        cursor = None
        while True:
            result = self.context.accounts.list_users(
                ListUsersRequest(paginator={'cursor': cursor, 'page_size': 100})
            )
            yield from (user.username for user in result.listing or [])
            cursor = result.paginator.cursor if result.paginator else None
            if not cursor:
                break

    def check(self):
        if not self.context.is_leader():
            return
        lock = self.context.distributed_lock()
        lock.acquire(key='personal-costs-collector')
        try:
            if self.context.is_leader():
                self._check_leader()
        finally:
            lock.release(key='personal-costs-collector')

    @staticmethod
    def retain_known(candidate, previous, settled=frozenset()):
        """
        keep amounts the last result had for days this run could not read. true when a
        source failed, which makes the result stale. a day in settled is not a failure:
        it was computed for good as unknown, so its earlier amount stays without
        holding the result stale, or its as-of back, for the rest of the month.
        """
        if previous is None or candidate.start_date != previous.start_date:
            return False
        retained = False
        for facet in FACETS:
            line, old = getattr(candidate, facet), getattr(previous, facet)
            old_days = {
                point.date: point for point in old.daily if point.amount is not None
            }
            restored = failed = False
            for index, point in enumerate(line.daily):
                # a day not billed yet is pending, not a failed read: an earlier
                # estimate for it is never brought back
                if (
                    point.amount is None
                    and point.status != 'pending'
                    and point.date in old_days
                ):
                    saved_day = old_days[point.date].model_copy(deep=True)
                    saved_day.status = 'partial'
                    line.daily[index] = saved_day
                    restored = True
                    failed |= point.date not in settled
            if restored:
                line.cost = line.amount = round(
                    sum(
                        point.amount for point in line.daily if point.amount is not None
                    ),
                    4,
                )
                line.status = 'partial'
                if failed:
                    line.reason = (
                        'Source unavailable during refresh; retaining previously known daily amounts. '
                        + line.reason
                    )
                    dates = [
                        value
                        for value in (line.source_as_of, old.source_as_of)
                        if value
                    ]
                    line.source_as_of = (
                        min(dates, key=lambda value: arrow.get(value).float_timestamp)
                        if dates
                        else None
                    )
                else:
                    line.reason = (
                        'Days that can no longer be measured keep their earlier amounts. '
                        + line.reason
                    )
                if line.coverage:
                    line.coverage.known_days = sum(
                        point.amount is not None for point in line.daily
                    )
                    line.coverage.missing_days = sum(
                        point.amount is None for point in line.daily
                    )
                retained |= failed
            if (
                line.cost is None
                and old.cost is not None
                and not (
                    line.daily
                    and all(point.status == 'pending' for point in line.daily)
                )
            ):
                saved = old.model_copy(deep=True)
                recorded = {point.date for point in saved.daily}
                saved.daily.extend(
                    point for point in line.daily if point.date not in recorded
                )
                saved.status = 'partial'
                saved.reason = (
                    'Source unavailable during refresh; retaining the previous known amounts. '
                    + old.reason
                )
                if saved.coverage:
                    saved.coverage.missing_days = sum(
                        point.amount is None for point in saved.daily
                    )
                setattr(candidate, facet, saved)
                retained = True
        values = [getattr(candidate, facet).cost for facet in FACETS]
        candidate.total = (
            round(sum(v for v in values if v is not None), 4)
            if any(v is not None for v in values)
            else None
        )
        candidate.incomplete = any(
            getattr(candidate, facet).status in ('partial', 'unavailable')
            for facet in FACETS
        )
        return retained

    def _seed(self, state):
        state['seeding_since'] = arrow.utcnow().isoformat()
        self.store.put(SYSTEM, 'state', state)
        started = time.monotonic()
        try:
            if self.store.seed_head_subjects(on_progress=self._beat):
                self.logger.info('Personal cost head index seeded')
        finally:
            state.pop('seeding_since')
            state['seed_seconds'] = max(1, int(time.monotonic() - started))
            self.store.put(SYSTEM, 'state', state)

    def _beat(self):
        # a long seed is work, not a stalled collector, and users are shown the difference
        self.store.put(SYSTEM, 'heartbeat', {'as_of': arrow.utcnow().isoformat()})

    def _check_leader(self):
        now = arrow.utcnow()
        state = self.store.get(SYSTEM, 'state') or {}
        users = list(self.users())
        requests = {user: self.store.get(user, 'refresh') for user in users}
        due = self._startup or now >= arrow.get(state.get('next_run', now.isoformat()))
        selected = users if due else [user for user in users if requests[user]]
        state['heartbeat'] = now.isoformat()
        self.store.put(SYSTEM, 'state', state)
        if not selected:
            return
        self._startup = False
        started = time.monotonic()
        state['run_started'] = now.isoformat()
        # a leader that died mid-seed left its mark; no seed runs until this run starts one
        state.pop('seeding_since', None)
        state.pop('seed_seconds', None)
        # a refresh-only pass must not postpone the full pass
        if due:
            state['next_run'] = now.shift(minutes=15).isoformat()
        self.store.put(SYSTEM, 'state', state)
        timezone = self.context.config().get_string('cluster.timezone', 'UTC') or 'UTC'
        local = now.to(timezone)
        self.calculator.begin()
        try:
            # An account gone before it ever had a head still has desktop history, and
            # the admin listing still shows it. Such an owner cannot appear later without
            # a session document the listing's own search sees, so once a day is enough.
            today = local.format('YYYY-MM-DD')
            if state.get('history_owners_on') != today:
                for owner in MyCostsService(self.context).history_owners():
                    self.store.register_head_subject(owner)
                state['history_owners_on'] = today
            if not self.store.get(SYSTEM, HEAD_SUBJECTS_SEEDED):
                self._seed(state)
        except Exception:
            # readers keep scanning until this succeeds on a later run
            self.logger.exception('Personal cost head index not seeded')
        try:
            self.calculator.capture_storage(users, local)
        except Exception:
            self.logger.exception(
                'Storage scan unavailable; collecting the remaining facets'
            )
        if due:
            try:
                self.activity.capture(local)
            except Exception:
                self.logger.exception(
                    'Desktop idle time unavailable; collecting the remaining facets'
                )
        try:
            finished = self._collect(selected, state, timezone)
        finally:
            self.calculator.flush_sweeps()
        if not finished:
            return
        state['last_duration'] = max(1, int(time.monotonic() - started))
        state.pop('run_started', None)
        state.pop('seed_seconds', None)
        # At most half the time busy: a run longer than the period waits as long again.
        if due:
            state['next_run'] = max(
                arrow.utcnow().shift(seconds=state['last_duration']),
                now.shift(minutes=15),
            ).isoformat()
        self.logger.info(
            f'Personal costs collected for {len(selected)} users in '
            f'{state["last_duration"]}s: {self.calculator.computed_days} days computed, '
            f'{self.calculator.stored_days} settled days reused'
        )
        self.store.put(SYSTEM, 'state', state)

    def _collect(self, selected, state, timezone):
        for index, username in enumerate(selected):
            if self._stop.is_set() or not self.context.is_leader():
                return False
            local = arrow.utcnow().to(timezone)
            start = local.floor('month')
            request = self.store.get(username, 'refresh')
            try:
                self.calculator.settled = set()
                try:
                    self.calculator.capture_inventory(username, local)
                except Exception:
                    self.logger.exception(
                        'Inventory unavailable; collecting the remaining facets'
                    )
                current = self.calculator.month(username, start, local)
                previous = self.calculator.month(
                    username, start.shift(months=-1), start
                )
                old_head = self.store.get(username, 'head')
                old = (
                    GetMyCostsResult(
                        **self.store.projection(username, old_head, 'costs')
                    )
                    if old_head
                    else None
                )
                settled = self.calculator.settled
                # on the 1st, last month is the head's current month, not its previous
                old_months = {
                    month.start_date: month
                    for month in ((old.previous, old.current) if old else ())
                    if month
                }
                retained_current = self.retain_known(
                    current, old_months.get(current.start_date), settled
                )
                retained_previous = self.retain_known(
                    previous, old_months.get(previous.start_date), settled
                )
                result = GetMyCostsResult(
                    currency=locale.get_currency_code(),
                    state='stale' if retained_current or retained_previous else 'ready',
                    timezone=timezone,
                    # When this was calculated. How old each source is stays on its
                    # own line: one old source must not date the whole page.
                    refreshed_at=local.isoformat(),
                    current=current,
                    previous=previous,
                )
                # Compatibility keeps its trailing window, independently of calendar months.
                reader = MyCostsService(self.context)
                measured = arrow.utcnow()
                try:
                    summary = reader.get_summary(username)
                except Exception:
                    summary = GetMyCostsSummaryResult(
                        username=username,
                        window='last_30_days',
                        ai=MyCostsAi(is_unavailable=True),
                        jobs=MyCostsJobs(is_unavailable=True),
                        desktops=MyCostsDesktops(is_unavailable=True),
                    )
                if self.calculator.billed:
                    calibrate_summary(summary, result, self.context)
                else:
                    summary.fallback_estimate = True
                tickers = {}
                configured = self.context.config().get_string(
                    'cluster-manager.web_portal.cost_ticker.period', 'mtd'
                )
                if configured in ('wtd', 'qtd', 'ytd'):
                    lower, upper = period_bounds(configured, local, timezone)
                    pieces = []
                    while lower < upper:
                        right = min(lower.floor('month').shift(months=1), upper)
                        pieces.append(self.calculator.month(username, lower, right))
                        lower = right
                    known = [p.total for p in pieces if p.total is not None]
                    tickers[configured] = dict(
                        total=round(sum(known), 4) if known else None,
                        incomplete=any(p.incomplete for p in pieces),
                    )
                if not self.context.is_leader():
                    return False
                self.context.distributed_lock().assert_held(
                    key='personal-costs-collector'
                )
                self.store.publish(
                    username,
                    result,
                    summary,
                    tickers,
                    listing_entry(
                        summary,
                        reader.desktop_records,
                        result,
                        measured,
                        reader.desktops_complete,
                    ),
                )
                self.store.acknowledge(username, request)
            except Exception:
                self.logger.exception(
                    'Personal costs unavailable for a user; retaining generation'
                )
            with self._requests_lock:
                queued = sorted(self._refresh_users)
                self._refresh_users.clear()
            for user in queued:
                if self.store.get(user, 'refresh'):
                    # Prioritize requests found by the independent minute checker.
                    # Already acknowledged records cannot cause duplicate calculations.
                    if user in selected[index + 1 :]:
                        del selected[selected.index(user, index + 1)]
                    selected.insert(index + 1, user)
            state['heartbeat'] = arrow.utcnow().isoformat()
            self.store.put(SYSTEM, 'state', state)
        return True
