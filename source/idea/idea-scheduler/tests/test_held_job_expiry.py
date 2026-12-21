"""
jobs held after their last provisioning attempt are deleted once
scheduler.job_provisioning.held_job_expiry_days have passed; no other hold is touched.
"""

import logging
from typing import Dict, List, Optional

import pytest

from ideadatamodel import errorcodes, SocaJob, SocaJobParams, SocaJobState
from ideasdk.utils import Utils
from ideascheduler.app.provisioning import JobCache
from ideascheduler.app.provisioning.job_monitor.job_cache import (
    JOB_PROVISIONING_ERRORS,
)
from ideascheduler.app.provisioning.node_monitor.node_house_keeper import (
    NodeHouseKeepingSession,
)

DAY_MS = 86_400_000
KEY = 'scheduler.job_provisioning.held_job_expiry_days'


def held_job(job_id: str) -> SocaJob:
    return SocaJob(
        job_id=job_id,
        owner='mockuser',
        queue='normal',
        queue_type='normal',
        state=SocaJobState.HELD,
        params=SocaJobParams(nodes=1, cpus=1),
    )


class Scheduler:
    def __init__(self):
        self.live_jobs: Dict[str, SocaJob] = {}
        self.deleted: List[str] = []

    def get_job(self, job_id: str) -> Optional[SocaJob]:
        return self.live_jobs.get(job_id)

    def delete_job(self, job_id: str):
        self.deleted.append(job_id)

    def set_job_attributes(self, job_id: str, attributes: Dict) -> bool:
        return True


@pytest.fixture()
def scheduler(context):
    context.scheduler = Scheduler()
    cache = JobCache(context=context)
    context.job_cache = cache
    # the cache file is shared by every test: start from no recorded errors
    cache.get_connection()[JOB_PROVISIONING_ERRORS].delete()
    return context.scheduler


def held(context, scheduler, error_code: str, days_ago: float) -> str:
    job_id = Utils.short_uuid()
    scheduler.live_jobs[job_id] = held_job(job_id)
    context.job_cache.set_job_provisioning_error(
        job_id=job_id, error_code=error_code, message='mock'
    )
    context.job_cache.held_since(
        error_code=error_code, now_ms=Utils.current_time_ms() - int(days_ago * DAY_MS)
    )
    return job_id


def expire(context, caplog):
    session = NodeHouseKeepingSession(
        context=context, logger=logging.getLogger('test_held_job_expiry')
    )
    with caplog.at_level(logging.INFO, logger='test_held_job_expiry'):
        session.expire_held_jobs()


EXHAUSTED = errorcodes.JOB_PROVISIONING_RETRIES_EXHAUSTED


def test_only_retries_exhausted_holds_past_the_limit_are_deleted(
    context, scheduler, caplog
):
    old = held(context, scheduler, EXHAUSTED, days_ago=15)
    young = held(context, scheduler, EXHAUSTED, days_ago=13)
    stack_timeout = held(context, scheduler, errorcodes.JOB_HELD_STACK_TIMEOUT, 30)
    # an owner's or administrator's hold has no recorded error at all
    owner_hold = Utils.short_uuid()
    scheduler.live_jobs[owner_hold] = held_job(owner_hold)
    # released since the cache saw it: never deleted
    released = held(context, scheduler, EXHAUSTED, days_ago=20)
    scheduler.live_jobs[released].state = SocaJobState.QUEUED

    expire(context, caplog)

    assert scheduler.deleted == [old]
    assert young not in scheduler.deleted and stack_timeout not in scheduler.deleted
    assert f'JobId: {old}' in caplog.text and 'held 15.0 days' in caplog.text
    record = context.job_cache.get_job(old)
    assert record is not None and record.disposition == 'deleted'
    assert record.reason_class == 'retries_exhausted'
    # recorded as deleted: the next cycle does not try it again
    scheduler.deleted.clear()
    expire(context, caplog)
    assert scheduler.deleted == []


def test_zero_never_expires_but_still_starts_the_clock(context, scheduler, caplog):
    context.config().put(KEY, 0)
    job_id = held(context, scheduler, EXHAUSTED, days_ago=400)
    fresh = Utils.short_uuid()
    scheduler.live_jobs[fresh] = held_job(fresh)
    context.job_cache.set_job_provisioning_error(
        job_id=fresh, error_code=EXHAUSTED, message='mock'
    )
    expire(context, caplog)
    assert scheduler.deleted == []
    # turning expiry on later counts from when the job was first seen held
    context.config().put(KEY, 14)
    expire(context, caplog)
    assert scheduler.deleted == [job_id]
