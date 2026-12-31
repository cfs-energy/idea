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

__all__ = (
    'TokenServiceOptions',
    'ApiAuthorization',
    'ApiAuthorizationType',
    'TokenService',
    'service_token_options',
)

from ideasdk.protocols import SocaContextProtocol, TokenServiceProtocol
from ideadatamodel import SocaBaseModel, AuthResult, exceptions, errorcodes
from ideasdk.utils import Utils
from ideasdk.auth.idea_service_token import (
    SERVICE_TOKEN_REFRESH_MARGIN_SECONDS,
    TOKEN_ISSUER_COGNITO,
    TOKEN_ISSUER_IDEA,
    is_idea_token_issuer,
    request_service_token,
    user_groups_from_accounts,
)

from typing import Optional, Dict, List, Tuple
from pydantic import Field
import jwt
from jwt import PyJWKClient
import requests
import hashlib
import secrets
import re
import time
from collections import OrderedDict
from boto3.dynamodb.conditions import Key, Attr
from botocore.exceptions import BotoCoreError, ClientError
from threading import RLock
from enum import Enum

DEFAULT_JWK_CACHE_KEYS = True
DEFAULT_JWK_MAX_CACHED_KEYS = 16
DEFAULT_KEY_ALGORITHM = 'RS256'
# connect and read: a user pool endpoint that stops answering does not hold the caller
HTTP_TIMEOUT_SECONDS = (5, 15)
API_TOKEN_AUTHORIZATION_TTL = 30
API_TOKEN_NEGATIVE_TTL = 5
USER_SESSION_STATUS_TTL = 10
USER_SESSION_CACHE_MAX_SIZE = 1024
# nothing outside the cluster can reach the user pool. a cluster without the row is on
BLOCK_PUBLIC_ACCESS_KEY = 'identity-provider.cognito.block_public_access'
# a second issuer whose access tokens every service accepts beside the user pool's, so that a
# later release can sign in without Cognito while services of this one still run. nothing sets
# these rows yet, and without both of them only the user pool's tokens are accepted.
# public_keys is a JSON Web Key Set, as text
IDEA_ISSUER_KEY = 'identity-provider.idea.issuer'
IDEA_PUBLIC_KEYS_KEY = 'identity-provider.idea.public_keys'


class TokenServiceOptions(SocaBaseModel):
    # provider_url is of format: https://cognito-idp.us-east-1.amazonaws.com/[user-pool-id]
    # this is used to construct .well-known/jwks.json url
    cognito_user_pool_provider_url: Optional[str] = Field(default=None)

    # domain_url is used to access OAuth2 based services such as /oauth2/token to fetch an access token
    # domain url is of the format: https://[domain-name].auth.[aws-region].amazoncognito.com
    cognito_user_pool_domain_url: Optional[str] = Field(default=None)

    jwk_cache_keys: Optional[bool] = Field(default=None)
    jwk_max_cached_keys: Optional[int] = Field(default=None)
    key_algorithm: Optional[str] = Field(default=None)

    client_id: Optional[str] = Field(default=None)
    client_secret: Optional[str] = Field(default=None)
    client_credentials_scope: Optional[List[str]] = Field(default=None)

    # get service tokens and revoke tokens through the Cognito API, not domain_url. the API
    # issues service tokens only to a client with no user sign-in flows, so it has its own pair
    service_token_api: Optional[bool] = Field(default=None)
    service_client_id: Optional[str] = Field(default=None)
    service_client_secret: Optional[str] = Field(default=None)

    refresh_token: Optional[str] = Field(default=None)

    administrators_group_name: Optional[str] = Field(default=None)
    managers_group_name: Optional[str] = Field(default=None)


def service_token_options(config, module_name: str) -> Dict:
    """
    the TokenServiceOptions a module adds when service tokens come from the Cognito API
    or from IDEA's cluster manager. its own stack writes the row with the client, so it
    changes over when that stack deploys. a missing client fails here: the module does
    not go back to the domain.
    """
    if config.get_bool(f'{module_name}.service_token_api', False):
        return {
            'service_token_api': True,
            'service_client_id': config.get_secret(
                f'{module_name}.service_client_id', required=True
            ),
            'service_client_secret': config.get_secret(
                f'{module_name}.service_client_secret', required=True
            ),
        }
    if is_idea_token_issuer(config) and Utils.is_not_empty(
        config.get_string(f'{module_name}.service_client_id')
    ):
        return {
            'service_client_id': config.get_secret(
                f'{module_name}.service_client_id', required=True
            ),
            'service_client_secret': config.get_secret(
                f'{module_name}.service_client_secret', required=True
            ),
        }
    return {}


class ApiAuthorizationType(str, Enum):
    ADMINISTRATOR = 'admin'
    MANAGER = 'manager'
    USER = 'user'
    APP = 'app'


class ApiAuthorization(SocaBaseModel):
    type: ApiAuthorizationType
    username: Optional[str] = Field(
        default=None
    )  # will not exist for APP authorizations
    client_id: Optional[str] = Field(default=None)
    groups: Optional[List[str]] = Field(
        default=None
    )  # list of all groups user is part of
    scopes: Optional[List[str]] = Field(default=None)  # list of allowed oauth scopes
    invocation_source: Optional[str] = Field(default=None)
    token_id: Optional[str] = Field(default=None)


class TokenService(TokenServiceProtocol):
    def __init__(self, context: SocaContextProtocol, options: TokenServiceOptions):
        self._context = context
        self._logger = context.logger('token-service')

        self.validate_options(
            options, idea_issuer=is_idea_token_issuer(context.config())
        )
        self.options = options

        self._client_id = options.client_id
        self._client_secret = options.client_secret

        self._jwk: Optional[PyJWKClient] = (
            PyJWKClient(
                uri=self.cognito_well_known_url,
                cache_keys=Utils.get_as_bool(
                    options.jwk_cache_keys, DEFAULT_JWK_CACHE_KEYS
                ),
                max_cached_keys=Utils.get_as_int(
                    options.jwk_max_cached_keys, DEFAULT_JWK_MAX_CACHED_KEYS
                ),
            )
            if Utils.is_not_empty(options.cognito_user_pool_provider_url)
            else None
        )

        self._client_credentials_grant: Optional[AuthResult] = None
        self._client_credentials_grant_issuer: Optional[str] = None
        self._client_credentials_grant_refresh_at: float = 0.0
        self._client_credentials_lock = RLock()

        self._refresh_token_grant: Optional[AuthResult] = None
        self._refresh_token_lock = RLock()

        self._api_token_cache = OrderedDict()
        self._api_token_negative_cache = OrderedDict()
        self._api_token_generation = 0
        self._api_token_lock = RLock()

        self._user_session_cache = OrderedDict()
        self._user_session_generation = 0
        self._user_session_lock = RLock()

        self._sso_client_id: Optional[str] = None
        self._sso_client_secret: Optional[str] = None

    def _is_idea_issuer(self) -> bool:
        context = getattr(self, '_context', None)
        if context is None:
            return False
        return is_idea_token_issuer(context.config())

    def users_table(self):
        return (
            self._context.aws()
            .dynamodb_table()
            .Table(f'{self._context.cluster_name()}.accounts.users')
        )

    def invalidate_user_session_cache(self, username: str) -> None:
        normalized = (username or '').strip().lower()
        if not normalized:
            return
        with self._user_session_lock:
            self._user_session_generation += 1
            self._user_session_cache.pop(normalized, None)

    def api_tokens_table(self):
        return (
            self._context.aws()
            .dynamodb_table()
            .Table(f'{self._context.cluster_name()}.cluster-manager.api-tokens')
        )

    def initialize_api_tokens(self):
        name = self.api_tokens_table().name
        if not self._context.aws_util().dynamodb_check_table_exists(name, True):
            self._context.aws_util().dynamodb_create_table(
                create_table_request={
                    'TableName': name,
                    'AttributeDefinitions': [
                        {'AttributeName': key, 'AttributeType': 'S'}
                        for key in ('token_id', 'token_hash', 'username')
                    ],
                    'KeySchema': [{'AttributeName': 'token_id', 'KeyType': 'HASH'}],
                    'GlobalSecondaryIndexes': [
                        {
                            'IndexName': key,
                            'KeySchema': [{'AttributeName': key, 'KeyType': 'HASH'}],
                            'Projection': {'ProjectionType': 'ALL'},
                        }
                        for key in ('token_hash', 'username')
                    ],
                    'BillingMode': 'PAY_PER_REQUEST',
                },
                wait=True,
            )

    def create_api_token(self, username, request, signed_in_at=None):
        """
        :param signed_in_at: when the caller's session token was issued, in seconds. A
            session from before the account was created, signed out everywhere or had
            its password reset mints nothing: those end every token of the account.
        """
        from ideadatamodel import CreateApiTokenResult

        if not username:
            raise exceptions.unauthorized_access()
        if not request.name.strip():
            raise exceptions.invalid_params('name is required')
        user = (
            self._context.aws()
            .dynamodb_table()
            .Table(f'{self._context.cluster_name()}.accounts.users')
            .get_item(Key={'username': username}, ConsistentRead=True)
            .get('Item')
        )
        if not user or not user.get('enabled') or user.get('created_on') is None:
            raise exceptions.unauthorized_access()
        if signed_in_at is not None:
            # the record keeps both in milliseconds
            since = max(
                int(user['created_on']), int(user.get('sessions_revoked_on') or 0)
            )
            if int(signed_in_at) * 1000 < since:
                raise exceptions.unauthorized_access()
        token = 'idea_' + secrets.token_urlsafe(32)
        now = int(time.time())
        row = dict(
            token_id=secrets.token_hex(16),
            username=username,
            owner_created_on=user['created_on'],
            name=request.name.strip(),
            token_hash=hashlib.sha256(token.encode()).hexdigest(),
            created_on=now,
            expires_on=now + request.expires_in_days * 86400,
            last_used_on=None,
        )
        self.api_tokens_table().put_item(
            Item=row, ConditionExpression='attribute_not_exists(token_id)'
        )
        return CreateApiTokenResult(
            token=token, token_id=row['token_id'], expires_on=row['expires_on']
        )

    def list_api_tokens(self, username):
        from ideadatamodel import ApiToken, ListApiTokensResult

        request = {
            'IndexName': 'username',
            'KeyConditionExpression': Key('username').eq(username),
        }
        rows = []
        while True:
            page = self.api_tokens_table().query(**request)
            rows.extend(ApiToken(**row) for row in page.get('Items', []))
            if not page.get('LastEvaluatedKey'):
                break
            request['ExclusiveStartKey'] = page['LastEvaluatedKey']
        return ListApiTokensResult(listing=rows)

    def delete_api_token(self, token_id, username, administrator=False):
        table = self.api_tokens_table()
        row = table.get_item(Key={'token_id': token_id}, ConsistentRead=True).get(
            'Item'
        )
        if not row or (row['username'] != username and not administrator):
            raise exceptions.unauthorized_access()
        with self._api_token_lock:
            self._api_token_generation += 1
            self._api_token_cache.pop(row['token_hash'], None)
        try:
            table.delete_item(Key={'token_id': token_id})
        finally:
            with self._api_token_lock:
                self._api_token_generation += 1
                self._api_token_cache.pop(row['token_hash'], None)

    def revoke_user_api_tokens(self, username):
        def invalidate():
            with self._api_token_lock:
                self._api_token_generation += 1
                for token_hash, cached in list(self._api_token_cache.items()):
                    if cached[1]['username'] == username:
                        del self._api_token_cache[token_hash]

        # A consistent scan includes tokens not yet visible in the username index.
        request = {
            'FilterExpression': Attr('username').eq(username),
            'ConsistentRead': True,
        }
        table = self.api_tokens_table()
        invalidate()
        try:
            while True:
                page = table.scan(**request)
                for row in page.get('Items', []):
                    table.delete_item(Key={'token_id': row['token_id']})
                if not page.get('LastEvaluatedKey'):
                    break
                request['ExclusiveStartKey'] = page['LastEvaluatedKey']
        finally:
            invalidate()

    def decode_api_token(self, token):
        if not re.fullmatch(r'idea_[A-Za-z0-9_-]{43}', token):
            raise exceptions.unauthorized_access()
        token_hash = hashlib.sha256(token.encode()).hexdigest()
        table = self.api_tokens_table()
        with self._api_token_lock:
            now = time.monotonic()
            generation = self._api_token_generation
            cached = self._api_token_cache.get(token_hash)
            if cached is not None and now < cached[0]:
                self._api_token_cache.move_to_end(token_hash)
                if cached[1]['expires_on'] <= int(time.time()):
                    raise exceptions.soca_exception(
                        errorcodes.AUTH_TOKEN_EXPIRED, 'Token Expired'
                    )
                return dict(
                    cached[2], **{'cognito:groups': list(cached[2]['cognito:groups'])}
                )
            self._api_token_cache.pop(token_hash, None)
            if now < self._api_token_negative_cache.get(token_hash, 0):
                raise exceptions.unauthorized_access()
            self._api_token_negative_cache.pop(token_hash, None)

        matches = table.query(
            IndexName='token_hash',
            KeyConditionExpression=Key('token_hash').eq(token_hash),
        ).get('Items', [])
        row = None
        if matches:
            row = table.get_item(
                Key={'token_id': matches[0]['token_id']}, ConsistentRead=True
            ).get('Item')
            if row and not secrets.compare_digest(row['token_hash'], token_hash):
                row = None
        if not row:
            with self._api_token_lock:
                self._api_token_negative_cache[token_hash] = (
                    now + API_TOKEN_NEGATIVE_TTL
                )
                self._api_token_negative_cache.move_to_end(token_hash)
                while len(self._api_token_negative_cache) > 128:
                    self._api_token_negative_cache.popitem(last=False)
            raise exceptions.unauthorized_access()
        authorization_deadline = now + API_TOKEN_AUTHORIZATION_TTL
        now = int(time.time())
        if row['expires_on'] <= now:
            raise exceptions.soca_exception(
                errorcodes.AUTH_TOKEN_EXPIRED, 'Token Expired'
            )

        username = row['username']
        user = (
            self._context.aws()
            .dynamodb_table()
            .Table(f'{self._context.cluster_name()}.accounts.users')
            .get_item(Key={'username': username}, ConsistentRead=True)
            .get('Item')
        )
        if (
            not user
            or not user.get('enabled')
            or row.get('owner_created_on') is None
            or row['owner_created_on'] != user.get('created_on')
            # minted before the account's sessions ended: revoked, whether or not the
            # deletion of the account's tokens reached this row
            or int(row.get('created_on') or 0) * 1000
            < int(user.get('sessions_revoked_on') or 0)
        ):
            raise exceptions.unauthorized_access()
        if self._is_idea_issuer():
            groups = user_groups_from_accounts(
                self._context,
                user,
                administrators_group_name=self.options.administrators_group_name,
            )
        else:
            request = {
                'UserPoolId': self._context.config().get_string(
                    'identity-provider.cognito.user_pool_id', required=True
                ),
                'Username': username,
            }
            groups = []
            try:
                while True:
                    page = (
                        self._context.aws()
                        .cognito_idp()
                        .admin_list_groups_for_user(**request)
                    )
                    groups.extend(
                        group['GroupName'] for group in page.get('Groups', [])
                    )
                    if not page.get('NextToken'):
                        break
                    request['NextToken'] = page['NextToken']
            except ClientError as error:
                if error.response['Error']['Code'] == 'UserNotFoundException':
                    raise exceptions.unauthorized_access()
                raise

        if (row.get('last_used_on') or 0) <= now - 60:
            try:
                table.update_item(
                    Key={'token_id': row['token_id']},
                    UpdateExpression='SET last_used_on = :now',
                    ConditionExpression='attribute_exists(token_id) AND (attribute_not_exists(last_used_on) OR last_used_on = :empty OR last_used_on <= :cutoff)',
                    ExpressionAttributeValues={
                        ':now': now,
                        ':cutoff': now - 60,
                        ':empty': None,
                    },
                )
            except ClientError as error:
                code = error.response['Error']['Code']
                if code != 'ConditionalCheckFailedException':
                    # a bookkeeping write: a refused or failed one must not fail the
                    # request, or a policy mismatch would stop every API token
                    self._logger.warning(f'api token last use not recorded: {code}')
            except BotoCoreError as error:
                self._logger.warning(
                    f'api token last use not recorded: {type(error).__name__}'
                )
            row['last_used_on'] = now
        decoded = {
            'username': username,
            'cognito:groups': groups,
            'api_token_id': row['token_id'],
        }
        with self._api_token_lock:
            if generation != self._api_token_generation:
                raise exceptions.unauthorized_access()
            self._api_token_cache[token_hash] = (authorization_deadline, row, decoded)
            self._api_token_cache.move_to_end(token_hash)
            while len(self._api_token_cache) > 1024:
                self._api_token_cache.popitem(last=False)
        return dict(decoded, **{'cognito:groups': list(groups)})

    @staticmethod
    def validate_options(options: TokenServiceOptions, idea_issuer: bool = False):
        if idea_issuer:
            return
        if Utils.is_empty(options.cognito_user_pool_provider_url):
            raise exceptions.soca_exception(
                error_code=errorcodes.CONFIG_ERROR,
                message='options.cognito_user_pool_provider_url is required. ',
            )

        # a user pool without a public domain serves its modules through the API only
        if (
            Utils.is_empty(options.cognito_user_pool_domain_url)
            and not options.service_token_api
        ):
            raise exceptions.soca_exception(
                error_code=errorcodes.CONFIG_ERROR,
                message='options.cognito_user_pool_domain_url is required',
            )

    @property
    def key_algorithm(self) -> str:
        return Utils.get_as_string(self.options.key_algorithm, DEFAULT_KEY_ALGORITHM)

    @property
    def client_id(self) -> str:
        return self._client_id

    @property
    def client_secret(self) -> str:
        return self._client_secret

    @property
    def cognito_well_known_url(self) -> str:
        return f'{self.options.cognito_user_pool_provider_url}/.well-known/jwks.json'

    @property
    def cognito_user_pool_domain_url(self) -> str:
        return self.options.cognito_user_pool_domain_url

    @property
    def oauth2_access_token_url(self) -> str:
        return f'{self.cognito_user_pool_domain_url}/oauth2/token'

    @property
    def oauth2_revoke_url(self) -> str:
        return f'{self.cognito_user_pool_domain_url}/oauth2/revoke'

    @property
    def client_credentials_scope(self) -> str:
        return ' '.join(self.options.client_credentials_scope)

    def get_access_token_using_client_credentials(
        self, force_renewal=True
    ) -> AuthResult:
        """
        fetches the access token using client_credentials grant type.

        this method should be used by soca apps such as scheduler, virtualdesktop to communicate with dependent services such
        as authentication.

        Refer to: https://aws.amazon.com/blogs/mobile/understanding-amazon-cognito-user-pool-oauth-2-0-grants/ -> Client credentials grant
        to know more about OAuth 2.0 client_credentials grant.

        :param force_renewal: force renew the token instead of returning the cached AuthResult
        :return: AuthResult
        """

        use_idea = self._is_idea_issuer()
        current_issuer = TOKEN_ISSUER_IDEA if use_idea else TOKEN_ISSUER_COGNITO

        if use_idea:
            if not Utils.are_empty(
                self.options.service_client_id, self.options.service_client_secret
            ):
                client_id = self.options.service_client_id
                client_secret = self.options.service_client_secret
            else:
                client_id = self.client_id
                client_secret = self.client_secret
        elif self.options.service_token_api:
            client_id = self.options.service_client_id
            client_secret = self.options.service_client_secret
        else:
            client_id = self.client_id
            client_secret = self.client_secret

        if Utils.is_any_empty(client_id, client_secret):
            raise exceptions.soca_exception(
                error_code=errorcodes.GENERAL_ERROR,
                message='options.client_id and options.client_secret is required.',
            )

        if Utils.is_empty(self.options.client_credentials_scope):
            raise exceptions.soca_exception(
                error_code=errorcodes.GENERAL_ERROR,
                message='options.client_credentials_scope is required',
            )

        def get_cached_grant() -> Optional[AuthResult]:
            if force_renewal:
                return None
            cached_grant = getattr(self, '_client_credentials_grant', None)
            if cached_grant is None:
                return None
            if (
                getattr(self, '_client_credentials_grant_issuer', None)
                != current_issuer
            ):
                return None
            if use_idea:
                if time.monotonic() < getattr(
                    self, '_client_credentials_grant_refresh_at', 0.0
                ):
                    return cached_grant
                return None
            access_token_ = cached_grant.access_token
            if self.is_token_expired(access_token_):
                return None
            return cached_grant

        access_token = get_cached_grant()
        if access_token is not None:
            return access_token

        with self._client_credentials_lock:
            # check again
            access_token = get_cached_grant()
            if access_token is not None:
                return access_token

            if use_idea:
                grant = request_service_token(
                    self._context,
                    client_id=client_id,
                    client_secret=client_secret,
                    scopes=self.options.client_credentials_scope,
                )
                expires_in = Utils.get_as_int(grant.expires_in, 3600)
                self._client_credentials_grant = grant
                self._client_credentials_grant_issuer = TOKEN_ISSUER_IDEA
                self._client_credentials_grant_refresh_at = time.monotonic() + max(
                    0, expires_in - SERVICE_TOKEN_REFRESH_MARGIN_SECONDS
                )
                return self._client_credentials_grant

            if self.options.service_token_api:
                self._client_credentials_grant = self._get_client_token(
                    client_id, client_secret
                )
                self._client_credentials_grant_issuer = TOKEN_ISSUER_COGNITO
                return self._client_credentials_grant

            access_token_url = self.oauth2_access_token_url
            basic_auth = Utils.encode_basic_auth(client_id, client_secret)
            scope = self.client_credentials_scope

            response = requests.post(
                url=access_token_url,
                headers={
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Authorization': f'Basic {basic_auth}',
                },
                data={'grant_type': 'client_credentials', 'scope': scope},
                timeout=HTTP_TIMEOUT_SECONDS,
            )
            result = response.json()

            self._client_credentials_grant = AuthResult(
                access_token=Utils.get_value_as_string('access_token', result),
                expires_in=Utils.get_value_as_int('expires_in', result),
                token_type=Utils.get_value_as_string('token_type', result),
            )
            self._client_credentials_grant_issuer = TOKEN_ISSUER_COGNITO
            return self._client_credentials_grant

    def check_service_token(self):
        """
        get a service token as the module starts. while the Cognito domain is
        still there a failure stops the start: the rollout fails, the previous tasks keep
        serving, and the domain they use is not removed.
        """
        if self._is_idea_issuer():
            try:
                self.get_access_token_using_client_credentials(force_renewal=False)
            except Exception as e:
                self._logger.error(f'no service token yet: {e}')
            return
        if not self.options.service_token_api:
            return
        try:
            self.get_access_token_using_client_credentials(force_renewal=False)
        except Exception as e:
            if Utils.is_not_empty(self.cognito_user_pool_domain_url):
                raise
            self._logger.error(f'no service token yet: {e}')

    def _get_client_token(self, client_id: str, client_secret: str) -> AuthResult:
        result = self._call_user_pool_api(
            'get_client_token',
            errorcodes.GENERAL_ERROR,
            ClientId=client_id,
            Secret=client_secret,
            Scopes=self.options.client_credentials_scope,
        )
        token = Utils.get_value_as_dict('ClientAuthenticationResult', result, {})
        access_token = Utils.get_value_as_string('AccessToken', token)
        if Utils.is_empty(access_token):
            raise exceptions.soca_exception(
                error_code=errorcodes.GENERAL_ERROR,
                message='get_client_token returned no access token',
            )
        return AuthResult(
            access_token=access_token,
            expires_in=Utils.get_value_as_int('ExpiresIn', token),
            token_type=Utils.get_value_as_string('TokenType', token),
        )

    def _call_user_pool_api(self, operation: str, error_code: str, **request) -> Dict:
        """
        calls the Cognito API. botocore puts a rejected parameter's value in its message, so only
        the error's code or type is reported, and it is raised outside the handler: the original
        error, which can hold a secret or a token, is not chained to it.
        """
        # shortcut: the shared client's default 60 s timeouts, not HTTP_TIMEOUT_SECONDS; give this its
        # own client if a stalled endpoint holds callers
        try:
            return getattr(self._context.aws().cognito_idp(), operation)(**request)
        except ClientError as e:
            reason = e.response.get('Error', {}).get('Code', 'ClientError')
        except BotoCoreError as e:
            reason = type(e).__name__
        raise exceptions.soca_exception(
            error_code=error_code, message=f'{operation} failed: {reason}'
        )

    def get_access_token_using_refresh_token(self, force_renewal=True) -> AuthResult:
        """
        renew the cached access token if expired, or return a new AuthResult using refresh token
        :param force_renewal: force renew the token instead of returning the cached AuthResult
        :return:
        """
        if Utils.is_empty(self.options.refresh_token):
            raise exceptions.soca_exception(
                error_code=errorcodes.GENERAL_ERROR,
                message='options.refresh_token is required.',
            )
        if self.options.service_token_api:
            # only the domain serves this grant
            raise exceptions.soca_exception(
                error_code=errorcodes.GENERAL_ERROR,
                message='the refresh token grant is not available with service_token_api',
            )

        def get_cached_grant() -> Optional[AuthResult]:
            if force_renewal:
                return None
            if self._refresh_token_grant is None:
                return None
            access_token_ = self._refresh_token_grant.access_token
            if self.is_token_expired(access_token_):
                return None
            return self._refresh_token_grant

        auth_result = get_cached_grant()
        if auth_result is not None:
            return auth_result

        with self._refresh_token_lock:
            # check again
            access_token = get_cached_grant()
            if access_token is not None:
                return access_token

            access_token_url = self.oauth2_access_token_url

            response = requests.post(
                url=access_token_url,
                headers={'Content-Type': 'application/x-www-form-urlencoded'},
                data={
                    'grant_type': 'refresh_token',
                    'refresh_token': self.options.refresh_token,
                },
                timeout=HTTP_TIMEOUT_SECONDS,
            )
            result = response.json()

            self._refresh_token_grant = AuthResult(
                access_token=Utils.get_value_as_string('access_token', result),
                expires_in=Utils.get_value_as_int('expires_in', result),
                token_type=Utils.get_value_as_string('token_type', result),
            )
            return self._refresh_token_grant

    def _idea_key_set(self, token: str) -> Optional[Tuple[str, str]]:
        """
        the issuer and public keys to check this token with when it names IDEA's own issuer,
        None when it is the user pool's to check. the settings are read on every call: they
        take effect, and are withdrawn, without a restart
        """
        config = self._context.config()
        issuer = config.get_string(IDEA_ISSUER_KEY)
        public_keys = config.get_string(IDEA_PUBLIC_KEYS_KEY)
        if Utils.is_empty(issuer) or Utils.is_empty(public_keys):
            return None
        # the user pool's tokens are never checked with any other keys
        if issuer == self.options.cognito_user_pool_provider_url:
            return None
        # unverified: it only picks the keys, and the signature check then requires the same issuer
        claimed = jwt.decode(token, options={'verify_signature': False}).get('iss')
        return (issuer, public_keys) if claimed == issuer else None

    @staticmethod
    def _idea_signing_key(token: str, public_keys: str):
        key_id = jwt.get_unverified_header(token).get('kid')
        try:
            keys = jwt.PyJWKSet.from_json(public_keys).keys
        except (
            jwt.PyJWTError,
            ValueError,
            AttributeError,
            TypeError,
            KeyError,
        ) as e:
            raise jwt.InvalidTokenError(
                f'{IDEA_PUBLIC_KEYS_KEY} is not a key set: {type(e).__name__}'
            )
        for key in keys:
            if key_id and key.key_id == key_id and key.key_type == 'RSA':
                return key.key
        raise jwt.InvalidTokenError('not signed with a published key')

    def _decode_jwt(self, token: str, verify_exp: Optional[bool] = True) -> Dict:
        key_set = self._idea_key_set(token)
        if key_set is None:
            if self._jwk is None:
                raise jwt.InvalidTokenError('not signed by a trusted issuer')
            signing_key = self._jwk.get_signing_key_from_jwt(token)
            decoded_token = jwt.decode(
                token,
                signing_key.key,
                algorithms=[self.key_algorithm],
                options={'verify_exp': verify_exp},
            )
        else:
            issuer, public_keys = key_set
            decoded_token = jwt.decode(
                token,
                self._idea_signing_key(token, public_keys),
                algorithms=['RS256'],
                issuer=issuer,
                options={'verify_exp': verify_exp, 'require': ['exp', 'iat', 'iss']},
            )
        # an id token carries 'aud' and is refused above; whatever else the pool
        # signs, only its access tokens carry authority here
        if decoded_token.get('token_use') != 'access':
            raise jwt.InvalidTokenError('not an access token')
        return decoded_token

    def _get_user_session_status(self, username: str):
        lock = getattr(self, '_user_session_lock', None)
        if lock is None:
            lock = RLock()
            self._user_session_lock = lock
            self._user_session_cache = OrderedDict()
            self._user_session_generation = 0

        with lock:
            now = time.monotonic()
            generation = self._user_session_generation
            cached = self._user_session_cache.get(username)
            if cached is not None and now < cached[0]:
                self._user_session_cache.move_to_end(username)
                return cached[1]
            self._user_session_cache.pop(username, None)

        try:
            user = (
                self.users_table()
                .get_item(Key={'username': username}, ConsistentRead=True)
                .get('Item')
            )
        except Exception as e:
            self._logger.error(
                f'Failed to read user session status for {username}: {type(e).__name__}'
            )
            raise exceptions.general_exception(
                'Unable to verify account status right now. Try again.'
            )

        if user is None:
            status = None
        else:
            enabled = bool(user.get('enabled'))
            created_on = int(user.get('created_on') or 0)
            revoked_on = int(user.get('sessions_revoked_on') or 0)
            status = (enabled, max(created_on, revoked_on) // 1000)

        with lock:
            if self._user_session_generation == generation:
                self._user_session_cache[username] = (
                    time.monotonic() + USER_SESSION_STATUS_TTL,
                    status,
                )
                self._user_session_cache.move_to_end(username)
                if len(self._user_session_cache) > USER_SESSION_CACHE_MAX_SIZE:
                    self._user_session_cache.popitem(last=False)

        return status

    def _verify_user_session(self, decoded_token: Dict) -> None:
        username = Utils.get_value_as_string('username', decoded_token)
        if Utils.is_empty(username):
            return
        signed_in = decoded_token.get('auth_time')
        if signed_in is None:
            signed_in = decoded_token.get('iat')
        if isinstance(signed_in, bool) or not isinstance(signed_in, (int, float)):
            raise exceptions.unauthorized_access('Invalid Token - missing sign-in time')

        # reported as an expired session: the portal then signs out instead of failing page by page
        ended = exceptions.soca_exception(
            error_code=errorcodes.AUTH_TOKEN_EXPIRED,
            message='Session is no longer active',
        )
        status = self._get_user_session_status(username.strip().lower())
        if status is None:
            raise ended
        enabled, floor_seconds = status
        if not enabled or int(signed_in) < floor_seconds:
            raise ended

    def decode_token(
        self,
        token: str,
        verify_exp: Optional[bool] = True,
        verify_user: bool = True,
    ) -> Dict:
        """
        decodes the JWT token and verifies signature, expiration, and active account status.

        should be used by all daemon services that expose a public API to validate tokens and authorize API resources using scope or
        additional metadata from the token.

        :param token: the JWT token.
        :param verify_exp: indicates if expiration time should be verified. useful in scenarios where the token could be expired, but
        service needs to extract other information from the token.
        :param verify_user: indicates if user account status and session revocation time should be checked.
        :return: A dict object of decoded token.
        :raises AUTH_TOKEN_EXPIRED if token is expired or the account's session has ended.
        :raises UNAUTHORIZED_ACCESS if token is invalid.
        :raises GENERAL_ERROR if account status cannot be read.
        """
        if Utils.is_empty(token):
            raise exceptions.unauthorized_access()

        if token.startswith('idea_'):
            return self.decode_api_token(token)

        try:
            decoded_token = self._decode_jwt(token, verify_exp=verify_exp)
        except jwt.ExpiredSignatureError:
            # these are normal errors, and will occur during everyday operations
            # clients should renew the access token upon receiving this error code.
            raise exceptions.soca_exception(
                error_code=errorcodes.AUTH_TOKEN_EXPIRED, message='Token Expired'
            )
        except jwt.InvalidTokenError as e:
            # this is not normal, and log entries should be monitored to check why tokens are invalid.
            self._logger.error(f'Invalid Token: {e}')
            raise exceptions.unauthorized_access(f'Invalid Token - {e}')

        if verify_exp and verify_user:
            self._verify_user_session(decoded_token)

        return decoded_token

    def is_token_expired(self, token: str) -> bool:
        """
        check if the token is expired
        :param token: token can be idToken, accessToken or any valid JWT Token
        :return:
        """
        try:
            self._decode_jwt(token)
            return False
        except jwt.ExpiredSignatureError:
            return True

    def get_authorization(self, decoded_token: Optional[Dict]) -> ApiAuthorization:
        username = Utils.get_value_as_string('username', decoded_token)
        groups = Utils.get_value_as_list('cognito:groups', decoded_token, [])
        token_scope = Utils.get_value_as_string('scope', decoded_token)
        client_id = Utils.get_value_as_string('client_id', decoded_token)
        scopes = None
        if Utils.is_not_empty(token_scope):
            scopes = token_scope.split(' ')

        authorization_type = None
        if (
            Utils.is_not_empty(self.options.administrators_group_name)
            and self.options.administrators_group_name in groups
        ):
            authorization_type = ApiAuthorizationType.ADMINISTRATOR
        elif (
            Utils.is_not_empty(self.options.administrators_group_name)
            and self.options.managers_group_name in groups
        ):
            authorization_type = ApiAuthorizationType.MANAGER

        if Utils.is_empty(username):
            authorization_type = ApiAuthorizationType.APP

        if authorization_type is None:
            authorization_type = ApiAuthorizationType.USER

        return ApiAuthorization(
            type=authorization_type,
            username=username,
            scopes=scopes,
            groups=groups,
            client_id=client_id,
            token_id=Utils.get_value_as_string('api_token_id', decoded_token),
        )

    def is_scope_authorized(
        self, access_token: str, scope: str, verify_exp=True
    ) -> bool:
        access_token = access_token
        if Utils.is_empty(access_token):
            return False
        if Utils.is_empty(scope):
            return False

        decoded_token = self.decode_token(access_token, verify_exp=verify_exp)
        authorization = self.get_authorization(decoded_token)
        if authorization.type != ApiAuthorizationType.APP:
            return False
        return (
            Utils.is_not_empty(authorization.scopes) and scope in authorization.scopes
        )

    def is_administrator(self, access_token: str, verify_exp=True) -> bool:
        access_token = access_token
        if Utils.is_empty(access_token):
            return False
        administrators_group_name = self.options.administrators_group_name
        if Utils.is_empty(administrators_group_name):
            return False
        decoded_token = self.decode_token(access_token, verify_exp=verify_exp)
        authorization = self.get_authorization(decoded_token)
        return authorization.type == ApiAuthorizationType.ADMINISTRATOR

    def is_manager(self, access_token: str, verify_exp=True) -> bool:
        access_token = access_token
        if Utils.is_empty(access_token):
            return False
        managers_group_name = self.options.managers_group_name
        if Utils.is_empty(managers_group_name):
            return False

        decoded_token = self.decode_token(access_token, verify_exp=verify_exp)
        authorization = self.get_authorization(decoded_token)
        return authorization.type == ApiAuthorizationType.MANAGER

    def get_username(self, access_token: str, verify_exp=True) -> Optional[str]:
        if Utils.is_empty(access_token):
            return None
        decoded_token = self.decode_token(access_token, verify_exp=verify_exp)
        return Utils.get_value_as_string('username', decoded_token)

    def get_access_token(self, force_renewal: Optional[bool] = None) -> Optional[str]:
        if force_renewal is None:
            force_renewal = not self._is_idea_issuer()
        auth_result = None

        if Utils.is_not_empty(self.options.refresh_token):
            auth_result = self.get_access_token_using_refresh_token(force_renewal)
        if not Utils.are_empty(
            self.client_id, self.client_secret
        ) or not Utils.are_empty(
            self.options.service_client_id, self.options.service_client_secret
        ):
            auth_result = self.get_access_token_using_client_credentials(force_renewal)

        if auth_result is None:
            return None

        return auth_result.access_token

    def get_access_token_using_sso_auth_code(
        self, authorization_code: str, redirect_uri: str
    ) -> AuthResult:
        if Utils.is_empty(authorization_code):
            raise exceptions.invalid_params('authorization_code is required')
        if Utils.is_empty(redirect_uri):
            raise exceptions.invalid_params('redirect_uri is required')

        if self._sso_client_id is None or self._sso_client_secret is None:
            client_id = self._context.config().get_string(
                'identity-provider.cognito.sso_client_id', required=True
            )
            client_secret = self._context.config().get_secret(
                'identity-provider.cognito.sso_client_secret', required=True
            )
            self._sso_client_id = client_id
            self._sso_client_secret = client_secret

        self._logger.debug(f'sso client_id: {self._sso_client_id}')
        basic_auth = Utils.encode_basic_auth(
            self._sso_client_id, self._sso_client_secret
        )

        response = requests.post(
            url=self.oauth2_access_token_url,
            headers={
                'Content-Type': 'application/x-www-form-urlencoded',
                'Authorization': f'Basic {basic_auth}',
            },
            data={
                'grant_type': 'authorization_code',
                'code': authorization_code,
                'client_id': self._sso_client_id,
                'redirect_uri': redirect_uri,
            },
            timeout=HTTP_TIMEOUT_SECONDS,
        )
        result = response.json()

        error = Utils.get_value_as_string('error', result)
        if Utils.is_not_empty(error):
            raise exceptions.unauthorized_access(f'sso authentication failed: {error}')

        self._logger.debug(
            f'sso token exchange succeeded, expires_in: {Utils.get_value_as_int("expires_in", result)}'
        )

        return AuthResult(
            access_token=Utils.get_value_as_string('access_token', result),
            refresh_token=Utils.get_value_as_string('refresh_token', result),
            id_token=Utils.get_value_as_string('id_token', result),
            expires_in=Utils.get_value_as_int('expires_in', result),
            token_type=Utils.get_value_as_string('token_type', result),
        )

    def revoke_authorization(self, refresh_token: str, sso_auth: bool = False):
        if Utils.is_empty(refresh_token):
            raise exceptions.invalid_params('refresh_token is required')

        if sso_auth:
            if (
                Utils.is_empty(self._sso_client_id)
                or Utils.is_empty(self._sso_client_secret) is None
            ):
                self._sso_client_id = self._context.config().get_string(
                    'identity-provider.cognito.sso_client_id', required=True
                )
                self._sso_client_secret = self._context.config().get_secret(
                    'identity-provider.cognito.sso_client_secret', required=True
                )
            client_id = self._sso_client_id
            client_secret = self._sso_client_secret
        else:
            client_id = self.client_id
            client_secret = self.client_secret

        if Utils.is_any_empty(client_id, client_secret):
            raise exceptions.soca_exception(
                error_code=errorcodes.GENERAL_ERROR,
                message='options.client_id and options.client_secret is required.',
            )

        if self.options.service_token_api:
            self._call_user_pool_api(
                'revoke_token',
                errorcodes.AUTH_TOKEN_REVOCATION_FAILED,
                Token=refresh_token,
                ClientId=client_id,
                ClientSecret=client_secret,
            )
            return

        basic_auth = Utils.encode_basic_auth(client_id, client_secret)

        result = requests.post(
            url=self.oauth2_revoke_url,
            headers={
                'Content-Type': 'application/x-www-form-urlencoded',
                'Authorization': f'Basic {basic_auth}',
            },
            data={'token': refresh_token, 'client_id': client_id},
            timeout=HTTP_TIMEOUT_SECONDS,
        )

        if result.status_code != 200:
            raise exceptions.soca_exception(
                error_code=errorcodes.AUTH_TOKEN_REVOCATION_FAILED,
                message=f'failed to revoke token: {result.text}',
            )
