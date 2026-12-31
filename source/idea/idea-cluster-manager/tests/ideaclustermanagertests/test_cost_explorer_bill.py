import pytest

from ideaclustermanager.app.costs.cost_explorer_bill import (
    by_category,
    calibration,
    categorize,
    compute_spend,
    storage_allocation,
)


@pytest.mark.parametrize(
    'usage_type, category',
    [
        # the com storage bill, 30 days to 2026-12-15, as Cost Explorer names it
        ('use2-backupusage', 'backups'),
        ('use2-datatransfer-regional-bytes', 'transfer'),
        ('use2-datatransfer-xaz-in-bytes', 'transfer'),
        ('use2-storage.saz_2n:ssd', 'ssd'),
        ('use2-storage', 'scratch'),
        ('use2-storage.saz_2n:cpoolstd', 'capacity_pool'),
        ('use2-requests.saz_2n:cpoolstdrd', 'capacity_pool'),
        ('use2-requests.saz_2n:cpoolstdwr', 'capacity_pool'),
        ('use2-throughputcapacity.saz_2n', 'throughput'),
        ('use2-provisionediops.saz_2n', 'throughput'),
        ('use2-timedstorage-bytehrs', 'other'),
        # us-east-1 carries no region prefix, and case is not significant
        ('BackupUsage', 'backups'),
        ('Storage.SAZ_2N:SSD', 'ssd'),
        ('TimedStorage-ByteHrs', 'other'),
    ],
)
def test_usage_types_fall_in_their_category(usage_type, category):
    assert categorize(usage_type) == category


def share(fs, users, total, complete=True):
    return dict(filesystem_id=fs, users=users, total_bytes=total, complete=complete)


def test_each_category_is_split_by_quota_share_of_the_day_ontap_total():
    bill = {
        'use2-storage.saz_2n:ssd': 30.0,
        'use2-storage': 10.0,
        'use2-backupusage': 20,
    }
    rows = [
        share('fs-a', {'alice': 100, 'bob': 50}, 200),
        share('fs-b', {'alice': 50}, 100),
        # not ONTAP, and incomplete: neither counts in the denominator
        share('fs-efs', {'alice': 1000}, 1000),
        share('fs-c', {'carol': 100}, 100, complete=False),
    ]
    allocated = storage_allocation(bill, rows, {'fs-a', 'fs-b', 'fs-c'})
    assert set(allocated) == {'alice', 'bob'}
    assert allocated['alice'] == pytest.approx(
        {'ssd': 15.0, 'scratch': 5.0, 'backups': 10.0}
    )
    assert sum(allocated['bob'].values()) == pytest.approx(60 / 6)
    # the 100 bytes no user holds keep a third of the bill unassigned
    assert sum(sum(v.values()) for v in allocated.values()) == pytest.approx(
        60 * 200 / 300
    )
    assert by_category(bill) == {'ssd': 30.0, 'scratch': 10.0, 'backups': 20.0}


def test_a_day_without_a_complete_ontap_share_has_no_allocation():
    assert storage_allocation({'use2-storage': 1}, [], {'fs-a'}) is None
    assert (
        storage_allocation(
            {'use2-storage': 1}, [share('fs-a', {'a': 1}, 2, False)], {'fs-a'}
        )
        is None
    )


def test_compute_spend_narrows_by_module_owner_and_project():
    bill = {
        'rows': [
            ['scheduler', 'research', 'alice', 3.0],
            ['scheduler', 'design', 'alice', 1.0],
            ['vdc', 'research', 'alice', 5.0],
            ['scheduler', 'research', 'unknown', 7.0],
        ]
    }
    assert compute_spend(bill, 'scheduler', owner='Alice') == 4.0
    # the module's own hosts carry no owner and are no one's spend
    assert compute_spend(bill, 'scheduler', project='research') == 3.0
    assert compute_spend(bill, 'vdc', owner='alice') == 5.0
    assert compute_spend(None, 'vdc') == 0.0


def test_calibration_is_actual_over_estimate_when_both_are_known():
    assert calibration(72, 100) == 0.72
    assert calibration(None, 100) is None
    assert calibration(5, 0) is None
