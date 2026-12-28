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

import hashlib
import json
import time
from unittest.mock import MagicMock, patch

import jwt
import pytest
import requests
from cryptography.hazmat.primitives.asymmetric import rsa
from jwt.algorithms import RSAAlgorithm

from ideadatamodel import constants, errorcodes, exceptions
from ideasdk.auth import (
    TOKEN_ISSUER_KEY,
    TokenService,
    TokenServiceOptions,
    is_idea_token_issuer,
    service_token_options,
)
from ideasdk.auth.idea_service_token import request_service_token
from ideasdk.aws.aws_client_provider import AWS_CLIENT_KMS, SUPPORTED_CLIENTS
from ideasdk.config.soca_config import SocaConfig


IDEA_ISSUER = 'https://cluster.example.invalid/cluster-manager'


def _rsa_pair(kid: str = 'key-1'):
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({'kid': kid, 'use': 'sig', 'alg': 'RS256'})
    return private_key, json.dumps({'keys': [jwk]})


def _sign(private_key, claims, kid: str = 'key-1') -> str:
    return jwt.encode(claims, private_key, algorithm='RS256', headers={'kid': kid})


def _context(config_values: dict):
    cfg = SocaConfig(config_values)
    cfg.get_cluster_internal_endpoint = lambda: 'https://internal.cluster.invalid'
    cfg.get_module_id = lambda name: (
        'cluster-manager' if name == constants.MODULE_CLUSTER_MANAGER else name
    )
    cfg.get_secret = lambda key, default=None, required=False, module_id=None: (
        cfg.get_string(key, default=default, required=required)
    )
    ctx = MagicMock()
    ctx.config.return_value = cfg
    ctx.cluster_name.return_value = 'idea-test'
    ctx.logger.return_value = MagicMock()
    return ctx, cfg


def _fake_response(status_code: int = 200, body=None):
    resp = MagicMock()
    resp.status_code = status_code
    if isinstance(body, Exception):
        resp.json.side_effect = body
    else:
        resp.json.return_value = body
    return resp


def test_kms_client_is_registered_in_aws_client_provider():
    assert AWS_CLIENT_KMS in SUPPORTED_CLIENTS


def test_token_service_starts_in_idea_mode_without_cognito_urls():
    private_key, jwks = _rsa_pair('kid-a')
    ctx, _ = _context(
        {
            'identity-provider': {
                'token_issuer': 'idea',
                'idea': {'issuer': IDEA_ISSUER, 'public_keys': jwks},
            }
        }
    )
    service = TokenService(
        ctx,
        TokenServiceOptions(
            service_client_id='svc-id',
            service_client_secret='svc-secret',
            client_credentials_scope=['cluster-manager/read'],
        ),
    )
    now = int(time.time())
    idea_token = _sign(
        private_key,
        {
            'iss': IDEA_ISSUER,
            'iat': now,
            'exp': now + 3600,
            'token_use': 'access',
            'client_id': 'svc-id',
            'scope': 'cluster-manager/read',
        },
        kid='kid-a',
    )
    decoded = service.decode_token(idea_token)
    assert decoded['client_id'] == 'svc-id'
    assert decoded['scope'] == 'cluster-manager/read'

    other_key, _ = _rsa_pair('kid-other')
    other_token = _sign(
        other_key,
        {
            'iss': 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_fake',
            'iat': now,
            'exp': now + 3600,
            'token_use': 'access',
        },
        kid='kid-other',
    )
    with pytest.raises(exceptions.SocaException) as exc:
        service.decode_token(other_token)
    assert exc.value.error_code == errorcodes.UNAUTHORIZED_ACCESS


def test_service_token_is_cached_in_idea_mode_and_switches_issuer_at_runtime():
    ctx, cfg = _context(
        {
            'identity-provider': {
                'token_issuer': 'idea',
                'idea': {'issuer': IDEA_ISSUER},
            }
        }
    )
    service = TokenService(
        ctx,
        TokenServiceOptions(
            cognito_user_pool_provider_url='https://cognito.example.invalid/pool',
            cognito_user_pool_domain_url='https://auth.example.invalid',
            client_id='legacy-id',
            client_secret='legacy-secret',
            service_client_id='svc-id',
            service_client_secret='svc-secret',
            client_credentials_scope=['cluster-manager/read'],
        ),
    )

    idea_resp = _fake_response(
        200,
        {
            'success': True,
            'payload': {
                'access_token': 'example-idea-token',
                'expires_in': 3600,
                'token_type': 'Bearer',
            },
        },
    )
    cognito_resp = _fake_response(
        200,
        {
            'access_token': 'example-cognito-token',
            'expires_in': 3600,
            'token_type': 'Bearer',
        },
    )

    idea_calls = []
    cognito_calls = []

    def fake_post(url, **kwargs):
        if '/api/v1' in url:
            idea_calls.append((url, kwargs))
            return idea_resp
        cognito_calls.append((url, kwargs))
        return cognito_resp

    with patch('ideasdk.auth.idea_service_token.requests.post', side_effect=fake_post):
        assert service.get_access_token() == 'example-idea-token'
        assert service.get_access_token() == 'example-idea-token'
        assert len(idea_calls) == 1
        assert len(cognito_calls) == 0
        sent = idea_calls[0][1]['json']
        assert sent['header']['namespace'] == 'Auth.IssueServiceToken'
        assert sent['payload']['client_id'] == 'svc-id'
        assert sent['payload']['client_secret'] == 'svc-secret'
        assert sent['payload']['scopes'] == ['cluster-manager/read']

        # Switch issuer to cognito at runtime without restart
        cfg.put(TOKEN_ISSUER_KEY, 'cognito')
        assert not is_idea_token_issuer(cfg)
        assert service.get_access_token() == 'example-cognito-token'
        assert len(cognito_calls) == 1

        # Switch back to idea at runtime without restart
        cfg.put(TOKEN_ISSUER_KEY, 'idea')
        assert is_idea_token_issuer(cfg)
        assert service.get_access_token() == 'example-idea-token'
        assert len(idea_calls) == 2


def test_service_token_retries_while_cluster_manager_restarts():
    ctx, _ = _context({'identity-provider': {'token_issuer': 'idea'}})
    sleeps = []
    responses = [
        requests.exceptions.ConnectionError('restarting'),
        _fake_response(503, ValueError('gateway unavailable')),
        requests.exceptions.Timeout('still starting'),
        _fake_response(
            200,
            {
                'success': True,
                'payload': {
                    'access_token': 'recovered-token',
                    'expires_in': 3600,
                    'token_type': 'Bearer',
                },
            },
        ),
    ]

    def fake_post(*args, **kwargs):
        item = responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item

    with patch('ideasdk.auth.idea_service_token.requests.post', side_effect=fake_post):
        result = request_service_token(
            ctx,
            client_id='svc-id',
            client_secret='svc-secret',
            scopes=['cluster-manager/read'],
            sleep=sleeps.append,
        )

    assert result.access_token == 'recovered-token'
    assert sleeps == [0.5, 1.0, 2.0]


def test_service_token_does_not_retry_unauthorized_refusal():
    ctx, _ = _context({'identity-provider': {'token_issuer': 'idea'}})
    sleeps = []
    refused = _fake_response(
        200,
        {
            'success': False,
            'error_code': errorcodes.UNAUTHORIZED_ACCESS,
            'message': 'Invalid client credentials',
        },
    )
    with patch(
        'ideasdk.auth.idea_service_token.requests.post', return_value=refused
    ) as post:
        with pytest.raises(exceptions.SocaException) as exc:
            request_service_token(
                ctx,
                client_id='svc-id',
                client_secret='wrong-secret',
                scopes=['cluster-manager/read'],
                sleep=sleeps.append,
            )
    assert exc.value.error_code == errorcodes.UNAUTHORIZED_ACCESS
    assert post.call_count == 1
    assert sleeps == []


def test_service_token_options_reads_service_client_in_idea_mode_without_service_token_api():
    _, cfg = _context(
        {
            'identity-provider': {'token_issuer': 'idea'},
            'scheduler': {
                'service_client_id': 'sched-svc-id',
                'service_client_secret': 'sched-svc-secret',
            },
        }
    )
    opts = service_token_options(cfg, constants.MODULE_SCHEDULER)
    assert opts == {
        'service_client_id': 'sched-svc-id',
        'service_client_secret': 'sched-svc-secret',
    }

    cfg.put(TOKEN_ISSUER_KEY, 'cognito')
    assert service_token_options(cfg, constants.MODULE_SCHEDULER) == {}


def test_api_token_in_idea_mode_reads_groups_from_accounts_tables_without_cognito():
    ctx, _ = _context(
        {
            'identity-provider': {
                'token_issuer': 'idea',
                'cognito': {
                    'administrators_group_name': 'administrators-cluster-group',
                    'managers_group_name': 'managers-cluster-group',
                },
            }
        }
    )
    raw_token = 'idea_' + ('A' * 43)
    token_hash = hashlib.sha256(raw_token.encode('utf-8')).hexdigest()
    now = int(time.time())

    tokens_table = MagicMock()
    tokens_table.query.return_value = {
        'Items': [
            {
                'token_id': 'tok-1',
                'token_hash': token_hash,
                'username': 'alice',
                'expires_on': now + 3600,
                'created_on': now - 60,
                'owner_created_on': (now - 1000) * 1000,
                'last_used_on': now,
            }
        ]
    }
    tokens_table.get_item.return_value = {
        'Item': tokens_table.query.return_value['Items'][0]
    }

    users_table = MagicMock()
    users_table.get_item.return_value = {
        'Item': {
            'username': 'alice',
            'enabled': True,
            'sudo': True,
            'created_on': (now - 1000) * 1000,
            'additional_groups': [
                'alice-user-group',
                'default-project-group',
                'managers-cluster-group',
                'disabled-cluster-group',
                'vdc-users-module-group',
            ],
        }
    }

    groups_data = {
        'alice-user-group': {
            'group_name': 'alice-user-group',
            'group_type': constants.GROUP_TYPE_USER,
            'enabled': True,
        },
        'default-project-group': {
            'group_name': 'default-project-group',
            'group_type': constants.GROUP_TYPE_PROJECT,
            'enabled': True,
        },
        'managers-cluster-group': {
            'group_name': 'managers-cluster-group',
            'group_type': constants.GROUP_TYPE_CLUSTER,
            'enabled': True,
        },
        'disabled-cluster-group': {
            'group_name': 'disabled-cluster-group',
            'group_type': constants.GROUP_TYPE_CLUSTER,
            'enabled': False,
        },
        'vdc-users-module-group': {
            'group_name': 'vdc-users-module-group',
            'group_type': constants.GROUP_TYPE_MODULE,
            'enabled': True,
        },
    }
    groups_table = MagicMock()
    groups_table.get_item.side_effect = lambda Key, ConsistentRead=False: {
        'Item': groups_data.get(Key['group_name'])
    }

    tables = {
        'idea-test.cluster-manager.api-tokens': tokens_table,
        'idea-test.accounts.users': users_table,
        'idea-test.accounts.groups': groups_table,
    }
    ctx.aws().dynamodb_table().Table.side_effect = lambda name: tables[name]

    service = TokenService(
        ctx,
        TokenServiceOptions(
            administrators_group_name='administrators-cluster-group',
            managers_group_name='managers-cluster-group',
        ),
    )

    decoded = service.decode_token(raw_token)
    assert decoded['username'] == 'alice'
    assert decoded['cognito:groups'] == [
        'administrators-cluster-group',
        'managers-cluster-group',
        'vdc-users-module-group',
    ]
    ctx.aws().cognito_idp().admin_list_groups_for_user.assert_not_called()
