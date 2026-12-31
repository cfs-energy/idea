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

from ideaclustermanager.app.accounts.account_reconciler import AccountReconciler
import threading

import ideasdk.app
from ideasdk.auth import TokenService, TokenServiceOptions, is_idea_token_issuer
from ideasdk.auth.token_service import BLOCK_PUBLIC_ACCESS_KEY
from ideadatamodel import constants
from ideasdk.aws.ec2_price_list import PRICED_OPERATING_SYSTEMS
from ideasdk.client.evdi_client import EvdiClient
from ideasdk.server import SocaServerOptions
from ideasdk.utils import GroupNameHelper, Utils

import ideaclustermanager
from ideaclustermanager.app.api.api_invoker import ClusterManagerApiInvoker
from ideaclustermanager.app.projects.bedrock_usage_service import BedrockUsageService
from ideaclustermanager.app.metrics import CostMetricsService, StorageMetricsService
from ideaclustermanager.app.metrics.drift_checks import DriftCheckCollector
from ideaclustermanager.app.metrics.health_collectors import (
    AdAutomationCollector,
    CertificatesCollector,
    DirectoryCollector,
    EcsTasksCollector,
    HomeDirectoryCollector,
    SecretsCollector,
)
from ideasdk.metrics.health import CollectorRunner, StorageMountsCollector
from ideaclustermanager.app.projects.projects_service import ProjectsService
from ideaclustermanager.app.projects.project_tasks import (
    ProjectEnabledTask,
    ProjectDisabledTask,
    ProjectGroupsUpdatedTask,
    ProjectBedrockReconcileTask,
)
from ideaclustermanager.app.accounts.accounts_service import AccountsService
from ideaclustermanager.app.accounts.cognito_user_pool import (
    CognitoUserPool,
    CognitoUserPoolOptions,
)
from ideaclustermanager.app.accounts.idea_token_issuer import register_jwks_routes

from ideaclustermanager.app.accounts.ldapclient.ldap_client_factory import (
    build_ldap_client,
)

from ideaclustermanager.app.accounts.ad_automation_agent import ADAutomationAgent
from ideaclustermanager.app.accounts.account_tasks import (
    SyncUserInDirectoryServiceTask,
    CreateUserHomeDirectoryTask,
    RepairHomeOwnershipTask,
    SyncGroupInDirectoryServiceTask,
    SyncPasswordInDirectoryServiceTask,
    GroupMembershipUpdatedTask,
)
from ideaclustermanager.app.tasks.task_manager import TaskManager
from ideaclustermanager.app.web_portal import WebPortal
from ideaclustermanager.app.email_templates.email_templates_service import (
    EmailTemplatesService,
)
from ideaclustermanager.app.notifications.notifications_service import (
    NotificationsService,
)

from ideaclustermanager.app.costs.personal_costs_store import PersonalCostsStore
from ideaclustermanager.app.costs.personal_costs_collector import PersonalCostsCollector
from ideaclustermanager.app.filesystem.file_operations import (
    FileOperationsService,
    FileOperationsStore,
)

from ideaclustermanager.app.terminal.service import TerminalService

from typing import Optional


class ClusterManagerApp(ideasdk.app.SocaApp):
    """
    cluster manager app
    """

    def __init__(
        self,
        context: ideaclustermanager.AppContext,
        config_file: str,
        env_file: str = None,
        config_overrides_file: str = None,
        validation_level: int = constants.CONFIG_LEVEL_CRITICAL,
        **kwargs,
    ):
        api_path_prefix = context.config().get_string(
            'cluster-manager.server.api_context_path', f'/{context.module_id()}'
        )
        super().__init__(
            context=context,
            config_file=config_file,
            api_invoker=ClusterManagerApiInvoker(context=context),
            env_file=env_file,
            config_overrides_file=config_overrides_file,
            validation_level=validation_level,
            server_options=SocaServerOptions(
                api_path_prefixes=[api_path_prefix],
                enable_http_file_upload=True,
                enable_metrics=True,
            ),
            **kwargs,
        )
        self.context = context
        self.personal_costs = None
        self.web_portal: Optional[WebPortal] = None
        self.bedrock_usage: Optional[BedrockUsageService] = None
        self.account_reconciler: Optional[AccountReconciler] = None
        self.cost_metrics: Optional[CostMetricsService] = None
        self.storage_metrics: Optional[StorageMetricsService] = None
        self.health_collectors: Optional[CollectorRunner] = None

    def app_initialize(self):
        # group name helper
        self.context.group_name_helper = GroupNameHelper(self.context)
        administrators_group_name = (
            self.context.group_name_helper.get_cluster_administrators_group()
        )
        managers_group_name = (
            self.context.group_name_helper.get_cluster_managers_group()
        )

        # token service
        cognito_required = not is_idea_token_issuer(self.context.config())
        domain_url = self.context.config().get_string(
            'identity-provider.cognito.domain_url'
        )
        provider_url = self.context.config().get_string(
            'identity-provider.cognito.provider_url', required=cognito_required
        )
        client_id = self.context.config().get_secret(
            'cluster-manager.client_id', required=cognito_required
        )
        client_secret = self.context.config().get_secret(
            'cluster-manager.client_secret', required=cognito_required
        )
        self.context.token_service = TokenService(
            context=self.context,
            options=TokenServiceOptions(
                cognito_user_pool_provider_url=provider_url,
                cognito_user_pool_domain_url=domain_url,
                client_id=client_id,
                client_secret=client_secret,
                administrators_group_name=administrators_group_name,
                managers_group_name=managers_group_name,
                # it only revokes tokens, with the sign-in client that issued them
                service_token_api=Utils.is_empty(domain_url)
                or self.context.config().get_bool(BLOCK_PUBLIC_ACCESS_KEY, True),
            ),
        )

        # cognito user pool (absent on a new cluster with no user pool)
        user_pool_id = self.context.config().get_string(
            'identity-provider.cognito.user_pool_id', required=cognito_required
        )
        if Utils.is_not_empty(user_pool_id):
            self.context.user_pool = CognitoUserPool(
                context=self.context,
                options=CognitoUserPoolOptions(
                    user_pool_id=user_pool_id,
                    admin_group_name=administrators_group_name,
                    client_id=client_id,
                    client_secret=client_secret,
                ),
            )
        else:
            self.context.user_pool = None

        # accounts service
        ds_provider = self.context.config().get_string(
            'directoryservice.provider', required=True
        )
        self.context.ldap_client = build_ldap_client(self.context)

        if ds_provider in {
            constants.DIRECTORYSERVICE_AWS_MANAGED_ACTIVE_DIRECTORY,
            constants.DIRECTORYSERVICE_ACTIVE_DIRECTORY,
        }:
            self.context.ad_automation_agent = ADAutomationAgent(
                context=self.context, ldap_client=self.context.ldap_client
            )

        # task manager
        self.context.task_manager = TaskManager(
            context=self.context,
            tasks=[
                SyncUserInDirectoryServiceTask(self.context),
                SyncGroupInDirectoryServiceTask(self.context),
                CreateUserHomeDirectoryTask(self.context),
                RepairHomeOwnershipTask(self.context),
                SyncPasswordInDirectoryServiceTask(self.context),
                GroupMembershipUpdatedTask(self.context),
                ProjectEnabledTask(self.context),
                ProjectDisabledTask(self.context),
                ProjectGroupsUpdatedTask(self.context),
                ProjectBedrockReconcileTask(self.context),
            ],
        )

        # account service
        evdi_client = EvdiClient(self.context)
        self.context.accounts = AccountsService(
            context=self.context,
            ldap_client=self.context.ldap_client,
            user_pool=self.context.user_pool,
            task_manager=self.context.task_manager,
            evdi_client=evdi_client,
            token_service=self.context.token_service,
        )

        # projects service
        self.context.projects = ProjectsService(
            context=self.context,
            accounts_service=self.context.accounts,
            task_manager=self.context.task_manager,
        )

        # bedrock usage tracking
        self.bedrock_usage = BedrockUsageService(
            context=self.context, projects_service=self.context.projects
        )

        self.account_reconciler = AccountReconciler(self.context)
        self.context.accounts.reconciler = self.account_reconciler

        # spend and storage as metrics
        self.cost_metrics = CostMetricsService(context=self.context)
        self.storage_metrics = StorageMetricsService(context=self.context)
        self.context.storage_metrics = self.storage_metrics
        self.health_collectors = CollectorRunner(
            self.context,
            [
                CertificatesCollector(self.context),
                EcsTasksCollector(self.context),
                DirectoryCollector(self.context, self.storage_metrics),
                HomeDirectoryCollector(self.context),
                AdAutomationCollector(self.context),
                SecretsCollector(self.context),
                StorageMountsCollector(self.context),
                DriftCheckCollector(self.context, self.storage_metrics),
            ],
        )

        self.context.token_service.initialize_api_tokens()

        self.context.personal_costs_store = PersonalCostsStore(self.context)
        self.context.personal_costs_store.initialize()
        self.personal_costs = PersonalCostsCollector(
            self.context, self.context.personal_costs_store
        )

        self.context.file_operations_store = FileOperationsStore(self.context)
        self.context.file_operations_store.initialize()
        self.context.file_operations = FileOperationsService(
            self.context, self.context.file_operations_store
        )

        # email templates
        self.context.email_templates = EmailTemplatesService(context=self.context)

        # notifications
        self.context.notifications = NotificationsService(
            context=self.context,
            accounts=self.context.accounts,
            email_templates=self.context.email_templates,
        )

        self.context.terminal = TerminalService(self.context)
        self.context.terminal.initialize()
        self.context.terminal.register(self.server)

        # public JWKS endpoint for IDEA tokens
        register_jwks_routes(self.context, self.server)

        # web portal
        self.web_portal = WebPortal(context=self.context, server=self.server)
        self.web_portal.initialize()

    def app_start(self):
        if self.context.ad_automation_agent is not None:
            self.context.ad_automation_agent.start()

        self.context.task_manager.start()
        self.context.notifications.start()

        if self.bedrock_usage is not None:
            self.bedrock_usage.start()
        if self.cost_metrics is not None:
            self.cost_metrics.start()
        if self.account_reconciler is not None:
            self.account_reconciler.start()
        if self.storage_metrics is not None:
            self.storage_metrics.start()
        if self.health_collectors is not None:
            self.health_collectors.start()

        self.report_stored_storage_refusals()

        try:
            self.context.distributed_lock().acquire(key='initialize-defaults')
            self.context.accounts.create_defaults()
            self.context.projects.create_defaults()
            self.refresh_project_memberships()
            self.context.email_templates.create_defaults()
        finally:
            self.context.distributed_lock().release(key='initialize-defaults')
        self.personal_costs.start()
        if self.context.file_operations is not None:
            self.context.file_operations.start()
        # home file system work, off the start path so the API listens at once
        threading.Thread(
            target=self.set_aside_keys_of_disabled_users,
            name='disabled-accounts-keys',
            daemon=True,
        ).start()
        # so the first New desktop panel after a start shows prices without a wait
        threading.Thread(
            target=self.read_desktop_prices, name='desktop-prices', daemon=True
        ).start()

    def read_desktop_prices(self):
        if not self.context.config().is_module_enabled(
            constants.MODULE_VIRTUAL_DESKTOP_CONTROLLER
        ):
            return
        for operating_system in PRICED_OPERATING_SYSTEMS:
            self.context.aws_util().read_ec2_unit_prices(operating_system)

    def set_aside_keys_of_disabled_users(self):
        try:
            self.context.accounts.set_aside_keys_of_disabled_users()
        except Exception as error:
            self.logger.error(
                f"disabled users' keys not checked: {type(error).__name__}"
            )

    def refresh_project_memberships(self):
        # project rows follow each project's enabled groups: repairs rows left by
        # group edits that earlier releases never applied
        try:
            self.context.projects.user_projects_dao.refresh_all_projects()
        except Exception as error:
            self.logger.error(
                f'project memberships not refreshed: {type(error).__name__}'
            )

    def report_stored_storage_refusals(self):
        # values saved before the mount rules existed stay in service; an operator
        # learns of them here and corrects them through settings
        from ideaclustermanager.app.settings_catalog import stored_storage_refusals

        try:
            refused = stored_storage_refusals(self.context.config())
        except Exception as error:
            self.logger.warning(
                f'stored storage settings not checked: {type(error).__name__}'
            )
            return
        for key, reason in refused:
            self.logger.error(
                f'stored setting {key} would be refused if saved now ({reason}); it '
                'stays in service until it is corrected'
            )

    def app_stop(self):
        if self.context.file_operations is not None:
            self.context.file_operations.stop()

        if self.personal_costs is not None:
            self.personal_costs.stop()

        if self.account_reconciler is not None:
            self.account_reconciler.stop()

        if self.context.ad_automation_agent is not None:
            self.context.ad_automation_agent.stop()

        if self.context.task_manager is not None:
            self.context.task_manager.stop()

        if self.context.notifications is not None:
            self.context.notifications.stop()

        if self.bedrock_usage is not None:
            self.bedrock_usage.stop()
        if self.cost_metrics is not None:
            self.cost_metrics.stop()
        if self.storage_metrics is not None:
            self.storage_metrics.stop()
        if self.health_collectors is not None:
            self.health_collectors.stop()
