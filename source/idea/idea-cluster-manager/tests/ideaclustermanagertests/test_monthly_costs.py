"""Personal costs: real calculations with local billing, inventory and price-list fakes."""

import json
from types import SimpleNamespace
from unittest.mock import Mock


import arrow
import pytest

from ideadatamodel import (
    locale,
)
from ideaclustermanager.app.costs.monthly_costs_service import (
    MonthlyCostsService,
    period_bounds,
)
from ideaclustermanager.app.metrics.storage_metrics_service import StorageMetricsService
from ideasdk.aws.ec2_price_list import parse_ec2_offer_csv

START = arrow.get('2026-09-01')
END = arrow.get('2026-09-16')


class Config:
    def __init__(self):
        self.entries = {
            'data': {
                'provider': 'efs',
                'efs': {'file_system_id': 'fs-test'},
            }
        }

    def get_config(self, key, default=None):
        return self.entries if key == 'shared-storage' else default

    def get_string(self, key, default=None):
        return {'cluster.aws.region': 'us-east-1'}.get(key, default)

    def get_float(self, key, default=None):
        return default


class Billing:
    def __init__(self):
        self.calls = []
        self.groups = []

    def get_cost_and_usage(self, **request):
        self.calls.append(request.copy())
        return {
            'ResultsByTime': [
                {
                    'Groups': [
                        {
                            'Keys': [key],
                            'Metrics': {
                                'UnblendedCost': {'Amount': amount, 'Unit': 'USD'}
                            },
                        }
                        for key, amount in self.groups
                    ]
                }
            ]
        }


class EC2:
    def __init__(self):
        self.calls = []
        self.instances = [
            {'InstanceId': 'i-test-running', 'State': {'Name': 'running'}},
            {'InstanceId': 'i-test-stopped', 'State': {'Name': 'stopped'}},
        ]
        self.volumes = [
            {
                'VolumeId': 'vol-test-running',
                'VolumeType': 'gp3',
                'Size': 100,
                'CreateTime': START.datetime,
                'Attachments': [{'InstanceId': 'i-test-running'}],
            },
            {
                'VolumeId': 'vol-test-stopped',
                'VolumeType': 'gp2',
                'Size': 200,
                'CreateTime': START.shift(days=5).datetime,
                'Attachments': [{'InstanceId': 'i-test-stopped'}],
            },
        ]

    def get_paginator(self, operation):
        def paginate(**request):
            self.calls.append((operation, request))
            if operation == 'describe_instances':
                # Multiple pages ensure no desktop disappears at a page boundary.
                return [
                    {'Reservations': [{'Instances': [instance]}]}
                    for instance in self.instances
                ]
            return [{'Volumes': [volume]} for volume in self.volumes]

        return SimpleNamespace(paginate=paginate)


class Pricing:
    def __init__(self):
        self.calls = []

    def get_products(self, **request):
        self.calls.append(request)
        volume_type = next(
            f['Value'] for f in request['Filters'] if f['Field'] == 'volumeApiName'
        )
        price = {'gp3': '0.08', 'gp2': '0.10'}[volume_type]
        return {
            'PriceList': [
                json.dumps(
                    {
                        'terms': {
                            'OnDemand': {
                                'sku': {
                                    'priceDimensions': {
                                        'rate': {
                                            'unit': 'GB-Mo',
                                            'pricePerUnit': {'USD': price},
                                        }
                                    }
                                }
                            }
                        }
                    }
                )
            ]
        }


@pytest.fixture
def service(monkeypatch):
    monkeypatch.setattr(locale, 'get_currency_code', lambda: 'USD')
    config, billing, ec2, pricing = Config(), Billing(), EC2(), Pricing()
    aws = SimpleNamespace(
        cost_explorer=lambda: billing,
        ec2=lambda: ec2,
        pricing=lambda: pricing,
        aws_partition=lambda: 'aws',
    )
    snapshot = {
        'fs-test': {
            'measured_at': arrow.utcnow().timestamp(),
            'users': {'user-a': 100, 'user-b': 300, 'user-empty': 0},
        }
    }
    context = SimpleNamespace(
        config=lambda: config,
        aws=lambda: aws,
        cluster_name=lambda: 'test',
        logger=lambda _: Mock(),
        service_registry=lambda: Mock(),
        module_id=lambda: 'cluster-manager',
        storage_metrics=SimpleNamespace(usage_by_filesystem=lambda: snapshot),
    )
    result = MonthlyCostsService(context)
    result.fakes = SimpleNamespace(
        config=config,
        billing=billing,
        ec2=ec2,
        pricing=pricing,
        snapshot=snapshot,
    )
    yield result
    result._workers.shutdown(wait=True)


def test_disk_proration_and_stopped_desktop_are_counted(service):
    rows, missing = service._disks('user-a', START, END)
    assert not missing and len(rows) == 2  # volumes from both queries are deduplicated
    assert rows[0].state == 'running' and rows[0].cost == 4.0  # 100 × .08 × 15/30
    assert rows[1].state == 'stopped' and rows[1].cost == pytest.approx(
        6.6667
    )  # 200 × .10 × 10/30
    assert {row.volume_type for row in rows} == {'gp2', 'gp3'}
    filters = service.fakes.ec2.calls[0][1]['Filters']
    assert {'Name': 'tag:idea:JobOwner', 'Values': ['user-a']} in filters
    assert {'Name': 'tag:idea:ClusterName', 'Values': ['test']} in filters
    assert not any(f['Name'] == 'instance-state-name' for f in filters)
    service._disks('user-a', START, END)
    assert len(service.fakes.pricing.calls) == 2
    assert len(service.fakes.ec2.calls) == 3


def test_disk_month_length_creation_and_previous_month(service):
    volume = service.fakes.ec2.volumes[0]
    volume['CreateTime'] = arrow.get('2026-08-01').datetime
    rows, _ = service._disks('user-a', START.shift(months=-1), START)
    assert len(rows) == 1 and rows[0].cost == 8.0


@pytest.mark.parametrize(
    'period,now,expected',
    [
        ('wtd', '2026-09-23T12:00:00Z', '2026-09-21T00:00:00-04:00'),
        ('qtd', '2026-10-01T04:30:00Z', '2026-10-01T00:00:00-04:00'),
        ('ytd', '2026-01-01T05:30:00Z', '2026-01-01T00:00:00-05:00'),
    ],
)
def test_period_boundaries_use_cluster_timezone(period, now, expected):
    start, _ = period_bounds(period, arrow.get(now), 'America/New_York')
    assert start.isoformat() == expected


def test_missing_disk_price_is_unavailable(service, monkeypatch):
    monkeypatch.setattr(service, '_volume_price', lambda _: None)
    rows, unavailable = service._disks('user-a', START, END)
    assert unavailable and all(row.cost is None for row in rows)


def test_currency_conversion_is_explicit(service, monkeypatch):
    monkeypatch.setattr(locale, 'get_currency_code', lambda: 'EUR')
    with pytest.raises(ValueError):
        service._convert(1)
    monkeypatch.setattr(service.fakes.config, 'get_float', lambda *args: 0.9)
    rows, unavailable = service._disks('user-a', START, END)
    assert not unavailable and rows[0].cost == 3.6


def test_cache_expires_after_an_hour_and_failures_are_cached(service, monkeypatch):
    clock = [100.0]
    monkeypatch.setattr(
        'ideaclustermanager.app.costs.monthly_costs_service.time.monotonic',
        lambda: clock[0],
    )
    calls = []

    def read():
        calls.append(1)
        raise RuntimeError('unavailable')

    assert service._remember('test', read) is None
    clock[0] += 3599
    assert service._remember('test', read) is None
    assert len(calls) == 1
    clock[0] += 1
    service._remember('test', read)
    assert len(calls) == 2


def test_job_spend_is_line_items_with_job_storage_never_total(service, monkeypatch):
    # job root and scratch volumes are the job's own; desktop disks are a separate facet
    # (inventory is desktop hosts only), so nothing is counted twice.
    monkeypatch.setattr(service, '_jobs_index', lambda: 'test-index')
    monkeypatch.setattr(
        service,
        '_search',
        lambda *args: {
            'hits': {
                'hits': [
                    {
                        '_source': {
                            'job_id': 'job-test',
                            'estimated_bom_cost': {
                                'total': {'amount': 999},
                                'line_items': [
                                    {
                                        'service': 'aws.ec2',
                                        'total_price': {'amount': 10, 'unit': 'USD'},
                                    },
                                    {
                                        'service': 'aws.ebs',
                                        'total_price': {'amount': 20, 'unit': 'USD'},
                                    },
                                    {
                                        'service': 'aws.fsx',
                                        'total_price': {'amount': 30, 'unit': 'USD'},
                                    },
                                ],
                            },
                        }
                    }
                ]
            }
        },
    )
    jobs = service._compute_jobs('user-a', START, END)
    assert jobs.cost == 60 and jobs.job_count == 1 and jobs.recent_jobs[0].cost == 60


def test_public_price_list_also_reads_volume_prices():
    lines = ['metadata'] * 5 + [
        'Region Code,TermType,Product Family,Unit,Volume API Name,PricePerUnit',
        'us-east-1,OnDemand,Storage,GB-Mo,gp3,0.08',
        'us-east-1,OnDemand,Storage,IOPS-Mo,gp3,0.005',
        'us-west-2,OnDemand,Storage,GB-Mo,gp3,0.09',
    ]
    prices = {}
    parse_ec2_offer_csv(lines, 'us-east-1', prices)
    assert prices == {'gp3': 0.08}


def test_collector_snapshot_sums_volumes_per_filesystem(service):
    collector = StorageMetricsService(service.context)
    collector.targets = lambda: [
        SimpleNamespace(name='data', endpoint='svm-test.fs-test.fsx.example')
    ]
    collector._collected_reports['data'] = (
        123,
        [
            {
                'type': 'user',
                'users': [{'name': 'user-a'}],
                'volume': {'name': volume},
                'space': {'used': {'total': used}},
            }
            for volume, used in [('volume-a', 100), ('volume-b', 200)]
        ],
    )
    assert collector.usage_by_filesystem()['fs-test']['users'] == {'user-a': 300}


def test_stored_collector_snapshot_preserves_user_keys(service, monkeypatch):
    from pyhocon import ConfigFactory

    stored = ConfigFactory.from_dict(
        {
            'snapshot': json.dumps(
                {
                    'fs-test': {
                        'measured_at': 123,
                        'users': {'user.a': 100, 'user-b': 300},
                    }
                }
            )
        }
    )
    monkeypatch.setattr(
        service.fakes.config, 'get_string', lambda *args: stored.get_string('snapshot')
    )
    collector = StorageMetricsService(service.context)
    collector.targets = lambda: []
    assert collector.usage_by_filesystem()['fs-test']['users'] == {
        'user.a': 100,
        'user-b': 300,
    }


def accounts_for_home_scan(base, deleted_after_listing):
    """
    the accounts the cost scan lists, each with a home under base holding its own bytes:
    two enabled, one disabled, and one deleted between the listing and its scan
    """
    import os

    from ideadatamodel import Group, User

    uid = 65534 if os.geteuid() == 0 else os.getuid()
    gid = 65534 if os.geteuid() == 0 else os.getgid()
    # as in the storage tests: unprivileged, the worker keeps this process's own groups
    gids = [gid] if os.geteuid() == 0 else sorted(set(os.getgroups()) | {gid})
    groups = {str(g): Group(name=str(g), gid=g) for g in gids}
    sizes = {'enabled-a': 10, 'enabled-b': 20, 'disabled-c': 30, 'deleted-d': 40}
    for name, size in sizes.items():
        home = os.path.join(base, name)
        os.mkdir(home)
        with open(os.path.join(home, 'data.bin'), 'wb') as f:
            f.write(b'x' * size)
        if os.geteuid() == 0:
            for path in (home, os.path.join(home, 'data.bin')):
                os.chown(path, uid, gid)
    users = {
        name: User(
            username=name,
            uid=uid,
            gid=gid,
            additional_groups=list(groups),
            enabled=name != 'disabled-c',
        )
        for name in sizes
    }

    def get_user(name):
        # listed, then deleted before its home is measured
        return None if name in deleted_after_listing else users.get(name)

    listing = [SimpleNamespace(username=name) for name in sizes]
    return SimpleNamespace(
        get_user=get_user,
        get_group=groups.get,
        list_users=lambda request: SimpleNamespace(listing=listing, paginator=None),
    ), sizes


def test_the_cost_home_scan_measures_disabled_accounts_and_skips_vanished_ones(
    service, monkeypatch, tmp_path
):
    import os
    import tempfile

    from ideaclustermanager.app.filesystem import storage_usage

    base = tempfile.mkdtemp(dir='/tmp')
    os.chmod(base, 0o755)
    accounts, sizes = accounts_for_home_scan(base, deleted_after_listing={'deleted-d'})
    service.context.accounts = accounts

    class Homes:
        def __init__(self, context, username):
            self.username = username

        def get_user_home(self):
            return os.path.join(base, self.username)

    monkeypatch.setattr(storage_usage, 'FileSystemHelper', Homes)
    scan_context = SimpleNamespace(
        accounts=accounts, logger=lambda _: Mock(), config=lambda: Mock()
    )
    service.context.storage_usage = storage_usage.StorageUsageService(scan_context)
    try:
        homes = service._home_usage()
    finally:
        service.context.storage_usage._workers.shutdown()

    # the real measure_for_costs, the real identity: the disabled account is measured,
    # the deleted one left out, and the run still answers for everyone else
    assert homes is not None
    assert homes['users'] == {
        'enabled-a': sizes['enabled-a'],
        'enabled-b': sizes['enabled-b'],
        'disabled-c': sizes['disabled-c'],
    }
    assert homes['skipped'] == ['deleted-d']


def test_a_disabled_account_still_gets_no_file_identity_by_default(tmp_path):
    from ideasdk.filesystem.user_identity import UserIdentity
    from ideadatamodel import exceptions as soca_exceptions

    accounts, _ = accounts_for_home_scan(str(tmp_path), deleted_after_listing=set())
    with pytest.raises(soca_exceptions.SocaException) as refused:
        UserIdentity(accounts, 'disabled-c')
    assert refused.value.error_code == 'UNAUTHORIZED_ACCESS'
    # the measuring scan alone admits it
    assert UserIdentity(accounts, 'disabled-c', allow_disabled=True).uid > 0
