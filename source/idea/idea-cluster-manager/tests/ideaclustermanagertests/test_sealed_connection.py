"""The root account's directory connection proves itself with Kerberos and is encrypted."""

from types import SimpleNamespace
from unittest.mock import MagicMock

import ldap
import pytest

from ideaclustermanager.app.accounts.ldapclient import sealed_connection as sealed
from ideaclustermanager.app.accounts.ldapclient.active_directory_client import (
    ActiveDirectoryClient,
)

DOMAIN = 'corp.example.com'
PASSWORD = 'the root password'


@pytest.fixture
def directory(monkeypatch, tmp_path):
    """A directory that names dc1, then whatever `names` holds next."""
    state = SimpleNamespace(names=['DC1.corp.example.com'], kinits=[], binds=[])

    def initialize(uri):
        name = state.names[0] if len(state.names) == 1 else state.names.pop(0)
        conn = MagicMock()
        conn.search_s.return_value = [('', {'dnsHostName': [name.encode()]})]
        return conn

    def kinit(principal, password, tickets, timeout):
        state.kinits.append((principal, password))
        open(tickets, 'w').close()
        return state.refusal

    state.refusal = None
    monkeypatch.setattr(sealed.ldap, 'initialize', initialize)
    monkeypatch.setattr(sealed, 'kinit', kinit)
    monkeypatch.setattr(sealed, 'TICKETS', sealed.Tickets())
    monkeypatch.setattr(sealed.tempfile, 'mkdtemp', lambda prefix: str(tmp_path))
    monkeypatch.setenv('KRB5CCNAME', 'unset')
    monkeypatch.setattr(
        sealed.SealedConnector,
        'sasl_interactive_bind_s',
        lambda self, who, auth: state.binds.append((self._uri, who, auth.mech)),
    )
    for name in ('simple_bind_s', 'bind_s'):
        monkeypatch.setattr(
            sealed.ldap.ldapobject.SimpleLDAPObject,
            name,
            MagicMock(side_effect=AssertionError('the password was sent')),
        )
    return state


def connect():
    conn = sealed.SealedConnector(f'ldap://{DOMAIN}', domain=DOMAIN, bind_timeout=5)
    conn.simple_bind_s(f'Admin@{DOMAIN}', PASSWORD)
    return conn


def test_the_bind_is_kerberos_to_one_controller_and_must_be_encrypted(directory):
    conn = connect()
    assert directory.kinits == [(f'Admin@{DOMAIN.upper()}', PASSWORD)]
    assert directory.binds == [('ldap://dc1.corp.example.com', '', b'GSSAPI')]
    assert (ldap.OPT_X_SASL_SSF_MIN, 128) in conn._options
    # what the pool matches a connection on
    assert conn.connected and conn.who == f'Admin@{DOMAIN}' and conn.cred == PASSWORD


def test_a_ticket_is_shared_until_the_password_changes_or_it_ages(
    directory, monkeypatch
):
    connect()
    connect()
    assert len(directory.kinits) == 1
    sealed.TICKETS._obtained -= sealed.TICKET_REFRESH_SECONDS
    connect()
    assert len(directory.kinits) == 2
    sealed.SealedConnector(
        f'ldap://{DOMAIN}', domain=DOMAIN, bind_timeout=5
    ).simple_bind_s(f'Admin@{DOMAIN}', 'a new password')
    assert len(directory.kinits) == 3


def test_a_refused_password_is_invalid_credentials_so_the_pool_does_not_retry(
    directory,
):
    directory.refusal = 'kinit: Password incorrect'
    with pytest.raises(ldap.INVALID_CREDENTIALS):
        connect()
    assert directory.binds == []


@pytest.mark.parametrize(
    'name', ['dc1.elsewhere.example', 'evilcorp.example.com', 'corp.example.com', '']
)
def test_a_controller_outside_the_domain_is_not_followed(directory, name):
    directory.names = [name]
    with pytest.raises(ldap.CONNECT_ERROR):
        connect()
    assert directory.kinits == []


def test_a_reconnect_may_land_on_another_controller(directory, monkeypatch):
    directory.names = ['dc1.corp.example.com', 'dc2.corp.example.com']
    seen = []
    monkeypatch.setattr(
        sealed.StateConnector,
        'reconnect',
        lambda self, uri, *args: seen.append((uri, self._uri)),
    )
    conn = connect()
    conn.reconnect(conn._uri, force=False)
    conn.reconnect(conn._uri, force=True)
    assert seen == [
        ('ldap://dc1.corp.example.com',) * 2,
        ('ldap://dc2.corp.example.com',) * 2,
    ]


def test_a_reconnect_renews_a_ticket_that_has_aged(directory, monkeypatch):
    monkeypatch.setattr(sealed.StateConnector, 'reconnect', lambda *args: None)
    conn = connect()
    conn.reconnect(conn._uri, force=True)
    assert len(directory.kinits) == 1
    sealed.TICKETS._obtained -= sealed.TICKET_REFRESH_SECONDS
    # the pool forgets who a dropped connection was before it reconnects it
    conn.who = conn.cred = None
    conn.reconnect(conn._uri, force=True)
    assert directory.kinits[1:] == [(f'Admin@{DOMAIN.upper()}', PASSWORD)]


def test_only_ldaps_keeps_the_plain_bind():
    client = ActiveDirectoryClient.__new__(ActiveDirectoryClient)
    client.options = SimpleNamespace(
        uri=f'ldap://{DOMAIN}', connection_timeout=5, domain_name=DOMAIN
    )
    assert client.connector_class().func is sealed.SealedConnector
    client.options.uri = f'ldaps://{DOMAIN}'
    assert client.connector_class() is sealed.StateConnector
