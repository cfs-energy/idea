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
import re
from typing import List

from botocore.exceptions import ClientError

import ideavirtualdesktopcontroller
from ideadatamodel import VirtualDesktopServer, VirtualDesktopSession
from ideasdk.aws.ecs_task import current_task_arn
from ideasdk.utils import Utils
from ideavirtualdesktopcontroller.app.servers.virtual_desktop_server_db import (
    VirtualDesktopServerDB,
)
from ideavirtualdesktopcontroller.app.virtual_desktop_controller_utils import (
    VirtualDesktopControllerUtils,
)
from typing import Optional


CAPACITY_UNAVAILABLE = 'EC2 capacity is unavailable'


class VirtualDesktopServerUtils:
    def __init__(
        self,
        context: ideavirtualdesktopcontroller.AppContext,
        db: VirtualDesktopServerDB,
    ):
        self.context = context
        self._logger = context.logger('virtual-desktop-server-utils')
        self.ec2_client = self.context.aws().ec2()
        self._server_db = db
        self._controller_utils = VirtualDesktopControllerUtils(self.context)

    def provision_host_for_session(
        self, session: VirtualDesktopSession, progress=None
    ) -> Optional[VirtualDesktopServer]:
        self._logger.info(f'initiate_host_provisioning for {session.name}')

        # a launch that cannot succeed raises SocaException carrying the user facing reason.
        host_provisioning_response = (
            self._controller_utils.provision_dcv_host_for_session(
                session, progress=progress
            )
        )

        instances = Utils.get_value_as_list(
            'Instances', host_provisioning_response, default=[]
        )

        if not instances:
            return None

        # We know that there is ONLY 1 instance
        session.server.instance_id = Utils.get_value_as_string(
            'InstanceId', instances[0], default=None
        )

        if session.server.instance_id is None:
            return None

        return self._server_db.create(
            server=session.server,
            idea_session_id=session.idea_session_id,
            idea_session_owner=session.owner,
        )

    def _stop_dcv_hosts(
        self, servers: List[VirtualDesktopServer], hibernate=False
    ) -> dict:
        if Utils.is_empty(servers):
            self._logger.debug('No servers provided to _stop_dcv_hosts...')
            return {}

        instance_ids = []
        for server in servers:
            instance_ids.append(server.instance_id)

        if hibernate:
            self._logger.debug(f'Hibernating {instance_ids}')
        else:
            self._logger.debug(f'Stopping {instance_ids}')

        response = self.ec2_client.stop_instances(
            InstanceIds=instance_ids, Hibernate=hibernate
        )
        return Utils.to_dict(response)

    def stop_or_hibernate_servers(
        self,
        servers_to_stop: List[VirtualDesktopServer] = None,
        servers_to_hibernate: List[VirtualDesktopServer] = None,
    ):
        if Utils.is_empty(servers_to_stop) and Utils.is_empty(servers_to_hibernate):
            self._logger.debug('No servers provided to stop or hibernate...')
            return {}

        if Utils.is_not_empty(servers_to_stop):
            response = self._stop_dcv_hosts(servers_to_stop)
            instances = Utils.get_value_as_list('StoppingInstances', response, [])
            for instance in instances:
                instance_id = Utils.get_value_as_string('InstanceId', instance, None)
                server = self._server_db.get(instance_id=instance_id)
                # Set to STOPPING state - actual STOPPED state will be set when EC2 state change event is received
                server.state = 'STOPPING'
                self._server_db.update(server)

        if Utils.is_not_empty(servers_to_hibernate):
            response = self._stop_dcv_hosts(servers_to_hibernate, hibernate=True)
            instances = Utils.get_value_as_list('StoppingInstances', response, [])
            for instance in instances:
                instance_id = Utils.get_value_as_string('InstanceId', instance, None)
                server = self._server_db.get(instance_id=instance_id)
                server.state = 'HIBERNATED'
                self._server_db.update(server)

    def start_dcv_hosts(
        self, servers: List[VirtualDesktopServer], hibernation_enabled: bool = False
    ) -> dict:
        if not servers:
            return {}
        instance_ids = [server.instance_id for server in servers]
        session_ids = [server.idea_session_id for server in servers]
        try:
            response = self.ec2_client.start_instances(InstanceIds=instance_ids)
        except ClientError as e:
            self._logger.error(
                f'failed to resume instances {instance_ids}, sessions {session_ids}: {e}'
            )
            if e.response['Error']['Code'] == 'InsufficientInstanceCapacity':
                locations = []
                try:
                    result = self.ec2_client.describe_instances(
                        InstanceIds=instance_ids
                    )
                    for reservation in result.get('Reservations', []):
                        for instance in reservation.get('Instances', []):
                            zone = instance.get('Placement', {}).get(
                                'AvailabilityZone', 'its current AZ'
                            )
                            locations.append(
                                f'{instance.get("InstanceType", "this instance type")} in {zone}'
                            )
                            self._record_capacity_outcome(
                                instance.get('InstanceType'),
                                'InsufficientInstanceCapacity',
                                zone=zone,
                            )
                except Exception as lookup_error:
                    self._logger.warning(
                        f'could not locate instances {instance_ids}: {lookup_error}'
                    )
                location = (
                    ', '.join(locations)
                    or 'this instance type in its current Availability Zone'
                )
                remedy = 'Select Start again in a few minutes'
                if not hibernation_enabled:
                    # a size change keeps the GPU maker (VirtualDesktopAPI.update_session); the
                    # desktop's card suggests one with capacity in this zone when there is one
                    remedy += ', or change it to another allowed size with the same kind of GPU'
                return {
                    'ERROR': (
                        f'{CAPACITY_UNAVAILABLE} for {location}. Your desktop remains stopped. '
                        f'{remedy}. '
                        'Its existing disks stay in the current Availability Zone.'
                    )
                }
            return {'ERROR': str(e)}
        for server in servers:
            self._record_capacity_outcome(
                server.instance_type,
                'started',
                subnet_id=server.subnet_id,
                instance_id=server.instance_id,
            )
        return Utils.to_dict(response)

    def _record_capacity_outcome(
        self, instance_type, outcome, subnet_id=None, zone=None, instance_id=None
    ):
        service = getattr(getattr(self, 'context', None), 'instance_availability', None)
        if service is not None:
            service.record_outcome(
                'start',
                instance_type,
                outcome,
                subnet_id=subnet_id,
                zone=zone,
                instance_id=instance_id,
            )

    def reboot_dcv_hosts(self, servers: List[VirtualDesktopServer]) -> dict:
        if Utils.is_empty(servers):
            return {}

        instance_ids = []
        for server in servers:
            instance_ids.append(server.instance_id)

        try:
            response = self.ec2_client.reboot_instances(InstanceIds=instance_ids)
        except ClientError as e:
            self._logger.error(e)
            return {'ERROR': str(e)}
        return Utils.to_dict(response)

    def _terminate_dcv_hosts(
        self, servers: List[VirtualDesktopServer], force: bool = False
    ) -> dict:
        """
        terminate the hosts' instances. one id EC2 no longer knows fails the whole call
        and terminates none of the others, so the ids it names are dropped and the rest
        retried; they come back under MissingInstanceIds. any other error is returned as
        ERROR, with nothing terminated.
        """
        # Note: EC2 terminate_instances API only supports InstanceIds and DryRun parameters
        # Force and SkipOsShutdown are only available for stop_instances, not terminate_instances
        # a server that never got an instance, or lost it, has nothing to terminate
        instance_ids = [server.instance_id for server in servers if server.instance_id]
        missing = []
        self._logger.info(
            f'Attempting to terminate instances: {instance_ids} (force parameter ignored - terminate is always immediate)'
        )
        while instance_ids:
            try:
                response = self.ec2_client.terminate_instances(InstanceIds=instance_ids)
            except ClientError as e:
                gone = (
                    set(re.findall(r'i-[0-9a-f]+', str(e))) & set(instance_ids)
                    if e.response.get('Error', {}).get('Code')
                    == 'InvalidInstanceID.NotFound'
                    else set()
                )
                if not gone:
                    self._logger.error(
                        f'Failed to terminate instances {instance_ids}: {e}'
                    )
                    return {'ERROR': str(e), 'MissingInstanceIds': missing}
                self._logger.warning(
                    f'instances no longer exist, terminating the rest: {sorted(gone)}'
                )
                missing += sorted(gone)
                instance_ids = [i for i in instance_ids if i not in gone]
                continue
            self._logger.info(
                f'Successfully initiated termination for instances: {instance_ids}'
            )
            return {**Utils.to_dict(response), 'MissingInstanceIds': missing}
        return {'TerminatingInstances': [], 'MissingInstanceIds': missing}

    def terminate_dcv_hosts(
        self, servers: List[VirtualDesktopServer], force: bool = False
    ) -> dict:
        if Utils.is_empty(servers):
            return {}

        terminate_response = self._terminate_dcv_hosts(servers, force=force)
        # an instance already gone is released too: its host record and AD computer go
        instance_ids = [
            Utils.get_value_as_string('InstanceId', instance, None)
            for instance in Utils.get_value_as_list(
                'TerminatingInstances', terminate_response, []
            )
        ] + Utils.get_value_as_list('MissingInstanceIds', terminate_response, [])
        for instance_id in instance_ids:
            computer_name = None

            # Get the server details to extract the computer name
            server = self._server_db.get(instance_id=instance_id)
            if server is not None:
                self._logger.info(
                    f'Terminating server: {server} with instance_id: {instance_id}'
                )

                # First try to get hostname from server object
                if hasattr(server, 'hostname') and server.hostname:
                    computer_name = server.hostname
                    self._logger.info(f'Using server hostname: {computer_name}')

                # For Windows instances, we need to generate the hostname using the same algorithm as PresetComputeHelper
                # This is necessary because Windows instances might not have the hostname directly available
                else:
                    # Get cluster config values for hostname generation
                    try:
                        aws_region = self.context.config().get_string(
                            'cluster.aws.region', required=True
                        )
                        aws_account = self.context.config().get_string(
                            'cluster.aws.account_id', required=True
                        )
                        cluster_name = self.context.config().get_string(
                            'cluster.cluster_name', required=True
                        )

                        hostname_data = (
                            f'{aws_region}|{aws_account}|{cluster_name}|{instance_id}'
                        )
                        hostname_prefix = self.context.config().get_string(
                            'directoryservice.ad_automation.hostname_prefix',
                            default='IDEA-',
                        )

                        # Calculate available characters (max length of AD computer name is 15)
                        avail_chars = 15 - len(hostname_prefix)
                        if avail_chars < 4:
                            self._logger.warning(
                                f'Hostname prefix too long: {hostname_prefix}, using default IDEA-'
                            )
                            hostname_prefix = 'IDEA-'
                            avail_chars = 10  # 15 - 5

                        # Take the last n-chars from the resulting shake256 bucket of 256
                        shake_value = Utils.shake_256(hostname_data, 256)[
                            (avail_chars * -1) :
                        ]
                        computer_name = f'{hostname_prefix}{shake_value}'.upper()

                        self._logger.info(
                            f'Generated hostname for Windows instance {instance_id}: {computer_name}'
                        )
                    except Exception as e:
                        self._logger.error(
                            f'Failed to generate hostname for Windows instance: {str(e)}'
                        )

            # Only send AD automation delete messages if using Active Directory
            is_active_directory = False
            try:
                is_active_directory = self._controller_utils.is_active_directory()
                self._logger.info(f'Active Directory enabled: {is_active_directory}')
            except Exception as e:
                self._logger.error(f'Error checking Active Directory status: {str(e)}')

            # Send AD automation event to delete the computer object
            if computer_name is not None and is_active_directory:
                try:
                    ad_automation_queue_url = self.context.config().get_string(
                        'directoryservice.ad_automation.sqs_queue_url', required=True
                    )
                    self._logger.info(
                        f'Sending AD automation delete event for computer: {computer_name}, instance: {instance_id} to queue: {ad_automation_queue_url}'
                    )

                    # Create the AD automation request
                    request = {
                        'header': {'namespace': 'ADAutomation.DeleteComputer'},
                        'payload': {
                            'computer_name': computer_name,
                            'instance_id': instance_id,
                        },
                    }
                    # from a container, the task ARN is what the agent verifies the sender by
                    try:
                        task_arn = current_task_arn()
                    except RuntimeError:
                        self._logger.warning(
                            'ECS metadata unavailable after retries; sending AD delete with legacy task verification'
                        )
                        task_arn = None
                    if task_arn:
                        request['payload']['task_arn'] = task_arn

                    # Send the message to SQS - always using FIFO parameters since AD automation queue is always FIFO
                    message_deduplication_id = (
                        f'{instance_id}-{Utils.current_time_ms()}'
                    )
                    self._logger.info(
                        f'Using message deduplication ID: {message_deduplication_id}'
                    )

                    sqs_response = (
                        self.context.aws()
                        .sqs()
                        .send_message(
                            QueueUrl=ad_automation_queue_url,
                            MessageBody=Utils.to_json(request),
                            MessageGroupId='ADAutomation.DeleteComputer',
                            MessageDeduplicationId=message_deduplication_id,
                        )
                    )

                    self._logger.info(f'SQS response: {Utils.to_json(sqs_response)}')
                    self._logger.info(
                        f'Successfully sent AD delete request for {computer_name}'
                    )
                except Exception as e:
                    self._logger.error(
                        f'Failed to send AD automation delete event: {str(e)}',
                        exc_info=True,
                    )
            else:
                if computer_name is None:
                    self._logger.warning(
                        f'Computer name could not be determined for instance {instance_id}. AD cleanup will not occur.'
                    )
                if not is_active_directory:
                    self._logger.info(
                        f'Active Directory is not enabled. Skipping AD cleanup for instance {instance_id}.'
                    )

            self._server_db.delete(VirtualDesktopServer(instance_id=instance_id))
        return terminate_response
