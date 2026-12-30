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

import ideasdk.app
from ideadatamodel import constants
from ideasdk.client import (
    NotificationsAsyncClient,
    ProjectsClient,
    SocaClientOptions,
    AccountsClient,
)
from ideadatamodel import ImageKind
from ideasdk.aws.image_builds import ImageRowsCollector
from ideasdk.metrics.health import CollectorRunner
from ideasdk.utils import Utils, GroupNameHelper
from ideasdk.auth import (
    TokenService,
    TokenServiceOptions,
    is_idea_token_issuer,
    service_token_options,
)
from ideasdk.server import SocaServerOptions

import ideavirtualdesktopcontroller
from ideavirtualdesktopcontroller.app.sessions.virtual_desktop_session_utils import (
    initialize_desktop_cleanup_table,
)
from ideavirtualdesktopcontroller.app.api import VirtualDesktopApiInvoker
from ideavirtualdesktopcontroller.app import instance_availability
from ideavirtualdesktopcontroller.app.sessions import launch_progress
from ideavirtualdesktopcontroller.app.virtual_desktop_controller_utils import (
    VirtualDesktopControllerUtils,
    preferred_subnet_pin_warning,
    switch_dcv_broker_tables_to_on_demand,
)
from ideavirtualdesktopcontroller.app.clients.dcv_broker_client.dcv_broker_client import (
    DCVBrokerClient,
)
from ideavirtualdesktopcontroller.app.clients.events_client.events_client import (
    EventsClient,
)
from ideavirtualdesktopcontroller.app.events.service.controller_queue_monitor_service import (
    ControllerQueueMonitorService,
)
from ideavirtualdesktopcontroller.app.events.service.event_queue_monitoring_service import (
    EventsQueueMonitoringService,
)
from ideavirtualdesktopcontroller.app.permission_profiles.virtual_desktop_permission_profile_db import (
    VirtualDesktopPermissionProfileDB,
)
from ideavirtualdesktopcontroller.app.schedules.virtual_desktop_schedule_db import (
    VirtualDesktopScheduleDB,
)
from ideavirtualdesktopcontroller.app.servers.virtual_desktop_server_db import (
    VirtualDesktopServerDB,
)
from ideavirtualdesktopcontroller.app.session_permissions.virtual_desktop_session_permission_db import (
    VirtualDesktopSessionPermissionDB,
)
from ideavirtualdesktopcontroller.app.sessions.virtual_desktop_session_counters_db import (
    VirtualDesktopSessionCounterDB,
)
from ideavirtualdesktopcontroller.app.sessions.desktop_launches import DesktopLaunches
from ideavirtualdesktopcontroller.app.software_stacks.stack_expiry import (
    StackExpiryService,
)
from ideavirtualdesktopcontroller.app.sessions.session_metrics import (
    GatewayCertificateCollector,
    SessionCountPublisher,
)
from ideavirtualdesktopcontroller.app.sessions.virtual_desktop_session_db import (
    VirtualDesktopSessionDB,
)
from ideavirtualdesktopcontroller.app.sessions.virtual_desktop_session_utils import (
    VirtualDesktopSessionUtils,
)
from ideavirtualdesktopcontroller.app.software_stacks.virtual_desktop_software_stack_db import (
    VirtualDesktopSoftwareStackDB,
)
import threading
import time

from ideavirtualdesktopcontroller.app.software_stacks.virtual_desktop_software_stack_utils import (
    VirtualDesktopSoftwareStackUtils,
)
from ideavirtualdesktopcontroller.app.ssm_commands.virtual_desktop_ssm_commands_db import (
    VirtualDesktopSSMCommandsDB,
)

import os
import yaml


SESSION_COUNTS_SECONDS = 300


class VirtualDesktopControllerApp(ideasdk.app.SocaApp):
    """
    virtual desktop app
    """

    def __init__(
        self,
        context: ideavirtualdesktopcontroller.AppContext,
        config_file: str,
        env_file: str = None,
        config_overrides_file: str = None,
        validation_level: int = constants.CONFIG_LEVEL_CRITICAL,
        **kwargs,
    ):
        api_path_prefix = context.config().get_string(
            'virtual-desktop-controller.server.api_context_path',
            f'/{context.module_id()}',
        )
        super().__init__(
            context=context,
            config_file=config_file,
            api_invoker=VirtualDesktopApiInvoker(context=context),
            env_file=env_file,
            config_overrides_file=config_overrides_file,
            validation_level=validation_level,
            server_options=SocaServerOptions(
                api_path_prefixes=[api_path_prefix], enable_metrics=True
            ),
            **kwargs,
        )
        self.context = context
        self._software_stacks_reindexed = False

    def app_initialize(self):
        self._initialize_templates()
        self._initialize_clients()
        self._initialize_dbs()
        self._initialize_services()
        switch_dcv_broker_tables_to_on_demand(self.context)

    def _initialize_dbs(self):
        # Keep the objects: initialize() creates the tables and returns nothing.
        self._session_counter_db = VirtualDesktopSessionCounterDB(self.context)
        self._ssm_commands_db = VirtualDesktopSSMCommandsDB(self.context)
        self._server_db = VirtualDesktopServerDB(self.context)
        self._software_stack_db = VirtualDesktopSoftwareStackDB(self.context)
        self._schedule_db = VirtualDesktopScheduleDB(self.context)
        self._session_db = VirtualDesktopSessionDB(
            context=self.context,
            server_db=self._server_db,
            software_stack_db=self._software_stack_db,
            schedule_db=self._schedule_db,
        )
        self._permission_profile_db = VirtualDesktopPermissionProfileDB(self.context)
        self._session_permissions_db = VirtualDesktopSessionPermissionDB(self.context)
        for db in (
            self._session_counter_db,
            self._ssm_commands_db,
            self._server_db,
            self._software_stack_db,
            self._schedule_db,
            self._session_db,
            self._permission_profile_db,
            self._session_permissions_db,
        ):
            db.initialize()
        try:
            initialize_desktop_cleanup_table(self.context)
        except Exception as e:
            # without it no warned desktop is deleted, which is the safe side
            self.context.logger('virtual-desktop-controller-app').error(
                f'the desktop cleanup receipt table could not be initialized: {e}'
            )
        try:
            launch_progress.initialize_table(self.context)
        except Exception as e:
            # launches work without it; the portal just cannot show the zones
            self.context.logger('virtual-desktop-controller-app').error(
                f'the launch progress table could not be initialized: {e}'
            )
        self._initialize_image_builds()

    def _initialize_image_builds(self):
        """the records table plus the restart sweep (in-flight rows wait for the leader loop); startup never fails over it"""
        from ideadatamodel import ImageKind
        from ideasdk.aws.image_builds import ImageBuildRecordsDB
        from ideavirtualdesktopcontroller.app.software_stacks.desktop_images import (
            image_builds_table_name,
        )

        try:
            ImageBuildRecordsDB(
                self.context,
                image_builds_table_name(self.context),
                kind=ImageKind.DESKTOP,
            ).initialize()
        except Exception as e:
            self.context.logger('virtual-desktop-controller-app').error(
                f'image build records could not be initialized at startup: {e}'
            )

    def _reindex_software_stacks(self):
        """
        Rows deleted from DynamoDB out of band leave entries in the search index that
        the portal lists but cannot act on. Rebuild the index from the table once per
        app, and never fail startup over it.
        """
        if self._software_stacks_reindexed:
            return
        logger = self.context.logger('virtual-desktop-controller-app')
        # only the leader rebuilds, or every controller task would replay the whole
        # table through the analytics sink
        try:
            leader = self.context.is_leader()
        except Exception as e:
            logger.warning(f'leader status unknown ({e})')
            leader = None
        if not leader:
            return
        try:
            VirtualDesktopSoftwareStackUtils(
                context=self.context, db=self._software_stack_db
            ).reindex_from_db()
            self._software_stacks_reindexed = True
        except Exception as e:
            # the minute loop tries again; a failed rebuild must not count as done
            logger.error(f'failed to rebuild the software stack index at startup: {e}')

    def _initialize_session_template(self):
        session_template_file = os.path.join(
            self.context.get_resources_dir(), 'opensearch', 'session_entry_template.yml'
        )
        with open(session_template_file, 'r') as f:
            sessions_index_template = yaml.safe_load(f)

        if Utils.is_empty(sessions_index_template):
            return

        sessions_index_template['index_patterns'] = [
            f'{self.context.config().get_string("virtual-desktop-controller.opensearch.dcv_session.alias")}-*'
        ]
        sessions_index_template['aliases'] = {
            f'{self.context.config().get_string("virtual-desktop-controller.opensearch.dcv_session.alias")}': {}
        }
        self.context.sessions_template_version = self.context.analytics_service().initialize_template(
            template_name=f'{self.context.cluster_name()}_{self.context.module_id()}_user_sessions_template',
            template_body=sessions_index_template,
        )

    def _initialize_software_stack_template(self):
        software_stack_template_file = os.path.join(
            self.context.get_resources_dir(),
            'opensearch',
            'software_stack_entry_template.yml',
        )
        with open(software_stack_template_file, 'r') as f:
            software_stack_index_template = yaml.safe_load(f)

        if Utils.is_empty(software_stack_index_template):
            return

        software_stack_index_template['index_patterns'] = [
            f'{self.context.config().get_string("virtual-desktop-controller.opensearch.software_stack.alias")}-*'
        ]
        software_stack_index_template['aliases'] = {
            f'{self.context.config().get_string("virtual-desktop-controller.opensearch.software_stack.alias")}': {}
        }
        self.context.software_stack_template_version = self.context.analytics_service().initialize_template(
            template_name=f'{self.context.cluster_name()}_{self.context.module_id()}_software_stack_template',
            template_body=software_stack_index_template,
        )

    def _initialize_session_permission_template(self):
        session_permission_template_file = os.path.join(
            self.context.get_resources_dir(),
            'opensearch',
            'session_permission_entry_template.yml',
        )
        with open(session_permission_template_file, 'r') as f:
            session_permission_index_template = yaml.safe_load(f)

        if Utils.is_empty(session_permission_index_template):
            return

        session_permission_index_template['index_patterns'] = [
            f'{self.context.config().get_string("virtual-desktop-controller.opensearch.session_permission.alias")}-*'
        ]
        session_permission_index_template['aliases'] = {
            f'{self.context.config().get_string("virtual-desktop-controller.opensearch.session_permission.alias")}': {}
        }
        self.context.session_permission_template_version = self.context.analytics_service().initialize_template(
            template_name=f'{self.context.cluster_name()}_{self.context.module_id()}_session_permission_template',
            template_body=session_permission_index_template,
        )

    def _initialize_templates(self):
        self._initialize_session_template()
        self._initialize_software_stack_template()
        self._initialize_session_permission_template()

    def _initialize_clients(self):
        group_name_helper = GroupNameHelper(self.context)
        cognito_required = not is_idea_token_issuer(self.context.config())
        provider_url = self.context.config().get_string(
            'identity-provider.cognito.provider_url', required=cognito_required
        )
        domain_url = self.context.config().get_string(
            'identity-provider.cognito.domain_url'
        )
        administrators_group_name = group_name_helper.get_cluster_administrators_group()
        managers_group_name = group_name_helper.get_cluster_managers_group()
        cluster_manager_module_id = self.context.config().get_module_id(
            constants.MODULE_CLUSTER_MANAGER
        )

        client_id = self.context.config().get_secret(
            'virtual-desktop-controller.client_id', required=cognito_required
        )
        client_secret = self.context.config().get_secret(
            'virtual-desktop-controller.client_secret', required=cognito_required
        )

        self.context.token_service = TokenService(
            context=self.context,
            options=TokenServiceOptions(
                cognito_user_pool_provider_url=provider_url,
                cognito_user_pool_domain_url=domain_url,
                client_id=client_id,
                client_secret=client_secret,
                client_credentials_scope=[
                    'dcv-session-manager/sm_scope',
                    f'{cluster_manager_module_id}/read',
                ],
                administrators_group_name=administrators_group_name,
                managers_group_name=managers_group_name,
                **service_token_options(
                    self.context.config(),
                    constants.MODULE_VIRTUAL_DESKTOP_CONTROLLER,
                ),
            ),
        )
        self.context.token_service.check_service_token()

        internal_endpoint = self.context.config().get_cluster_internal_endpoint()
        self.context.projects_client = ProjectsClient(
            context=self.context,
            options=SocaClientOptions(
                endpoint=f'{internal_endpoint}/{cluster_manager_module_id}/api/v1',
                enable_logging=False,
                verify_ssl=False,
            ),
            token_service=self.context.token_service,
        )
        self.context.accounts_client = AccountsClient(
            context=self.context,
            options=SocaClientOptions(
                endpoint=f'{internal_endpoint}/{cluster_manager_module_id}/api/v1',
                enable_logging=False,
                verify_ssl=False,
            ),
            token_service=self.context.token_service,
        )

        self.context.notification_async_client = NotificationsAsyncClient(
            context=self.context
        )
        self.context.events_client = EventsClient(context=self.context)
        self.context.dcv_broker_client = DCVBrokerClient(context=self.context)

    def _initialize_services(self):
        self._bootstrap_exit = threading.Event()
        self._bootstrap_thread = threading.Thread(
            name='bootstrap-refresh', target=self._refresh_bootstrap_loop
        )
        # Built on first use: the tables the sweep reads are created after this method runs.
        self._bootstrap_session_utils = None
        self._image_pipeline = None
        self._runs_reconciled = False
        self._history_backfilled = False
        self._session_counts = None
        self._stack_expiry = None
        self._desktop_launches = None
        self.context.instance_availability = instance_availability.InstanceAvailability(
            self.context
        )
        self.context.event_queue_monitor_service = EventsQueueMonitoringService(
            context=self.context
        )
        self.context.controller_queue_monitor_service = ControllerQueueMonitorService(
            context=self.context
        )

    def _stack_expiry_service(self) -> StackExpiryService:
        if self._stack_expiry is None:
            self._stack_expiry = StackExpiryService(
                self.context, self._software_stack_db, self._session_db
            )
        return self._stack_expiry

    def _refresh_bootstrap_loop(self):
        # Leadership may settle after startup, and replicas must not multiply the
        # command limit. Waiting here leaves desktop provisioning off this path.
        next_refresh = 0
        next_session_counts = 0
        next_index_sweep = 0
        while not self._bootstrap_exit.is_set():
            # Reuse the minute loop so a later election or failover still rebuilds once.
            self._reindex_software_stacks()
            # on every replica, so the first person to pick a desktop size does not wait for EC2
            try:
                VirtualDesktopControllerUtils(self.context).warm_instance_types()
            except Exception as e:
                self.context.logger('virtual-desktop-controller-app').warning(
                    f'Instance type read failed: {" ".join(str(e).splitlines())}'
                )
            try:
                if time.monotonic() >= next_refresh and self.context.is_leader():
                    next_refresh = time.monotonic() + 6 * 60 * 60
                    if self._bootstrap_session_utils is None:
                        self._bootstrap_session_utils = VirtualDesktopSessionUtils(
                            context=self.context,
                            db=self._session_db,
                            session_permission_db=self._session_permissions_db,
                            permission_profile_db=self._permission_profile_db,
                        )
                    self._bootstrap_session_utils.refresh_bootstrap()
            except Exception as e:
                self.context.logger('virtual-desktop-controller-app').warning(
                    f'Bootstrap refresh sweep failed: {" ".join(str(e).splitlines())}'
                )
            # a desktop with no table row leaves the admin listing within 6 hours, and at
            # startup. its own timer and guard: a failed bootstrap refresh must not stop it
            try:
                if (
                    self._bootstrap_session_utils is not None
                    and time.monotonic() >= next_index_sweep
                    and self.context.is_leader()
                ):
                    next_index_sweep = time.monotonic() + 6 * 60 * 60
                    self._bootstrap_session_utils.drop_index_entries_without_a_row()
            except Exception as e:
                self.context.logger('virtual-desktop-controller-app').warning(
                    f'Desktop index sweep failed: {" ".join(str(e).splitlines())}'
                )
            # a host that aborted its bootstrap never reports back: fail its desktop within
            # a minute instead of at the provisioning timeout.
            try:
                if (
                    self._bootstrap_session_utils is not None
                    and self.context.is_leader()
                ):
                    self._bootstrap_session_utils.fail_bootstrap_aborted_sessions()
            except Exception as e:
                self.context.logger('virtual-desktop-controller-app').warning(
                    f'Bootstrap failure sweep failed: {" ".join(str(e).splitlines())}'
                )
            # desktops already running when run recording began get an open run, once
            # per process on the leader (retried each minute until it completes); the
            # cost pages estimate the time before it
            try:
                if not self._runs_reconciled and self.context.is_leader():
                    opened = self._session_db.reconcile_runs()
                    self._runs_reconciled = True
                    self.context.logger('virtual-desktop-controller-app').info(
                        f'opened {opened} desktop runs for desktops already running'
                    )
            except Exception as e:
                self.context.logger('virtual-desktop-controller-app').warning(
                    f'Desktop run reconcile failed: {" ".join(str(e).splitlines())}'
                )
            # history rows written before 26.10.6 get their instance id back from
            # CloudTrail, a slice per minute, once per process on the leader
            try:
                if not self._history_backfilled and self.context.is_leader():
                    if self._desktop_launches is None:
                        self._desktop_launches = DesktopLaunches(self.context)
                    if self._session_db.history_db.backfill_instance_ids(
                        self._desktop_launches, self._session_db.instance_ids
                    ):
                        self._history_backfilled = True
                        self._desktop_launches = None
            except Exception as e:
                self.context.logger('virtual-desktop-controller-app').warning(
                    f'Desktop history backfill failed: {" ".join(str(e).splitlines())}'
                )
            # one publisher, or the replicas' gauges would add up
            try:
                if time.monotonic() >= next_session_counts and self.context.is_leader():
                    next_session_counts = time.monotonic() + SESSION_COUNTS_SECONDS
                    if self._session_counts is None:
                        self._session_counts = SessionCountPublisher(
                            self.context, self._session_db
                        )
                    self._session_counts.publish()
            except Exception as e:
                self.context.logger('virtual-desktop-controller-app').warning(
                    f'Session counts failed: {" ".join(str(e).splitlines())}'
                )
            try:
                if self.context.is_leader():
                    self._stack_expiry_service().tick()
            except Exception as e:
                self.context.logger('virtual-desktop-controller-app').warning(
                    f'Stack expiry failed: {type(e).__name__}'
                )
            # desktop image pipeline: resume, triggers (release, monthly), start queued
            # rows, cleanup. bakes run in their own threads; this never waits on one
            try:
                if self.context.is_leader():
                    self._desktop_image_pipeline().tick()
            except Exception as e:
                self.context.logger('virtual-desktop-controller-app').warning(
                    f'Image pipeline tick failed: {" ".join(str(e).splitlines())}'
                )
            try:
                if self.context.is_leader():
                    self._bootstrap_session_utils.check_dcv_session_health()
            except Exception as e:
                self.context.logger('virtual-desktop-controller-app').warning(
                    f'Desktop session health check failed: {e}'
                )
            self._bootstrap_exit.wait(60)

    def _desktop_image_pipeline(self):
        if self._image_pipeline is None:
            from ideavirtualdesktopcontroller.app.api.virtual_desktop_admin_api import (
                VirtualDesktopAdminAPI,
            )
            from ideavirtualdesktopcontroller.app.software_stacks.image_pipeline import (
                pipeline_for,
            )

            self._image_pipeline = pipeline_for(VirtualDesktopAdminAPI(self.context))
        return self._image_pipeline

    def app_start(self):
        subnet_pin_warning = preferred_subnet_pin_warning(self.context)
        if subnet_pin_warning is not None:
            self.context.logger('virtual-desktop-controller-app').warning(
                subnet_pin_warning
            )
        self.context.event_queue_monitor_service.start()
        self.context.controller_queue_monitor_service.start()
        self._bootstrap_thread.start()
        self._health_collectors = CollectorRunner(
            self.context,
            [
                ImageRowsCollector(
                    ImageKind.DESKTOP,
                    lambda: self._desktop_image_pipeline().managed(),
                    release=ideavirtualdesktopcontroller.__version__,
                ),
                GatewayCertificateCollector(self.context),
                self._stack_expiry_service(),
            ],
        )
        self._health_collectors.start()

    def app_stop(self):
        if getattr(self, '_health_collectors', None) is not None:
            self._health_collectors.stop()
        self._bootstrap_exit.set()
        self._bootstrap_thread.join()
        if Utils.is_not_empty(self.context.event_queue_monitor_service):
            self.context.event_queue_monitor_service.stop()

        if Utils.is_not_empty(self.context.controller_queue_monitor_service):
            self.context.controller_queue_monitor_service.stop()

        if Utils.is_not_empty(self.context.projects_client):
            self.context.projects_client.destroy()
