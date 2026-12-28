#  Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
#
#  Licensed under the Apache License, Version 2.0 (the "License"). You may not use this file except in compliance
#  with the License. A copy of the License is located at
#
#      http://www.apache.org/licenses/LICENSE-2.0
#
#  or in the 'license' file accompanying this file. This file is distributed on an 'AS IS' BASIS, WITHOUT WARRANTIES
#  OR CONDITIONS OF ANY KIND, express or implied. See the License for the specific language governing permissions
#  and limitations under the License.

import base64
import hashlib
import hmac
import json
import secrets
import time
import uuid
from typing import Callable, Dict, List, Optional, Tuple
from urllib.parse import urlparse

import botocore.exceptions
from cryptography.hazmat.primitives import serialization
from sanic.response import json as sanic_json

from ideadatamodel import (
    AuthResult,
    InitiateAuthResult,
    IssueServiceTokenRequest,
    IssueServiceTokenResult,
    constants,
    exceptions,
)
from ideasdk.auth.idea_service_token import (
    is_idea_token_issuer,
    user_groups_from_accounts,
)
from ideasdk.auth.token_service import IDEA_ISSUER_KEY, IDEA_PUBLIC_KEYS_KEY
from ideasdk.context import SocaContext
from ideasdk.utils import Utils

from ideaclustermanager.app.accounts.auth_utils import AuthUtils
from ideaclustermanager.app.accounts.db.session_dao import SessionDAO
from ideaclustermanager.app.accounts.db.user_dao import UserDAO


IDEA_SIGNING_KEY_ARN_KEY = 'identity-provider.idea.signing_key_arn'
IDEA_SIGNING_KEY_ID_KEY = 'identity-provider.idea.signing_key_id'
REFRESH_TOKEN_PREFIX = 'idr_'
ACCESS_TOKEN_TTL_SECONDS = 3600
KMS_SIGNING_ALGORITHM = 'RSASSA_PKCS1_V1_5_SHA_256'

PUBLIC_JWK_FIELDS = ('kty', 'kid', 'use', 'alg', 'n', 'e', 'crv', 'x', 'y')


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b'=').decode('ascii')


def _int_to_b64url(value: int) -> str:
    length = max(1, (value.bit_length() + 7) // 8)
    return _b64url(value.to_bytes(length, 'big'))


def extract_public_jwks(config) -> Dict:
    """
    Read identity-provider.idea.public_keys and return only public JWK fields.
    """
    raw = config.get_string(IDEA_PUBLIC_KEYS_KEY)
    if Utils.is_empty(raw):
        return {'keys': []}
    try:
        parsed = json.loads(raw)
    except (ValueError, TypeError):
        return {'keys': []}
    keys = parsed.get('keys') if isinstance(parsed, dict) else None
    if not isinstance(keys, list):
        return {'keys': []}
    public_keys = []
    for key in keys:
        if not isinstance(key, dict):
            continue
        filtered = {k: key[k] for k in PUBLIC_JWK_FIELDS if k in key}
        if filtered.get('kty'):
            public_keys.append(filtered)
    return {'keys': public_keys}


def register_jwks_routes(context: SocaContext, server) -> None:
    """
    Serve the public JWKS document at <issuer>/.well-known/jwks.json with no auth.
    """

    async def jwks_handler(_request):
        return sanic_json(
            extract_public_jwks(context.config()),
            headers={'Cache-Control': 'public, max-age=300'},
        )

    paths = ['/.well-known/jwks.json']
    module_id = context.module_id()
    if Utils.is_not_empty(module_id):
        paths.append(f'/{module_id.strip("/")}/.well-known/jwks.json')

    issuer = context.config().get_string(IDEA_ISSUER_KEY)
    if Utils.is_not_empty(issuer):
        issuer_path = urlparse(issuer).path.rstrip('/')
        if issuer_path:
            paths.append(f'{issuer_path}/.well-known/jwks.json')

    seen = set()
    for index, path in enumerate(paths):
        if path in seen:
            continue
        seen.add(path)
        server.http_app.add_route(
            jwks_handler,
            path,
            methods=['GET'],
            name=f'idea_jwks_{index}',
        )


class IdeaTokenIssuer:
    """
    Issues IDEA RS256 access tokens via AWS KMS, manages refresh sessions in
    <cluster>.accounts.sessions, and serves Auth.IssueServiceToken.
    """

    def __init__(
        self,
        context: SocaContext,
        user_dao: UserDAO,
        session_dao: SessionDAO,
        logger=None,
    ):
        self.context = context
        self.user_dao = user_dao
        self.session_dao = session_dao
        self.logger = logger or context.logger('idea-token-issuer')
        self._kms_kid_cache: Dict[str, str] = {}

    def _issuer_url(self) -> str:
        issuer = self.context.config().get_string(IDEA_ISSUER_KEY)
        if Utils.is_empty(issuer):
            raise exceptions.general_exception(f'{IDEA_ISSUER_KEY} is not configured')
        return issuer

    def _signing_key_arn(self) -> str:
        key_arn = self.context.config().get_string(IDEA_SIGNING_KEY_ARN_KEY)
        if Utils.is_empty(key_arn):
            raise exceptions.general_exception(
                f'{IDEA_SIGNING_KEY_ARN_KEY} is not configured'
            )
        return key_arn

    def _resolve_signing_kid(self, key_arn: str) -> str:
        config = self.context.config()
        jwks = extract_public_jwks(config)
        rsa_keys = [
            key
            for key in jwks['keys']
            if key.get('kty') == 'RSA' and Utils.is_not_empty(key.get('kid'))
        ]
        if not rsa_keys:
            raise exceptions.general_exception(
                f'{IDEA_PUBLIC_KEYS_KEY} has no RSA signing key'
            )

        arn_key_id = key_arn.rsplit('/', 1)[-1] if '/' in key_arn else key_arn
        for key in rsa_keys:
            if key['kid'] == arn_key_id:
                return key['kid']

        explicit_kid = config.get_string(IDEA_SIGNING_KEY_ID_KEY)
        if Utils.is_not_empty(explicit_kid):
            for key in rsa_keys:
                if key['kid'] == explicit_kid:
                    return key['kid']

        if len(rsa_keys) == 1:
            return rsa_keys[0]['kid']

        cached = self._kms_kid_cache.get(key_arn)
        if cached and any(key['kid'] == cached for key in rsa_keys):
            return cached

        try:
            pub = self.context.aws().kms().get_public_key(KeyId=key_arn)
            public_key = serialization.load_der_public_key(pub['PublicKey'])
            numbers = public_key.public_numbers()
            n_b64 = _int_to_b64url(numbers.n)
            e_b64 = _int_to_b64url(numbers.e)
            for key in rsa_keys:
                if key.get('n') == n_b64 and key.get('e') == e_b64:
                    self._kms_kid_cache[key_arn] = key['kid']
                    return key['kid']
        except Exception as exc:
            self.logger.error(
                f'Unable to match KMS signing key to {IDEA_PUBLIC_KEYS_KEY}: '
                f'{type(exc).__name__}'
            )

        raise exceptions.general_exception(
            f'No key in {IDEA_PUBLIC_KEYS_KEY} matches {IDEA_SIGNING_KEY_ARN_KEY}'
        )

    def _sign_jwt(self, claims: Dict) -> str:
        key_arn = self._signing_key_arn()
        kid = self._resolve_signing_kid(key_arn)
        header = {'alg': 'RS256', 'typ': 'JWT', 'kid': kid}
        header_b64 = _b64url(json.dumps(header, separators=(',', ':')).encode('utf-8'))
        payload_b64 = _b64url(json.dumps(claims, separators=(',', ':')).encode('utf-8'))
        signing_input = f'{header_b64}.{payload_b64}'.encode('ascii')
        digest = hashlib.sha256(signing_input).digest()

        try:
            response = (
                self.context.aws()
                .kms()
                .sign(
                    KeyId=key_arn,
                    Message=digest,
                    MessageType='DIGEST',
                    SigningAlgorithm=KMS_SIGNING_ALGORITHM,
                )
            )
            signature = response['Signature']
        except (
            botocore.exceptions.ClientError,
            botocore.exceptions.BotoCoreError,
            KeyError,
        ) as exc:
            code = (
                exc.response.get('Error', {}).get('Code', type(exc).__name__)
                if isinstance(exc, botocore.exceptions.ClientError)
                else type(exc).__name__
            )
            self.logger.error(f'KMS token signing failed: {code}')
            raise exceptions.general_exception(
                'Unable to sign token right now. Try again.'
            ) from None

        return f'{header_b64}.{payload_b64}.{_b64url(signature)}'

    def _user_client_id(self, sso: bool) -> str:
        config = self.context.config()
        if sso:
            sso_id = config.get_string('identity-provider.cognito.sso_client_id')
            if Utils.is_not_empty(sso_id):
                return sso_id
            return f'{self.context.module_id()}-sso'
        module_id = self.context.module_id() or constants.MODULE_CLUSTER_MANAGER
        return module_id

    def _refresh_validity_seconds(self, sso: bool) -> int:
        default_hours = 12 if sso else 24
        hours = self.context.config().get_int(
            'cluster-manager.oauth2_client.refresh_token_validity_hours',
            default=default_hours,
        )
        if hours is None or hours < 1:
            hours = default_hours
        return int(hours) * 3600

    def _mint_user_tokens(
        self,
        *,
        user: Dict,
        auth_time: int,
        sso: bool,
        now: int,
        max_exp: Optional[int] = None,
    ) -> Tuple[str, str, int]:
        exp = now + ACCESS_TOKEN_TTL_SECONDS
        if max_exp is not None:
            exp = min(exp, int(max_exp))
        if exp <= now:
            raise exceptions.unauthorized_access('Session window has ended')

        username = AuthUtils.sanitize_username(user['username'])
        issuer = self._issuer_url()
        client_id = self._user_client_id(sso=sso)
        groups = user_groups_from_accounts(self.context, user)

        access_claims = {
            'iss': issuer,
            'iat': now,
            'exp': exp,
            'auth_time': int(auth_time),
            'jti': str(uuid.uuid4()),
            'token_use': 'access',
            'username': username,
            'cognito:groups': groups,
            'client_id': client_id,
        }
        access_token = self._sign_jwt(access_claims)

        id_claims = {
            'iss': issuer,
            'aud': client_id,
            'sub': username,
            'cognito:username': username,
            'email': Utils.get_value_as_string('email', user, ''),
            'email_verified': True,
            'custom:cluster_name': self.context.cluster_name(),
            'custom:aws_region': self.context.aws().aws_region(),
            'iat': now,
            'exp': exp,
            'auth_time': int(auth_time),
            'jti': str(uuid.uuid4()),
            'token_use': 'id',
        }
        if user.get('password_last_set') is not None:
            id_claims['custom:password_last_set'] = str(user['password_last_set'])
        if user.get('password_max_age') is not None:
            id_claims['custom:password_max_age'] = str(user['password_max_age'])
        id_token = self._sign_jwt(id_claims)

        return access_token, id_token, exp - now

    def issue_user_session(
        self,
        *,
        user: Dict,
        sso: bool = False,
        max_exp: Optional[int] = None,
    ) -> AuthResult:
        now = int(time.time())
        session_expires = now + self._refresh_validity_seconds(sso=sso)
        if max_exp is not None:
            session_expires = min(session_expires, int(max_exp))
        if session_expires <= now:
            raise exceptions.unauthorized_access('Session window has ended')

        access_token, id_token, expires_in = self._mint_user_tokens(
            user=user,
            auth_time=now,
            sso=sso,
            now=now,
            max_exp=session_expires,
        )

        # 256 random bits with prefix idr_; raw token is never stored in DynamoDB
        refresh_token = f'{REFRESH_TOKEN_PREFIX}{secrets.token_urlsafe(32)}'
        self.session_dao.create_session(
            refresh_token=refresh_token,
            username=AuthUtils.sanitize_username(user['username']),
            auth_time=now,
            sso=sso,
            expires=session_expires,
        )

        return AuthResult(
            access_token=access_token,
            id_token=id_token,
            refresh_token=refresh_token,
            expires_in=expires_in,
            token_type='Bearer',
        )

    def refresh_access_token(
        self,
        *,
        username: str,
        refresh_token: str,
        sso: bool = False,
        max_exp: Optional[int] = None,
    ) -> InitiateAuthResult:
        refused = 'Refresh token invalid or expired'
        if Utils.is_empty(refresh_token) or not refresh_token.startswith(
            REFRESH_TOKEN_PREFIX
        ):
            raise exceptions.unauthorized_access(refused)

        session = self.session_dao.get_session(refresh_token)
        if session is None:
            raise exceptions.unauthorized_access(refused)

        now = int(time.time())
        session_expires = int(session.get('expires') or 0)
        if session_expires <= now:
            raise exceptions.unauthorized_access(refused)

        if bool(session.get('sso', False)) != bool(sso):
            raise exceptions.unauthorized_access(refused)

        session_username = AuthUtils.sanitize_username(
            Utils.get_value_as_string('username', session, '')
        )
        if Utils.is_empty(session_username):
            raise exceptions.unauthorized_access(refused)
        if Utils.is_not_empty(username):
            if AuthUtils.sanitize_username(username) != session_username:
                raise exceptions.unauthorized_access(refused)

        user = self.user_dao.get_user(session_username)
        if user is None or not Utils.get_value_as_bool('enabled', user, False):
            raise exceptions.unauthorized_access(refused)

        auth_time = int(session.get('auth_time') or 0)
        created_on_ms = int(user.get('created_on') or 0)
        revoked_on_ms = int(user.get('sessions_revoked_on') or 0)
        if created_on_ms and auth_time < created_on_ms // 1000:
            raise exceptions.unauthorized_access(refused)
        if revoked_on_ms and auth_time * 1000 < revoked_on_ms:
            raise exceptions.unauthorized_access(refused)

        effective_max_exp = session_expires
        if max_exp is not None:
            effective_max_exp = min(effective_max_exp, int(max_exp))
        if effective_max_exp <= now:
            raise exceptions.unauthorized_access(refused)

        access_token, id_token, expires_in = self._mint_user_tokens(
            user=user,
            auth_time=auth_time,
            sso=sso,
            now=now,
            max_exp=effective_max_exp,
        )
        return InitiateAuthResult(
            auth=AuthResult(
                access_token=access_token,
                id_token=id_token,
                expires_in=expires_in,
                token_type='Bearer',
            )
        )

    def revoke_refresh_token(self, refresh_token: str) -> None:
        if Utils.is_empty(refresh_token):
            return
        self.session_dao.delete_session(refresh_token)

    def _default_module_scopes(
        self, module_id: str, module_name: str, cm_module_id: str
    ) -> List[str]:
        if module_name == constants.MODULE_CLUSTER_MANAGER:
            return [f'{module_id}/read', f'{module_id}/write']
        if module_name == constants.MODULE_SCHEDULER:
            return [
                f'{module_id}/read',
                f'{module_id}/write',
                f'{cm_module_id}/read',
                f'{cm_module_id}/write',
            ]
        if module_name == constants.MODULE_VIRTUAL_DESKTOP_CONTROLLER:
            return [
                f'{module_id}/read',
                f'{module_id}/write',
                f'{cm_module_id}/read',
                f'{cm_module_id}/write',
                'dcv-session-manager/sm_scope',
            ]
        return []

    def _configured_service_clients(self) -> List[Tuple[str, str, List[str]]]:
        """
        Return (client_id, client_secret, allowed_scopes) for every configured module
        client from cluster settings. Scopes come only from settings, never the request.
        """
        config = self.context.config()
        modules = []
        try:
            modules = list(self.context.get_cluster_modules() or [])
        except Exception:
            modules = []

        cm_module_id = self.context.module_id() or constants.MODULE_CLUSTER_MANAGER
        for module in modules:
            if module.get('name') == constants.MODULE_CLUSTER_MANAGER and module.get(
                'module_id'
            ):
                cm_module_id = module['module_id']
                break

        known_module_ids = {}
        for module in modules:
            mid = module.get('module_id')
            mname = module.get('name')
            if mid:
                known_module_ids[mid] = mname or mid

        clients: List[Tuple[str, str, List[str]]] = []
        seen_pairs = set()

        for module_id, module_name in known_module_ids.items():
            configured_scopes = config.get_list(
                f'{module_id}.service_client_scopes', default=None
            )
            if not configured_scopes:
                scopes_str = config.get_string(f'{module_id}.service_client_scopes')
                if Utils.is_not_empty(scopes_str):
                    configured_scopes = scopes_str.split()
            allowed_scopes = (
                [s for s in configured_scopes if isinstance(s, str) and s.strip()]
                if configured_scopes
                else self._default_module_scopes(module_id, module_name, cm_module_id)
            )
            if not allowed_scopes:
                continue

            for id_key, secret_key in (
                (
                    f'{module_id}.service_client_id',
                    f'{module_id}.service_client_secret',
                ),
                (f'{module_id}.client_id', f'{module_id}.client_secret'),
            ):
                if Utils.is_empty(config.get_string(id_key)) or Utils.is_empty(
                    config.get_string(secret_key)
                ):
                    continue
                try:
                    cid = config.get_secret(id_key)
                    csecret = config.get_secret(secret_key)
                except Exception as exc:
                    self.logger.warning(
                        f'Could not read service client secret for {module_id}: '
                        f'{type(exc).__name__}'
                    )
                    continue
                if Utils.is_any_empty(cid, csecret):
                    continue
                pair = (cid, module_id)
                if pair in seen_pairs:
                    continue
                seen_pairs.add(pair)
                clients.append((cid, csecret, allowed_scopes))

        return clients

    def issue_service_token(
        self,
        request: IssueServiceTokenRequest,
        source: Optional[str] = None,
        rate_limiter: Optional[Callable[..., bool]] = None,
    ) -> IssueServiceTokenResult:
        if not is_idea_token_issuer(self.context.config()):
            raise exceptions.unauthorized_access('Service token issuer is not enabled')

        refused = 'Invalid client credentials'
        client_id = request.client_id or ''
        client_secret = request.client_secret or ''
        rate_key = f'service:{client_id.strip()[:128]}'

        if rate_limiter is not None and rate_limiter(
            rate_key, source, include_all_sources=False
        ):
            raise exceptions.unauthorized_access(refused)

        if Utils.is_any_empty(client_id, client_secret):
            if rate_limiter is not None:
                rate_limiter(rate_key, source, count=True, include_all_sources=False)
            raise exceptions.unauthorized_access(refused)

        matched_scopes: Optional[List[str]] = None
        secret_ok = False
        for (
            candidate_id,
            candidate_secret,
            allowed_scopes,
        ) in self._configured_service_clients():
            # as bytes: compare_digest raises on text that is not ASCII
            id_matches = hmac.compare_digest(client_id.encode(), candidate_id.encode())
            secret_matches = hmac.compare_digest(
                client_secret.encode(), candidate_secret.encode()
            )
            if id_matches and secret_matches:
                matched_scopes = allowed_scopes
                secret_ok = True

        if not secret_ok or matched_scopes is None:
            if rate_limiter is not None:
                rate_limiter(rate_key, source, count=True, include_all_sources=False)
            raise exceptions.unauthorized_access(refused)

        requested_scopes = request.scopes
        if requested_scopes:
            normalized: List[str] = []
            for item in requested_scopes:
                if not isinstance(item, str) or not item.strip():
                    raise exceptions.unauthorized_access(
                        'Requested scope is not allowed for this client'
                    )
                for part in item.split():
                    if part not in normalized:
                        normalized.append(part)
            allowed_set = set(matched_scopes)
            if any(scope not in allowed_set for scope in normalized):
                raise exceptions.unauthorized_access(
                    'Requested scope is not allowed for this client'
                )
            granted_scopes = normalized
        else:
            granted_scopes = list(matched_scopes)

        now = int(time.time())
        scope_str = ' '.join(granted_scopes)
        claims = {
            'iss': self._issuer_url(),
            'iat': now,
            'exp': now + ACCESS_TOKEN_TTL_SECONDS,
            'jti': str(uuid.uuid4()),
            'token_use': 'access',
            'client_id': client_id,
            'scope': scope_str,
        }
        access_token = self._sign_jwt(claims)
        return IssueServiceTokenResult(
            access_token=access_token,
            expires_in=ACCESS_TOKEN_TTL_SECONDS,
            token_type='Bearer',
            scope=scope_str,
        )
