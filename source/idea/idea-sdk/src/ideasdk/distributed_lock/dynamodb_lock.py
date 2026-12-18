"""
Lease locks on a DynamoDB table, item for item what python-dynamodb-lock 0.9.1 wrote, so a
node on either side of an upgrade honours the other's lock.

Item: lock_key, sort_key ('-'), owner_name, lease_duration (seconds), record_version_number,
expiry_time (epoch seconds, the table TTL). Acquire is a conditional put. The holder renews by
changing record_version_number every heartbeat. A waiter takes the lock over only after it has
seen the same record_version_number for lease_duration on its own monotonic clock, so no two
hosts' wall clocks are compared. Release is a delete conditional on the version the holder last
wrote. A process holds each key at most once: a second acquire of a held key waits like any
other client.
"""

import datetime
import logging
import socket
import threading
import time
import uuid
from decimal import Decimal
from typing import Dict, Optional

from botocore.exceptions import ClientError

logger = logging.getLogger(__name__)

SORT_KEY = '-'


class DynamoDBLockError(Exception):
    CLIENT_SHUTDOWN = 'CLIENT_SHUTDOWN'
    ACQUIRE_TIMEOUT = 'ACQUIRE_TIMEOUT'
    LOCK_NOT_OWNED = 'LOCK_NOT_OWNED'
    LOCK_STOLEN = 'LOCK_STOLEN'
    UNKNOWN = 'UNKNOWN'

    def __init__(self, code: str = UNKNOWN, message: str = 'Unknown error'):
        super().__init__(f'{code}: {message}')
        self.code = code
        self.message = message


class DynamoDBLock:
    PENDING = 'PENDING'
    LOCKED = 'LOCKED'
    RELEASED = 'RELEASED'
    INVALID = 'INVALID'

    def __init__(
        self,
        partition_key: str,
        owner_name: str,
        lease_duration: float,
        expiry_time: int,
    ):
        self.partition_key = partition_key
        self.sort_key = SORT_KEY
        self.owner_name = owner_name
        self.lease_duration = lease_duration
        self.record_version_number = str(uuid.uuid4())
        self.expiry_time = expiry_time
        self.last_updated_time = time.monotonic()
        self.thread_lock = threading.RLock()
        self.status = self.PENDING


def _conditional_failure(error: ClientError) -> bool:
    return error.response['Error']['Code'] == 'ConditionalCheckFailedException'


class DynamoDBLockClient:
    def __init__(
        self,
        dynamodb_resource,
        table_name: str,
        owner_name: Optional[str] = None,
        heartbeat_period=datetime.timedelta(seconds=5),
        safe_period=datetime.timedelta(seconds=20),
        lease_duration=datetime.timedelta(seconds=30),
        expiry_period=datetime.timedelta(hours=1),
    ):
        self._table = dynamodb_resource.Table(table_name)
        self._owner_name = owner_name or f'{socket.getfqdn()}{uuid.uuid4().hex}'
        self._heartbeat_period = heartbeat_period
        self._safe_period = safe_period
        self._lease_duration = lease_duration
        self._expiry_period = expiry_period
        self._locks: Dict[str, DynamoDBLock] = {}
        self._shutdown = threading.Event()
        self._start_heartbeat_sender_thread()

    def _start_heartbeat_sender_thread(self):
        threading.Thread(
            name='dynamodb-lock-heartbeat', target=self._heartbeat_loop, daemon=True
        ).start()

    def _heartbeat_loop(self):
        while not self._shutdown.wait(self._heartbeat_period.total_seconds()):
            for lock in list(self._locks.values()):
                self._send_heartbeat(lock)

    def _expiry(self) -> int:
        return int(time.time() + self._expiry_period.total_seconds())

    def _item(self, lock: DynamoDBLock) -> dict:
        return {
            'lock_key': lock.partition_key,
            'sort_key': lock.sort_key,
            'owner_name': lock.owner_name,
            'lease_duration': Decimal(str(lock.lease_duration)),
            'record_version_number': lock.record_version_number,
            'expiry_time': lock.expiry_time,
        }

    def _key(self, lock: DynamoDBLock) -> dict:
        return {'lock_key': lock.partition_key, 'sort_key': lock.sort_key}

    def acquire_lock(self, partition_key: str) -> DynamoDBLock:
        """
        Waits up to lease_duration + heartbeat_period, checking every heartbeat_period, then
        raises ACQUIRE_TIMEOUT.
        """
        lock = DynamoDBLock(
            partition_key,
            self._owner_name,
            self._lease_duration.total_seconds(),
            self._expiry(),
        )
        period = self._heartbeat_period.total_seconds()
        start = time.monotonic()
        deadline = start + self._lease_duration.total_seconds() + period
        seen_version, seen_at, tries = None, 0.0, 0
        while True:
            if self._shutdown.is_set():
                raise DynamoDBLockError(
                    DynamoDBLockError.CLIENT_SHUTDOWN, 'client closed'
                )
            lock.expiry_time = self._expiry()
            try:
                existing = self._table.get_item(
                    Key=self._key(lock), ConsistentRead=True
                ).get('Item')
                if existing is None:
                    self._table.put_item(
                        Item=self._item(lock),
                        ConditionExpression='attribute_not_exists(lock_key)',
                    )
                    return self._held(lock)
                version = existing['record_version_number']
                if version != seen_version:
                    # the holder is alive: its lease starts again from now
                    seen_version, seen_at = version, time.monotonic()
                elif time.monotonic() - seen_at > float(existing['lease_duration']):
                    self._table.put_item(
                        Item=self._item(lock),
                        ConditionExpression='record_version_number = :old_rvn',
                        ExpressionAttributeValues={':old_rvn': seen_version},
                    )
                    return self._held(lock)
            except ClientError as error:
                if not _conditional_failure(error):
                    raise DynamoDBLockError(DynamoDBLockError.UNKNOWN, str(error))
                # another client won the write: look again
            tries += 1
            next_try = start + tries * period
            if next_try > deadline:
                raise DynamoDBLockError(
                    DynamoDBLockError.ACQUIRE_TIMEOUT, f'timed out: {partition_key}'
                )
            time.sleep(max(0.0, next_try - time.monotonic()))

    def _held(self, lock: DynamoDBLock) -> DynamoDBLock:
        lock.last_updated_time = time.monotonic()
        lock.status = DynamoDBLock.LOCKED
        self._locks[lock.partition_key] = lock
        return lock

    def _send_heartbeat(self, lock: DynamoDBLock):
        """renews the lease; a version someone else changed marks the lock lost"""
        with lock.thread_lock:
            if (
                lock.status != DynamoDBLock.LOCKED
                or self._locks.get(lock.partition_key) is not lock
            ):
                return
            version = str(uuid.uuid4())
            expiry = self._expiry()
            try:
                self._table.update_item(
                    Key=self._key(lock),
                    UpdateExpression='SET record_version_number = :new_rvn, expiry_time = :new_et',
                    ConditionExpression='record_version_number = :old_rvn',
                    ExpressionAttributeValues={
                        ':old_rvn': lock.record_version_number,
                        ':new_rvn': version,
                        ':new_et': expiry,
                    },
                )
            except ClientError as error:
                if _conditional_failure(error):
                    logger.warning(
                        f'lock taken over by another client: {lock.partition_key}'
                    )
                    lock.status = DynamoDBLock.INVALID
                    self._locks.pop(lock.partition_key, None)
                else:
                    # a missed heartbeat: the lease ages until the next one gets through
                    logger.warning(
                        f'lock heartbeat failed: {lock.partition_key}: {error}'
                    )
                return
            except Exception as error:
                logger.warning(f'lock heartbeat failed: {lock.partition_key}: {error}')
                return
            lock.record_version_number = version
            lock.expiry_time = expiry
            lock.last_updated_time = time.monotonic()

    def release_lock(self, lock: DynamoDBLock, best_effort: bool = True):
        with lock.thread_lock:
            if lock.status != DynamoDBLock.LOCKED:
                return
            if self._locks.get(lock.partition_key) is not lock:
                if best_effort:
                    return
                raise DynamoDBLockError(
                    DynamoDBLockError.LOCK_NOT_OWNED, 'lock is not held here'
                )
            # stop the heartbeat first: if the delete fails the lease runs out on its own
            lock.status = DynamoDBLock.RELEASED
            del self._locks[lock.partition_key]
            try:
                self._table.delete_item(
                    Key=self._key(lock),
                    ConditionExpression='record_version_number = :rvn',
                    ExpressionAttributeValues={':rvn': lock.record_version_number},
                )
            except ClientError as error:
                if best_effort:
                    logger.warning(
                        f'lock release failed: {lock.partition_key}: {error}'
                    )
                elif _conditional_failure(error):
                    raise DynamoDBLockError(
                        DynamoDBLockError.LOCK_STOLEN, 'lock was taken over'
                    )
                else:
                    raise DynamoDBLockError(DynamoDBLockError.UNKNOWN, str(error))

    def close(self, release_locks: bool = False):
        self._shutdown.set()
        if release_locks:
            for lock in list(self._locks.values()):
                self.release_lock(lock, best_effort=True)
