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

import asyncio
import base64
import hashlib
import json
import logging
import time
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import botocore.exceptions
from click.testing import CliRunner
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import (
    mlkem,
    padding,
    rsa,
    utils as crypto_utils,
)
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
import jwt
from jwt.algorithms import RSAAlgorithm
import ldap
import pytest

from ideadatamodel import (
    InitiateAuthRequest,
    IssueServiceTokenRequest,
    User,
    constants,
    errorcodes,
    exceptions,
)
from ideasdk.api import ApiInvocationContext
from ideasdk.auth import (
    TOKEN_ISSUER_KEY,
    ApiAuthorizationType,
    TokenService,
    TokenServiceOptions,
)
from ideasdk.auth.token_service import IDEA_PUBLIC_KEYS_KEY
from ideasdk.aws import AWSUtil
from ideasdk.config.soca_config import SocaConfig
from ideasdk.utils import GroupNameHelper, Utils

from ideaclustermanager.app.accounts.account_reconciler import AccountReconciler
from ideaclustermanager.app.accounts.accounts_service import AccountsService
from ideaclustermanager.app.accounts.cognito_user_pool import (
    CognitoUserPool,
)
from ideaclustermanager.app.accounts.idea_auth import LOCAL_SIGN_IN_OPEN_UNTIL_KEY
from ideaclustermanager.app.accounts.idea_token_issuer import (
    KMS_SIGNING_ALGORITHM,
    register_jwks_routes,
)
from ideaclustermanager.app.accounts.ldapclient.active_directory_client import (
    ActiveDirectoryClient,
)
from ideaclustermanager.app.accounts.ldapclient.abstract_ldap_client import (
    LdapClientOptions,
)
from ideaclustermanager.app.accounts.ldapclient.openldap_client import OpenLDAPClient
from ideaclustermanager.app.accounts.oidc_sign_in import OidcSignIn, signs_in_directly
from ideaclustermanager.app.api.accounts_api import AccountsAPI
from ideaclustermanager.app.api.api_invoker import ClusterManagerApiInvoker
from ideaclustermanager.app.api.cluster_settings_api import ClusterSettingsAPI
from ideaclustermanager.app.web_portal import WebPortal
from ideaclustermanager.cli import accounts as accounts_cli


IDEA_ISSUER = 'https://portal.example.invalid/cluster-manager'
COGNITO_ISSUER = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_fake00000'
SIGNING_KEY_ID = '11111111-2222-3333-4444-555555555555'
SIGNING_KEY_ARN = f'arn:aws:kms:us-east-1:111122223333:key/{SIGNING_KEY_ID}'
# built from repeats: a password-shaped literal trips the secret scan
STRONG_PASSWORD = 'Aa1!' * 4
NEW_PASSWORD = 'Bb2!' * 4
RESET_PASSWORD = 'Cc3!' * 4


def _make_rsa_key(kid: str):
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({'kid': kid, 'use': 'sig', 'alg': 'RS256'})
    return private_key, jwk


def _kms_sign_factory(private_key):
    def _sign(**kwargs):
        assert kwargs['SigningAlgorithm'] == KMS_SIGNING_ALGORITHM
        assert kwargs['MessageType'] == 'DIGEST'
        sig = private_key.sign(
            kwargs['Message'],
            padding.PKCS1v15(),
            crypto_utils.Prehashed(hashes.SHA256()),
        )
        return {'Signature': sig, 'KeyId': kwargs['KeyId']}

    return _sign


class _InMemoryConfigDB:
    def __init__(self, config: SocaConfig):
        self._config = config
        self.entries = {}
        self.cluster_settings_table = MagicMock()
        self.cluster_settings_table.get_item.side_effect = (
            lambda Key, ConsistentRead=True: (
                {'Item': {'value': self.entries[Key['key']]}}
                if Key['key'] in self.entries
                else {}
            )
        )

    def get_config_entry(self, key: str):
        if key in self.entries:
            return {'key': key, 'value': self.entries[key]}
        val = self._config.get_int(key)
        if val is None:
            return None
        return {'key': key, 'value': val}

    def set_config_entry(self, key: str, value, source: str = 'sdk'):
        self.entries[key] = value
        self._config.put(key, value)

    def sync_cluster_settings_in_db(self, config_entries, overwrite=True, source='api'):
        for entry in config_entries:
            self.set_config_entry(entry['key'], entry['value'], source=source)


@pytest.fixture
def idea_env(dynamodb, request):
    """
    Isolated cluster-manager accounts + token service environment backed by moto DynamoDB,
    a real RSA-2048 KMS mock signer, and a fake directory with password store.
    """
    import boto3

    cluster_name = f'idea-auth-{abs(hash(request.node.name)) % 1000000}'
    idea_key, idea_jwk = _make_rsa_key(SIGNING_KEY_ID)
    cognito_key, cognito_jwk = _make_rsa_key('cognito-kid-1')

    secrets_map = {
        'arn:secret:sched-id': 'sched-client-id',
        'arn:secret:sched-secret': 'example-one',
        'arn:secret:vdc-id': 'vdc-client-id',
        'arn:secret:vdc-secret': 'example-two',
        'arn:secret:cm-id': 'cm-client-id',
        'arn:secret:cm-secret': 'example-three',
    }

    cfg = SocaConfig(
        {
            'cluster': {
                'cluster_name': cluster_name,
                'administrator_username': 'clusteradmin',
                'administrator_email': 'admin@example.invalid',
                'aws': {'region': 'us-east-1'},
                'network': {'private_subnets': []},
            },
            'cluster-manager': {
                'module_id': 'cluster-manager',
                'client_id': 'arn:secret:cm-id',
                'client_secret': 'arn:secret:cm-secret',
                'oauth2_client': {'refresh_token_validity_hours': 12},
                'server': {'web_resources_context_path': '/'},
            },
            'scheduler': {
                'service_client_id': 'arn:secret:sched-id',
                'service_client_secret': 'arn:secret:sched-secret',
            },
            'virtual-desktop-controller': {
                'service_client_id': 'arn:secret:vdc-id',
                'service_client_secret': 'arn:secret:vdc-secret',
            },
            'directoryservice': {
                'provider': constants.DIRECTORYSERVICE_OPENLDAP,
                'name': 'idea.local',
                'ldap_connection_uri': 'ldaps://ldap.example.invalid',
                'root_username_secret_arn': 'root',
                'root_password_secret_arn': 'root',
            },
            'identity-provider': {
                'token_issuer': 'idea',
                'idea': {
                    'issuer': IDEA_ISSUER,
                    'public_keys': json.dumps({'keys': [idea_jwk]}),
                    'signing_key_arn': SIGNING_KEY_ARN,
                },
                'cognito': {
                    'provider_url': COGNITO_ISSUER,
                    'domain_url': 'https://auth.example.invalid',
                    'user_pool_id': 'us-east-1_fake00000',
                    'administrators_group_name': 'administrators-cluster-group',
                    'managers_group_name': 'managers-cluster-group',
                    'operations_leads_group_name': 'operations-leads-cluster-group',
                    'sso_enabled': False,
                    'sso_idp_provider_type': constants.SSO_IDP_PROVIDER_OIDC,
                    'sso_idp_provider_name': 'oidc-idp',
                },
            },
        }
    )
    cfg.db = _InMemoryConfigDB(cfg)
    cfg.get_secret = lambda key, default=None, required=False, module_id=None: (
        secrets_map.get(
            cfg.get_string(key, default=default, required=required),
            cfg.get_string(key, default=default, required=required),
        )
    )
    cfg.get_module_id = lambda name: name

    ddb_client = boto3.client('dynamodb', region_name='us-east-1')
    ddb_resource = boto3.resource('dynamodb', region_name='us-east-1')
    ddb_client.create_table(
        TableName=f'{cluster_name}.cluster-manager.api-tokens',
        AttributeDefinitions=[{'AttributeName': 'token_id', 'AttributeType': 'S'}],
        KeySchema=[{'AttributeName': 'token_id', 'KeyType': 'HASH'}],
        BillingMode='PAY_PER_REQUEST',
    )
    kms_client = MagicMock()
    kms_client.sign.side_effect = _kms_sign_factory(idea_key)
    cognito_client = MagicMock()

    aws = MagicMock()
    aws.aws_region.return_value = 'us-east-1'
    aws.dynamodb.return_value = ddb_client
    aws.dynamodb_table.return_value = ddb_resource
    aws.kms.return_value = kms_client
    aws.cognito_idp.return_value = cognito_client
    aws.secretsmanager.return_value = MagicMock()

    ctx = MagicMock()
    ctx.cluster_name.return_value = cluster_name
    ctx.module_id.return_value = 'cluster-manager'
    ctx.module_name.return_value = constants.MODULE_CLUSTER_MANAGER
    ctx.config.return_value = cfg
    ctx.aws.return_value = aws
    ctx.logger.side_effect = lambda name=None: logging.getLogger(name or 'idea-test')
    ctx.get_cluster_modules.return_value = [
        {'module_id': 'cluster-manager', 'name': constants.MODULE_CLUSTER_MANAGER},
        {'module_id': 'scheduler', 'name': constants.MODULE_SCHEDULER},
        {
            'module_id': 'virtual-desktop-controller',
            'name': constants.MODULE_VIRTUAL_DESKTOP_CONTROLLER,
        },
    ]
    ctx.aws_util.return_value = AWSUtil(context=ctx)
    ctx.group_name_helper = GroupNameHelper(ctx)
    ctx.projects = MagicMock()
    ctx.projects.user_projects_dao.get_projects_by_username.return_value = []

    token_service = TokenService(
        context=ctx,
        options=TokenServiceOptions(
            cognito_user_pool_provider_url=COGNITO_ISSUER,
            cognito_user_pool_domain_url='https://auth.example.invalid',
            client_id='cm-client-id',
            client_secret='example-three',
            administrators_group_name='administrators-cluster-group',
            managers_group_name='managers-cluster-group',
        ),
    )
    # Wire Cognito JWKS verifier in-process (no network)
    token_service._jwk = MagicMock()
    token_service._jwk.get_signing_key_from_jwt.return_value = SimpleNamespace(
        key=cognito_key.public_key()
    )
    ctx.token_service = token_service

    user_pool = MagicMock(spec=CognitoUserPool)
    user_pool.admin_group_name = 'administrators-cluster-group'
    ctx.user_pool = user_pool

    # Fake in-memory directory with password storage
    directory_passwords = {}
    directory_users = {}
    directory_groups = set()
    ldap_client = MagicMock()
    ldap_client.is_readonly.return_value = False
    ldap_client.is_existing_user.side_effect = lambda u: u in directory_users
    ldap_client.is_existing_group.side_effect = lambda g: g in directory_groups
    ldap_client.sync_group.side_effect = lambda group_name, gid: directory_groups.add(
        group_name
    )
    ldap_client.sync_user.side_effect = lambda **kw: directory_users.__setitem__(
        kw['username'], kw
    )
    ldap_client.change_password.side_effect = lambda username, password: (
        directory_passwords.__setitem__(username, password)
    )
    ldap_client.verify_password.side_effect = lambda username, password: (
        bool(password) and directory_passwords.get(username) == password
    )
    ctx.ldap_client = ldap_client

    task_manager = MagicMock()
    evdi_client = MagicMock()

    accounts = AccountsService(
        context=ctx,
        ldap_client=ldap_client,
        user_pool=user_pool,
        evdi_client=evdi_client,
        task_manager=task_manager,
        token_service=token_service,
    )
    ctx.accounts = accounts

    # Seed default project group and clusteradmin user
    default_group = ctx.group_name_helper.get_default_project_group()
    accounts.group_dao.create_group(
        {
            'title': 'Default project group',
            'group_name': default_group,
            'gid': 5000,
            'group_type': constants.GROUP_TYPE_PROJECT,
            'ref': constants.DEFAULT_PROJECT,
            'enabled': True,
        }
    )
    accounts.group_dao.create_group(
        {
            'title': 'Managers',
            'group_name': 'managers-cluster-group',
            'gid': 5001,
            'group_type': constants.GROUP_TYPE_CLUSTER,
            'enabled': True,
        }
    )
    accounts.group_dao.create_group(
        {
            'title': 'VDC Users',
            'group_name': 'vdc-users-module-group',
            'gid': 5002,
            'group_type': constants.GROUP_TYPE_MODULE,
            'enabled': True,
        }
    )

    return SimpleNamespace(
        ctx=ctx,
        cfg=cfg,
        accounts=accounts,
        token_service=token_service,
        user_pool=user_pool,
        kms=kms_client,
        cognito_idp=cognito_client,
        ldap_client=ldap_client,
        directory_passwords=directory_passwords,
        directory_users=directory_users,
        idea_key=idea_key,
        idea_jwk=idea_jwk,
        cognito_key=cognito_key,
        cognito_jwk=cognito_jwk,
    )


def _create_user_with_password(
    env, username: str, email: str, password: str, sudo=False, groups=None
):
    user = env.accounts.create_user(
        User(
            username=username,
            email=email,
            password=password,
            sudo=sudo,
            additional_groups=groups or [],
        ),
        email_verified=True,
    )
    env.directory_users[username] = {'username': username}
    env.directory_passwords[username] = password
    return user


# --- 1. Tokens from each issuer in each state + KMS signing + runtime state switch ---


def test_tokens_from_each_issuer_work_in_each_state_and_switch_at_runtime(idea_env):
    _create_user_with_password(
        idea_env,
        'alice',
        'alice@example.invalid',
        STRONG_PASSWORD,
        sudo=True,
        groups=['vdc-users-module-group'],
    )
    idea_env.user_pool.reset_mock()

    # In idea state, sign-in issues an IDEA token signed by KMS
    res = idea_env.accounts.initiate_auth(
        InitiateAuthRequest(
            auth_flow='USER_PASSWORD_AUTH',
            username='alice',
            password=STRONG_PASSWORD,
        )
    )
    idea_token = res.auth.access_token
    header = jwt.get_unverified_header(idea_token)
    assert header['alg'] == 'RS256'
    assert header['kid'] == SIGNING_KEY_ID
    assert res.auth.refresh_token.startswith('idr_')
    idea_env.user_pool.initiate_username_password_auth.assert_not_called()

    # Mint a Cognito token for the same user
    now = int(time.time())
    cognito_token = jwt.encode(
        {
            'iss': COGNITO_ISSUER,
            'iat': now,
            'exp': now + 3600,
            'auth_time': now,
            'token_use': 'access',
            'username': 'alice',
            'cognito:groups': ['administrators-cluster-group'],
            'client_id': 'cm-client-id',
        },
        idea_env.cognito_key,
        algorithm='RS256',
        headers={'kid': 'cognito-kid-1'},
    )

    # Both tokens verify in 'idea' state
    decoded_idea = idea_env.token_service.decode_token(idea_token)
    assert decoded_idea['iss'] == IDEA_ISSUER
    assert decoded_idea['username'] == 'alice'
    assert decoded_idea['token_use'] == 'access'
    assert 'administrators-cluster-group' in decoded_idea['cognito:groups']
    assert 'vdc-users-module-group' in decoded_idea['cognito:groups']
    assert idea_env.token_service.decode_token(cognito_token)['iss'] == COGNITO_ISSUER

    # Switch to 'cognito' state at runtime (no restart): both tokens still verify,
    # and new sign-ins go back to user_pool
    idea_env.cfg.put(TOKEN_ISSUER_KEY, 'cognito')
    assert idea_env.token_service.decode_token(idea_token)['username'] == 'alice'
    assert idea_env.token_service.decode_token(cognito_token)['username'] == 'alice'

    idea_env.user_pool.initiate_username_password_auth.return_value = SimpleNamespace(
        auth=SimpleNamespace(access_token=cognito_token)
    )
    idea_env.accounts.initiate_auth(
        InitiateAuthRequest(
            auth_flow='USER_PASSWORD_AUTH',
            username='alice',
            password=STRONG_PASSWORD,
        )
    )
    idea_env.user_pool.initiate_username_password_auth.assert_called_once()

    # Switch back to 'idea' state at runtime: user_pool is no longer called
    idea_env.cfg.put(TOKEN_ISSUER_KEY, 'idea')
    idea_env.user_pool.reset_mock()
    res2 = idea_env.accounts.initiate_auth(
        InitiateAuthRequest(
            auth_flow='USER_PASSWORD_AUTH',
            username='alice',
            password=STRONG_PASSWORD,
        )
    )
    assert res2.auth.refresh_token.startswith('idr_')
    idea_env.user_pool.initiate_username_password_auth.assert_not_called()


def test_kms_signing_failure_returns_clean_error_and_stores_no_session(idea_env):
    _create_user_with_password(
        idea_env, 'alice', 'alice@example.invalid', STRONG_PASSWORD
    )
    idea_env.kms.sign.side_effect = botocore.exceptions.ClientError(
        {'Error': {'Code': 'KMSInternalException', 'Message': 'internal failure'}},
        'Sign',
    )
    with pytest.raises(exceptions.SocaException) as exc:
        idea_env.accounts.initiate_auth(
            InitiateAuthRequest(
                auth_flow='USER_PASSWORD_AUTH',
                username='alice',
                password=STRONG_PASSWORD,
            )
        )
    assert exc.value.error_code == errorcodes.GENERAL_ERROR
    assert 'KMSInternalException' not in exc.value.message
    items = idea_env.accounts.session_dao.table.scan().get('Items', [])
    assert items == []


# --- 2. Refresh sessions table, no rotation, auth_time preserved, disabled/deleted/signed-out ---


def test_refresh_token_uses_sha256_key_does_not_rotate_and_preserves_auth_time(
    idea_env,
):
    _create_user_with_password(
        idea_env, 'alice', 'alice@example.invalid', STRONG_PASSWORD
    )
    sign_in_at = int(time.time()) - 120
    idea_env.accounts.user_dao.table.update_item(
        Key={'username': 'alice'},
        UpdateExpression='SET created_on = :c',
        ExpressionAttributeValues={':c': (sign_in_at - 60) * 1000},
    )
    with patch(
        'ideaclustermanager.app.accounts.idea_token_issuer.time.time',
        return_value=sign_in_at,
    ):
        res = idea_env.accounts.initiate_auth(
            InitiateAuthRequest(
                auth_flow='USER_PASSWORD_AUTH',
                username='alice',
                password=STRONG_PASSWORD,
            )
        )
    refresh_token = res.auth.refresh_token
    assert refresh_token.startswith('idr_')
    assert len(refresh_token) >= 47  # idr_ + 256-bit urlsafe token

    # Verify table holds ONLY the SHA-256 digest and never the raw token
    rows = idea_env.accounts.session_dao.table.scan()['Items']
    assert len(rows) == 1
    row = rows[0]
    assert (
        row['token_hash'] == hashlib.sha256(refresh_token.encode('utf-8')).hexdigest()
    )
    assert refresh_token not in json.dumps(row, default=str)
    assert row['username'] == 'alice'
    assert row['sso'] is False
    original_auth_time = int(row['auth_time'])
    assert original_auth_time == sign_in_at

    # Refresh twice (like two browser tabs) at a later time: token does not rotate
    # and auth_time remains the original sign-in time
    later = original_auth_time + 120
    with patch(
        'ideaclustermanager.app.accounts.idea_token_issuer.time.time',
        return_value=later,
    ):
        r1 = idea_env.accounts.initiate_auth(
            InitiateAuthRequest(
                auth_flow='REFRESH_TOKEN_AUTH',
                username='alice',
                refresh_token=refresh_token,
            )
        )
        r2 = idea_env.accounts.initiate_auth(
            InitiateAuthRequest(
                auth_flow='REFRESH_TOKEN_AUTH',
                username='alice',
                refresh_token=refresh_token,
            )
        )
    assert r1.auth.refresh_token is None
    assert r2.auth.refresh_token is None
    c1 = idea_env.token_service.decode_token(r1.auth.access_token)
    c2 = idea_env.token_service.decode_token(r2.auth.access_token)
    assert c1['auth_time'] == original_auth_time
    assert c2['auth_time'] == original_auth_time
    assert c1['iat'] == later

    # SignOut deletes the session row and refuses further refresh
    idea_env.user_pool.reset_mock()
    idea_env.accounts.sign_out(refresh_token=refresh_token, sso_auth=False)
    with pytest.raises(exceptions.SocaException) as exc:
        idea_env.accounts.initiate_auth(
            InitiateAuthRequest(
                auth_flow='REFRESH_TOKEN_AUTH',
                username='alice',
                refresh_token=refresh_token,
            )
        )
    assert exc.value.error_code == errorcodes.UNAUTHORIZED_ACCESS
    idea_env.user_pool.assert_not_called()


@pytest.mark.parametrize('action', ['disable', 'delete', 'global_sign_out'])
def test_disabled_deleted_and_signed_out_accounts_refused_on_access_and_refresh(
    idea_env, action
):
    _create_user_with_password(idea_env, 'bob', 'bob@example.invalid', STRONG_PASSWORD)
    sign_in_time = int(time.time()) - 10
    with patch(
        'ideaclustermanager.app.accounts.idea_token_issuer.time.time',
        return_value=sign_in_time,
    ):
        res = idea_env.accounts.initiate_auth(
            InitiateAuthRequest(
                auth_flow='USER_PASSWORD_AUTH',
                username='bob',
                password=STRONG_PASSWORD,
            )
        )
    access_token = res.auth.access_token
    refresh_token = res.auth.refresh_token
    idea_env.user_pool.reset_mock()

    if action == 'disable':
        idea_env.accounts.disable_user('bob')
    elif action == 'delete':
        idea_env.accounts.user_dao.delete_user('bob')
        idea_env.token_service.invalidate_user_session_cache('bob')
    elif action == 'global_sign_out':
        idea_env.accounts.global_sign_out('bob')

    # Access token must be refused
    with pytest.raises(exceptions.SocaException) as access_exc:
        idea_env.token_service.decode_token(access_token)
    assert access_exc.value.error_code == errorcodes.AUTH_TOKEN_EXPIRED

    # Refresh token must be refused
    with pytest.raises(exceptions.SocaException) as refresh_exc:
        idea_env.accounts.initiate_auth(
            InitiateAuthRequest(
                auth_flow='REFRESH_TOKEN_AUTH',
                username='bob',
                refresh_token=refresh_token,
            )
        )
    assert refresh_exc.value.error_code == errorcodes.UNAUTHORIZED_ACCESS
    idea_env.user_pool.admin_global_sign_out.assert_not_called()
    idea_env.user_pool.admin_disable_user.assert_not_called()


# --- 3. Public JWKS endpoint ---


def test_public_jwks_endpoint_serves_only_public_keys_with_no_auth_and_rotation(
    idea_env,
):
    _, second_jwk = _make_rsa_key('22222222-2222-3333-4444-555555555555')
    # Inject a private parameter to confirm extract_public_jwks strips it
    dirty_jwk = {**idea_env.idea_jwk, 'd': 'private-key-material-must-not-leak'}
    idea_env.cfg.put(
        IDEA_PUBLIC_KEYS_KEY, json.dumps({'keys': [dirty_jwk, second_jwk]})
    )

    server = MagicMock()
    register_jwks_routes(idea_env.ctx, server)
    registered_paths = [
        call.args[1] for call in server.http_app.add_route.call_args_list
    ]
    assert '/.well-known/jwks.json' in registered_paths
    assert '/cluster-manager/.well-known/jwks.json' in registered_paths

    handler = server.http_app.add_route.call_args_list[0].args[0]
    response = asyncio.run(handler(MagicMock()))
    body = json.loads(response.body.decode('utf-8'))
    assert response.status == 200
    assert len(body['keys']) == 2
    assert {k['kid'] for k in body['keys']} == {
        SIGNING_KEY_ID,
        '22222222-2222-3333-4444-555555555555',
    }
    for key in body['keys']:
        assert 'd' not in key
        assert 'p' not in key


# --- 4. Auth.IssueServiceToken ---


def test_issue_service_token_enforces_scopes_same_refusal_and_rate_limit(idea_env):
    # Valid subset of scheduler scopes succeeds
    result = idea_env.accounts.issue_service_token(
        IssueServiceTokenRequest(
            client_id='sched-client-id',
            client_secret='example-one',
            scopes=['cluster-manager/read'],
        ),
        source='10.0.0.5',
    )
    decoded = idea_env.token_service.decode_token(result.access_token)
    assert 'username' not in decoded
    assert 'cognito:groups' not in decoded
    assert decoded['client_id'] == 'sched-client-id'
    assert decoded['scope'] == 'cluster-manager/read'
    authz = idea_env.token_service.get_authorization(decoded)
    assert authz.type == ApiAuthorizationType.APP

    # Asking for more scope than the client has (e.g. scheduler asking for dcv sm_scope) is refused
    with pytest.raises(exceptions.SocaException) as scope_exc:
        idea_env.accounts.issue_service_token(
            IssueServiceTokenRequest(
                client_id='sched-client-id',
                client_secret='example-one',
                scopes=['cluster-manager/read', 'dcv-session-manager/sm_scope'],
            ),
            source='10.0.0.5',
        )
    assert scope_exc.value.error_code == errorcodes.UNAUTHORIZED_ACCESS

    # Unknown client and wrong secret get the exact same refusal
    with pytest.raises(exceptions.SocaException) as unknown_exc:
        idea_env.accounts.issue_service_token(
            IssueServiceTokenRequest(
                client_id='unknown-client',
                client_secret='any-secret',
            ),
            source='10.0.0.9',
        )
    with pytest.raises(exceptions.SocaException) as wrong_exc:
        idea_env.accounts.issue_service_token(
            IssueServiceTokenRequest(
                client_id='sched-client-id',
                client_secret='wrong-secret',
            ),
            source='10.0.0.9',
        )
    assert unknown_exc.value.error_code == wrong_exc.value.error_code
    assert unknown_exc.value.message == wrong_exc.value.message

    # Wrong attempts are counted like passwords and block the caller after the limit
    for _ in range(idea_env.accounts.PASSWORD_REFUSALS_ALLOWED):
        with pytest.raises(exceptions.SocaException):
            idea_env.accounts.issue_service_token(
                IssueServiceTokenRequest(
                    client_id='sched-client-id',
                    client_secret='wrong-secret',
                ),
                source='10.0.0.10',
            )
    # Even the real secret from that source is now rate-limited
    with pytest.raises(exceptions.SocaException) as limited_exc:
        idea_env.accounts.issue_service_token(
            IssueServiceTokenRequest(
                client_id='sched-client-id',
                client_secret='example-one',
            ),
            source='10.0.0.10',
        )
    assert limited_exc.value.error_code == errorcodes.UNAUTHORIZED_ACCESS

    # Refused while token_issuer is cognito
    idea_env.cfg.put(TOKEN_ISSUER_KEY, 'cognito')
    with pytest.raises(exceptions.SocaException) as disabled_exc:
        idea_env.accounts.issue_service_token(
            IssueServiceTokenRequest(
                client_id='sched-client-id',
                client_secret='example-one',
            ),
            source='10.0.0.11',
        )
    assert disabled_exc.value.error_code == errorcodes.UNAUTHORIZED_ACCESS


def test_older_client_pair_is_read_only_when_there_is_no_service_pair(idea_env):
    idea_env.cfg.put('scheduler.client_id', 'old-id')
    idea_env.cfg.put('scheduler.client_secret', 'old-example')
    read = []
    get_secret = idea_env.cfg.get_secret
    idea_env.cfg.get_secret = lambda key, *args, **kwargs: (
        read.append(key) or get_secret(key, *args, **kwargs)
    )
    request = IssueServiceTokenRequest(
        client_id='sched-client-id', client_secret='example-one'
    )

    assert idea_env.accounts.issue_service_token(request, source='10.0.0.5')
    assert 'scheduler.service_client_id' in read
    assert 'scheduler.client_id' not in read

    # a module whose stack has not written a service pair still signs in with its own
    idea_env.cfg.put('scheduler.service_client_id', '')
    request = IssueServiceTokenRequest(client_id='old-id', client_secret='old-example')
    assert idea_env.accounts.issue_service_token(request, source='10.0.0.5')
    assert 'scheduler.client_id' in read


def test_api_invoker_masks_service_token_and_break_glass_secrets(idea_env):
    invoker = ClusterManagerApiInvoker(idea_env.ctx)

    req_ctx = MagicMock(spec=ApiInvocationContext)
    req_ctx.namespace = 'Auth.IssueServiceToken'
    req_ctx.get_request.return_value = {
        'header': {'namespace': 'Auth.IssueServiceToken'},
        'payload': {'client_id': 'sched-id', 'client_secret': 'top-secret'},
    }
    req_ctx.get_request_payload_as.return_value = IssueServiceTokenRequest(
        client_id='sched-id', client_secret='top-secret'
    )
    logged_req = invoker.get_request_logging_payload(req_ctx)
    assert logged_req['payload']['client_secret'] == '*****'
    assert 'top-secret' not in json.dumps(logged_req)


def _public_key(private_key) -> str:
    der = private_key.public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    return base64.urlsafe_b64encode(der).decode().rstrip('=')


def _sealed(idea_env) -> str:
    return idea_env.cfg.get_string('identity-provider.local_sign_in.sealed_password')


def _unseal(idea_env, private_key) -> str:
    sealed = base64.b64decode(_sealed(idea_env))
    shared_secret = private_key.decapsulate(sealed[:1088])
    return (
        AESGCM(shared_secret).decrypt(sealed[1088:1100], sealed[1100:], None).decode()
    )


# --- 5. Directory password bind across OpenLDAP, AWS Managed AD, and self-managed AD ---


def test_empty_password_is_refused_before_binding():
    cfg = SocaConfig({'directoryservice': {'ldap_options': []}})
    ctx = MagicMock()
    ctx.config.return_value = cfg
    ctx.logger.return_value = MagicMock()

    client = object.__new__(OpenLDAPClient)
    client.context = ctx
    client.logger = MagicMock()
    client.options = LdapClientOptions(
        uri='ldaps://ldap.example.invalid',
        domain_name='idea.local',
        root_username='admin',
        root_password='secret',
    )

    with patch(
        'ideaclustermanager.app.accounts.ldapclient.abstract_ldap_client.ldap.initialize'
    ) as init:
        assert client.verify_password('alice', '') is False
        assert client.verify_password('alice', None) is False
        init.assert_not_called()


def test_verify_password_works_for_openldap_aws_managed_ad_and_self_managed_ad():
    cfg = SocaConfig(
        {
            'directoryservice': {
                'provider': constants.DIRECTORYSERVICE_AWS_MANAGED_ACTIVE_DIRECTORY,
                'users': {'ou': 'OU=Users,DC=corp,DC=example,DC=invalid'},
            }
        }
    )
    ctx = MagicMock()
    ctx.config.return_value = cfg
    ctx.logger.return_value = MagicMock()

    # 1) OpenLDAP
    openldap = object.__new__(OpenLDAPClient)
    openldap.context = ctx
    openldap.logger = MagicMock()
    openldap.options = LdapClientOptions(
        uri='ldaps://openldap.example.invalid',
        domain_name='idea.local',
        root_username='admin',
        root_password='secret',
    )
    conn = MagicMock()
    with patch(
        'ideaclustermanager.app.accounts.ldapclient.abstract_ldap_client.ldap.initialize',
        return_value=conn,
    ) as init:
        assert openldap.verify_password('alice', 'good-pw') is True
        init.assert_called_once_with('ldaps://openldap.example.invalid')
        conn.bind_s.assert_called_once_with(
            who='cn=alice,ou=People,dc=idea,dc=local',
            cred='good-pw',
            method=ldap.AUTH_SIMPLE,
        )
        conn.unbind_ext_s.assert_called_once()

    # 2) AWS Managed AD & 3) Self-managed AD (nested OU, CN != sAMAccountName)
    for provider, nested_dn in (
        (
            constants.DIRECTORYSERVICE_AWS_MANAGED_ACTIVE_DIRECTORY,
            'CN=alice,OU=Users,OU=CORP,DC=corp,DC=example,DC=invalid',
        ),
        (
            constants.DIRECTORYSERVICE_ACTIVE_DIRECTORY,
            'CN=Alice Researcher,OU=Eng,OU=Users,DC=corp,DC=example,DC=invalid',
        ),
    ):
        cfg.put('directoryservice.provider', provider)
        ad = object.__new__(ActiveDirectoryClient)
        ad.context = ctx
        ad.logger = MagicMock()
        ad.options = LdapClientOptions(
            uri='ldaps://ad.example.invalid',
            domain_name='corp.example.invalid',
            ad_netbios='CORP',
            directory_id='d-1234567890'
            if provider == constants.DIRECTORYSERVICE_AWS_MANAGED_ACTIVE_DIRECTORY
            else None,
            root_username='Admin',
            root_password='secret',
        )
        ad.search_s = MagicMock(return_value=[(nested_dn, {})])
        ad_conn = MagicMock()
        with patch(
            'ideaclustermanager.app.accounts.ldapclient.abstract_ldap_client.ldap.initialize',
            return_value=ad_conn,
        ) as init:
            assert ad.verify_password('alice', 'ad-pw') is True
            init.assert_called_once_with('ldaps://ad.example.invalid')
            ad_conn.bind_s.assert_called_once_with(
                who=nested_dn, cred='ad-pw', method=ldap.AUTH_SIMPLE
            )
            ad_conn.unbind_ext_s.assert_called_once()

        # Wrong password returns False and still unbinds
        ad_conn.reset_mock()
        ad_conn.bind_s.side_effect = ldap.INVALID_CREDENTIALS('bad password')
        with patch(
            'ideaclustermanager.app.accounts.ldapclient.abstract_ldap_client.ldap.initialize',
            return_value=ad_conn,
        ):
            assert ad.verify_password('alice', 'wrong-pw') is False
            ad_conn.unbind_ext_s.assert_called_once()


# --- 6. Local sign-in window (closed, open, expired mid-session) & break glass ---


def test_local_sign_in_window_closed_open_and_expired_mid_session(idea_env):
    _create_user_with_password(
        idea_env, 'clusteradmin', 'admin@example.invalid', STRONG_PASSWORD, sudo=True
    )
    _create_user_with_password(
        idea_env, 'alice', 'alice@example.invalid', STRONG_PASSWORD, sudo=False
    )

    # SSO off: everyone can sign in with password
    r_user = idea_env.accounts.initiate_auth(
        InitiateAuthRequest(
            auth_flow='USER_PASSWORD_AUTH', username='alice', password=STRONG_PASSWORD
        )
    )
    assert r_user.auth.access_token

    # Turn SSO on with window closed: both alice and clusteradmin are refused with the same text
    idea_env.cfg.put('identity-provider.cognito.sso_enabled', True)
    with pytest.raises(exceptions.SocaException) as user_exc:
        idea_env.accounts.initiate_auth(
            InitiateAuthRequest(
                auth_flow='USER_PASSWORD_AUTH',
                username='alice',
                password=STRONG_PASSWORD,
            )
        )
    with pytest.raises(exceptions.SocaException) as admin_exc:
        idea_env.accounts.initiate_auth(
            InitiateAuthRequest(
                auth_flow='USER_PASSWORD_AUTH',
                username='clusteradmin',
                password=STRONG_PASSWORD,
            )
        )
    assert 'Invalid username or password' in user_exc.value.message
    assert admin_exc.value.message == user_exc.value.message

    # Open window for 30 minutes (1800s < 3600s access TTL): clusteradmin gets a session capped at open_until
    now = int(time.time())
    open_until = now + 1800
    idea_env.cfg.db.set_config_entry(LOCAL_SIGN_IN_OPEN_UNTIL_KEY, open_until)

    # Regular user is still refused
    with pytest.raises(exceptions.SocaException) as user_still_exc:
        idea_env.accounts.initiate_auth(
            InitiateAuthRequest(
                auth_flow='USER_PASSWORD_AUTH',
                username='alice',
                password=STRONG_PASSWORD,
            )
        )
    assert 'Invalid username or password' in user_still_exc.value.message

    # Cluster administrator signs in; access token exp and session expires are capped at open_until
    with (
        patch('ideaclustermanager.app.accounts.idea_auth.time.time', return_value=now),
        patch(
            'ideaclustermanager.app.accounts.idea_token_issuer.time.time',
            return_value=now,
        ),
    ):
        admin_res = idea_env.accounts.initiate_auth(
            InitiateAuthRequest(
                auth_flow='USER_PASSWORD_AUTH',
                username='clusteradmin',
                password=STRONG_PASSWORD,
            )
        )
    decoded = idea_env.token_service.decode_token(admin_res.auth.access_token)
    assert decoded['exp'] == open_until
    session_row = idea_env.accounts.session_dao.get_session(
        admin_res.auth.refresh_token
    )
    assert int(session_row['expires']) == open_until

    # Window expires mid-session: refresh is refused
    after_window = open_until + 5
    with (
        patch(
            'ideaclustermanager.app.accounts.idea_auth.time.time',
            return_value=after_window,
        ),
        patch(
            'ideaclustermanager.app.accounts.idea_token_issuer.time.time',
            return_value=after_window,
        ),
    ):
        with pytest.raises(exceptions.SocaException) as expired_exc:
            idea_env.accounts.initiate_auth(
                InitiateAuthRequest(
                    auth_flow='REFRESH_TOKEN_AUTH',
                    username='clusteradmin',
                    refresh_token=admin_res.auth.refresh_token,
                )
            )
    assert expired_exc.value.error_code == errorcodes.UNAUTHORIZED_ACCESS


def test_break_glass_writable_and_readonly_while_idp_unreachable(idea_env, caplog):
    _create_user_with_password(
        idea_env, 'clusteradmin', 'admin@example.invalid', STRONG_PASSWORD, sudo=True
    )
    idea_env.cfg.put('identity-provider.cognito.sso_enabled', True)
    # Identity provider (Cognito / OIDC) is completely unreachable
    idea_env.cognito_idp.side_effect = RuntimeError('identity provider unreachable')
    idea_env.user_pool.side_effect = RuntimeError('identity provider unreachable')

    # Without a usable key to seal the password with, nothing changes
    other = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    for key in (None, '', 'not-a-key', _public_key(other)):
        with pytest.raises(exceptions.SocaException):
            idea_env.accounts.open_local_sign_in(hours=2, public_key=key)
    assert idea_env.accounts.idea_auth.get_local_sign_in_open_until() == 0

    # Writable directory: seals the password, writes it to the directory, never logs or returns it
    private_key = mlkem.MLKEM768PrivateKey.generate()
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger='idea-auth'):
        opened = idea_env.accounts.open_local_sign_in(
            hours=2, actor='ops-user', public_key=_public_key(private_key)
        )
    password = _unseal(idea_env, private_key)
    assert opened.username == 'clusteradmin'
    assert opened.readonly_directory is False
    assert len(password) >= 14
    assert idea_env.directory_passwords['clusteradmin'] == password
    assert password not in opened.model_dump_json()
    assert len(caplog.records) == 1
    assert 'ops-user' in caplog.records[0].message
    assert '2 hours' in caplog.records[0].message
    assert password not in caplog.records[0].message

    # Admin can sign in with the generated password while IdP is unreachable
    res = idea_env.accounts.initiate_auth(
        InitiateAuthRequest(
            auth_flow='USER_PASSWORD_AUTH',
            username='clusteradmin',
            password=password,
        )
    )
    assert res.auth.access_token

    # close-local-sign-in closes the window at once and ends the active session
    closed = idea_env.accounts.close_local_sign_in(actor='ops-user')
    assert closed.closed is True
    assert idea_env.accounts.idea_auth.get_local_sign_in_open_until() == 0
    with pytest.raises(exceptions.SocaException):
        idea_env.accounts.initiate_auth(
            InitiateAuthRequest(
                auth_flow='REFRESH_TOKEN_AUTH',
                username='clusteradmin',
                refresh_token=res.auth.refresh_token,
            )
        )

    # Read-only directory: does NOT write a password to the directory
    idea_env.ldap_client.is_readonly.return_value = True
    idea_env.ldap_client.change_password.reset_mock()
    opened_ro = idea_env.accounts.open_local_sign_in(hours=1, actor='ops-user')
    assert opened_ro.readonly_directory is True
    assert _sealed(idea_env) == 'directory'
    idea_env.ldap_client.change_password.assert_not_called()


def test_break_glass_cli_commands_never_print_a_password(monkeypatch):
    runner = CliRunner()
    fake_cli_ctx = MagicMock()
    printed = []
    fake_cli_ctx.print.side_effect = printed.append
    fake_cli_ctx.config.return_value.get_cluster_external_endpoint.return_value = (
        'https://portal.example.invalid'
    )
    fake_cli_ctx.config.return_value.get_string.return_value = '/'
    fake_cli_ctx.unix_socket_client.invoke_alt.return_value = SimpleNamespace(
        username='clusteradmin',
        open_until=1800000000,
        readonly_directory=False,
    )
    monkeypatch.setattr(
        accounts_cli, 'build_cli_context', lambda **kwargs: fake_cli_ctx
    )

    res = runner.invoke(
        accounts_cli.accounts,
        ['open-local-sign-in', '--hours', '2', '--public-key', 'marker'],
    )
    assert res.exit_code == 0
    sent = fake_cli_ctx.unix_socket_client.invoke_alt.call_args.kwargs['payload']
    assert sent.public_key == 'marker'
    assert not any('password' in line.lower() for line in printed)
    assert any(
        'https://portal.example.invalid/#/auth/administrator' in line
        for line in printed
    )

    # Non-root context path and read-only directory output
    printed.clear()
    fake_cli_ctx.config.return_value.get_string.return_value = '/portal/'
    fake_cli_ctx.unix_socket_client.invoke_alt.return_value = SimpleNamespace(
        username='clusteradmin',
        open_until=1800000000,
        readonly_directory=True,
    )
    res_ro = runner.invoke(
        accounts_cli.accounts, ['open-local-sign-in', '--hours', '1']
    )
    assert res_ro.exit_code == 0
    assert any('read-only' in line.lower() for line in printed)
    assert any(
        'https://portal.example.invalid/portal/#/auth/administrator' in line
        for line in printed
    )

    # Close command
    printed.clear()
    fake_cli_ctx.unix_socket_client.invoke_alt.return_value = SimpleNamespace(
        closed=True
    )
    res_close = runner.invoke(accounts_cli.accounts, ['close-local-sign-in'])
    assert res_close.exit_code == 0
    assert any('closed' in line.lower() for line in printed)


# --- 7. Account lifecycle & OIDC SSO in idea state (zero user pool calls) ---


def test_account_lifecycle_and_password_flows_make_no_user_pool_calls_in_idea_mode(
    idea_env,
):
    idea_env.user_pool.reset_mock()

    # Create, add/remove group, add/remove sudo, modify email, change password, reset password,
    # disable, enable, delete, provision operations leads, reconciler upstream
    _create_user_with_password(
        idea_env, 'carol', 'carol@example.invalid', STRONG_PASSWORD
    )
    idea_env.accounts.add_users_to_group(['carol'], 'vdc-users-module-group')
    idea_env.accounts.add_sudo_user('carol')
    idea_env.accounts.modify_user(
        User(username='carol', email='carol2@example.invalid')
    )
    idea_env.accounts.change_password(
        access_token='unused',
        username='carol',
        old_password=STRONG_PASSWORD,
        new_password=NEW_PASSWORD,
    )
    assert idea_env.directory_passwords['carol'] == NEW_PASSWORD

    # Short password rejected by 14-char policy without calling user pool
    with pytest.raises(exceptions.SocaException) as policy_exc:
        idea_env.accounts.reset_password('carol', password='Aa1!' * 2)
    assert policy_exc.value.error_code == errorcodes.INVALID_PARAMS

    # Admin reset with valid password sets directory password
    idea_env.accounts.reset_password('carol', password=RESET_PASSWORD)
    assert idea_env.directory_passwords['carol'] == RESET_PASSWORD

    # Forgot password by email is refused with no user pool call
    with pytest.raises(exceptions.SocaException) as forgot_exc:
        idea_env.accounts.forgot_password('carol')
    assert forgot_exc.value.error_code == errorcodes.INVALID_PARAMS

    idea_env.accounts.remove_sudo_user('carol')
    idea_env.accounts.remove_users_from_group(['carol'], 'vdc-users-module-group')
    idea_env.accounts.disable_user('carol')
    idea_env.accounts.enable_user('carol')
    idea_env.accounts.provision_operations_leads_group('operations-leads-cluster-group')

    # Reconciler skips Cognito check in idea mode
    reconciler = AccountReconciler(idea_env.ctx)
    carol_user = idea_env.accounts.get_user('carol')
    states = reconciler.upstream(
        carol_user,
        {'check_directory': False, 'check_okta': False, 'check_cognito': True},
    )
    assert 'cognito' not in states

    # AccountsAPI.is_applicable works even when user_pool is None
    idea_env.ctx.user_pool = None
    api = AccountsAPI(idea_env.ctx)
    inv_ctx = MagicMock()
    inv_ctx.get_decoded_token.return_value = {
        'cognito:groups': ['administrators-cluster-group']
    }
    assert api.is_applicable(inv_ctx, 'cluster-manager/write') is True

    idea_env.user_pool.assert_not_called()


def test_direct_oidc_sso_issues_idea_token_and_reads_settings_without_cognito(idea_env):
    _create_user_with_password(
        idea_env, 'dana', 'dana@example.invalid', STRONG_PASSWORD
    )
    idea_env.cfg.put('identity-provider.cognito.sso_enabled', True)
    idea_env.cfg.put(
        'identity-provider.cognito.sso_oidc_issuer', 'https://idp.example.invalid'
    )
    # an upgraded cluster still has the user pool's own client here
    idea_env.cfg.put('identity-provider.cognito.sso_client_id', 'pool-client')
    idea_env.cfg.put('identity-provider.cognito.sso_oidc_client_id', 'oidc-client')
    idea_env.cfg.put('identity-provider.cognito.sso_oidc_client_secret', 'oidc-secret')
    idea_env.cfg.put(
        'identity-provider.cognito.sso_oidc_authorize_url',
        'https://idp.example.invalid/authorize',
    )
    idea_env.cfg.put(
        'identity-provider.cognito.sso_oidc_token_url',
        'https://idp.example.invalid/token',
    )
    idea_env.cfg.put(
        'identity-provider.cognito.sso_oidc_jwks_uri',
        'https://idp.example.invalid/jwks.json',
    )
    idea_env.cfg.put(
        'identity-provider.cognito.sso_oidc_attributes_url',
        'https://idp.example.invalid/userinfo',
    )
    idea_env.cfg.put('identity-provider.cognito.user_pool_id', '')
    idea_env.ctx.user_pool = None

    assert signs_in_directly(idea_env.cfg) is True

    oidc = OidcSignIn(idea_env.ctx)
    provider = oidc.provider()
    assert provider.issuer == 'https://idp.example.invalid'
    assert provider.client_id == 'oidc-client'
    assert provider.client_secret == 'oidc-secret'
    idea_env.cognito_idp.describe_identity_provider.assert_not_called()

    # Finish SSO through WebPortal._finish_sso: issues IDEA token and saves encrypted state
    portal = WebPortal(idea_env.ctx, MagicMock())
    portal._oidc_sign_in = MagicMock()
    portal._oidc_sign_in.finish.return_value = 'dana'

    browser_key = 'browser-key-marker'
    state = 'state-marker-1'
    idea_env.accounts.sso_state_dao.create_sso_state(
        {
            'state': state,
            'redirect_uri': 'https://portal.example.invalid/sso/oauth2/callback',
            'browser_key_hash': Utils.sha256(browser_key),
            'direct': True,
            'nonce': 'nonce-1',
            'code_verifier': 'verifier-1',
        }
    )

    redirect = portal._finish_sso('auth-code-1', state, browser_key)
    assert 'sso_auth_status=SUCCESS' in redirect

    redeemed = idea_env.accounts.initiate_auth(
        InitiateAuthRequest(
            auth_flow='SSO_AUTH',
            authorization_code=f'{state}.{browser_key}',
        )
    )
    decoded = idea_env.token_service.decode_token(redeemed.auth.access_token)
    assert decoded['iss'] == IDEA_ISSUER
    assert decoded['username'] == 'dana'
    assert redeemed.auth.refresh_token.startswith('idr_')

    # SSO refresh works with sso=True and is refused on non-SSO refresh flow
    refreshed = idea_env.accounts.initiate_auth(
        InitiateAuthRequest(
            auth_flow='SSO_REFRESH_TOKEN_AUTH',
            username='dana',
            refresh_token=redeemed.auth.refresh_token,
        )
    )
    assert (
        idea_env.token_service.decode_token(refreshed.auth.access_token)['username']
        == 'dana'
    )
    with pytest.raises(exceptions.SocaException):
        idea_env.accounts.initiate_auth(
            InitiateAuthRequest(
                auth_flow='REFRESH_TOKEN_AUTH',
                username='dana',
                refresh_token=redeemed.auth.refresh_token,
            )
        )


# --- 8. Bootstrap walkthrough steps owned by auth-core ---


def test_bootstrap_admin_creation_no_email_retries_and_rolls_back_on_failure(idea_env):
    # No administrator_email configured
    idea_env.cfg.put('cluster.administrator_email', '')

    # Directory fails twice, succeeds on 3rd attempt
    attempts = {'count': 0}

    def flaky_sync_user(**kw):
        attempts['count'] += 1
        if attempts['count'] < 3:
            raise ldap.SERVER_DOWN('directory starting up')
        idea_env.directory_users[kw['username']] = kw

    idea_env.ldap_client.sync_user.side_effect = flaky_sync_user
    sleeps = []
    created = idea_env.accounts.idea_auth.create_cluster_administrator(
        'clusteradmin', '', max_attempts=4, base_delay=0.1, sleep=sleeps.append
    )
    assert created.username == 'clusteradmin'
    assert attempts['count'] == 3
    assert sleeps == [0.1, 0.2]
    # No usable password was set in the directory
    assert 'clusteradmin' not in idea_env.directory_passwords
    assert idea_env.ldap_client.verify_password('clusteradmin', '') is False

    # Now verify rollback when directory never comes up: no half-account left behind
    idea_env.accounts.user_dao.delete_user('clusteradmin')
    idea_env.accounts.group_dao.delete_group('clusteradmin-user-group')
    idea_env.ldap_client.sync_user.side_effect = ldap.SERVER_DOWN('directory down')

    with pytest.raises(exceptions.SocaException):
        idea_env.accounts.idea_auth.create_cluster_administrator(
            'clusteradmin', '', max_attempts=2, base_delay=0.05, sleep=lambda _: None
        )
    assert idea_env.accounts.user_dao.get_user('clusteradmin') is None
    assert idea_env.accounts.group_dao.get_group('clusteradmin-user-group') is None


def test_turning_sso_on_requires_another_enabled_administrator_with_email(idea_env):
    # Only clusteradmin exists -> turning SSO on must be refused with the command to create one
    _create_user_with_password(
        idea_env, 'clusteradmin', 'admin@example.invalid', STRONG_PASSWORD, sudo=True
    )
    settings_api = ClusterSettingsAPI(idea_env.ctx)

    with pytest.raises(exceptions.SocaException) as refused:
        settings_api.validate_sso_settings(
            'identity-provider', {'cognito': {'sso_enabled': True}}
        )
    assert refused.value.error_code == errorcodes.INVALID_PARAMS
    assert 'accounts create-user' in refused.value.message
    assert '--sudo' in refused.value.message

    # A non-admin user with email is not enough
    _create_user_with_password(
        idea_env, 'regular', 'regular@example.invalid', STRONG_PASSWORD, sudo=False
    )
    with pytest.raises(exceptions.SocaException):
        settings_api.validate_sso_settings(
            'identity-provider', {'cognito': {'sso_enabled': True}}
        )

    # A disabled administrator with email is not enough
    _create_user_with_password(
        idea_env,
        'disabledadmin',
        'disabled@example.invalid',
        STRONG_PASSWORD,
        sudo=True,
    )
    idea_env.accounts.disable_user('disabledadmin')
    with pytest.raises(exceptions.SocaException):
        settings_api.validate_sso_settings(
            'identity-provider', {'cognito': {'sso_enabled': True}}
        )

    # An enabled second administrator with an email address unlocks turning SSO on
    _create_user_with_password(
        idea_env, 'secondadmin', 'second@example.invalid', STRONG_PASSWORD, sudo=True
    )
    settings_api.validate_sso_settings(
        'identity-provider', {'cognito': {'sso_enabled': True}}
    )


def _kerberos_client(uri='ldap://corp.example.com'):
    from ideaclustermanager.app.accounts.ldapclient.active_directory_client import (
        ActiveDirectoryClient,
    )

    client = ActiveDirectoryClient.__new__(ActiveDirectoryClient)
    client.options = SimpleNamespace(
        uri=uri, connection_timeout=5, domain_name='corp.example.com'
    )
    client.logger = MagicMock()
    return client


@pytest.mark.parametrize(
    'returncode, stderr, expected',
    [
        (0, '', True),
        (1, 'kinit: Password incorrect while getting initial credentials', False),
        (1, "kinit: Client's credentials have been revoked while getting", False),
        (1, 'kinit: Cannot contact any KDC for realm', None),
    ],
)
def test_active_directory_without_tls_never_binds_with_the_password(
    monkeypatch, returncode, stderr, expected
):
    import ldap
    from ideaclustermanager.app.accounts.ldapclient import sealed_connection

    seen = {}

    def run(command, **kwargs):
        seen.update(command=command, **kwargs)
        return SimpleNamespace(returncode=returncode, stderr=stderr)

    monkeypatch.setattr(sealed_connection.subprocess, 'run', run)
    monkeypatch.setattr(
        ldap, 'initialize', MagicMock(side_effect=AssertionError('no bind'))
    )
    client = _kerberos_client()
    if expected is None:
        with pytest.raises(ldap.SERVER_DOWN):
            client.verify_password('alice', 'typed by alice')
    else:
        assert client.verify_password('alice', 'typed by alice') is expected
    assert seen['command'][-1] == 'alice@CORP.EXAMPLE.COM'
    assert 'typed by alice' not in ' '.join(seen['command'])
    assert 'typed by alice' not in str(seen['env'])


@pytest.mark.parametrize('username', ['-V', 'a@OTHER.REALM', 'host/dc1', ''])
def test_a_username_kerberos_would_read_differently_is_refused(monkeypatch, username):
    from ideaclustermanager.app.accounts.ldapclient import sealed_connection

    monkeypatch.setattr(
        sealed_connection.subprocess,
        'run',
        MagicMock(side_effect=AssertionError('no kinit')),
    )
    assert _kerberos_client().verify_password(username, 'anything') is False
