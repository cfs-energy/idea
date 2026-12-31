from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from threading import Barrier, Lock
from types import SimpleNamespace
from unittest.mock import Mock

import arrow
import ldap
import pytest

from ideadatamodel import errorcodes, exceptions
from ideaclustermanager.app.accounts import ad_automation_agent
from ideaclustermanager.app.accounts.ad_automation_agent import (
    ADAutomationAgent,
    AD_RESET_PASSWORD_LOCK_KEY,
)
from ideaclustermanager.app.accounts.ldapclient import (
    abstract_ldap_client,
    active_directory_client,
)
from ideaclustermanager.app.accounts.ldapclient.ldap_client_factory import (
    build_ldap_client,
)
from ideaclustermanagertests.metrics_fakes import FakeContext


def invalid_credentials(code):
    return ldap.INVALID_CREDENTIALS(
        {
            'result': 49,
            'desc': 'Invalid credentials',
            'info': f'AcceptSecurityContext error, data {code}, v3839',
        }
    )


@pytest.fixture
def directory(monkeypatch):
    secrets = {'username-secret': 'admin', 'password-secret': 'old-password'}
    context = FakeContext(
        {
            'directoryservice.provider': 'aws_managed_activedirectory',
            'directoryservice.name': 'example.invalid',
            'directoryservice.directory_id': 'directory-id',
            'directoryservice.ad_short_name': 'EXAMPLE',
            'directoryservice.ldap_connection_uri': 'ldap://example.invalid',
            'directoryservice.users.ou': 'ou=users,dc=example,dc=invalid',
            'directoryservice.root_username_secret_arn': 'username-secret',
            'directoryservice.root_password_secret_arn': 'password-secret',
            'directoryservice.password_max_age': 42,
            'directoryservice.ad_automation.enable_root_password_reset': True,
            'directoryservice.ad_automation.sqs_queue_url': 'queue-url',
        },
        secrets=secrets,
    )
    context._aws = Mock()
    context._lock = Mock()
    state = SimpleNamespace(context=context, secrets=secrets, code='532', age_days=0)
    state.password = secrets['password-secret']
    state.reset = context.aws().ds().reset_user_password
    state.put_secret = context.aws().secretsmanager().put_secret_value
    state.pending = {}
    state.fail_secret_write = False

    def get_secret(SecretId, VersionStage='AWSCURRENT'):
        if VersionStage == 'AWSPENDING':
            if SecretId not in state.pending:
                raise RuntimeError('no pending version')
            return {'SecretString': state.pending[SecretId]}
        return {'SecretString': secrets[SecretId]}

    context.aws().secretsmanager().get_secret_value.side_effect = get_secret

    def reset_password(**kwargs):
        state.password = kwargs['NewPassword']
        state.code = None

    def put_secret(SecretId, SecretString, VersionStages=None):
        if VersionStages == ['AWSPENDING']:
            state.pending[SecretId] = SecretString
            return
        if state.fail_secret_write:
            raise RuntimeError('secret write failed')
        secrets[SecretId] = SecretString

    state.reset.side_effect = reset_password
    state.put_secret.side_effect = put_secret

    @contextmanager
    def connection(bind, passwd):
        assert bind == 'admin@example.invalid'
        if passwd != state.password:
            raise invalid_credentials('52e')
        if state.code:
            raise invalid_credentials(state.code)
        conn = Mock()
        last_set = arrow.utcnow().shift(days=-state.age_days).int_timestamp
        timestamp = (last_set + 11644473600) * 10_000_000
        conn.search_s.return_value = [
            ('cn=admin', {'pwdLastSet': [str(timestamp).encode()]})
        ]
        yield conn

    manager = Mock()
    manager.connection.side_effect = connection
    monkeypatch.setattr(
        abstract_ldap_client, 'ConnectionManager', Mock(return_value=manager)
    )
    monkeypatch.setattr(
        ad_automation_agent.ADAutomationDAO, 'initialize', lambda self: None
    )
    monkeypatch.setattr(ad_automation_agent.time, 'sleep', Mock())

    def initialize(uri):
        conn = Mock()

        def bind_s(who, cred, method):
            if cred != state.password:
                raise invalid_credentials('52e')

        conn.bind_s.side_effect = bind_s
        return conn

    monkeypatch.setattr(abstract_ldap_client.ldap, 'initialize', initialize)
    monkeypatch.setattr(
        active_directory_client,
        'kinit',
        lambda principal, password, tickets, timeout: (
            None if password == state.password else 'kinit: Password incorrect'
        ),
    )

    def build():
        client = build_ldap_client(context)
        client.refresh_root_username_password = Mock(
            wraps=client.refresh_root_username_password
        )
        return ADAutomationAgent(context, client)

    state.build = build
    return state


@pytest.mark.parametrize('code', ['532', '773'])
def test_expired_password_resets_once_and_refreshes_client(directory, code):
    directory.code = code
    agent = directory.build()
    agent.check_and_reset_admin_password()
    password = directory.secrets['password-secret']
    directory.reset.assert_called_once_with(
        DirectoryId='directory-id', UserName='admin', NewPassword=password
    )
    assert [call.kwargs for call in directory.put_secret.call_args_list] == [
        {
            'SecretId': 'password-secret',
            'SecretString': password,
            'VersionStages': ['AWSPENDING'],
        },
        {'SecretId': 'password-secret', 'SecretString': password},
    ]
    assert agent.ldap_client.ldap_root_password == password
    directory.context.distributed_lock().release.assert_called_once_with(
        key=AD_RESET_PASSWORD_LOCK_KEY
    )
    agent.check_and_reset_admin_password()
    assert directory.reset.call_count == 1 and directory.put_secret.call_count == 2


@pytest.mark.parametrize('code', ['52e', '775', '5320', 'unknown'])
def test_other_invalid_credentials_do_not_reset(directory, code):
    directory.code = code
    with pytest.raises(ldap.INVALID_CREDENTIALS):
        directory.build().check_and_reset_admin_password()
    directory.reset.assert_not_called()
    directory.put_secret.assert_not_called()
    directory.context.distributed_lock().acquire.assert_not_called()
    assert any(
        'password will not be reset' in line for line in directory.context._logger.lines
    )


def test_contending_callers_refresh_under_lock(directory):
    agents = [directory.build(), directory.build()]
    ready = Barrier(2)
    lock = Lock()

    def acquire(key):
        assert key == AD_RESET_PASSWORD_LOCK_KEY
        ready.wait(timeout=5)
        assert lock.acquire(timeout=5)

    directory.context.distributed_lock().acquire.side_effect = acquire
    directory.context.distributed_lock().release.side_effect = lambda key: (
        lock.release()
    )
    with ThreadPoolExecutor(max_workers=2) as executor:
        futures = [
            executor.submit(agent.check_and_reset_admin_password) for agent in agents
        ]
        for future in futures:
            future.result(timeout=10)
    assert directory.reset.call_count == 1 and directory.put_secret.call_count == 2
    assert directory.context.distributed_lock().release.call_count == 2
    for agent in agents:
        assert agent.ldap_client.ldap_root_password == directory.password
        assert agent.is_password_expired() is False


@pytest.mark.parametrize('code', ['532', '773'])
def test_reset_disabled(directory, code):
    directory.code = code
    directory.context.config().values[
        'directoryservice.ad_automation.enable_root_password_reset'
    ] = False
    directory.build().check_and_reset_admin_password()
    directory.reset.assert_not_called()
    directory.put_secret.assert_not_called()
    directory.context.distributed_lock().acquire.assert_not_called()
    assert any(
        'password reset is disabled' in line for line in directory.context._logger.lines
    )


def test_healthy_password_does_not_reset(directory):
    directory.code = None
    directory.build().check_and_reset_admin_password()
    directory.reset.assert_not_called()
    directory.put_secret.assert_not_called()
    directory.context.distributed_lock().acquire.assert_not_called()


@pytest.mark.parametrize(
    'age_days, expired', [(39, False), (40.5, True), (41, True), (43, True)]
)
def test_the_password_counts_as_expired_two_days_before_its_max_age(
    directory, age_days, expired
):
    # max age 42: reset with 2 days left, while the directory still accepts the bind
    directory.code = None
    directory.age_days = age_days
    agent = directory.build()
    assert agent.is_password_expired() is expired
    assert agent.password_days_left == pytest.approx(42 - age_days, abs=0.01)


@pytest.mark.parametrize('max_age', [0, 1, 2, 3])
def test_a_password_just_reset_is_not_expired_whatever_the_max_age(directory, max_age):
    # at 2 or less a fixed two-day lead reset the password on every loop
    directory.code = None
    directory.context.config().values['directoryservice.password_max_age'] = max_age
    agent = directory.build()
    assert agent.is_password_expired() is False
    if max_age == 0:
        assert agent.password_days_left is None


def test_a_short_max_age_resets_at_half_of_it(directory):
    directory.code = None
    directory.context.config().values['directoryservice.password_max_age'] = 2
    directory.age_days = 1.1
    assert directory.build().is_password_expired() is True


def test_a_candidate_bind_cannot_wait_for_ever_on_a_silent_directory(monkeypatch):
    import ldap as ldap_module
    from ideaclustermanager.app.accounts.ldapclient.abstract_ldap_client import (
        AbstractLDAPClient,
    )

    connection = Mock()
    monkeypatch.setattr(ldap_module, 'initialize', lambda uri: connection)
    client = SimpleNamespace(ldap_uri='ldaps://x', ldap_root_bind='cn=root')
    assert AbstractLDAPClient.root_password_binds(client, 'candidate') is True
    options = dict(call.args for call in connection.set_option.call_args_list)
    assert options[ldap_module.OPT_NETWORK_TIMEOUT] == 10
    assert options[ldap_module.OPT_TIMEOUT] == 10
    connection.set_option.assert_called()
    assert connection.method_calls[0][0] == 'set_option'


def test_stale_client_refreshes_after_another_task_reset(directory):
    agent = directory.build()
    directory.build().check_and_reset_admin_password()
    assert agent.ldap_client.ldap_root_password != directory.password
    agent.check_and_reset_admin_password()
    assert agent.ldap_client.ldap_root_password == directory.password
    assert directory.reset.call_count == 1 and directory.put_secret.call_count == 2


@pytest.mark.parametrize('code', ['532', '773'])
def test_self_managed_ad_still_raises(directory, code):
    directory.context.config().values['directoryservice.provider'] = 'activedirectory'
    directory.code = code
    agent = directory.build()
    with pytest.raises(ldap.INVALID_CREDENTIALS):
        agent.check_and_reset_admin_password()
    agent.ldap_client.refresh_root_username_password.assert_not_called()
    directory.reset.assert_not_called()
    directory.put_secret.assert_not_called()


def test_failed_lock_acquisition_does_not_release_or_reset(directory):
    directory.context.distributed_lock().acquire.side_effect = RuntimeError('lock busy')
    with pytest.raises(RuntimeError, match='lock busy'):
        directory.build().check_and_reset_admin_password()
    directory.context.distributed_lock().release.assert_not_called()
    directory.reset.assert_not_called()
    directory.put_secret.assert_not_called()


def test_wrong_credentials_on_locked_recheck_do_not_reset(directory):
    directory.context.distributed_lock().acquire.side_effect = lambda key: setattr(
        directory, 'code', '52e'
    )
    with pytest.raises(ldap.INVALID_CREDENTIALS):
        directory.build().check_and_reset_admin_password()
    directory.reset.assert_not_called()
    directory.put_secret.assert_not_called()
    directory.context.distributed_lock().release.assert_called_once_with(
        key=AD_RESET_PASSWORD_LOCK_KEY
    )


def test_exhausted_reset_retries_do_not_update_secret(directory):
    class UserDoesNotExist(Exception):
        pass

    directory.context.aws().ds().exceptions.UserDoesNotExistException = UserDoesNotExist
    directory.reset.side_effect = UserDoesNotExist()
    agent = directory.build()
    with pytest.raises(exceptions.SocaException) as error:
        agent.check_and_reset_admin_password()
    assert error.value.error_code == errorcodes.AUTH_USER_NOT_FOUND
    assert directory.reset.call_count == 4
    # Only the pending version was written; the current secret still holds the working password.
    assert all(
        call.kwargs.get('VersionStages') == ['AWSPENDING']
        for call in directory.put_secret.call_args_list
    )
    assert directory.secrets['password-secret'] == directory.password
    assert agent.ldap_client.ldap_root_password == directory.secrets['password-secret']
    directory.context.distributed_lock().release.assert_called_once_with(
        key=AD_RESET_PASSWORD_LOCK_KEY
    )


def test_failed_secret_write_after_reset_recovers_from_pending(directory):
    directory.fail_secret_write = True
    with pytest.raises(RuntimeError, match='secret write failed'):
        directory.build().check_and_reset_admin_password()
    assert directory.reset.call_count == 1
    # The directory has the new password; the current secret still holds the old one.
    assert directory.secrets['password-secret'] != directory.password
    directory.fail_secret_write = False
    agent = directory.build()
    agent.check_and_reset_admin_password()
    assert directory.secrets['password-secret'] == directory.password
    assert agent.ldap_client.ldap_root_password == directory.password
    assert directory.reset.call_count == 1
    assert any(
        'pending secret version' in line for line in directory.context._logger.lines
    )


def test_healthy_password_reads_no_secrets_after_startup(directory):
    directory.code = None
    agent = directory.build()
    reads = directory.context.aws().secretsmanager().get_secret_value.call_count
    for _ in range(3):
        agent.check_and_reset_admin_password()
    assert directory.context.aws().secretsmanager().get_secret_value.call_count == reads


def test_stop_does_not_wait_out_a_queue_long_poll(directory, monkeypatch):
    # a stop used to join the thread while it sat in a 20 second receive, so the container spent its
    # whole stop allowance there and ended in SIGKILL
    import threading
    import time as real_time

    monkeypatch.setattr(ad_automation_agent, 'STOP_JOIN_SECONDS', 0.2)
    directory.code = None
    agent = directory.build()
    released = threading.Event()
    polling = threading.Event()

    def receive_message(**_):
        polling.set()
        released.wait(10)
        return {}

    directory.context.aws().sqs().receive_message.side_effect = receive_message
    agent._automation_thread.start()
    assert polling.wait(5)
    started = real_time.monotonic()
    agent.stop()
    elapsed = real_time.monotonic() - started
    released.set()
    assert elapsed < 2
    # a thread still polling must not hold the interpreter open at exit
    assert agent._automation_thread.daemon
