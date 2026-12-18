from unittest.mock import MagicMock

import pytest

from ideadatamodel import ListGroupsRequest, SocaSortBy, exceptions
from ideaclustermanager.app.accounts.db.group_dao import GroupDAO

ROWS = [
    {
        'group_name': 'beta',
        'title': 'Zeta team',
        'gid': 7002,
        'enabled': True,
        'group_type': 'project',
    },
    {'group_name': 'alpha', 'gid': 7001, 'enabled': False, 'group_type': 'internal'},
    {
        'group_name': 'gamma',
        'title': 'Analysts',
        'enabled': True,
        'group_type': 'project',
    },
]


def listed(sort_by=None):
    dao = GroupDAO.__new__(GroupDAO)
    dao.logger = MagicMock()
    dao.table = MagicMock()
    dao.table.scan.side_effect = [{'Items': [dict(row) for row in ROWS]}]
    result = dao.list_groups(ListGroupsRequest(sort_by=sort_by))
    return [group.name for group in result.listing]


def test_no_sort_keeps_the_scan_order():
    assert listed() == ['beta', 'alpha', 'gamma']


def test_title_sorts_with_the_name_standing_in_for_a_missing_title():
    assert listed(SocaSortBy(key='title', order='asc')) == ['alpha', 'gamma', 'beta']
    assert listed(SocaSortBy(key='title', order='desc')) == ['beta', 'gamma', 'alpha']


def test_missing_values_go_last_in_either_order():
    assert listed(SocaSortBy(key='gid', order='asc')) == ['alpha', 'beta', 'gamma']
    assert listed(SocaSortBy(key='gid', order='desc')) == ['beta', 'alpha', 'gamma']


def test_unknown_key_is_refused():
    with pytest.raises(exceptions.SocaException):
        listed(SocaSortBy(key='password'))
