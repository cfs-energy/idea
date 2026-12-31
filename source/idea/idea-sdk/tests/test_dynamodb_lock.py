import datetime
import time
from unittest.mock import patch

import boto3
import pytest
from moto import mock_aws

from ideasdk.distributed_lock.dynamodb_lock import (
    DynamoDBLock,
    DynamoDBLockClient,
    DynamoDBLockError,
)

TABLE = 'cluster.module.distributed-lock'


@pytest.fixture
def dynamodb(monkeypatch):
    monkeypatch.setenv('AWS_DEFAULT_REGION', 'us-east-1')
    monkeypatch.setenv('AWS_ACCESS_KEY_ID', 'testing')
    monkeypatch.setenv('AWS_SECRET_ACCESS_KEY', 'testing')
    with mock_aws():
        resource = boto3.resource('dynamodb')
        resource.create_table(
            TableName=TABLE,
            AttributeDefinitions=[
                {'AttributeName': 'lock_key', 'AttributeType': 'S'},
                {'AttributeName': 'sort_key', 'AttributeType': 'S'},
            ],
            KeySchema=[
                {'AttributeName': 'lock_key', 'KeyType': 'HASH'},
                {'AttributeName': 'sort_key', 'KeyType': 'RANGE'},
            ],
            BillingMode='PAY_PER_REQUEST',
        )
        yield resource


def client(resource, name, lease=0.6):
    # heartbeats are sent by hand so each test decides when the holder is alive
    with patch.object(DynamoDBLockClient, '_start_heartbeat_sender_thread'):
        return DynamoDBLockClient(
            resource,
            TABLE,
            owner_name=name,
            heartbeat_period=datetime.timedelta(seconds=0.1),
            safe_period=datetime.timedelta(seconds=0.4),
            lease_duration=datetime.timedelta(seconds=lease),
        )


def item(resource, key='k'):
    return (
        resource.Table(TABLE)
        .get_item(Key={'lock_key': key, 'sort_key': '-'})
        .get('Item')
    )


def test_acquire_writes_the_item_python_dynamodb_lock_wrote(dynamodb):
    lock = client(dynamodb, 'a').acquire_lock('k')
    assert lock.status == DynamoDBLock.LOCKED
    stored = item(dynamodb)
    assert set(stored) == {
        'lock_key',
        'sort_key',
        'owner_name',
        'lease_duration',
        'record_version_number',
        'expiry_time',
    }
    assert stored['owner_name'] == 'a'
    assert stored['record_version_number'] == lock.record_version_number
    assert float(stored['lease_duration']) == 0.6
    assert stored['expiry_time'] > time.time() + 3000


def test_a_live_holder_keeps_the_lock_against_a_waiter(dynamodb):
    holder, waiter = client(dynamodb, 'a'), client(dynamodb, 'b')
    lock = holder.acquire_lock('k')
    # the waiter gives up after lease + one heartbeat period; the holder renews meanwhile
    sleep = time.sleep

    def renew_while_waiting(seconds):
        sleep(seconds)
        holder._send_heartbeat(lock)

    with patch(
        'ideasdk.distributed_lock.dynamodb_lock.time.sleep', renew_while_waiting
    ):
        with pytest.raises(DynamoDBLockError) as refused:
            waiter.acquire_lock('k')
    assert refused.value.code == DynamoDBLockError.ACQUIRE_TIMEOUT
    assert item(dynamodb)['owner_name'] == 'a'


def test_heartbeat_changes_the_version_and_keeps_the_lease_fresh(dynamodb):
    holder = client(dynamodb, 'a')
    lock = holder.acquire_lock('k')
    before, renewed = lock.record_version_number, lock.last_updated_time
    holder._send_heartbeat(lock)
    assert lock.record_version_number != before
    assert lock.last_updated_time >= renewed
    assert item(dynamodb)['record_version_number'] == lock.record_version_number


def test_an_expired_holder_is_taken_over_and_learns_it_on_its_next_heartbeat(dynamodb):
    holder, waiter = client(dynamodb, 'a'), client(dynamodb, 'b')
    stale = holder.acquire_lock('k')
    taken = waiter.acquire_lock('k')
    assert item(dynamodb)['owner_name'] == 'b'
    assert taken.status == DynamoDBLock.LOCKED
    holder._send_heartbeat(stale)
    assert stale.status == DynamoDBLock.INVALID
    assert 'k' not in holder._locks
    assert item(dynamodb)['record_version_number'] == taken.record_version_number


def test_a_non_owner_cannot_release(dynamodb):
    holder, other = client(dynamodb, 'a'), client(dynamodb, 'b')
    lock = holder.acquire_lock('k')
    with pytest.raises(DynamoDBLockError) as refused:
        other.release_lock(lock, best_effort=False)
    assert refused.value.code == DynamoDBLockError.LOCK_NOT_OWNED
    other.release_lock(lock)
    assert item(dynamodb)['owner_name'] == 'a'


def test_release_of_a_lock_taken_over_leaves_the_new_holder_alone(dynamodb):
    holder, waiter = client(dynamodb, 'a'), client(dynamodb, 'b')
    stale = holder.acquire_lock('k')
    waiter.acquire_lock('k')
    with pytest.raises(DynamoDBLockError) as refused:
        holder.release_lock(stale, best_effort=False)
    assert refused.value.code == DynamoDBLockError.LOCK_STOLEN
    assert item(dynamodb)['owner_name'] == 'b'


def test_release_deletes_the_item_and_frees_the_key(dynamodb):
    holder = client(dynamodb, 'a')
    holder.release_lock(holder.acquire_lock('k'))
    assert item(dynamodb) is None
    assert client(dynamodb, 'b').acquire_lock('k').status == DynamoDBLock.LOCKED


def test_close_releases_held_locks_and_refuses_new_ones(dynamodb):
    holder = client(dynamodb, 'a')
    holder.acquire_lock('k')
    holder.close(release_locks=True)
    assert item(dynamodb) is None
    with pytest.raises(DynamoDBLockError) as refused:
        holder.acquire_lock('k')
    assert refused.value.code == DynamoDBLockError.CLIENT_SHUTDOWN
