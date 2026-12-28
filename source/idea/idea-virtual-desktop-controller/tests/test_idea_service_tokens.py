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

from unittest.mock import MagicMock, patch


from ideadatamodel import constants
from ideasdk.config.soca_config import SocaConfig
from ideavirtualdesktopcontroller.app.virtual_desktop_controller_app import (
    VirtualDesktopControllerApp,
)


def test_vdc_starts_without_cognito_in_idea_mode_and_caches_service_token(monkeypatch):
    cfg = SocaConfig(
        {
            'identity-provider': {
                'token_issuer': 'idea',
                'cognito': {
                    'administrators_group_name': 'administrators-cluster-group',
                    'managers_group_name': 'managers-cluster-group',
                },
            },
            'virtual-desktop-controller': {
                'service_client_id': 'vdc-svc-id',
                'service_client_secret': 'vdc-svc-secret',
            },
        }
    )
    cfg.get_cluster_internal_endpoint = lambda: 'https://internal.cluster.invalid'
    cfg.get_module_id = lambda name: (
        'cluster-manager' if name == constants.MODULE_CLUSTER_MANAGER else name
    )
    cfg.get_secret = lambda key, default=None, required=False, module_id=None: (
        cfg.get_string(key, default=default, required=required)
    )

    context = MagicMock()
    context.config.return_value = cfg
    context.logger.return_value = MagicMock()

    app = object.__new__(VirtualDesktopControllerApp)
    app.context = context

    monkeypatch.setattr(
        'ideavirtualdesktopcontroller.app.virtual_desktop_controller_app.AccountsClient',
        MagicMock(),
    )
    monkeypatch.setattr(
        'ideavirtualdesktopcontroller.app.virtual_desktop_controller_app.ProjectsClient',
        MagicMock(),
    )
    monkeypatch.setattr(
        'ideavirtualdesktopcontroller.app.virtual_desktop_controller_app.NotificationsAsyncClient',
        MagicMock(),
    )
    monkeypatch.setattr(
        'ideavirtualdesktopcontroller.app.virtual_desktop_controller_app.EventsClient',
        MagicMock(),
    )
    monkeypatch.setattr(
        'ideavirtualdesktopcontroller.app.virtual_desktop_controller_app.DCVBrokerClient',
        MagicMock(),
    )
    monkeypatch.setattr('ideasdk.auth.idea_service_token.time.sleep', lambda _: None)

    ok_resp = MagicMock(status_code=200)
    ok_resp.json.return_value = {
        'success': True,
        'payload': {
            'access_token': 'vdc-idea-token',
            'expires_in': 3600,
            'token_type': 'Bearer',
        },
    }
    calls = [MagicMock(status_code=502), ok_resp]

    def fake_post(*args, **kwargs):
        return calls.pop(0)

    with patch(
        'ideasdk.auth.idea_service_token.requests.post', side_effect=fake_post
    ) as post:
        app._initialize_clients()
        assert post.call_count == 2
        sent_scopes = post.call_args.kwargs['json']['payload']['scopes']
        assert 'dcv-session-manager/sm_scope' in sent_scopes
        assert 'cluster-manager/read' in sent_scopes
        assert context.token_service.get_access_token() == 'vdc-idea-token'
        assert context.token_service.get_access_token() == 'vdc-idea-token'
        assert post.call_count == 2
