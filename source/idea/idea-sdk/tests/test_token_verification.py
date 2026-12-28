import time
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

from ideadatamodel import errorcodes, exceptions
from ideasdk.auth import token_service as token_service_module
from ideasdk.auth.token_service import TokenService, TokenServiceOptions


@pytest.fixture(scope='module')
def signing_key():
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


@pytest.fixture
def users_table():
    table = Mock()
    table.get_item.return_value = {
        'Item': {
            'username': 'user-marker',
            'enabled': True,
            'created_on': 1_000_000,
        }
    }
    return table


@pytest.fixture
def service(signing_key, users_table):
    service = TokenService.__new__(TokenService)
    service.options = TokenServiceOptions()
    service._logger = Mock()
    service._jwk = Mock()
    service._jwk.get_signing_key_from_jwt.return_value = SimpleNamespace(
        key=signing_key.public_key()
    )
    service._context = SimpleNamespace(
        cluster_name=lambda: 'cluster-marker',
        aws=lambda: SimpleNamespace(
            dynamodb_table=lambda: SimpleNamespace(Table=lambda name: users_table)
        ),
    )
    return service


def signed(signing_key, **claims):
    now = int(time.time())
    claims.setdefault('exp', now + 3600)
    claims.setdefault('auth_time', now)
    return jwt.encode(claims, signing_key, algorithm='RS256')


def test_an_access_token_from_the_pool_is_accepted(service, signing_key, users_table):
    token = signed(signing_key, username='user-marker', token_use='access')
    assert service.decode_token(token)['username'] == 'user-marker'
    # second decode within TTL hits the cache
    assert service.decode_token(token)['username'] == 'user-marker'
    assert users_table.get_item.call_count == 1
    assert users_table.get_item.call_args.kwargs['ConsistentRead'] is True


def test_disabled_or_missing_user_session_is_refused(service, signing_key, users_table):
    token = signed(signing_key, username='user-marker', token_use='access')

    users_table.get_item.return_value = {
        'Item': {'username': 'user-marker', 'enabled': False, 'created_on': 1_000_000}
    }
    with pytest.raises(exceptions.SocaException) as refused:
        service.decode_token(token)
    assert refused.value.error_code == errorcodes.AUTH_TOKEN_EXPIRED

    service.invalidate_user_session_cache('user-marker')
    users_table.get_item.return_value = {}
    with pytest.raises(exceptions.SocaException) as refused:
        service.decode_token(token)
    assert refused.value.error_code == errorcodes.AUTH_TOKEN_EXPIRED


def test_session_signed_in_before_revocation_or_recreation_is_refused(
    service, signing_key, users_table
):
    now = int(time.time())
    older = signed(
        signing_key, username='user-marker', token_use='access', auth_time=now - 30
    )
    newer = signed(
        signing_key, username='user-marker', token_use='access', auth_time=now
    )
    users_table.get_item.return_value = {
        'Item': {
            'username': 'user-marker',
            'enabled': True,
            'created_on': (now - 100) * 1000,
            'sessions_revoked_on': now * 1000 + 500,
        }
    }
    with pytest.raises(exceptions.SocaException) as refused:
        service.decode_token(older)
    assert refused.value.error_code == errorcodes.AUTH_TOKEN_EXPIRED
    # signed in during the same second as revocation is still accepted
    assert service.decode_token(newer)['username'] == 'user-marker'

    # recreated account with newer created_on refuses older token
    service.invalidate_user_session_cache('user-marker')
    users_table.get_item.return_value = {
        'Item': {
            'username': 'user-marker',
            'enabled': True,
            'created_on': now * 1000,
        }
    }
    with pytest.raises(exceptions.SocaException) as refused:
        service.decode_token(older)
    assert refused.value.error_code == errorcodes.AUTH_TOKEN_EXPIRED


def test_user_status_read_failure_is_retryable_and_not_cached(
    service, signing_key, users_table
):
    token = signed(signing_key, username='user-marker', token_use='access')
    users_table.get_item.side_effect = RuntimeError('table unavailable')
    with pytest.raises(exceptions.SocaException) as failed:
        service.decode_token(token)
    assert failed.value.error_code == errorcodes.GENERAL_ERROR

    users_table.get_item.side_effect = None
    users_table.get_item.return_value = {
        'Item': {'username': 'user-marker', 'enabled': True, 'created_on': 1_000_000}
    }
    assert service.decode_token(token)['username'] == 'user-marker'


def test_client_credentials_and_verify_user_false_skip_user_lookup(
    service, signing_key, users_table
):
    app_token = signed(signing_key, client_id='client-marker', token_use='access')
    assert service.decode_token(app_token)['client_id'] == 'client-marker'

    user_token = signed(signing_key, username='user-marker', token_use='access')
    assert (
        service.decode_token(user_token, verify_user=False)['username'] == 'user-marker'
    )
    assert (
        service.decode_token(user_token, verify_exp=False)['username'] == 'user-marker'
    )
    assert service.is_token_expired(user_token) is False
    assert users_table.get_item.call_count == 0


def test_user_session_status_cache_expires_after_ttl(
    service, signing_key, users_table, monkeypatch
):
    clock = [100.0]
    monkeypatch.setattr(token_service_module.time, 'monotonic', lambda: clock[0])
    token = signed(signing_key, username='user-marker', token_use='access')

    assert service.decode_token(token)['username'] == 'user-marker'
    users_table.get_item.return_value = {
        'Item': {'username': 'user-marker', 'enabled': False, 'created_on': 1_000_000}
    }
    # still inside the 10-second TTL
    clock[0] = 109.0
    assert service.decode_token(token)['username'] == 'user-marker'

    # past the 10-second TTL, the disabled row takes effect
    clock[0] = 111.0
    with pytest.raises(exceptions.SocaException) as refused:
        service.decode_token(token)
    assert refused.value.error_code == errorcodes.AUTH_TOKEN_EXPIRED


@pytest.mark.parametrize(
    'claims',
    [
        {'username': 'user-marker', 'token_use': 'id'},
        {'username': 'user-marker'},
        {'username': 'user-marker', 'token_use': 'id', 'aud': 'client-marker'},
    ],
)
def test_a_token_that_is_not_an_access_token_carries_no_authority(
    service, signing_key, claims
):
    with pytest.raises(exceptions.SocaException) as refused:
        service.decode_token(signed(signing_key, **claims))
    assert refused.value.error_code == errorcodes.UNAUTHORIZED_ACCESS


def test_user_pool_endpoints_are_called_with_timeouts(monkeypatch):
    service = TokenService.__new__(TokenService)
    service.options = TokenServiceOptions(
        client_credentials_scope=['scope-marker'], refresh_token='refresh-marker'
    )
    service._logger = Mock()
    service._client_id, service._client_secret = 'client-marker', 'secret-marker'
    service._sso_client_id, service._sso_client_secret = 'sso-marker', 'secret-marker'
    service._client_credentials_lock = MagicMock()
    service._refresh_token_lock = MagicMock()
    monkeypatch.setattr(
        TokenService,
        'cognito_user_pool_domain_url',
        property(lambda self: 'https://auth.example.invalid'),
    )
    response = MagicMock(status_code=200)
    response.json.return_value = {'access_token': 'a', 'expires_in': 1}
    post = MagicMock(return_value=response)
    monkeypatch.setattr(token_service_module.requests, 'post', post)
    service.get_access_token_using_client_credentials()
    service.get_access_token_using_refresh_token()
    service.get_access_token_using_sso_auth_code('code-marker', 'https://x.invalid')
    service.revoke_authorization('refresh-marker', sso_auth=True)
    assert post.call_count == 4
    for call in post.call_args_list:
        connect, read = call.kwargs['timeout']
        assert 0 < connect <= 10 and 0 < read <= 30
