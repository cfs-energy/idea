"""a failed desktop whose instance stopped is no longer costed, whichever came first"""

from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from ideadatamodel import VirtualDesktopSession, VirtualDesktopSessionState
from ideavirtualdesktopcontroller.app.events.handlers import (
    ec2_state_change_event_handler as module,
)


@pytest.mark.parametrize(
    'state, closed',
    [
        (VirtualDesktopSessionState.ERROR, 1),
        (VirtualDesktopSessionState.PROVISIONING, 1),
        # the write to STOPPED already ended it
        (VirtualDesktopSessionState.STOPPED, 0),
    ],
)
def test_a_stopped_instance_ends_the_run_of_a_failed_desktop(state, closed):
    [handler_class] = [
        value
        for value in vars(module).values()
        if isinstance(value, type) and hasattr(value, '_handle_stopping_events')
    ]
    handler = object.__new__(handler_class)
    session = VirtualDesktopSession(idea_session_id='s', owner='u', state=state)
    handler._logger = handler.log_info = handler.log_error = Mock()
    handler.session_db = Mock()
    handler.session_db.get_from_db.return_value = session
    handler.server_db = Mock()

    handler._handle_stopping_events(
        'm', SimpleNamespace(detail={'instance_id': 'i-0abc', 'state': 'stopped'})
    )

    assert handler.session_db.history_db.close_runs.call_count == closed
