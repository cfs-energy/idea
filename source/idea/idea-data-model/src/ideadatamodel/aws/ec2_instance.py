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

from ideadatamodel.model_utils import ModelUtils
from ideadatamodel import constants

from typing import Dict, Any, Optional, List
import arrow


class EC2Instance:
    """
    Soca wrapper class over EC2 Describe Instances result entry

    See below link for more information on the response structure:
    https://boto3.amazonaws.com/v1/documentation/api/latest/reference/services/ec2.html#EC2.Client.describe_instances
    """

    def __init__(self, data: Dict[str, Any]):
        self._instance = data

    def __eq__(self, other: 'EC2Instance'):
        return self.instance_id == other.instance_id

    def __dict__(self):
        return self._instance

    def __str__(self):
        s = f'Host: {self.node_host}, InstanceId: {self.instance_id}'
        if self.is_idea_compute_node():
            s += f', ComputeStack: {self.soca_compute_stack}'
        return s

    def __repr__(self):
        return str(self)

    def __hash__(self):
        return hash(self.instance_id)

    def instance_data(self) -> Optional[Dict[str, Any]]:
        return self._instance

    @property
    def reservation_id(self) -> Optional[str]:
        soca_custom_fields = ModelUtils.get_value_as_dict(
            'SocaCustomFields', self.instance_data()
        )
        return ModelUtils.get_value_as_string('ReservationId', soca_custom_fields)

    @property
    def owner_id(self) -> Optional[str]:
        soca_custom_fields = ModelUtils.get_value_as_dict(
            'SocaCustomFields', self.instance_data()
        )
        return ModelUtils.get_value_as_string('OwnerId', soca_custom_fields)

    @property
    def image_id(self) -> Optional[str]:
        return ModelUtils.get_value_as_string('ImageId', self.instance_data())

    @property
    def instance_id(self) -> Optional[str]:
        return ModelUtils.get_value_as_string('InstanceId', self.instance_data())

    @property
    def instance_type(self) -> Optional[str]:
        return ModelUtils.get_value_as_string('InstanceType', self.instance_data())

    @property
    def key_name(self) -> Optional[str]:
        return ModelUtils.get_value_as_string('KeyName', self.instance_data())

    @property
    def launch_time(self) -> Optional[arrow.Arrow]:
        if 'LaunchTime' not in self._instance:
            return None
        return arrow.get(self._instance.get('LaunchTime'))

    @property
    def placement_availability_zone(self) -> Optional[str]:
        placement = ModelUtils.get_value_as_dict('Placement', self.instance_data())
        return ModelUtils.get_value_as_string('AvailabilityZone', placement)

    @property
    def placement_tenancy(self) -> Optional[str]:
        placement = ModelUtils.get_value_as_dict('Placement', self.instance_data())
        return ModelUtils.get_value_as_string('Tenancy', placement)

    @property
    def platform(self) -> Optional[str]:
        """
        The value is Windows for Windows instances; otherwise blank.
        """
        return ModelUtils.get_value_as_string('Platform', self.instance_data())

    @property
    def private_dns_name(self) -> Optional[str]:
        fqdn = self.private_dns_name_fqdn
        if fqdn is None:
            return None
        return fqdn.split('.')[0]

    @property
    def private_dns_name_fqdn(self) -> Optional[str]:
        return ModelUtils.get_value_as_string('PrivateDnsName', self.instance_data())

    @property
    def private_ip_address(self) -> Optional[str]:
        return ModelUtils.get_value_as_string('PrivateIpAddress', self.instance_data())

    @property
    def node_host(self) -> Optional[str]:
        """
        name under which the instance is registered with the scheduler.
        compute nodes get no /etc/hosts entry, so the private dns name is unresolvable
        when the vpc dhcp option set does not point at the route53 resolver.
        """
        return self.private_ip_address

    @property
    def legacy_node_host(self) -> Optional[str]:
        """
        node name used before the switch to private ipv4. looked up, never registered.
        """
        return self.private_dns_name

    @property
    def node_host_candidates(self) -> List[str]:
        """
        names to look this instance up by, current name first.
        an upgraded cluster still carries nodes registered under the legacy name.
        """
        candidates = []
        for host in (self.node_host, self.legacy_node_host):
            if ModelUtils.is_empty(host):
                continue
            if host in candidates:
                continue
            candidates.append(host)
        return candidates

    @property
    def public_dns_name(self) -> Optional[str]:
        return ModelUtils.get_value_as_string('PublicDnsName', self.instance_data())

    @property
    def state(self) -> Optional[str]:
        state = ModelUtils.get_value_as_dict('State', self.instance_data())
        return ModelUtils.get_value_as_string('Name', state)

    @property
    def is_running(self) -> bool:
        return self.state == 'running'

    @property
    def state_transition_reason(self) -> Optional[str]:
        return ModelUtils.get_value_as_string(
            'StateTransitionReason', self.instance_data()
        )

    @property
    def subnet_id(self) -> Optional[str]:
        return ModelUtils.get_value_as_string('SubnetId', self.instance_data())

    @property
    def vpc_id(self) -> Optional[str]:
        return ModelUtils.get_value_as_string('VpcId', self.instance_data())

    @property
    def architecture(self) -> Optional[str]:
        return ModelUtils.get_value_as_string('Architecture', self.instance_data())

    @property
    def block_device_mappings(self) -> Optional[List[Dict]]:
        return ModelUtils.get_value_as_list('BlockDeviceMappings', self.instance_data())

    @property
    def ebs_optimized(self) -> Optional[bool]:
        return ModelUtils.get_value_as_bool('EbsOptimized', self.instance_data())

    @property
    def hypervisor(self) -> Optional[str]:
        return ModelUtils.get_value_as_string('Hypervisor', self.instance_data())

    @property
    def iam_instance_profile_id(self) -> Optional[str]:
        instance_profile = ModelUtils.get_value_as_dict(
            'IamInstanceProfile', self.instance_data()
        )
        return ModelUtils.get_value_as_string('Id', instance_profile)

    @property
    def instance_lifecycle(self) -> Optional[str]:
        """
        Indicates whether this is a Spot Instance or a Scheduled Instance.
        """
        return ModelUtils.get_value_as_string('InstanceLifecycle', self.instance_data())

    @property
    def network_interfaces(self) -> Optional[List[Dict]]:
        # todo - this needs to be revisited for container based workloads using ECS/EKS
        #  as there is a potential for 100s of network interfaces attached to a single instance
        return ModelUtils.get_value_as_list('NetworkInterfaces', self.instance_data())

    @property
    def root_device_name(self) -> Optional[str]:
        return ModelUtils.get_value_as_string('RootDeviceName', self.instance_data())

    @property
    def security_groups(self) -> Optional[List[Dict]]:
        return ModelUtils.get_value_as_list('SecurityGroups', self.instance_data())

    @property
    def spot_instance_request_id(self) -> Optional[str]:
        return ModelUtils.get_value_as_string(
            'SpotInstanceRequestId', self.instance_data()
        )

    @property
    def tags(self) -> Optional[Dict[str, str]]:
        tags = ModelUtils.get_value_as_list('Tags', self.instance_data())
        if tags is None:
            return None
        result = {}
        for tag in tags:
            key = ModelUtils.get_value_as_string('Key', tag)
            value = ModelUtils.get_value_as_string('Value', tag)
            result[key] = value
        return result

    @property
    def capacity_reservation_id(self) -> Optional[str]:
        return ModelUtils.get_value_as_string(
            'CapacityReservationId', self.instance_data()
        )

    @property
    def licenses(self) -> Optional[List[Dict]]:
        return ModelUtils.get_value_as_list('Licenses', self.instance_data())

    @property
    def boot_mode(self) -> Optional[str]:
        # see https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ami-boot.html for more info
        return ModelUtils.get_value_as_string('BootMode', self.instance_data())

    def as_dict(self) -> Dict[str, Any]:
        # todo - deep copy? let's verify use-cases and then implement.
        return self._instance

    def get_tag(self, key: str) -> Optional[str]:
        tags = ModelUtils.get_value_as_list('Tags', self.instance_data())
        if tags is None:
            return None
        for tag in tags:
            tag_key = ModelUtils.get_value_as_string('Key', tag)
            if tag_key == key:
                return ModelUtils.get_value_as_string('Value', tag)
        return None

    @property
    def aws_ec2spot_fleet_request_id(self):
        return self.get_tag(constants.AWS_TAG_EC2SPOT_FLEET_REQUEST_ID)

    @property
    def aws_autoscaling_group_name(self):
        return self.get_tag(constants.AWS_TAG_AUTOSCALING_GROUP_NAME)

    @property
    def aws_cloudformation_stack_id(self):
        return self.get_tag(constants.AWS_TAG_CFN_STACK_ID)

    # begin soca custom properties and operations

    @property
    def soca_cluster_name(self) -> Optional[str]:
        return self.get_tag(constants.IDEA_TAG_CLUSTER_NAME)

    @property
    def soca_node_type(self) -> Optional[str]:
        return self.get_tag(constants.IDEA_TAG_NODE_TYPE)

    @property
    def idea_module_id(self) -> Optional[str]:
        return self.get_tag(constants.IDEA_TAG_MODULE_ID)

    @property
    def soca_job_id(self) -> Optional[str]:
        return ModelUtils.pbs_job_id(self.get_tag(constants.IDEA_TAG_JOB_ID))

    @property
    def soca_job_group(self) -> Optional[str]:
        return self.get_tag(constants.IDEA_TAG_JOB_GROUP)

    @property
    def soca_job_queue(self) -> Optional[str]:
        return self.get_tag(constants.IDEA_TAG_JOB_QUEUE)

    @property
    def soca_queue_type(self) -> Optional[str]:
        return self.get_tag(constants.IDEA_TAG_QUEUE_TYPE)

    @property
    def soca_job_project(self) -> Optional[str]:
        return self.get_tag(constants.IDEA_TAG_PROJECT)

    @property
    def soca_keep_forever(self) -> bool:
        value = self.get_tag(constants.IDEA_TAG_KEEP_FOREVER)
        return ModelUtils.get_as_bool(value, default=False)

    @property
    def soca_terminate_when_idle(self) -> int:
        value = self.get_tag(constants.IDEA_TAG_TERMINATE_WHEN_IDLE)
        return ModelUtils.get_as_int(value, default=0)

    @property
    def is_soca_ephemeral_capacity(self) -> bool:
        keep_forever = self.soca_keep_forever
        if keep_forever:
            return False
        terminate_when_idle = self.soca_terminate_when_idle
        if terminate_when_idle > 0:
            return False
        return True

    @property
    def soca_compute_stack(self) -> Optional[str]:
        return self.get_tag(constants.IDEA_TAG_COMPUTE_STACK)

    @property
    def soca_scaling_mode(self) -> Optional[str]:
        return self.get_tag(constants.IDEA_TAG_SCALING_MODE)

    @property
    def soca_capacity_type(self) -> Optional[str]:
        return self.get_tag(constants.IDEA_TAG_CAPACITY_TYPE)

    def is_idea_compute_node(self) -> bool:
        node_type = self.soca_node_type
        if node_type is None:
            return False
        return node_type == constants.NODE_TYPE_COMPUTE

    def is_soca_dcv_node(self) -> bool:
        node_type = self.soca_node_type
        if node_type is None:
            return False
        return node_type == constants.NODE_TYPE_DCV_HOST

    @property
    def node_type(self) -> str:
        if self.is_idea_compute_node():
            return constants.NODE_TYPE_COMPUTE
        elif self.is_soca_dcv_node():
            return constants.NODE_TYPE_DCV_HOST
        else:
            return constants.NODE_TYPE_UNKNOWN

    def is_valid_idea_compute_node(self) -> bool:
        if not self.is_idea_compute_node():
            return False

        job_id = self.soca_job_id
        if job_id is None:
            return False

        return True

    def is_current_cluster(self, cluster_name: str) -> bool:
        instance_cluster_name = self.soca_cluster_name
        if instance_cluster_name is None:
            return False
        if instance_cluster_name is None:
            return False
        return instance_cluster_name == cluster_name
