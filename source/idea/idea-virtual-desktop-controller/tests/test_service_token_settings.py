"""the desktop controller gives its token service the Cognito API settings only when they are on"""

from unittest.mock import MagicMock

import pytest

from ideavirtualdesktopcontroller.app import (
    virtual_desktop_controller_app as app_module,
)


class Built(Exception):
    pass


@pytest.mark.parametrize('enabled', [False, True])
def test_service_token_settings_reach_the_token_service(monkeypatch, enabled):
    def token_service(context, options):
        raise Built(options)

    monkeypatch.setattr(app_module, 'TokenService', token_service)
    monkeypatch.setattr(app_module, 'GroupNameHelper', MagicMock())
    app = app_module.VirtualDesktopControllerApp.__new__(
        app_module.VirtualDesktopControllerApp
    )
    app.context = MagicMock()
    config = app.context.config.return_value
    config.get_bool.side_effect = lambda key, default=None: (
        enabled if key == 'virtual-desktop-controller.service_token_api' else default
    )
    config.get_string.side_effect = lambda key, **_: key
    config.get_secret.side_effect = lambda key, **_: key
    config.get_module_id.return_value = 'cluster-manager'
    groups = app_module.GroupNameHelper.return_value
    groups.get_cluster_administrators_group.return_value = 'admins'
    groups.get_cluster_managers_group.return_value = 'managers'
    with pytest.raises(Built) as built:
        app._initialize_clients()
    options = built.value.args[0]
    assert options.client_id == 'virtual-desktop-controller.client_id'
    assert options.service_token_api is (True if enabled else None)
    assert options.service_client_id == (
        'virtual-desktop-controller.service_client_id' if enabled else None
    )
    assert options.service_client_secret == (
        'virtual-desktop-controller.service_client_secret' if enabled else None
    )
