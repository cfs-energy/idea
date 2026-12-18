"""Calendar-month source reads reused by the scheduled personal collector.

Personal API routes use the durable store; this class only computes for the collector.
"""

from concurrent.futures import ThreadPoolExecutor
import json
import threading
import time

import arrow

from ideadatamodel import (
    constants,
    exceptions,
    locale,
    MyCostsDisk,
    MyCostsJobs,
    MyCostsJobGroup,
    SocaAmount,
    ListUsersRequest,
)
from ideadatamodel.reporting.job_cost import job_spend
from ideasdk.aws.ec2_price_list import get_ec2_price_list
from ideaclustermanager.app.costs.my_costs_service import MyCostsService, SESSION_FIELDS
from ideaclustermanager.app.filesystem.storage_usage import StorageUsageService
from ideaclustermanager.app.metrics.storage_metrics_service import normalize_user

CACHE_SECONDS = 3600
JOBS_NOTE = 'Compute estimates for jobs completed this month; disks and scratch storage are excluded.'
DESKTOP_NOTE = 'Recorded session time × the instance on-demand rate. Stop and restart history may be incomplete.'
AI_NOTE = (
    "Your share of each project's tokens × its AI spend in the same calendar month."
)


def period_bounds(period, now, timezone):
    """Return a calendar-period start and as-of instant in the cluster timezone."""
    local_now = arrow.get(now).to(timezone)
    if period == 'wtd':
        start = local_now.floor('week')  # Arrow weeks begin on Monday.
    elif period == 'qtd':
        first_month = ((local_now.month - 1) // 3) * 3 + 1
        start = local_now.replace(
            month=first_month, day=1, hour=0, minute=0, second=0, microsecond=0
        )
    elif period == 'ytd':
        start = local_now.floor('year')
    else:
        start = local_now.floor('month')
    return start, local_now


def month_fraction(start, end):
    """
    the months between two instants, for a GB-month rate. Each calendar month is
    prorated by its own length, so week, quarter and year totals stay consistent across
    unequal month lengths.
    """
    fraction = 0.0
    cursor = start
    while cursor < end:
        month_start = cursor.floor('month')
        month_end = month_start.shift(months=1)
        segment_end = min(end, month_end)
        fraction += (segment_end - cursor).total_seconds() / (
            month_end - month_start
        ).total_seconds()
        cursor = segment_end
    return fraction


class MonthlyCostsService(MyCostsService):
    def __init__(self, context):
        super().__init__(context)
        self._workers = ThreadPoolExecutor(
            max_workers=2, thread_name_prefix='personal-costs'
        )
        # Shared reads (including failures) are cached across all users of this process.
        self._reads = {}
        self._read_lock = threading.Lock()

    def _remember(self, key, read):
        # Serialize shared misses so concurrent users do not pay for duplicate CE calls.
        with self._read_lock:
            cached = self._reads.get(key)
            if cached and time.monotonic() - cached[0] < CACHE_SECONDS:
                return cached[1]
            try:
                value = read()
            except Exception:
                self.logger.exception('Personal cost source unavailable')
                value = None
            self._reads[key] = (time.monotonic(), value)
            return value

    def _convert(self, amount, unit='USD'):
        currency = locale.get_currency_code()
        if currency == unit:
            return float(amount)
        if unit == 'USD':
            rate = self.context.config().get_float(
                'cluster.costs.usd_exchange_rate', None
            )
            if rate is not None and rate > 0:
                return float(amount) * rate
        raise ValueError('No conversion to the cluster currency is configured')

    def _billing(self, start, end, filters, groups):
        # CE End is exclusive. Include today's provisional billing, but never tomorrow's usage.
        end_date = (
            end.ceil('day').shift(microseconds=1).format('YYYY-MM-DD')
            if end != end.floor('day')
            else end.format('YYYY-MM-DD')
        )
        request = dict(
            TimePeriod={'Start': start.format('YYYY-MM-DD'), 'End': end_date},
            Granularity='MONTHLY',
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

        def read():
            if self.context.aws().aws_partition() != 'aws':
                return None
            values = {}
            while True:
                response = (
                    self.context.aws().cost_explorer().get_cost_and_usage(**request)
                )
                for period in response.get('ResultsByTime', []):
                    for group in period.get('Groups', []):
                        keys = tuple(key.split('$', 1)[-1] for key in group['Keys'])
                        metric = group['Metrics']['UnblendedCost']
                        values[keys] = values.get(keys, 0) + self._convert(
                            metric['Amount'], metric['Unit']
                        )
                token = response.get('NextPageToken')
                if not token:
                    return values
                request['NextPageToken'] = token

        return self._remember(('billing', json.dumps(request, sort_keys=True)), read)

    def _ai_project(self, username, project, start_date, end_date, dated=False):
        # spend here is always read for these dates, so dated changes nothing
        # Reuse token apportionment, but bind spend to these exact dates, not 30 days.
        reader = MyCostsService(self.context)

        def spend(project_name):
            values = self._billing(
                arrow.get(start_date),
                arrow.get(end_date).shift(days=1),
                [
                    {
                        'Tags': {
                            'Key': constants.IDEA_TAG_PROJECT,
                            'Values': [project_name],
                        }
                    }
                ],
                [{'Type': 'DIMENSION', 'Key': 'SERVICE'}],
            )
            if values is None:
                return None
            return SocaAmount(
                amount=sum(
                    value
                    for (service,), value in values.items()
                    if 'bedrock' in service.lower()
                )
            )

        reader._project_spend = spend
        return reader._ai_project(username, project, start_date, end_date)

    def _desktop_hits(self, username, start_ms, end_ms, **kwargs):
        if not username:
            raise exceptions.unauthorized_access()
        index = self.context.config().get_string(
            'virtual-desktop-controller.opensearch.dcv_session.alias'
        )
        if not index:
            return None
        # A long-running or stopped session need not have been updated this month.
        body = {
            'size': 500,
            '_source': SESSION_FIELDS,
            'sort': [{'idea_session_id.raw': 'asc'}],
            'query': {
                'bool': {
                    'filter': [
                        {'term': {'owner.raw': username}},
                        {'range': {'created_on': {'lte': end_ms}}},
                    ]
                }
            },
        }
        hits = []
        while True:
            response = self._search(index, body)
            if response is None:
                return None
            page = response.get('hits', {}).get('hits', [])
            hits.extend(page)
            if len(page) < body['size']:
                return hits
            body['search_after'] = page[-1]['sort']

    def _compute_jobs(self, username, start, end):
        try:
            index = self._jobs_index()
            if not index:
                return MyCostsJobs(is_unavailable=True)
            body = {
                'size': 500,
                'sort': [{'end_time': 'desc'}, {'job_id': 'desc'}],
                'query': {
                    'bool': {
                        'filter': [
                            {'term': {'owner.raw': username}},
                            {
                                'range': {
                                    'end_time': {
                                        'gte': start.isoformat(),
                                        'lt': end.isoformat(),
                                    }
                                }
                            },
                        ]
                    }
                },
                '_source': [
                    'job_id',
                    'name',
                    'queue',
                    'project',
                    'end_time',
                    'estimated_bom_cost',
                ],
            }
            currency = locale.get_currency_code()
            rows = []
            groups = {'project': {}, 'queue': {}}
            cost, count, missing = 0.0, 0, 0
            while True:
                response = self._search(index, body)
                if response is None:
                    return MyCostsJobs(is_unavailable=True)
                hits = response.get('hits', {}).get('hits', [])
                for hit in hits:
                    source = hit['_source']
                    spend = job_spend(
                        source.get('estimated_bom_cost'), currency, self._convert
                    )
                    unavailable, amount = spend is None, float(spend or 0)
                    row = self._job(source)
                    row.cost, row.cost_unavailable = round(amount, 4), unavailable
                    if len(rows) < 20:
                        rows.append(row)
                    count += 1
                    missing += int(unavailable)
                    cost += amount
                    for key in groups:
                        name = source.get(key) or 'Unassigned'
                        group = groups[key].setdefault(
                            name, MyCostsJobGroup(name=name, job_count=0, cost=0)
                        )
                        group.job_count += 1
                        group.cost += amount
                if len(hits) < body['size']:
                    break
                body['search_after'] = hits[-1]['sort']
            return MyCostsJobs(
                job_count=count,
                cost=round(cost, 4),
                unpriced_jobs=missing,
                estimated=True,
                recent_jobs=rows,
                by_project=list(groups['project'].values()),
                by_queue=list(groups['queue'].values()),
            )
        except Exception:
            self.logger.exception('Job costs unavailable')
            return MyCostsJobs(is_unavailable=True)

    def _inventory(self, username):
        ec2 = self.context.aws().ec2()
        filters = [
            {
                'Name': f'tag:{constants.IDEA_TAG_CLUSTER_NAME}',
                'Values': [self.context.cluster_name()],
            },
            {'Name': f'tag:{constants.IDEA_TAG_JOB_OWNER}', 'Values': [username]},
            {
                'Name': f'tag:{constants.IDEA_TAG_NODE_TYPE}',
                'Values': [constants.NODE_TYPE_DCV_HOST],
            },
        ]
        instances = {}
        for page in ec2.get_paginator('describe_instances').paginate(Filters=filters):
            for reservation in page.get('Reservations', []):
                for instance in reservation.get('Instances', []):
                    instances[instance['InstanceId']] = instance
        volumes = {}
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
        # Retained, detached desktop volumes carry the same provisioning tags.
        for page in ec2.get_paginator('describe_volumes').paginate(Filters=filters):
            for volume in page.get('Volumes', []):
                volumes[volume['VolumeId']] = volume
        return instances, list(volumes.values())

    def _volume_price(self, volume_type):
        def read():
            region = self.context.config().get_string('cluster.aws.region')
            if self.context.aws().aws_partition() == 'aws':
                try:
                    token = None
                    while True:
                        request = dict(
                            ServiceCode='AmazonEC2',
                            Filters=[
                                {
                                    'Type': 'TERM_MATCH',
                                    'Field': 'regionCode',
                                    'Value': region,
                                },
                                {
                                    'Type': 'TERM_MATCH',
                                    'Field': 'volumeApiName',
                                    'Value': volume_type,
                                },
                                {
                                    'Type': 'TERM_MATCH',
                                    'Field': 'productFamily',
                                    'Value': 'Storage',
                                },
                            ],
                        )
                        if token:
                            request['NextToken'] = token
                        response = self.context.aws().pricing().get_products(**request)
                        for raw in response.get('PriceList', []):
                            product = json.loads(raw) if isinstance(raw, str) else raw
                            for term in (
                                product.get('terms', {}).get('OnDemand', {}).values()
                            ):
                                for dimension in term.get(
                                    'priceDimensions', {}
                                ).values():
                                    if dimension.get('unit') == 'GB-Mo':
                                        return self._convert(
                                            dimension['pricePerUnit']['USD']
                                        )
                        token = response.get('NextToken')
                        if not token:
                            break
                except Exception:
                    self.logger.warning(
                        'Disk price lookup unavailable; trying the public price list'
                    )
            price = get_ec2_price_list(region, self.logger).get_volume_price(
                volume_type
            )
            return self._convert(price) if price is not None else None

        return self._remember(('volume-price', volume_type), read)

    def _disks(self, username, start, end):
        inventory = self._remember(
            ('inventory', username), lambda: self._inventory(username)
        )
        if inventory is None:
            return [], True
        instances, volumes = inventory
        rows = []
        for volume in volumes:
            created = arrow.get(volume['CreateTime'])
            disk_start = max(start, created)
            seconds = max(0, (end - disk_start).total_seconds())
            if seconds == 0:
                continue
            instance = next(
                (
                    instances[a['InstanceId']]
                    for a in volume.get('Attachments', [])
                    if a.get('InstanceId') in instances
                ),
                {},
            )
            tags = {
                tag['Key']: tag['Value']
                for tag in instance.get('Tags', volume.get('Tags', []))
            }
            rate = self._volume_price(volume['VolumeType'])
            cost = None
            if rate is not None:
                cost = volume['Size'] * rate * month_fraction(disk_start, end)
            rows.append(
                MyCostsDisk(
                    volume_id=volume['VolumeId'],
                    desktop=tags.get('Name', 'Retained desktop disk'),
                    state='running'
                    if instance.get('State', {}).get('Name') == 'running'
                    else 'stopped',
                    size_gb=volume['Size'],
                    volume_type=volume['VolumeType'],
                    gb_month_rate=rate,
                    cost=None if cost is None else round(cost, 4),
                    status='unavailable' if cost is None else 'ready',
                )
            )
        return rows, any(row.cost is None for row in rows)

    def _home_usage(self):
        if getattr(self.context, 'storage_usage', None) is None:
            self.context.storage_usage = StorageUsageService(self.context)
        users = {}
        skipped = []
        cursor = None
        measured_at = time.time()
        logger = self.context.logger('monthly-costs')
        while True:
            result = self.context.accounts.list_users(
                ListUsersRequest(paginator={'cursor': cursor, 'page_size': 100})
            )
            for user in result.listing or []:
                # Do not divide by a sample of users who happened to open the browser.
                # One account that cannot be measured (deleted since it was listed, its
                # home unreadable) is left out and the rest still measured: it has no
                # figure, everyone else keeps theirs.
                try:
                    usage = self.context.storage_usage.measure_for_costs(user.username)
                except Exception as error:
                    logger.warning(
                        f'Home not measured for costs, skipped: {user.username} '
                        f'({type(error).__name__})'
                    )
                    skipped.append(user.username)
                    continue
                if usage.get('partial'):
                    # a home too large to finish cannot be a share of the total
                    return None
                if usage.get('state') != 'ready':
                    logger.warning(
                        f'Home not measured for costs, skipped: {user.username} '
                        f'({usage.get("state")})'
                    )
                    skipped.append(user.username)
                    continue
                users[normalize_user(user.username, None)] = usage['total']['bytes']
            cursor = result.paginator.cursor if result.paginator else None
            if not cursor:
                return dict(users=users, measured_at=measured_at, skipped=skipped)
