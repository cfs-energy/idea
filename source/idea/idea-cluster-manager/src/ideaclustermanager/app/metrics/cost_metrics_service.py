"""
The account's spend from Cost Explorer, published as metrics.

Cost Explorer prices everything the scheduler does not: desktops, the control plane, storage,
shared infrastructure. Each family partitions the bill by one grouping, so totals within a
family add up to the bill and totals across families never should:

  cost             module x project x owner. Cost Explorer groups by two keys at most, so the
                   module goes into the filter, one request per module, plus one for spend that
                   carries no module tag at all.
  cost.by_service  module x service.
  cost.storage     the storage services by usage type, tag-blind so history from before the
                   cost allocation tags survives.
  cost.by_account  module x linked account, when the account can see other accounts' spend.

The run also keeps the amortized storage and compute bill per day in the personal costs table
(costs/cost_explorer_bill.py), the source of every portal cost total, and publishes
storage.cost: each day's storage bill allocated to users by quota share, by category, from
the same records and allocation the portal reads, so a sum over any window matches it.

Both bases are published: unblended is what the invoice shows, amortized spreads savings
plans and reservations, which arrive as untagged negatives. Every point is one day's absolute
total stamped at that day, so a day Cost Explorer has since revised is replaced on the next
run, and a run repeated is a run with no effect.
"""

from ideaclustermanager.app.costs.cost_explorer_bill import (
    COMPUTE_BILL,
    STORAGE_BILL,
    UNKNOWN,
    ontap_filesystems,
    storage_allocation,
    tag_value,
)
from ideaclustermanager.app.costs.personal_costs_store import SYSTEM
from ideaclustermanager.app.metrics.collector_outbox import CollectorOutbox
from ideasdk.context import SocaContext
from ideasdk.metrics import BaseMetrics
from ideasdk.service import SocaService
from ideasdk.utils import Utils

from collections import defaultdict
from typing import Dict, Iterable, List, Optional, Tuple
import arrow
import json
import threading

AWS_PARTITION_COMMERCIAL = 'aws'
CE_AMORTIZED = 'AmortizedCost'
CE_UNBLENDED = 'UnblendedCost'
FAMILY = 'cost'
FAMILY_BY_SERVICE = 'cost.by_service'
FAMILY_STORAGE = 'cost.storage'
FAMILY_BY_ACCOUNT = 'cost.by_account'
STORAGE_SERVICES = ['Amazon FSx', 'Amazon Elastic File System']
METRIC_STORAGE_COST = 'storage.cost'
# the storage bill is kept from the 1st of the month this many months back, once
STORAGE_HISTORY_MONTHS = 12
# records that say a history was stored whole
STORAGE_HISTORY_READ = 'storage-history-read'
COMPUTE_HISTORY_READ = 'compute-history-read'


def strip_tag_key(key: str) -> str:
    """Cost Explorer returns a tag group as 'idea:Project$name'; bare 'idea:Project$' is untagged."""
    if '$' in key:
        return key.split('$', 1)[1]
    return key


def amount(metrics: Dict, key: str) -> float:
    value = Utils.get_value_as_dict(key, metrics, {})
    return Utils.get_value_as_float('Amount', value, 0.0)


class CostRow:
    __slots__ = ('family', 'day', 'dimensions', 'amortized', 'unblended')

    def __init__(
        self,
        family: str,
        day: str,
        dimensions: Dict[str, str],
        amortized: float,
        unblended: float,
    ):
        self.family = family
        self.day = day
        self.dimensions = dimensions
        self.amortized = amortized
        self.unblended = unblended


class CostMetrics(BaseMetrics):
    def __init__(self, context: SocaContext):
        super().__init__(context, split_dimensions=False)

    def publish(
        self,
        family: str,
        day_epoch: int,
        dimensions: Dict[str, str],
        amortized: float,
        unblended: float,
    ):
        self.push_dimensions()
        try:
            for name in sorted(dimensions):
                self.with_dimension(name, dimensions[name])
            self.count(
                MetricName=f'{family}.amortized', Value=amortized, Timestamp=day_epoch
            )
            self.count(
                MetricName=f'{family}.unblended', Value=unblended, Timestamp=day_epoch
            )
        finally:
            self.pop_dimensions()

    def publish_value(
        self, name: str, day_epoch: int, dimensions: Dict[str, str], value: float
    ):
        self.push_dimensions()
        try:
            for key in sorted(dimensions):
                self.with_dimension(key, dimensions[key])
            self.count(MetricName=name, Value=value, Timestamp=day_epoch)
        finally:
            self.pop_dimensions()


def aggregate(rows: Iterable[CostRow]) -> List[CostRow]:
    """one row per (family, day, dimensions), summed: what a point carries."""
    totals: Dict[Tuple[str, str, Tuple[Tuple[str, str], ...]], CostRow] = {}
    for row in rows:
        key = (row.family, row.day, tuple(sorted(row.dimensions.items())))
        found = totals.get(key)
        if found is None:
            totals[key] = CostRow(
                row.family, row.day, dict(row.dimensions), row.amortized, row.unblended
            )
        else:
            found.amortized += row.amortized
            found.unblended += row.unblended
    return [totals[key] for key in sorted(totals)]


class CostExplorerReader:
    """the Cost Explorer requests, paginated; every one is billed."""

    def __init__(self, client, module_tag: str, project_tag: str, owner_tag: str):
        self.client = client
        self.module_tag = module_tag
        self.project_tag = project_tag
        self.owner_tag = owner_tag

    @staticmethod
    def _period(start: arrow.Arrow, end: arrow.Arrow) -> Dict[str, str]:
        return {'Start': start.format('YYYY-MM-DD'), 'End': end.format('YYYY-MM-DD')}

    def modules(self, start: arrow.Arrow, end: arrow.Arrow) -> List[str]:
        """distinct values of the module tag in the window. A value dropped here never gets
        its own request and its spend leaves the family, so every page is read."""
        values: List[str] = []
        token: Optional[str] = None
        while True:
            request = {
                'TimePeriod': self._period(start, end),
                'TagKey': self.module_tag,
            }
            if token:
                request['NextPageToken'] = token
            response = self.client.get_tags(**request)
            for value in Utils.get_value_as_list('Tags', response, []):
                if Utils.is_not_empty(value):
                    values.append(value)
            token = Utils.get_value_as_string('NextPageToken', response)
            if Utils.is_empty(token):
                return sorted(values)

    def query(
        self,
        family: str,
        start: arrow.Arrow,
        end: arrow.Arrow,
        group_by: List[Dict[str, str]],
        keys: List[str],
        filter_expression: Optional[Dict] = None,
        constant: Optional[Dict[str, str]] = None,
    ) -> List[CostRow]:
        rows: List[CostRow] = []
        token: Optional[str] = None
        while True:
            request = {
                'TimePeriod': self._period(start, end),
                'Granularity': 'DAILY',
                'Metrics': [CE_AMORTIZED, CE_UNBLENDED],
                'GroupBy': group_by,
            }
            if filter_expression is not None:
                request['Filter'] = filter_expression
            if token:
                request['NextPageToken'] = token
            response = self.client.get_cost_and_usage(**request)
            for result in Utils.get_value_as_list('ResultsByTime', response, []):
                day = Utils.get_value_as_string(
                    'Start', Utils.get_value_as_dict('TimePeriod', result, {})
                )
                if Utils.is_empty(day):
                    continue
                for group in Utils.get_value_as_list('Groups', result, []):
                    metrics = Utils.get_value_as_dict('Metrics', group, {})
                    amortized = amount(metrics, CE_AMORTIZED)
                    unblended = amount(metrics, CE_UNBLENDED)
                    dimensions = dict(constant or {})
                    group_keys = Utils.get_value_as_list('Keys', group, [])
                    for index, name in enumerate(keys):
                        raw = group_keys[index] if index < len(group_keys) else ''
                        dimensions[name] = tag_value(
                            strip_tag_key(Utils.get_as_string(raw, ''))
                        )
                    rows.append(CostRow(family, day, dimensions, amortized, unblended))
            token = Utils.get_value_as_string('NextPageToken', response)
            if Utils.is_empty(token):
                return rows

    def fetch_cost(self, start: arrow.Arrow, end: arrow.Arrow) -> List[CostRow]:
        """the cost family: module x project x owner"""
        tag = lambda key: {'Type': 'TAG', 'Key': key}  # noqa: E731
        project_owner = [tag(self.project_tag), tag(self.owner_tag)]
        rows: List[CostRow] = []
        for module in self.modules(start, end):
            rows.extend(
                self.query(
                    FAMILY,
                    start,
                    end,
                    project_owner,
                    ['project', 'owner'],
                    {'Tags': {'Key': self.module_tag, 'Values': [module]}},
                    {'module': tag_value(module)},
                )
            )
        # Spend with no module tag at all. Without it the family stops being a partition of
        # the bill and every total quietly under-reports.
        rows.extend(
            self.query(
                FAMILY,
                start,
                end,
                project_owner,
                ['project', 'owner'],
                {'Tags': {'Key': self.module_tag, 'MatchOptions': ['ABSENT']}},
                {'module': UNKNOWN},
            )
        )
        return rows

    def fetch_storage(self, start: arrow.Arrow, end: arrow.Arrow) -> List[CostRow]:
        """the storage family: the storage services by usage type"""
        dimension = lambda key: {'Type': 'DIMENSION', 'Key': key}  # noqa: E731
        return self.query(
            FAMILY_STORAGE,
            start,
            end,
            [dimension('SERVICE'), dimension('USAGE_TYPE')],
            ['service', 'usage_type'],
            {'Dimensions': {'Key': 'SERVICE', 'Values': STORAGE_SERVICES}},
        )

    def fetch_all(
        self, start: arrow.Arrow, end: arrow.Arrow, by_account: bool
    ) -> List[CostRow]:
        tag = lambda key: {'Type': 'TAG', 'Key': key}  # noqa: E731
        dimension = lambda key: {'Type': 'DIMENSION', 'Key': key}  # noqa: E731
        rows = self.fetch_cost(start, end)
        rows.extend(
            self.query(
                FAMILY_BY_SERVICE,
                start,
                end,
                [tag(self.module_tag), dimension('SERVICE')],
                ['module', 'service'],
            )
        )
        rows.extend(self.fetch_storage(start, end))
        if by_account:
            rows.extend(
                self.query(
                    FAMILY_BY_ACCOUNT,
                    start,
                    end,
                    [tag(self.module_tag), dimension('LINKED_ACCOUNT')],
                    ['module', 'account_id'],
                )
            )
        return rows


class CostMetricsService(SocaService):
    def __init__(self, context: SocaContext):
        super().__init__(context)
        self.context = context
        self.logger = context.logger('cost-metrics')
        self._provider_warning_logged = False
        self._exit = threading.Event()
        self._thread = threading.Thread(
            target=self._loop, name='cost-metrics', daemon=True
        )

    def service_id(self) -> str:
        return 'cost-metrics'

    def _config_key(self, suffix: str) -> str:
        return f'{self.context.module_id()}.metrics.cost.{suffix}'

    def is_enabled(self) -> bool:
        if not self.context.config().get_bool(self._config_key('enabled'), False):
            return False
        provider = self.context.config().get_string('metrics.provider')
        if provider != 'dogstatsd':
            if not self._provider_warning_logged:
                self.logger.warning(
                    f'cost metrics disabled for provider {provider!r}: '
                    'absolute daily totals require timestamped replacement, '
                    'including negative corrections'
                )
                self._provider_warning_logged = True
            return False
        # Cost Explorer has no endpoint outside the commercial partition.
        return self.context.aws().aws_partition() == AWS_PARTITION_COMMERCIAL

    def get_interval_seconds(self) -> int:
        # Cost Explorer refreshes its data a few times a day and every run is billed per request,
        # so a run a day reads the same numbers for a quarter of the calls.
        hours = self.context.config().get_int(self._config_key('interval_hours'), 24)
        return max(1, hours) * 3600

    def get_lookback_days(self) -> int:
        return max(
            1, self.context.config().get_int(self._config_key('lookback_days'), 7)
        )

    def reader(self) -> CostExplorerReader:
        config = self.context.config()
        return CostExplorerReader(
            self.context.aws().cost_explorer(),
            config.get_string(self._config_key('module_tag'), 'idea:ModuleId'),
            config.get_string(self._config_key('project_tag'), 'idea:Project'),
            config.get_string(self._config_key('owner_tag'), 'idea:JobOwner'),
        )

    def start(self):
        self._thread.start()

    def stop(self):
        self._exit.set()
        if self._thread.is_alive():
            self._thread.join()

    def _loop(self):
        while not self._exit.is_set():
            try:
                self.run_once()
            except Exception as e:
                self.logger.exception(f'cost metrics failed: {e}')
            finally:
                self._exit.wait(self.get_interval_seconds())

    def window(
        self, now: Optional[arrow.Arrow] = None
    ) -> Tuple[arrow.Arrow, arrow.Arrow]:
        """the trailing full days: End is exclusive, so today, still being billed, is left out."""
        today = (now or arrow.utcnow()).floor('day')
        return today.shift(days=-self.get_lookback_days()), today

    def run_once(self):
        if not self.is_enabled():
            self.logger.debug('cost metrics are disabled. skip.')
            return
        lock_key = f'{self.context.module_id()}-cost-metrics'
        try:
            self.context.distributed_lock().acquire(key=lock_key)
        except Exception as e:
            self.logger.info(f'cost metrics are running elsewhere: {e}')
            return
        try:
            # The standalone collector has no settings table: one task, no checkpoint.
            db = getattr(self.context.config(), 'db', None)
            checkpoint_key = self._config_key('last_collected')
            outbox = CollectorOutbox(
                self.context, self._config_key('outbox'), historical=True
            )
            try:
                outbox.replay()
            except Exception as e:
                # an undeliverable batch stays saved and must not stop the read
                self.logger.warning(f'saved cost metrics not delivered: {e}')
            # A replica's settings cache can lag behind the previous lock holder.
            # A consistent read avoids repeating collection while saved metrics remain retryable.
            entry = (
                db.cluster_settings_table.get_item(
                    Key={'key': checkpoint_key}, ConsistentRead=True
                ).get('Item', {})
                if db is not None
                else {}
            )
            last_collected = entry.get('value')
            if last_collected is not None and (
                arrow.utcnow().timestamp() - float(last_collected)
                < self.get_interval_seconds() / 2
            ):
                return
            start, end = self.window()
            by_account = self.context.config().get_bool(
                self._config_key('by_account'), False
            )
            rows = aggregate(self.reader().fetch_all(start, end, by_account))
            metrics = CostMetrics(outbox)
            for row in rows:
                day_epoch = int(arrow.get(row.day).timestamp())
                metrics.publish(
                    row.family, day_epoch, row.dimensions, row.amortized, row.unblended
                )
            store = getattr(self.context, 'personal_costs_store', None)
            if store is not None:
                # the portal's bill. A failure here must not hold back the metrics read.
                try:
                    self.keep_bills(store, rows, start, metrics)
                except Exception as e:
                    self.logger.exception(f'cost explorer bill not stored: {e}')
            outbox.save()
            if db is not None:
                db.set_config_entry(checkpoint_key, arrow.utcnow().timestamp())
            outbox.replay()
            self.logger.info(
                f'cost metrics collected: {len(rows)} rows for {start.format("YYYY-MM-DD")}..{end.format("YYYY-MM-DD")}'
            )
        finally:
            self.context.distributed_lock().release(key=lock_key)

    def keep_bills(self, store, rows: List[CostRow], start: arrow.Arrow, metrics):
        """
        one storage-bill and one compute-bill record per billed day, replacing a revised day,
        and the day's storage.cost points. The first run reads the history the portal shows:
        the storage bill from the 1st of the month a year back, the compute bill from the
        1st of last month, the oldest month a personal projection holds.
        """

        def storage_days(rows):
            days = defaultdict(dict)
            for row in rows:
                usage_type = row.dimensions.get('usage_type', UNKNOWN)
                days[row.day][usage_type] = (
                    days[row.day].get(usage_type, 0.0) + row.amortized
                )
            return days

        def compute_days(rows):
            days = defaultdict(list)
            for row in rows:
                days[row.day].append(
                    [
                        row.dimensions.get(key, UNKNOWN)
                        for key in ('module', 'project', 'owner')
                    ]
                    + [row.amortized]
                )
            return days

        # a day read by the window replaces the same day read by the history
        bills, spend = {}, {}
        # each history is marked read only once all its days are stored
        read_storage = store.get(SYSTEM, STORAGE_HISTORY_READ) is None
        read_compute = store.get(SYSTEM, COMPUTE_HISTORY_READ) is None
        if read_storage:
            first = start.floor('month').shift(months=-STORAGE_HISTORY_MONTHS)
            bills.update(storage_days(self.reader().fetch_storage(first, start)))
        if read_compute:
            first = start.floor('month').shift(months=-1)
            spend.update(compute_days(self.reader().fetch_cost(first, start)))
        bills.update(storage_days(r for r in rows if r.family == FAMILY_STORAGE))
        spend.update(compute_days(r for r in rows if r.family == FAMILY))
        for day, bill in bills.items():
            store.put_source(SYSTEM, f'{STORAGE_BILL}{day}', bill)
        for day, values in spend.items():
            store.put_source(SYSTEM, f'{COMPUTE_BILL}{day}', {'rows': values})
        if read_storage:
            store.put(SYSTEM, STORAGE_HISTORY_READ, True)
        if read_compute:
            store.put(SYSTEM, COMPUTE_HISTORY_READ, True)
        ontap = ontap_filesystems(self.context)
        for day, bill in sorted(bills.items()):
            shares = [
                store.resolve_source(SYSTEM, json.loads(row['payload']))
                for row in store.records(SYSTEM, f'share:{day}:')
            ]
            allocated = storage_allocation(bill, [s for s in shares if s], ontap)
            day_epoch = int(arrow.get(day).timestamp())
            for user, categories in sorted((allocated or {}).items()):
                for category, value in sorted(categories.items()):
                    metrics.publish_value(
                        METRIC_STORAGE_COST,
                        day_epoch,
                        {'user': user, 'category': category},
                        value,
                    )
