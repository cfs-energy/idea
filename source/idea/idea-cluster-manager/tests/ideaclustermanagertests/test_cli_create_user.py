"""Accounts made on the command line can use the cluster."""

from types import SimpleNamespace
from unittest.mock import MagicMock

from click.testing import CliRunner
import pytest

from ideaclustermanager.cli import accounts as accounts_cli
from ideaclustermanager.cli.cli_utils import ClusterManagerUtils
from ideadatamodel import User

USERS_GROUPS = ['cluster-manager-users-module-group', 'vdc-users-module-group']


@pytest.fixture
def cli_context():
    def group(name, group_type='module', enabled=True):
        return SimpleNamespace(name=name, group_type=group_type, enabled=enabled)

    context = MagicMock()
    context.created = []

    def invoke(namespace, payload, result_as):
        if namespace == 'Accounts.ListGroups':
            return SimpleNamespace(
                listing=[
                    *(group(name) for name in USERS_GROUPS),
                    group('vdc-administrators-module-group'),
                    group('scheduler-users-module-group', enabled=False),
                    group('managers-cluster-group', 'cluster'),
                    group('someone-user-group', 'user'),
                ]
            )
        context.created.append(payload.user)
        return SimpleNamespace(user=payload.user)

    context.unix_socket_client.invoke_alt.side_effect = invoke
    return context


@pytest.mark.parametrize('flags, groups', [([], USERS_GROUPS), (['--sudo'], [])])
def test_create_user_joins_the_users_groups(cli_context, monkeypatch, flags, groups):
    monkeypatch.setattr(accounts_cli, 'build_cli_context', lambda **_: cli_context)
    result = CliRunner().invoke(
        accounts_cli.accounts,
        ['create-user', '--username', 'demo', '--email', 'demo@example.com', *flags],
    )
    assert result.exit_code == 0, result.output
    assert cli_context.created[0].additional_groups == groups


def test_batch_create_joins_the_users_groups(cli_context):
    users = [User(username='demo', sudo=False), User(username='root2', sudo=True)]
    created = ClusterManagerUtils.create_users(users, cli_context)
    assert [status for _, status in created] == ['n/a', 'n/a']
    assert cli_context.created[0].additional_groups == USERS_GROUPS
    assert not cli_context.created[1].additional_groups
