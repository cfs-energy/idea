"""
A size change keeps the instance, its disk, address and zone, so it is made only where the desktop
comes back as it was: stopped, and on the GPU maker its driver was installed for. The size it had
is kept so the portal can offer to switch back.
"""

from unittest.mock import Mock

from ideadatamodel import (
    UpdateSessionRequest,
    VirtualDesktopGPU,
    VirtualDesktopServer,
    VirtualDesktopSession,
    VirtualDesktopSessionState,
)
from ideavirtualdesktopcontroller.app.api.virtual_desktop_user_api import (
    VirtualDesktopUserAPI,
)

GPU = {
    'g6e.2xlarge': VirtualDesktopGPU.NVIDIA,
    'g7e.2xlarge': VirtualDesktopGPU.NVIDIA,
    'g4ad.2xlarge': VirtualDesktopGPU.AMD,
    'm7i.2xlarge': VirtualDesktopGPU.NO_GPU,
}


def api_with(state, current='g6e.2xlarge'):
    api = VirtualDesktopUserAPI.__new__(VirtualDesktopUserAPI)
    api.context = Mock()
    api._logger = Mock()
    api.session_db = Mock()
    api.session_db.get_from_db.return_value = VirtualDesktopSession(
        idea_session_id='s-1',
        owner='user-a',
        name='fea-sim-gpu',
        state=state,
        hibernation_enabled=False,
        server=VirtualDesktopServer(instance_id='i-1', instance_type=current),
    )
    api.session_db.update.side_effect = lambda session, **kwargs: session
    api.server_db = Mock()
    api.server_db.get.return_value = VirtualDesktopServer(
        instance_id='i-1', instance_type=current
    )
    api.software_stack_db = Mock()
    api.controller_utils = Mock()
    api.controller_utils.get_instance_type_rejection_reason.return_value = None
    api.controller_utils.get_gpu_manufacturer.side_effect = GPU.get
    api.controller_utils.change_instance_type.return_value = ('', True)
    api.schedule_utils = Mock()
    api.session_utils = Mock()
    return api


def switch(api, new_type):
    context = Mock()
    context.get_username.return_value = 'user-a'
    context.get_request_payload_as.return_value = UpdateSessionRequest(
        session=VirtualDesktopSession(
            idea_session_id='s-1',
            server=VirtualDesktopServer(instance_id='i-1', instance_type=new_type),
        )
    )
    api.update_session(context)
    return context


def test_a_stopped_desktop_moves_to_a_size_with_the_same_gpu_maker_and_remembers_the_old_one():
    api = api_with(VirtualDesktopSessionState.STOPPED)
    context = switch(api, 'g7e.2xlarge')
    context.fail.assert_not_called()
    api.controller_utils.change_instance_type.assert_called_once_with(
        instance_id='i-1', instance_type_name='g7e.2xlarge'
    )
    saved = api.session_db.update.call_args.args[0]
    assert (
        saved.server.instance_type == 'g7e.2xlarge'
        and saved.previous_instance_type == 'g6e.2xlarge'
    )


def test_a_running_desktop_is_not_changed():
    api = api_with(VirtualDesktopSessionState.READY)
    context = switch(api, 'g7e.2xlarge')
    api.controller_utils.change_instance_type.assert_not_called()
    assert 'Stop the desktop' in context.fail.call_args.kwargs['message']


def test_a_different_gpu_maker_or_no_gpu_is_refused():
    for new_type in ('g4ad.2xlarge', 'm7i.2xlarge'):
        api = api_with(VirtualDesktopSessionState.STOPPED)
        context = switch(api, new_type)
        api.controller_utils.change_instance_type.assert_not_called()
        assert (
            'graphics driver would not match'
            in context.fail.call_args.kwargs['message']
        )


def test_allowed_instance_type_listings_include_cluster_denied_entries():
    from ideadatamodel import (
        ListAllowedInstanceTypesForSessionRequest,
        ListAllowedInstanceTypesRequest,
        VirtualDesktopArchitecture,
        VirtualDesktopSoftwareStack,
    )
    from ideavirtualdesktopcontroller.app.api.virtual_desktop_utils_api import (
        VirtualDesktopUtilsAPI,
    )

    api = VirtualDesktopUtilsAPI.__new__(VirtualDesktopUtilsAPI)
    api.context = Mock()
    api.context.instance_availability = None
    api.context.config.return_value.get_list.return_value = ['g5', 'm5.large']
    api._logger = Mock()
    api.controller_utils = Mock()
    m8i = {'InstanceType': 'm8i.2xlarge'}
    api.controller_utils.get_valid_instance_types.return_value = [m8i]
    api.controller_utils.get_gpu_manufacturer.return_value = VirtualDesktopGPU.NO_GPU
    api.controller_utils.get_instance_type_info.return_value = m8i

    ctx_all = Mock()
    ctx_all.get_username.return_value = 'user-a'
    ctx_all.get_request_payload_as.return_value = ListAllowedInstanceTypesRequest()
    api.list_allowed_instance_types(ctx_all)
    listed = ctx_all.success.call_args.args[0]
    assert listed.listing == [m8i]
    assert listed.denied == ['g5', 'm5.large']

    ctx_session = Mock()
    ctx_session.get_username.return_value = 'user-a'
    ctx_session.get_request_payload_as.return_value = (
        ListAllowedInstanceTypesForSessionRequest(
            session=VirtualDesktopSession(
                hibernation_enabled=False,
                software_stack=VirtualDesktopSoftwareStack(
                    architecture=VirtualDesktopArchitecture.X86_64
                ),
                server=VirtualDesktopServer(instance_type='m8i.2xlarge'),
            )
        )
    )
    api.list_allowed_instance_types_for_session(ctx_session)
    listed = ctx_session.success.call_args.args[0]
    assert listed.listing == [m8i]
    assert listed.current == m8i
    assert listed.denied == ['g5', 'm5.large']
