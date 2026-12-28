"""
Single sign-on the portal runs itself with an OpenID Connect provider, so the browser never
needs the user pool's public domain. The user pool still issues the session: once the provider
has vouched for the person, CognitoUserPool.sign_in_sso_user() signs the matching account in.

Every check refuses the sign-in. None falls back to the user pool domain, and no error holds a
code, a token or the client secret.
"""

import base64
import hashlib
import hmac
import re
import secrets
import time
from threading import Lock
from typing import Dict, List, NamedTuple, Optional
from urllib.parse import urlencode, urlsplit

import jwt
import requests

from ideadatamodel import constants, exceptions
from ideasdk.auth import is_idea_token_issuer
from ideasdk.auth.token_service import BLOCK_PUBLIC_ACCESS_KEY, HTTP_TIMEOUT_SECONDS
from ideasdk.context import SocaContext
from ideasdk.utils import Utils

# keys the provider publishes: a secret shared with it can never sign a token for someone else
ALGORITHMS = [
    'RS256',
    'RS384',
    'RS512',
    'PS256',
    'PS384',
    'PS512',
    'ES256',
    'ES384',
    'ES512',
    'EdDSA',
]
REQUIRED_CLAIMS = ['iss', 'aud', 'sub', 'exp', 'iat', 'nonce']
CLOCK_LEEWAY_SECONDS = 60
PROVIDER_CACHE_SECONDS = 5 * 60


class OidcProvider(NamedTuple):
    issuer: str
    client_id: str
    client_secret: str
    scopes: str
    authorize_url: str
    token_url: str
    jwks_url: str
    userinfo_url: Optional[str]


def refuse(reason: str):
    return exceptions.unauthorized_access(f'single sign-on refused: {reason}')


def signs_in_directly(config) -> bool:
    """
    whether the portal runs the sign-in itself. a cluster that signed in through the user
    pool domain before keeps doing so until the operator has confirmed that the provider
    accepts the portal's own redirect URL. SAML always needs the domain.
    """
    provider_type = config.get_string('identity-provider.cognito.sso_idp_provider_type')
    if provider_type != constants.SSO_IDP_PROVIDER_OIDC:
        return False
    if is_idea_token_issuer(config):
        return True
    if Utils.is_empty(config.get_string('identity-provider.cognito.domain_url')):
        return True
    return config.get_bool(BLOCK_PUBLIC_ACCESS_KEY, True) and config.get_bool(
        'identity-provider.cognito.sso_callback_confirmed', False
    )


def match_username(users: List[Dict], email: str, administrator: str) -> str:
    """
    the one enabled account with this email. the cluster administrator signs in with its
    password only: it is left out before counting, so a person who shares its address still
    reaches their own account, and it is never the match itself.
    """
    administrator = administrator.strip().lower()
    matches = [
        user['username']
        for user in users
        if Utils.get_value_as_bool('enabled', user, False)
        and Utils.get_value_as_string('email', user, '').strip().lower() == email
        and user['username'].strip().lower() != administrator
    ]
    if len(matches) != 1:
        raise refuse(f'{len(matches)} enabled accounts have the email address')
    return matches[0]


def linked_username(users: List[Dict], identity: str, administrator: str):
    """
    the enabled account that signed in with this provider identity before, whatever email
    either side has by now. None when no account is linked to it.
    """
    linked = [user for user in users if user.get('sso_identity') == identity]
    if not linked:
        return None
    if (
        len(linked) != 1
        or not Utils.get_value_as_bool('enabled', linked[0], False)
        or linked[0]['username'].strip().lower() == administrator.strip().lower()
    ):
        raise refuse('the account linked to this person cannot sign in')
    return linked[0]['username']


class OidcSignIn:
    def __init__(self, context: SocaContext):
        self.context = context
        self._lock = Lock()
        self._provider: Optional[OidcProvider] = None
        self._provider_until = 0.0
        self._keys: Optional[jwt.PyJWKSet] = None
        self._keys_until = 0.0

    def begin(self, state: str, redirect_uri: str) -> tuple:
        """
        :return: where the browser goes, and what the sign-in's state row keeps for the return
        """
        provider = self.provider()
        nonce = secrets.token_urlsafe(32)
        code_verifier = secrets.token_urlsafe(64)
        challenge = hashlib.sha256(code_verifier.encode()).digest()
        query = urlencode(
            {
                'response_type': 'code',
                'client_id': provider.client_id,
                'redirect_uri': redirect_uri,
                'scope': provider.scopes,
                'state': state,
                'nonce': nonce,
                'code_challenge': base64.urlsafe_b64encode(challenge)
                .rstrip(b'=')
                .decode(),
                'code_challenge_method': 'S256',
            }
        )
        joiner = '&' if urlsplit(provider.authorize_url).query else '?'
        return (
            f'{provider.authorize_url}{joiner}{query}',
            {'nonce': nonce, 'code_verifier': code_verifier},
        )

    def finish(self, authorization_code: str, sso_state: Dict) -> str:
        """
        :param sso_state: the row begin() filled, already claimed so no other request can use it
        :return: the username of the account that signs in
        """
        provider = self.provider()
        tokens = self._http(
            'token',
            'POST',
            provider.token_url,
            data={
                'grant_type': 'authorization_code',
                'code': authorization_code,
                'redirect_uri': sso_state['redirect_uri'],
                'client_id': provider.client_id,
                'client_secret': provider.client_secret,
                'code_verifier': sso_state['code_verifier'],
            },
        )
        claims = self._id_token_claims(
            provider, tokens.get('id_token'), sso_state['nonce']
        )
        administrator = self.context.config().get_string(
            'cluster.administrator_username', required=True
        )
        user_dao = self.context.accounts.user_dao
        users = Utils.scan_all(user_dao.table, {'ConsistentRead': True})
        # only sub with its issuer names a person for good: an email can be changed or
        # given to someone else, so it finds the account at the first sign-in only
        identity = f'{provider.issuer}#{claims["sub"]}'
        username = linked_username(users, identity, administrator)
        if username is not None:
            return username
        username = match_username(
            users,
            self._email(provider, claims, tokens.get('access_token')),
            administrator,
        )
        if not user_dao.link_sso_identity(username, provider.issuer, claims['sub']):
            raise refuse(f'{username} is linked to another person at the provider')
        return username

    def _id_token_claims(self, provider: OidcProvider, id_token, nonce: str) -> Dict:
        if not isinstance(id_token, str) or not id_token:
            raise refuse('the provider returned no ID token')
        reason = None
        try:
            claims = jwt.decode(
                id_token,
                self._signing_key(provider, id_token),
                algorithms=ALGORITHMS,
                audience=provider.client_id,
                issuer=provider.issuer,
                leeway=CLOCK_LEEWAY_SECONDS,
                options={'require': REQUIRED_CLAIMS},
            )
        except (jwt.PyJWTError, ValueError, TypeError) as e:
            reason = type(e).__name__
        if reason is not None:
            raise refuse(f'the ID token is not valid ({reason})')
        # for this client and no other, whatever else the token could be used with
        if claims['aud'] not in (provider.client_id, [provider.client_id]):
            raise refuse('the ID token has another audience')
        if not hmac.compare_digest(str(claims['nonce']).encode(), nonce.encode()):
            raise refuse('the ID token belongs to another sign-in')
        return claims

    def _signing_key(self, provider: OidcProvider, id_token: str):
        key_id = jwt.get_unverified_header(id_token).get('kid')
        for fresh in (False, True):
            keys = [
                key
                for key in self._jwks(provider, fresh).keys
                if key.public_key_use in (None, 'sig')
                and (key_id is None or key.key_id == key_id)
            ]
            if len(keys) == 1:
                return keys[0]
        raise jwt.InvalidKeyError('no single key')

    def _jwks(self, provider: OidcProvider, fresh: bool) -> jwt.PyJWKSet:
        with self._lock:
            if not fresh and self._keys is not None:
                if time.monotonic() < self._keys_until:
                    return self._keys
        keys = jwt.PyJWKSet.from_dict(self._http('keys', 'GET', provider.jwks_url))
        with self._lock:
            self._keys = keys
            self._keys_until = time.monotonic() + PROVIDER_CACHE_SECONDS
        return keys

    def _email(self, provider: OidcProvider, claims: Dict, access_token) -> str:
        if not claims.get('email') and provider.userinfo_url and access_token:
            info = self._http(
                'userinfo',
                'GET',
                provider.userinfo_url,
                headers={'Authorization': f'Bearer {access_token}'},
            )
            if info.get('sub') != claims['sub']:
                raise refuse('userinfo answered for another person')
            claims = {**info, 'email_verified': self._verified(claims, info)}
        email = claims.get('email')
        if not isinstance(email, str) or not email.strip() or not email.isascii():
            raise refuse('the provider sent no usable email address')
        if not self._verified(claims):
            raise refuse('the provider has not verified the email address')
        return email.strip().lower()

    @staticmethod
    def _verified(*sources: Dict) -> bool:
        # many providers leave the claim out for addresses they manage; only a no is a no
        return all(
            source.get('email_verified', True) in (True, 'true') for source in sources
        )

    def provider(self) -> OidcProvider:
        with self._lock:
            if self._provider is not None and time.monotonic() < self._provider_until:
                return self._provider
        provider = self._read_provider()
        with self._lock:
            if self._provider is None or self._provider != provider:
                self._keys = None
            self._provider = provider
            self._provider_until = time.monotonic() + PROVIDER_CACHE_SECONDS
        return provider

    def _read_provider_details_from_settings(self) -> Optional[Dict]:
        config = self.context.config()
        issuer = config.get_string(
            'identity-provider.cognito.sso_oidc_issuer'
        ) or config.get_string('identity-provider.cognito.sso_issuer')
        if Utils.is_empty(issuer):
            return None
        client_id = config.get_string(
            'identity-provider.cognito.sso_oidc_client_id'
        ) or config.get_string('identity-provider.cognito.sso_client_id')
        secret_key = (
            'identity-provider.cognito.sso_oidc_client_secret'
            if Utils.is_not_empty(
                config.get_string('identity-provider.cognito.sso_oidc_client_secret')
            )
            else 'identity-provider.cognito.sso_client_secret'
        )
        secret_ref = config.get_string(secret_key)
        client_secret = None
        if Utils.is_not_empty(secret_ref):
            if secret_ref.startswith('arn:'):
                client_secret = config.get_secret(secret_key)
            else:
                client_secret = secret_ref
        return {
            'oidc_issuer': issuer,
            'client_id': client_id,
            'client_secret': client_secret,
            'authorize_scopes': config.get_string(
                'identity-provider.cognito.sso_oidc_authorize_scopes'
            )
            or config.get_string('identity-provider.cognito.sso_authorize_scopes')
            or 'openid email',
            'authorize_url': config.get_string(
                'identity-provider.cognito.sso_oidc_authorize_url'
            ),
            'token_url': config.get_string(
                'identity-provider.cognito.sso_oidc_token_url'
            ),
            'jwks_uri': config.get_string(
                'identity-provider.cognito.sso_oidc_jwks_uri'
            ),
            'attributes_url': config.get_string(
                'identity-provider.cognito.sso_oidc_attributes_url'
            ),
        }

    def _read_provider(self) -> OidcProvider:
        config = self.context.config()
        details = self._read_provider_details_from_settings()
        if details is None:
            user_pool_id = config.get_string('identity-provider.cognito.user_pool_id')
            if Utils.is_empty(user_pool_id):
                raise refuse('the provider configuration is incomplete')
            details = (
                self.context.aws()
                .cognito_idp()
                .describe_identity_provider(
                    UserPoolId=user_pool_id,
                    ProviderName=config.get_string(
                        'identity-provider.cognito.sso_idp_provider_name',
                        required=True,
                    ),
                )['IdentityProvider']['ProviderDetails']
            )
        issuer = details.get('oidc_issuer') or ''
        urls = {
            'authorization_endpoint': details.get('authorize_url'),
            'token_endpoint': details.get('token_url'),
            'jwks_uri': details.get('jwks_uri'),
            'userinfo_endpoint': details.get('attributes_url'),
        }
        if not all(urls.values()):
            found = self._http(
                'discovery',
                'GET',
                f'{issuer.rstrip("/")}/.well-known/openid-configuration',
            )
            if str(found.get('issuer')).rstrip('/') != issuer.rstrip('/'):
                raise refuse('the provider names another issuer')
            # tokens carry the issuer as the provider writes it, trailing slash included
            issuer = found['issuer']
            urls = {name: url or found.get(name) for name, url in urls.items()}
        scopes = (details.get('authorize_scopes') or '').split()
        if 'openid' not in scopes:
            scopes.insert(0, 'openid')
        if Utils.is_any_empty(
            issuer,
            details.get('client_id'),
            details.get('client_secret'),
            urls['authorization_endpoint'],
            urls['token_endpoint'],
            urls['jwks_uri'],
        ):
            raise refuse('the provider configuration is incomplete')
        if urlsplit(urls['authorization_endpoint']).scheme != 'https':
            raise refuse('the authorization URL is not https')
        return OidcProvider(
            issuer=issuer,
            client_id=details['client_id'],
            client_secret=details['client_secret'],
            scopes=' '.join(scopes),
            authorize_url=urls['authorization_endpoint'],
            token_url=urls['token_endpoint'],
            jwks_url=urls['jwks_uri'],
            userinfo_url=urls['userinfo_endpoint'],
        )

    @staticmethod
    def _http(what: str, method: str, url: str, **request) -> Dict:
        """
        one call to the provider: https only, no redirects, JSON object or refusal. raised
        outside the handler, so what the request held is not chained to the error.
        """
        if urlsplit(url).scheme != 'https':
            raise refuse(f'the {what} URL is not https')
        result, reason = None, None
        try:
            response = requests.request(
                method,
                url,
                headers={'Accept': 'application/json', **request.pop('headers', {})},
                timeout=HTTP_TIMEOUT_SECONDS,
                allow_redirects=False,
                **request,
            )
            reason = f'HTTP {response.status_code}'
            result = response.json()
            if response.status_code == 200 and isinstance(result, dict):
                return result
        except (requests.RequestException, ValueError) as e:
            reason = reason or type(e).__name__
        # the OAuth error code, for instance invalid_client, tells the operator what to fix
        code = result.get('error') if isinstance(result, dict) else None
        if isinstance(code, str) and re.fullmatch(r'[a-z_]{1,64}', code):
            reason = f'{reason}, {code}'
        raise refuse(f'the {what} request failed ({reason})')
