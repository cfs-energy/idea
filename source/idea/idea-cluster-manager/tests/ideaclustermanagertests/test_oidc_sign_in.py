"""the single sign-on the portal runs itself: every check refuses, none falls back"""

import base64
import hashlib
import json
import time
import traceback
from types import SimpleNamespace
from unittest.mock import MagicMock
from urllib.parse import parse_qs, urlparse

import jwt
import pytest
import requests
from cryptography.hazmat.primitives.asymmetric import rsa

from ideaclustermanager.app.accounts import oidc_sign_in
from ideaclustermanager.app.accounts.cognito_user_pool import (
    CognitoUserPool,
    CognitoUserPoolOptions,
)
from ideaclustermanager.app.accounts.oidc_sign_in import (
    OidcSignIn,
    match_username,
    signs_in_directly,
)
from ideadatamodel import constants, errorcodes, exceptions
from ideasdk.config.soca_config import SocaConfig
from ideasdk.utils import Utils

ISSUER = 'https://idp.example.com'
REDIRECT = 'https://portal.example.com/sso/oauth2/callback'
CLIENT_SECRET, CODE, ACCESS_TOKEN = 's' * 24, 'code-marker', 'access-marker'
STATE = {'nonce': 'nonce-marker', 'code_verifier': 'v' * 43, 'redirect_uri': REDIRECT}
DETAILS = {
    'client_id': 'client',
    'client_secret': CLIENT_SECRET,
    'oidc_issuer': ISSUER,
    'authorize_scopes': 'openid email',
    'authorize_url': f'{ISSUER}/authorize',
    'token_url': f'{ISSUER}/token',
    'jwks_uri': f'{ISSUER}/keys',
    'attributes_url': f'{ISSUER}/userinfo',
}
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
OTHER_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)


def jwk(key, kid='k1'):
    return {
        **json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key())),
        'kid': kid,
        'use': 'sig',
    }


def user(username, email='person@example.com', enabled=True):
    return {'username': username, 'email': email, 'enabled': enabled}


@pytest.fixture
def idp(monkeypatch):
    """a provider whose answers a test can change, and the sign-in that asks it"""
    now = int(time.time())
    state = SimpleNamespace(
        details=dict(DETAILS),
        claims={
            'iss': ISSUER,
            'aud': 'client',
            'sub': 'subject',
            'iat': now,
            'exp': now + 300,
            'nonce': STATE['nonce'],
            'email': 'Person@Example.com',
        },
        key=KEY,
        algorithm='RS256',
        kid='k1',
        id_token=None,
        keys=[jwk(KEY)],
        userinfo={},
        discovery={},
        status=200,
        token_error=None,
        users=[user('person'), user('someone', 'someone@example.com')],
        requests=[],
    )

    def respond(method, url, **request):
        state.requests.append((method, url, request))
        assert request['allow_redirects'] is False and request['timeout']
        path = urlparse(url).path
        body = {'/userinfo': state.userinfo, '/keys': {'keys': state.keys}}.get(path)
        status = 200
        if path == '/.well-known/openid-configuration':
            body = state.discovery
        if path == '/token':
            status = state.status
            token = state.id_token or jwt.encode(
                state.claims,
                state.key,
                algorithm=state.algorithm,
                headers={'kid': state.kid},
            )
            body = state.token_error or {
                'id_token': token,
                'access_token': ACCESS_TOKEN,
            }
        response = MagicMock(status_code=status)
        response.json.return_value = body
        return response

    monkeypatch.setattr(oidc_sign_in.requests, 'request', respond)
    monkeypatch.setattr(Utils, 'scan_all', lambda table, request: state.users)
    context = MagicMock()
    context.config.return_value = SocaConfig(
        {
            'cluster': {'administrator_username': 'clusteradmin'},
            'identity-provider': {
                'cognito': {'user_pool_id': 'pool', 'sso_idp_provider_name': 'idp'}
            },
        }
    )
    context.aws().cognito_idp().describe_identity_provider.side_effect = lambda **_: {
        'IdentityProvider': {'ProviderDetails': state.details}
    }
    state.sign_in = OidcSignIn(context)
    state.finish = lambda: state.sign_in.finish(CODE, dict(STATE))
    return state


def refused(idp, match):
    with pytest.raises(exceptions.SocaException, match=match) as error:
        idp.finish()
    assert error.value.error_code == errorcodes.UNAUTHORIZED_ACCESS
    seen, cause = ''.join(traceback.format_exception(error.value)), error.value
    while cause is not None:
        seen += repr(cause)
        cause = cause.__cause__ or cause.__context__
    for value in (CLIENT_SECRET, CODE, ACCESS_TOKEN, STATE['code_verifier']):
        assert value not in seen


def test_the_browser_is_sent_with_pkce_a_nonce_and_the_state(idp):
    url, kept = idp.sign_in.begin('state-marker', REDIRECT)
    query = {k: v[0] for k, v in parse_qs(urlparse(url).query).items()}
    assert url.startswith(f'{ISSUER}/authorize?')
    digest = hashlib.sha256(kept['code_verifier'].encode()).digest()
    assert query == {
        'response_type': 'code',
        'client_id': 'client',
        'redirect_uri': REDIRECT,
        'scope': 'openid email',
        'state': 'state-marker',
        'nonce': kept['nonce'],
        'code_challenge': base64.urlsafe_b64encode(digest).rstrip(b'=').decode(),
        'code_challenge_method': 'S256',
    }
    # the verifier stays here, and every sign-in has its own values
    assert kept['code_verifier'] not in url and len(kept['code_verifier']) >= 43
    again = idp.sign_in.begin('state-marker', REDIRECT)[1]
    assert again['nonce'] != kept['nonce']
    assert again['code_verifier'] != kept['code_verifier']


def test_a_valid_sign_in_finds_the_account_by_email(idp):
    assert idp.finish() == 'person'
    method, url, request = idp.requests[0]
    assert (method, url) == ('POST', f'{ISSUER}/token')
    assert request['data']['code_verifier'] == STATE['code_verifier']
    assert request['data']['redirect_uri'] == REDIRECT


@pytest.mark.parametrize(
    'claims, match',
    [
        ({'iss': 'https://other.example.com'}, 'InvalidIssuerError'),
        ({'iss': f'{ISSUER}/'}, 'InvalidIssuerError'),
        ({'aud': 'another-client'}, 'InvalidAudienceError'),
        ({'aud': ['client', 'another-client']}, 'another audience'),
        ({'exp': 1}, 'ExpiredSignatureError'),
        ({'iat': int(time.time()) + 3600}, 'ImmatureSignatureError'),
        ({'nonce': 'other-nonce'}, 'another sign-in'),
        ({'nonce': None}, 'MissingRequiredClaimError'),
        ({'exp': None}, 'MissingRequiredClaimError'),
        ({'sub': None}, 'MissingRequiredClaimError'),
        ({'email_verified': False}, 'not verified'),
        ({'email_verified': 'false'}, 'not verified'),
        ({'email': 'pers\u00f6n@example.com'}, 'no usable email'),
        ({'email': 'nobody@example.com'}, '0 enabled accounts'),
    ],
)
def test_an_id_token_that_fails_a_check_is_refused(idp, claims, match):
    idp.claims = {k: v for k, v in {**idp.claims, **claims}.items() if v is not None}
    refused(idp, match)


@pytest.mark.parametrize('case', ['HS256', 'none', 'other key', 'unknown key', 'text'])
def test_only_the_providers_own_key_signs(idp, case):
    if case == 'HS256':
        idp.key, idp.algorithm = CLIENT_SECRET.ljust(32, 's'), 'HS256'
    elif case == 'none':
        idp.key, idp.algorithm = None, 'none'
    elif case == 'other key':
        idp.key = OTHER_KEY
    elif case == 'unknown key':
        idp.kid = 'k2'
    else:
        idp.id_token = 'not-a-token'
    refused(idp, 'the ID token is not valid')


def test_a_new_provider_key_is_fetched_once_it_signs(idp):
    assert idp.finish() == 'person'
    idp.key, idp.kid, idp.keys = OTHER_KEY, 'k2', [jwk(OTHER_KEY, 'k2')]
    assert idp.finish() == 'person'


def test_an_email_only_userinfo_holds_must_be_the_same_persons(idp):
    del idp.claims['email']
    idp.userinfo = {'sub': 'subject', 'email': 'person@example.com'}
    assert idp.finish() == 'person'
    idp.userinfo['email_verified'] = False
    refused(idp, 'not verified')
    idp.userinfo = {'sub': 'another', 'email': 'person@example.com'}
    refused(idp, 'another person')
    idp.userinfo = {'sub': 'subject'}
    refused(idp, 'no usable email')


def test_a_refused_token_request_names_the_error_and_no_secret(idp):
    idp.status = 401
    idp.token_error = {
        'error': 'invalid_client',
        'error_description': f'{CLIENT_SECRET} {CODE}',
    }
    refused(idp, r'HTTP 401, invalid_client')
    # a redirect is not followed
    idp.status, idp.token_error = 302, {}
    refused(idp, 'HTTP 302')


def test_a_failed_request_does_not_chain_what_it_sent(idp, monkeypatch):
    def fail(method, url, **request):
        raise requests.ConnectionError(f'{request}')

    monkeypatch.setattr(oidc_sign_in.requests, 'request', fail)
    refused(idp, 'ConnectionError')


@pytest.mark.parametrize('name', ['token_url', 'jwks_uri', 'authorize_url'])
def test_every_provider_url_is_https(idp, name):
    idp.details[name] = DETAILS[name].replace('https', 'http')
    refused(idp, 'https|not valid')


def test_discovery_fills_what_the_provider_settings_leave_out(idp):
    idp.details = {k: DETAILS[k] for k in ('client_id', 'client_secret', 'oidc_issuer')}
    idp.discovery = {
        'issuer': ISSUER,
        'authorization_endpoint': DETAILS['authorize_url'],
        'token_endpoint': DETAILS['token_url'],
        'jwks_uri': DETAILS['jwks_uri'],
    }
    assert idp.finish() == 'person'


def test_discovery_that_names_another_issuer_is_refused(idp):
    idp.details = {k: DETAILS[k] for k in ('client_id', 'client_secret', 'oidc_issuer')}
    idp.discovery = {'issuer': 'https://other.example.com'}
    refused(idp, 'another issuer')


def test_a_person_who_shares_the_administrators_email_gets_their_own_account():
    users = [user('ClusterAdmin'), user('person')]
    assert match_username(users, 'person@example.com', 'clusteradmin') == 'person'


@pytest.mark.parametrize(
    'users, count',
    [
        # the administrator is never reachable, not even as the only match
        ([user('clusteradmin')], 0),
        ([user('ClusterAdmin')], 0),
        ([user('person', enabled=False)], 0),
        ([], 0),
        ([user('person'), user('second', 'PERSON@example.com')], 2),
        ([user('clusteradmin'), user('person'), user('second')], 2),
    ],
)
def test_anything_but_one_account_is_refused(users, count):
    with pytest.raises(exceptions.SocaException, match=f'{count} enabled accounts'):
        match_username(users, 'person@example.com', 'clusteradmin')


@pytest.mark.parametrize(
    'provider_type, domain, block, confirmed, direct',
    [
        ('OIDC', None, None, None, True),
        # an upgraded cluster keeps the domain sign-in until the operator confirms
        ('OIDC', 'https://auth', None, None, False),
        ('OIDC', 'https://auth', None, True, True),
        ('OIDC', 'https://auth', True, True, True),
        ('OIDC', 'https://auth', False, True, False),
        ('SAML', 'https://auth', None, True, False),
        ('SAML', None, None, True, False),
    ],
)
def test_when_the_portal_runs_the_sign_in(
    provider_type, domain, block, confirmed, direct
):
    assert constants.SSO_IDP_PROVIDER_OIDC == 'OIDC'
    rows = {
        'sso_idp_provider_type': provider_type,
        'domain_url': domain,
        'block_public_access': block,
        'sso_callback_confirmed': confirmed,
    }
    config = SocaConfig(
        {
            'identity-provider': {
                'cognito': {k: v for k, v in rows.items() if v is not None}
            }
        }
    )
    assert signs_in_directly(config) is direct


@pytest.fixture
def pool():
    context = MagicMock()
    config = SocaConfig(
        {
            'cluster': {'administrator_username': 'clusteradmin'},
            'identity-provider': {
                'cognito': {'sso_client_id': 'client', 'sso_enabled': True}
            },
        }
    )
    config.get_secret = lambda key, required: (
        'key' if key.endswith('sso_challenge_secret_arn') else CLIENT_SECRET
    )
    context.config.return_value = config
    client = context.aws().cognito_idp()
    client.admin_initiate_auth.return_value = {
        'ChallengeName': 'CUSTOM_CHALLENGE',
        'ChallengeParameters': {'nonce': 'nonce'},
        'Session': 'session',
    }
    client.admin_respond_to_auth_challenge.return_value = {
        'AuthenticationResult': {'AccessToken': 'access', 'ExpiresIn': 3600}
    }
    pool = CognitoUserPool(
        context,
        CognitoUserPoolOptions(
            user_pool_id='pool',
            admin_group_name='admins',
            client_id='local-client',
            client_secret='l' * 24,
        ),
    )
    found = SimpleNamespace(UserStatus='CONFIRMED')
    pool.admin_get_user = lambda username, use_cache=True: found
    return SimpleNamespace(pool=pool, client=client, found=found)


def test_the_challenge_answer_matches_the_triggers():
    # sso-challenge.test.ts in ideactl pins the same value for the trigger's own code
    answer = CognitoUserPool.sso_challenge_answer('key', 'nonce', 'Alice', 'client')
    assert answer == '1990dcbaf70d2f7ec111fc9cb5fb8c7426b6d93be2caa1947ba77da989c6e198'


def test_the_user_pool_session_is_for_the_sso_client_only(pool):
    assert pool.pool.sign_in_sso_user('alice').access_token == 'access'
    begin = pool.client.admin_initiate_auth.call_args.kwargs
    assert (begin['AuthFlow'], begin['ClientId']) == ('CUSTOM_AUTH', 'client')
    answer = pool.client.admin_respond_to_auth_challenge.call_args.kwargs
    assert answer['ClientId'] == 'client'
    assert answer['ChallengeResponses']['ANSWER'] == (
        '1990dcbaf70d2f7ec111fc9cb5fb8c7426b6d93be2caa1947ba77da989c6e198'
    )
    pool.client.admin_set_user_password.assert_not_called()


@pytest.mark.parametrize('username', ['clusteradmin', 'ClusterAdmin'])
def test_the_administrator_gets_no_session_through_single_sign_on(pool, username):
    with pytest.raises(exceptions.SocaException):
        pool.pool.sign_in_sso_user(username)
    pool.client.admin_initiate_auth.assert_not_called()
    pool.client.admin_set_user_password.assert_not_called()


def test_an_account_that_never_set_a_password_can_still_sign_in(pool):
    pool.found.UserStatus = 'FORCE_CHANGE_PASSWORD'
    pool.pool.sign_in_sso_user('alice')
    pool.pool.sign_in_sso_user('alice')
    first, second = pool.client.admin_set_user_password.call_args_list
    assert first.kwargs['Permanent'] is True
    assert first.kwargs['Password'] != second.kwargs['Password']


def test_a_pool_without_the_trigger_or_that_says_no_is_a_refusal(pool):
    pool.client.admin_respond_to_auth_challenge.return_value = {}
    with pytest.raises(exceptions.SocaException):
        pool.pool.sign_in_sso_user('alice')
    pool.client.admin_initiate_auth.return_value = {'ChallengeName': 'NEW_PASSWORD'}
    with pytest.raises(exceptions.SocaException):
        pool.pool.sign_in_sso_user('alice')


def test_after_the_first_sign_in_the_email_finds_nobody_elses_account(idp, context):
    dao = context.accounts.user_dao
    for name in ('linkone', 'linktwo'):
        dao.create_user(user(name, f'{name}@example.com'))
    idp.sign_in.context.accounts.user_dao = dao

    def sign_in(subject, email):
        idp.claims.update(sub=subject, email=email)
        idp.users = [dao.get_user('linkone'), dao.get_user('linktwo')]
        return idp.finish()

    assert sign_in('one', 'linkone@example.com') == 'linkone'
    assert dao.get_user('linkone')['sso_identity'] == f'{ISSUER}#one'
    # someone else who is given that address does not get the account
    with pytest.raises(exceptions.SocaException, match='linked to another person'):
        sign_in('two', 'linkone@example.com')
    assert sign_in('two', 'linktwo@example.com') == 'linktwo'
    # a person whose address changes keeps their account, and gets no second one
    assert sign_in('one', 'linktwo@example.com') == 'linkone'
    # a disabled account is refused, not looked up again by email
    dao.update_user({'username': 'linkone', 'enabled': False})
    with pytest.raises(exceptions.SocaException, match='cannot sign in'):
        sign_in('one', 'linktwo@example.com')
    # cleared by an administrator: the next sign-in links again
    dao.update_user({'username': 'linkone', 'enabled': True, 'sso_identity': None})
    assert sign_in('new', 'linkone@example.com') == 'linkone'
    # another issuer: the cluster changed provider, so its people link again
    dao.update_user({'username': 'linkone', 'sso_identity': 'https://old#one'})
    assert sign_in('three', 'linkone@example.com') == 'linkone'
    assert dao.get_user('linkone')['sso_identity'] == f'{ISSUER}#three'


def test_a_new_email_or_an_enable_lets_the_account_be_linked_again(context):
    from ideadatamodel import User

    accounts = context.accounts
    accounts.create_user(User(username='relink', email='relink@example.com'))
    assert accounts.user_dao.link_sso_identity('relink', ISSUER, 'one')
    assert not accounts.user_dao.link_sso_identity('relink', ISSUER, 'two')
    accounts.modify_user(User(username='relink', email='relink2@example.com'))
    assert accounts.user_dao.link_sso_identity('relink', ISSUER, 'two')
    accounts.disable_user('relink')
    # still linked while disabled
    assert not accounts.user_dao.link_sso_identity('relink', ISSUER, 'three')
    accounts.enable_user('relink')
    assert accounts.user_dao.link_sso_identity('relink', ISSUER, 'three')
