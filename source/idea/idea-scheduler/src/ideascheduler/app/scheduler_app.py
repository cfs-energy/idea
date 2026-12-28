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
from ideasdk.auth import (
    TokenService,
    TokenServiceOptions,
    is_idea_token_issuer,
    service_token_options,
)
from ideadatamodel import constants
from ideasdk.server import SocaServerOptions
from ideasdk.client import (
    ProjectsClient,
    AccountsClient,
    NotificationsAsyncClient,
    SocaClientOptions,
)
from ideasdk.shell import ShellInvoker
from ideasdk.utils import GroupNameHelper

import ideascheduler
from ideadatamodel import ImageKind
from ideasdk.aws.image_builds import ImageRowsCollector
from ideasdk.metrics.health import CollectorRunner, StorageMountsCollector
from ideascheduler.app.metrics.pbs_health import PbsHealthCollector
from ideascheduler.app.api import SchedulerApiInvoker
from ideascheduler.app.aws import InstanceCache, InstanceMonitor
from ideascheduler.app.metrics import JobProvisioningMetrics
from ideascheduler.app.provisioning import (
    JobCache,
    JobMonitor,
    NodeMonitor,
    JobSubmissionTracker,
    JobProvisioner,
    HpcQueueProfilesService,
    ProvisioningLifecycleEvents,
)
from ideascheduler.app.instance_availability import (
    SchedulerInstanceAvailability,
    initialize_table as initialize_availability_table,
)
from ideascheduler.app.scheduler import SocaScheduler
from ideascheduler.app.documents import DocumentStore
from ideascheduler.app.scheduler_default_settings import SchedulerDefaultSettings
from ideascheduler.app.applications.hpc_applications_service import (
    HpcApplicationsService,
)
from ideascheduler.app.licenses.license_service import LicenseService
from ideascheduler.app.notifications.job_notifications import JobNotifications

from typing import Dict, Optional
import time


class SchedulerApp(ideasdk.app.SocaApp):
    """
    scheduler app
    """

    def __init__(
        self,
        context: ideascheduler.AppContext,
        config_file: str,
        env_file: str = None,
        config_overrides_file: str = None,
        validation_level: int = constants.CONFIG_LEVEL_CRITICAL,
        **kwargs,
    ):
        api_path_prefix = context.config().get_string(
            'scheduler.server.api_context_path', f'/{context.module_id()}'
        )
        super().__init__(
            context=context,
            config_file=config_file,
            api_invoker=SchedulerApiInvoker(context=context),
            env_file=env_file,
            config_overrides_file=config_overrides_file,
            validation_level=validation_level,
            server_options=SocaServerOptions(
                api_path_prefixes=[api_path_prefix], enable_metrics=True
            ),
            **kwargs,
        )
        self.context = context

        # these do not need to be in context and are required only during application lifecycle events
        self.job_provisioners: Dict[str, JobProvisioner] = {}
        self.instance_monitor: Optional[InstanceMonitor] = None

    def app_initialize(self):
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
            'scheduler.client_id', required=cognito_required
        )
        client_secret = self.context.config().get_secret(
            'scheduler.client_secret', required=cognito_required
        )

        self.context.token_service = TokenService(
            context=self.context,
            options=TokenServiceOptions(
                cognito_user_pool_provider_url=provider_url,
                cognito_user_pool_domain_url=domain_url,
                client_id=client_id,
                client_secret=client_secret,
                client_credentials_scope=[f'{cluster_manager_module_id}/read'],
                administrators_group_name=administrators_group_name,
                managers_group_name=managers_group_name,
                **service_token_options(
                    self.context.config(), constants.MODULE_SCHEDULER
                ),
            ),
        )
        self.context.token_service.check_service_token()

        # clients
        internal_endpoint = self.context.config().get_cluster_internal_endpoint()

        # accounts client
        self.context.accounts_client = AccountsClient(
            context=self.context,
            options=SocaClientOptions(
                endpoint=f'{internal_endpoint}/{cluster_manager_module_id}/api/v1',
                enable_logging=False,
                verify_ssl=False,
            ),
            token_service=self.context.token_service,
        )

        # projects client
        self.context.projects_client = ProjectsClient(
            context=self.context,
            options=SocaClientOptions(
                endpoint=f'{internal_endpoint}/{cluster_manager_module_id}/api/v1',
                enable_logging=False,
                verify_ssl=False,
            ),
            token_service=self.context.token_service,
        )

        # if opensearch is enabled in the cluster, but the domain is still being created,
        # wait for opensearch domain to be ready.
        document_store = DocumentStore(context=self.context)
        if document_store.is_enabled():
            document_store.initialize()
        self.context.document_store = document_store

        self.context.instance_cache = InstanceCache(context=self.context)
        self.instance_monitor = InstanceMonitor(
            context=self.context, instance_cache=self.context.instance_cache
        )
        self.context.scheduler = SocaScheduler(context=self.context)

        # The container starts PBS before this app; wait until PBS accepts requests.
        scheduler_ready = False
        while not scheduler_ready:
            scheduler_ready = self.context.scheduler.is_ready()
            if scheduler_ready:
                break
            self.logger.info('waiting for scheduler to start ...')
            time.sleep(5)

        self.context.metrics = JobProvisioningMetrics(context=self.context)
        self.context.lifecycle_events = ProvisioningLifecycleEvents(
            context=self.context
        )
        self.context.job_cache = JobCache(context=self.context)
        # before the finished-job thread starts: jobs that ended while the scheduler was down
        # are recorded as soon as it does
        self._create_scratch_cleanup()
        self.context.job_monitor = JobMonitor(context=self.context)
        self.context.node_monitor = NodeMonitor(context=self.context)
        self.context.job_submission_tracker = JobSubmissionTracker(context=self.context)
        self.context.queue_profiles = HpcQueueProfilesService(context=self.context)
        self.context.instance_availability = SchedulerInstanceAvailability(
            context=self.context
        )
        self.context.applications = HpcApplicationsService(context=self.context)
        self.context.shell = ShellInvoker()
        self.context.license_service = LicenseService(context=self.context)
        self.context.notifications_client = NotificationsAsyncClient(
            context=self.context
        )
        self.context.job_notifications = JobNotifications(
            context=self.context, notifications_client=self.context.notifications_client
        )

    def app_start(self):
        self.instance_monitor.start()
        self.context.queue_profiles.start()
        self.context.job_monitor.start()
        self.context.node_monitor.start()

        # create default scheduler settings
        SchedulerDefaultSettings(self.context).initialize()
        self._initialize_image_builds()
        self._start_scratch_cleanup()
        try:
            initialize_availability_table(self.context)
            self.context.instance_availability.start()
        except Exception as e:
            # queue instance types then show no availability, which jobs never depend on
            self.context.logger('scheduler-app').error(
                f'instance availability did not start: {e}'
            )
        self._health_collectors = CollectorRunner(
            self.context,
            [
                ImageRowsCollector(
                    ImageKind.COMPUTE,
                    lambda: self.context.compute_image_service.list_rows(),
                    release=ideascheduler.__version__,
                    off_current=lambda: (
                        self.context.compute_image_service.targets_off_current()
                    ),
                ),
                PbsHealthCollector(),
                StorageMountsCollector(self.context),
            ],
        )
        self._health_collectors.start()

    def app_stop(self):
        if getattr(self.context, 'instance_availability', None) is not None:
            self.context.instance_availability.stop()
        if getattr(self, '_health_collectors', None) is not None:
            self._health_collectors.stop()
        if getattr(self.context, 'scratch_cleanup', None) is not None:
            self.context.scratch_cleanup.stop()
        if getattr(self.context, 'compute_image_service', None) is not None:
            self.context.compute_image_service.stop()
        if self.instance_monitor is not None:
            self.instance_monitor.stop()
        if self.context.job_monitor is not None:
            self.context.job_monitor.stop()
        if self.context.node_monitor is not None:
            self.context.node_monitor.stop()
        if getattr(self.context, 'job_cache', None) is not None:
            self.context.job_cache.stop()
        if self.context.queue_profiles is not None:
            self.context.queue_profiles.stop()
        if self.context.accounts_client is not None:
            self.context.accounts_client.destroy()
        if self.context.projects_client is not None:
            self.context.projects_client.destroy()

    def _create_scratch_cleanup(self):
        """no reads here: a failure leaves jobs running"""
        from ideascheduler.app.scratch_cleanup import ScratchCleanupService

        try:
            self.context.scratch_cleanup = ScratchCleanupService(self.context)
        except Exception as e:
            self.context.logger('scheduler-app').error(
                f'scratch cleanup could not be created: {e}'
            )

    def _start_scratch_cleanup(self):
        """reads the job state above, so it comes last; a failure leaves jobs running"""
        service = getattr(self.context, 'scratch_cleanup', None)
        if service is None:
            return
        try:
            service.start()
        except Exception as e:
            self.context.logger('scheduler-app').error(
                f'scratch cleanup could not be started: {e}'
            )

    def _initialize_image_builds(self):
        """Start the compute leader loop without making scheduler startup depend on it."""
        from ideascheduler.app.images.compute_images import ComputeImageService

        try:
            service = getattr(self.context, 'compute_image_service', None)
            if service is None:
                service = ComputeImageService(self.context)
                self.context.compute_image_service = service
            service.start()
        except Exception as e:
            self.context.logger('scheduler-app').error(
                f'compute image pipeline could not be initialized at startup: {e}'
            )
