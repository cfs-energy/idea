"""the dataset calls the job cache relied on, now on sqlite3 (sqlite_db.py)"""

import pytest

from ideadatamodel import SocaJobState
from ideascheduler.app.provisioning.job_monitor.sqlite_db import SqliteDb


@pytest.fixture
def db(tmp_path):
    db = SqliteDb(str(tmp_path / 'cache.db'))
    db.execute(
        'CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, '
        'job_id TEXT, job_uid TEXT, state TEXT, provisioned BOOLEAN)'
    )
    yield db
    db.close()


def test_filters_match_dataset(db):
    jobs = db['jobs']
    jobs.insert(
        {
            'job_id': '1',
            'job_uid': 'a',
            'state': SocaJobState.QUEUED,
            'provisioned': True,
        }
    )
    jobs.insert({'job_id': '2', 'job_uid': None, 'state': 'held', 'provisioned': False})
    jobs.insert(
        {'job_id': '3', 'job_uid': 'c', 'state': 'running', 'provisioned': True}
    )

    assert [
        r['job_id'] for r in jobs.find(state=(SocaJobState.QUEUED, SocaJobState.HELD))
    ] == ['1', '2']
    assert [r['job_id'] for r in jobs.find(job_uid=None)] == ['2']
    assert [r['job_id'] for r in jobs.find(provisioned=True, order_by='-id')] == [
        '3',
        '1',
    ]
    assert [r['job_id'] for r in jobs.find(order_by='-id', _limit=1, _offset=1)] == [
        '2'
    ]
    assert jobs.find(state=[]) == []
    # a column the table lacks matches nothing (dataset's false() clause)
    assert jobs.find(job_state='running') == []
    assert jobs.count() == 3 and jobs.count(provisioned=True) == 2
    assert jobs.find_one(job_id='9') is None


def test_upsert_update_and_delete(db):
    jobs = db['jobs']
    jobs.upsert({'job_id': '1', 'state': 'queued'}, keys=['job_id'])
    jobs.upsert({'job_id': '1', 'state': 'running'}, keys=['job_id'])
    assert [(r['job_id'], r['state']) for r in jobs.all()] == [('1', 'running')]
    assert jobs.update({'job_id': '9', 'state': 'x'}, keys=['job_id']) == 0
    assert (
        jobs.update({'job_id': '1'}, keys=['job_id']) == 1
    )  # no values: the match count
    assert jobs.delete(job_id='1') is True
    assert jobs.delete(job_id='1') is False


def test_nested_transactions_commit_once_and_roll_back_whole(db):
    jobs = db['jobs']
    with db:
        with db:
            jobs.insert({'job_id': '1'})
        assert db.connect().execute('SELECT count(*) FROM jobs').fetchone()[0] == 0
    assert jobs.count() == 1

    with pytest.raises(RuntimeError):
        with db:
            jobs.insert({'job_id': '2'})
            raise RuntimeError()
    assert jobs.count() == 1


def test_ensure_index_skips_columns_already_covered(db):
    db.ensure_index('jobs', ['job_id', 'state'], 'ix_jobs_job_id_state', unique=True)
    db.ensure_index('jobs', ['job_id'], 'ix_jobs_job_id', unique=True)
    db.ensure_index('jobs', ['state'], 'ix_jobs_state')
    names = {row['name'] for row in db.query("PRAGMA index_list('jobs')")}
    assert names == {'ix_jobs_job_id_state'}
    db.ensure_index('jobs', ['job_uid'], 'ix_jobs_job_uid')
    assert 'ix_jobs_job_uid' in {
        row['name'] for row in db.query("PRAGMA index_list('jobs')")
    }
