"""the instance type read runs on every replica, once per cache lifetime"""

from types import SimpleNamespace
from unittest.mock import Mock

from ideavirtualdesktopcontroller.app import (
    virtual_desktop_controller_app as app_module,
)
from ideavirtualdesktopcontroller.app.virtual_desktop_controller_utils import (
    VirtualDesktopControllerUtils,
)


def test_instance_types_are_read_only_when_the_cache_is_empty():
    cached = {}
    utils = VirtualDesktopControllerUtils.__new__(VirtualDesktopControllerUtils)
    utils.INSTANCE_INFO_CACHE_KEY = 'info'
    utils.context = SimpleNamespace(
        cache=lambda: SimpleNamespace(long_term=lambda: cached)
    )
    utils._add_instance_data_to_cache = Mock(
        side_effect=lambda: cached.update(info={'m7i.large': {}})
    )
    utils.warm_instance_types()
    utils.warm_instance_types()
    assert utils._add_instance_data_to_cache.call_count == 1


def test_the_minute_loop_warms_and_survives_a_failed_read(monkeypatch, refresh_loop):
    app, _ = refresh_loop
    utils = Mock()
    utils.warm_instance_types.side_effect = RuntimeError('throttled')
    monkeypatch.setattr(
        app_module, 'VirtualDesktopControllerUtils', lambda context: utils
    )
    app._refresh_bootstrap_loop()
    assert utils.warm_instance_types.call_count > 1
    # the sweep after it still ran
    assert app._bootstrap_session_utils.refresh_bootstrap.called
