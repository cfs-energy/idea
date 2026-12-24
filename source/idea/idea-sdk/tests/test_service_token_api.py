"""service tokens and revocation through the Cognito API, off by default"""

import logging
import traceback
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock

import boto3
import pytest
from botocore.stub import Stubber

from ideadatamodel import constants, errorcodes, exceptions
from ideasdk.auth import token_service as token_service_module
from ideasdk.auth.token_service import (
    TokenService,
    TokenServiceOptions,
    service_token_options,
)
from ideasdk.aws import validation_identity
from ideasdk.config.soca_config import SocaConfig

REFRESH_TOKEN = 'refresh-token-marker'
# Cognito's shortest client secret is 24 characters
CLIENT_SECRET, SERVICE_SECRET = 'c' * 24, 's' * 24
SECRETS = (CLIENT_SECRET, SERVICE_SECRET, REFRESH_TOKEN)
DOMAIN = 'https://auth.example.invalid'
BASE = {
    'cognito_user_pool_provider_url': 'https://cognito-idp.example.invalid/pool',
    'cognito_user_pool_domain_url': DOMAIN,
    'client_id': 'client-marker',
    'client_secret': CLIENT_SECRET,
    'client_credentials_scope': ['cluster-manager/read'],
}
API = {
    'service_token_api': True,
    'service_client_id': 'serviceclientmarker',
    'service_client_secret': SERVICE_SECRET,
}


@pytest.fixture
def post(monkeypatch):
    response = MagicMock(status_code=200)
    response.json.return_value = {'access_token': 'domain-token', 'expires_in': 3600}
    post = MagicMock(return_value=response)
    monkeypatch.setattr(token_service_module.requests, 'post', post)
    return post


@pytest.fixture
def cognito():
    """a real client, so parameter names and response shapes are botocore's own"""
    client = boto3.client(
        'cognito-idp',
        region_name='us-east-1',
        aws_access_key_id='test',
        aws_secret_access_key='test',
    )
    with Stubber(client) as stub:
        yield SimpleNamespace(client=client, stub=stub)


def build(cognito, **options) -> TokenService:
    context = MagicMock()
    context.aws().cognito_idp.return_value = cognito.client
    return TokenService(context, TokenServiceOptions(**{**BASE, **options}))


def assert_no_secret(error):
    seen = ''.join(traceback.format_exception(error)) + repr(error)
    while error is not None:
        seen += str(error)
        error = error.__cause__ or error.__context__
    for value in SECRETS:
        assert value not in seen


@pytest.mark.parametrize('off', [{}, {'service_token_api': False}])
def test_off_uses_the_domain_and_never_the_api(cognito, post, off):
    # the stub has no response queued: any API call fails the test
    service = build(cognito, **off)
    assert service.get_access_token() == 'domain-token'
    service.revoke_authorization(REFRESH_TOKEN)
    token, revoke = post.call_args_list
    assert token.kwargs['url'] == f'{DOMAIN}/oauth2/token'
    assert token.kwargs['data'] == {
        'grant_type': 'client_credentials',
        'scope': 'cluster-manager/read',
    }
    assert revoke.kwargs['url'] == f'{DOMAIN}/oauth2/revoke'


def test_on_gets_the_token_with_the_service_client(cognito, post):
    cognito.stub.add_response(
        'get_client_token',
        {
            'ClientAuthenticationResult': {
                'AccessToken': 'api-token',
                'ExpiresIn': 3600,
                'TokenType': 'Bearer',
            }
        },
        {
            'ClientId': 'serviceclientmarker',
            'Secret': SERVICE_SECRET,
            'Scopes': ['cluster-manager/read'],
        },
    )
    result = build(cognito, **API).get_access_token_using_client_credentials()
    assert (result.access_token, result.expires_in, result.token_type) == (
        'api-token',
        3600,
        'Bearer',
    )
    cognito.stub.assert_no_pending_responses()
    post.assert_not_called()


@pytest.mark.parametrize('sso', [False, True])
def test_on_revokes_with_the_client_that_issued_the_token(cognito, post, sso):
    client_id = 'ssoclientmarker' if sso else 'clientmarker'
    cognito.stub.add_response(
        'revoke_token',
        {},
        {
            'Token': REFRESH_TOKEN,
            'ClientId': client_id,
            'ClientSecret': CLIENT_SECRET,
        },
    )
    service = build(cognito, client_id='clientmarker', service_token_api=True)
    service._context.config().get_string.return_value = 'ssoclientmarker'
    service._context.config().get_secret.return_value = CLIENT_SECRET
    service.revoke_authorization(REFRESH_TOKEN, sso_auth=sso)
    cognito.stub.assert_no_pending_responses()
    post.assert_not_called()


def test_a_refused_call_fails_closed_without_the_domain(cognito, post, caplog):
    service = build(cognito, **API)
    calls = {
        'get_client_token': (service.get_access_token, errorcodes.GENERAL_ERROR),
        'revoke_token': (
            lambda: service.revoke_authorization(REFRESH_TOKEN),
            errorcodes.AUTH_TOKEN_REVOCATION_FAILED,
        ),
    }
    for operation, (call, error_code) in calls.items():
        cognito.stub.add_client_error(
            operation,
            service_error_code='NotAuthorizedException',
            service_message=' '.join(SECRETS),
        )
        with (
            caplog.at_level(logging.DEBUG),
            pytest.raises(exceptions.SocaException) as refused,
        ):
            call()
        assert refused.value.error_code == error_code
        assert 'NotAuthorizedException' in str(refused.value)
        assert_no_secret(refused.value)
    post.assert_not_called()
    assert not any(value in caplog.text for value in SECRETS)
    assert not any(value in str(service._logger.mock_calls) for value in SECRETS)


def test_botocore_validation_does_not_put_the_secret_in_the_error(cognito, post):
    """botocore quotes a value of the wrong type in its own message"""
    cognito.stub.add_response('get_client_token', {})
    service = build(cognito, **API)
    service.options.__dict__['service_client_secret'] = [SERVICE_SECRET]
    with pytest.raises(exceptions.SocaException, match='ParamValidationError') as bad:
        service.get_access_token()
    assert_no_secret(bad.value)
    post.assert_not_called()


@pytest.mark.parametrize(
    'missing', [{'service_client_id': None}, {'service_client_secret': None}]
)
def test_on_without_the_service_client_does_not_use_the_old_one(cognito, post, missing):
    with pytest.raises(exceptions.SocaException):
        build(cognito, **{**API, **missing}).get_access_token()
    post.assert_not_called()


def test_an_answer_without_a_token_is_an_error(cognito, post):
    cognito.stub.add_response('get_client_token', {})
    with pytest.raises(exceptions.SocaException, match='no access token'):
        build(cognito, **API).get_access_token()
    post.assert_not_called()


def test_on_refuses_the_refresh_token_grant(cognito, post):
    service = build(cognito, **API, refresh_token=REFRESH_TOKEN)
    with pytest.raises(exceptions.SocaException) as refused:
        service.get_access_token()
    assert_no_secret(refused.value)
    post.assert_not_called()


def test_a_domain_is_required_only_without_the_api(cognito, post):
    cognito.stub.add_response(
        'get_client_token',
        {'ClientAuthenticationResult': {'AccessToken': 'api-token', 'ExpiresIn': 60}},
    )
    no_domain = {**BASE, 'cognito_user_pool_domain_url': None}
    service = build(cognito, **{**no_domain, **API})
    assert service.get_access_token() == 'api-token'
    post.assert_not_called()
    with pytest.raises(exceptions.SocaException, match='domain_url is required'):
        build(cognito, **no_domain)


def test_the_start_check_stops_a_module_only_while_the_domain_can_serve_it(
    cognito, post
):
    # the setting is off: nothing is asked of the user pool or the domain
    build(cognito).check_service_token()

    cognito.stub.add_client_error('get_client_token', 'NotAuthorizedException')
    with pytest.raises(exceptions.SocaException) as refused:
        build(cognito, **API).check_service_token()
    assert_no_secret(refused.value)

    # with the domain gone a stopped module would serve nobody
    cognito.stub.add_client_error('get_client_token', 'NotAuthorizedException')
    build(
        cognito, **{**API, 'cognito_user_pool_domain_url': None}
    ).check_service_token()
    post.assert_not_called()


def config(**rows) -> SocaConfig:
    config = SocaConfig(config={})
    for key, value in rows.items():
        config.put(key, value)
    config.get_secret = Mock(side_effect=lambda key, required: f'{key}:{required}')
    return config


@pytest.mark.parametrize('rows', [{}, {'scheduler.service_token_api': False}])
def test_off_reads_no_service_client(rows):
    settings = config(**rows)
    assert service_token_options(settings, constants.MODULE_SCHEDULER) == {}
    settings.get_secret.assert_not_called()


def test_on_requires_the_modules_service_client():
    settings = config(**{'scheduler.service_token_api': True})
    assert service_token_options(settings, 'scheduler') == {
        'service_token_api': True,
        'service_client_id': 'scheduler.service_client_id:True',
        'service_client_secret': 'scheduler.service_client_secret:True',
    }


def test_the_validation_identity_uses_the_same_path(cognito, post, monkeypatch):
    cognito.stub.add_response(
        'get_client_token',
        {'ClientAuthenticationResult': {'AccessToken': 'api-token'}},
        {
            'ClientId': 'serviceclientmarker',
            'Secret': SERVICE_SECRET,
            'Scopes': ['cluster-manager/write'],
        },
    )
    context = MagicMock()
    context.aws().cognito_idp.return_value = cognito.client
    context.config().get_module_id.return_value = 'cluster-manager'
    context.token_service.options = TokenServiceOptions(**BASE, **API)
    invoked = MagicMock()
    monkeypatch.setattr('ideasdk.client.soca_client.SocaClient', invoked)
    from ideadatamodel import GetUserRequest

    validation_identity.invoke_cluster_manager(
        context, 'Accounts.GetUser', GetUserRequest(username='user-marker')
    )
    assert 'api-token' in str(invoked.mock_calls)
    post.assert_not_called()
