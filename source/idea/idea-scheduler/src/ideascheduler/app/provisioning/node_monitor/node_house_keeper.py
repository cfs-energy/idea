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

import ideascheduler
from ideadatamodel import (
    constants,
    exceptions,
    errorcodes,
    SocaCapacityType,
    SocaComputeNode,
    SocaComputeNodeState,
    SocaJob,
    SocaJobState,
    ProvisioningStatus,
    EC2Instance,
)
from ideadatamodel.model_utils import ModelUtils
from ideasdk.aws.ecs_task import current_task_arn
from ideasdk.utils import Utils
from ideasdk.metrics import BaseMetrics

from ideascheduler.app.provisioning import JobProvisioningUtil
from ideascheduler.app.provisioning.lifecycle_events import (
    HELD_JOB_EXPIRY,
    REASON_CLASS_CAPACITY,
    REASON_CLASS_CLOUDFORMATION,
    REASON_CLASS_STACK_TIMEOUT,
)
from ideascheduler.app.scheduler.openpbs.openpbs_qselect import OpenPBSQSelect

from typing import Dict, List, Optional, Set, Union, Tuple
from threading import Event, Lock, Thread
import arrow
import logging
import time

minutes = Utils.minutes

CurrentCapacity = int
DesiredCapacity = int
CapacityTuple = Tuple[CurrentCapacity, DesiredCapacity]

QueueType = str
LogInfo = str
InfoTuple = Tuple[QueueType, LogInfo]

# a stack younger than this is still coming up normally: an unfulfilled launch is only
# worth reporting to the job owner once the stack has had time to produce a node.
CAPACITY_FAILURE_REASON_MIN_STACK_AGE_SECS = 300
# written by a compute node that stops its own bootstrap (bootstrap_common.sh fail_bootstrap)
BOOTSTRAP_STATUS_TAG = 'idea:BootstrapStatus'
# what the node named with its status (a shared storage stop: the mount directories); the node
# and its log are deleted within seconds, this tag is what the scheduler can still read
BOOTSTRAP_DETAIL_TAG = 'idea:BootstrapDetail'
BOOTSTRAP_INSUFFICIENT_MEMORY = 'insufficient-memory'
# the statuses the Linux bootstrap writes when a node stops for its FSx for Lustre (owner
# decision: the job does not run on such a node): an existing or queue-default file system
# still not mounted after 6 attempts, or a new one that never became available.
# fsx-mount-failed is this branch's earlier name, accepted too.
BOOTSTRAP_EXISTING_FSX_UNAVAILABLE = 'existing-fsx-unavailable'
BOOTSTRAP_SCRATCH_UNAVAILABLE = 'scratch-unavailable'
BOOTSTRAP_FSX_MOUNT_FAILED = 'fsx-mount-failed'
# an operator-set checksum for the compute node site hook no longer matches the hook file:
# every node of the cluster stops until an administrator fixes the setting or the hook
BOOTSTRAP_SITE_HOOK_MISMATCH = 'site-hook-mismatch'
# a shared file system configured for the cluster did not mount after 5 attempts (the
# bootstrap's mount_shared_storage); the node log names the mount directories. like the
# site hook it hits every job of the cluster, so the job is held at once: a retry
# launches another node into the same outage
BOOTSTRAP_SHARED_STORAGE_UNAVAILABLE = 'shared-storage-unavailable'
# read on the host as <scheduler module id>.compute_node_site_hook_sha256; the module id can
# differ from the module name, so the full key is built at run time
SITE_HOOK_SETTING_KEY = 'compute_node_site_hook_sha256'
# attempts a job gets when its new file system was not ready, whatever the general cap (S3)
SCRATCH_UNAVAILABLE_MAX_ATTEMPTS = 2
# the prefix of the error a waiting shared job carries while a node of its stack stopped
WAITING_PREFIX = 'Waiting: '
# statuses a node stops with that hold its job at once
BOOTSTRAP_FSX_STATUSES = (
    BOOTSTRAP_EXISTING_FSX_UNAVAILABLE,
    BOOTSTRAP_SCRATCH_UNAVAILABLE,
    BOOTSTRAP_FSX_MOUNT_FAILED,
    BOOTSTRAP_SITE_HOOK_MISMATCH,
    BOOTSTRAP_SHARED_STORAGE_UNAVAILABLE,
)
# the stacks whose stop for shared storage the operator log has named, once each
_shared_storage_reported: set = set()
# what the owner is told, no commas: qalter splits a resource value on them
SHARED_STORAGE_REASON = (
    'a shared file system configured for the cluster could not be mounted on the node. '
    'An administrator must check that file system and its network access. This is not '
    'a problem with the job or the image'
)


def shared_storage_reason(directories: str = '') -> str:
    """the owner's reason, naming the mount directories the node reported when it did"""
    if not directories:
        return SHARED_STORAGE_REASON
    return SHARED_STORAGE_REASON.replace(
        'could not be mounted on the node.',
        f'could not be mounted on the node ({directories}).',
        1,
    )


# the cluster-wide site hook mismatch is logged at error level once per process, not once
# per job: every job hits it until it is fixed
_site_hook_mismatch_reported = Event()
# a job in one of these still has a use for its nodes
ACTIVE_JOB_STATES = (
    SocaJobState.QUEUED,
    SocaJobState.RUNNING,
    SocaJobState.HELD,
    SocaJobState.SUBJOB_BEGUN,
)
UNAVAILABLE_NODE_STATES = (
    SocaComputeNodeState.DOWN,
    SocaComputeNodeState.UNKNOWN,
    SocaComputeNodeState.STALE_UNKNOWN,
)


class NodeHouseKeepingSession:
    """
    Perform Housekeeping activities for the Soca Cluster
    """

    def __init__(self, context: ideascheduler.AppContext, logger: logging.Logger):
        self._context = context
        self._logger = logger

        # pass 1
        self.job_groups: Dict[str, List[EC2Instance]] = {}
        self.spot_fleet_instances: Dict[str, List[EC2Instance]] = {}
        self.auto_scaling_group_instances: Dict[str, List[EC2Instance]] = {}

        # pass 2
        self.spot_fleet_present_capacities: Dict[str, int] = {}
        self.auto_scaling_group_present_capacities: Dict[str, int] = {}

        # pass 5
        self.spot_fleet_desired_capacities: Dict[str, CapacityTuple] = {}
        self.auto_scaling_group_desired_capacities: Dict[str, CapacityTuple] = {}

        # pass 6
        self.nodes_to_delete: Set[Union[SocaComputeNode, EC2Instance]] = set()
        self.instances_to_terminate: Set[EC2Instance] = set()
        # the name each node was set offline under in pass 4, to set it back (B-S6)
        self.offline_hosts: Dict[str, str] = {}
        self.stacks_to_delete: Set[str] = set()
        # jobs still waiting to start whose nodes the node-down rule gave up on, and how
        # long it waited. Their stacks are the job's own sweep's to delete, with the hold
        # and the count: retry_provisioning_cleanup reads this in the same session.
        self.jobs_whose_nodes_never_joined: Dict[str, int] = {}
        self.spot_fleet_update_capacities: Dict[str, CapacityTuple] = {}
        self.auto_scaling_group_update_capacities: Dict[str, CapacityTuple] = {}
        self.auto_scaling_group_detach_instances: Dict[str, List[str]] = {}

        # logging and metric helpers
        self.stack_info: Dict[str, InfoTuple] = {}
        self.spot_fleet_info: Dict[str, InfoTuple] = {}
        self.auto_scaling_group_info: Dict[str, InfoTuple] = {}

    @property
    def config(self):
        return self._context.config()

    @property
    def aws_util(self):
        return self._context.aws_util()

    @staticmethod
    def log_tag(instance: Union[EC2Instance, SocaComputeNode]):
        s = '('
        if isinstance(instance, EC2Instance):
            if instance.is_soca_ephemeral_capacity:
                s += f'JobId: {instance.soca_job_id}'
            else:
                s += f'JobGroup: {instance.soca_job_group}'
            s += f', Host: {instance.node_host}'
            s += f', InstanceId: {instance.instance_id}'
            s += f', QueueType: {instance.soca_queue_type}'
        elif isinstance(instance, SocaComputeNode):
            if instance.is_shared_capacity():
                s += f'JobGroup: {instance.job_group}'
            else:
                s += f'JobId: {instance.job_id}'
            s += f', Host: {instance.host}'
            s += f', InstanceId: {instance.instance_id}'
            s += f', QueueType: {instance.queue_type}'
        s += ')'
        return s

    @staticmethod
    def log_info(instance: EC2Instance, key: str, value: str):
        s = '('
        if instance.is_soca_ephemeral_capacity:
            s += f'JobId: {instance.soca_job_id}'
        else:
            s += f'JobGroup: {instance.soca_job_group}'
        s += f', Host: {instance.node_host}'
        s += f', InstanceId: {instance.instance_id}'
        s += f', QueueType: {instance.soca_queue_type}'
        s += f') {key}={value}'
        return s

    @staticmethod
    def _get_desired_capacity(
        current_capacity: int,
        weighted_capacities: Optional[Dict[str, int]],
        instances: List[EC2Instance],
    ) -> int:
        if weighted_capacities is None:
            desired_capacity = current_capacity - len(instances)
        else:
            weighted_capacity = 0
            for instance in instances:
                weighted_capacity += weighted_capacities[instance.instance_type]
            desired_capacity = current_capacity - weighted_capacity
        return max(0, int(desired_capacity))

    @staticmethod
    def _get_present_capacity(
        weighted_capacities: Optional[Dict[str, int]], instances: List[EC2Instance]
    ) -> int:
        if weighted_capacities is None:
            present_capacity = len(instances)
        else:
            weighted_capacity = 0
            for instance in instances:
                weighted_capacity += weighted_capacities[instance.instance_type]
            present_capacity = weighted_capacity
        return present_capacity

    def _compute_spot_fleet_capacities(
        self, spot_fleet_request_id: str, instances: List[EC2Instance], desired=True
    ):
        result = self.aws_util.ec2_describe_spot_fleet_request(
            spot_fleet_request_id=spot_fleet_request_id
        )

        if result is None:
            return

        fulfilled_capacity = result.fulfilled_capacity
        target_capacity = result.target_capacity
        current_capacity = min(fulfilled_capacity, target_capacity)

        weighted_capacities = result.weighted_capacities

        if desired:
            desired_capacity = self._get_desired_capacity(
                current_capacity=current_capacity,
                weighted_capacities=weighted_capacities,
                instances=instances,
            )
            self.spot_fleet_desired_capacities[spot_fleet_request_id] = (
                current_capacity,
                desired_capacity,
            )
        else:
            present_capacity = self._get_present_capacity(
                weighted_capacities=weighted_capacities, instances=instances
            )
            self.spot_fleet_present_capacities[spot_fleet_request_id] = present_capacity

    def _compute_auto_scaling_group_capacities(
        self, auto_scaling_group_name: str, instances: List[EC2Instance], desired=True
    ):
        result = self.aws_util.autoscaling_describe_auto_scaling_group(
            auto_scaling_group_name=auto_scaling_group_name
        )

        if result is None:
            return

        current_capacity = result.desired_capacity
        weighted_capacities = result.weighted_capacities

        if desired:
            desired_capacity = self._get_desired_capacity(
                current_capacity=current_capacity,
                weighted_capacities=weighted_capacities,
                instances=instances,
            )
            self.auto_scaling_group_desired_capacities[auto_scaling_group_name] = (
                current_capacity,
                desired_capacity,
            )
        else:
            present_capacity = self._get_present_capacity(
                weighted_capacities=weighted_capacities, instances=instances
            )
            self.auto_scaling_group_present_capacities[auto_scaling_group_name] = (
                present_capacity
            )

    def _add_to_job_group(self, instance: EC2Instance):
        job_group = instance.soca_job_group
        if job_group in self.job_groups:
            instances = self.job_groups[instance.soca_job_group]
        else:
            instances = []
            self.job_groups[instance.soca_job_group] = instances
        instances.append(instance)

    def _can_terminate(self, instance: EC2Instance, node: SocaComputeNode) -> bool:
        """
        Checks if an ec2 instance is eligible for termination and compute node can be deleted.

        for scaling_mode = single jobs or ephemeral capacity:
             - job tracker is a good place to check if the single job is active or not.

        for scaling_mode = batch or non-ephemeral capacity:
            - job tracker cannot be used, even if we can check metrics for a job group to find if there are any
              active jobs for the group.
            - multiple jobs share the same compute stack and the tags assigned to compute nodes do not represent
              the job running on compute node.
            - terminate_when_idle is a mandatory parameter when scaling mode == multiple_jobs.
              this means, if multiple jobs are running on the compute stack, individual instances can be terminated
              independently.

        :param instance: ECInstance
        :param node: SocaComputeNode
        :return: True if instance can be terminated, False otherwise
        """

        if not instance.is_valid_idea_compute_node():
            return False

        if instance.soca_keep_forever and instance.soca_terminate_when_idle == 0:
            return False

        if node.has_state(*UNAVAILABLE_NODE_STATES):
            job = None
            if instance.is_soca_ephemeral_capacity:
                job = self._context.job_cache.get_job(job_id=instance.soca_job_id)
                if job is None and self._live_in_pbs(instance):
                    # a cache that missed a queue at start-up does not hold the job: a
                    # live or unreadable job waits out the time-out below (NM-14)
                    pass
                elif job is None or job.state not in ACTIVE_JOB_STATES:
                    # nothing is coming for this node: its job finished or was deleted.
                    # Waiting out the timeout only keeps the stack up under no job.
                    self._logger.info(
                        f'{self.log_tag(instance)} job {instance.soca_job_id} is '
                        f'{job.state if job is not None else "gone"} and its node is not '
                        f'available. adding as candidate for deletion.'
                    )
                    return True

            # a mom that never reached the server has no state change time: count from launch
            state_changed = node.last_state_changed_time or instance.launch_time
            if state_changed is None:
                return False

            unavailable_timeout_secs = self._context.config().get_int(
                'scheduler.job_provisioning.node_unavailable_timeout_seconds',
                default=1800,
            )
            unavailable_secs = int(
                (arrow.utcnow() - arrow.get(state_changed)).total_seconds()
            )
            if unavailable_secs < unavailable_timeout_secs:
                return False

            states = ','.join(sorted(state.value for state in node.states))
            if self._is_waiting_on_this_node(job=job, instance=instance):
                # deleting the stack here left the job queued on a stack that was gone:
                # it was reset and provisioned again with no hold and no count, for as
                # long as its nodes kept failing to join. The job's own sweep deletes it.
                self._logger.info(
                    f'{self.log_tag(instance)} scheduler reported node state {states} for '
                    f'{unavailable_secs} seconds and job {job.job_id} has not started. '
                    f'left to the stack timeout of the job.'
                )
                self.jobs_whose_nodes_never_joined[job.job_id] = (
                    unavailable_timeout_secs
                )
                return False
            self._logger.info(
                f'{self.log_tag(instance)} scheduler reported node state {states} for '
                f'{unavailable_secs} seconds. adding as candidate for deletion.'
            )
            return True

        if instance.is_soca_ephemeral_capacity:
            job = self._context.job_cache.get_job(job_id=instance.soca_job_id)
            # an array stays begun from its first subjob's start to its last one's end, and
            # its nodes sit idle in between: between subjobs, or while the rest wait
            if job is not None and job.state in ACTIVE_JOB_STATES:
                self._logger.debug(
                    f'{self.log_tag(instance)} cannot terminate - job {instance.soca_job_id} is {job.state}'
                )
                return False
            elif job is not None:
                self._logger.debug(
                    f'{self.log_tag(instance)} can terminate - job {instance.soca_job_id} is {job.state}'
                )
            else:
                # a cache that missed a queue at start-up does not hold the job: PBS is
                # asked before the node of a live job is reclaimed (NM-14)
                try:
                    live = self._context.scheduler.is_job_active(instance.soca_job_id)
                except Exception as e:
                    self._logger.warning(
                        f'{self.log_tag(instance)} cannot terminate - job '
                        f'{instance.soca_job_id} not in cache and PBS not read: {e}'
                    )
                    return False
                if live:
                    self._logger.info(
                        f'{self.log_tag(instance)} cannot terminate - job '
                        f'{instance.soca_job_id} not in cache but live in PBS'
                    )
                    return False
                self._logger.debug(
                    f'{self.log_tag(instance)} can terminate - job {instance.soca_job_id} not in cache'
                )

        terminate_when_idle = instance.soca_terminate_when_idle
        if terminate_when_idle > 0:
            last_used = node.last_used_time

            if last_used is None and node.has_state(SocaComputeNodeState.FREE):
                last_used = node.last_state_changed_time

            if last_used is None:
                # node is still being provisioned
                return False

            last_used = arrow.get(last_used)
            terminate_after = last_used.shift(minutes=terminate_when_idle)
            terminate_after_delta_secs = int(
                (arrow.utcnow() - terminate_after).total_seconds()
            )
            if terminate_after > arrow.utcnow():
                # log example:
                # (JobId: 1034, Host: ip-10-0-79-226) node was last used 5 seconds ago. terminate when idle: 3 minutes.
                if minutes(seconds=terminate_after_delta_secs) % 5 == 0:
                    terminate = arrow.utcnow().shift(minutes=terminate_when_idle)
                    self._logger.info(
                        f'{self.log_tag(instance)} node was last used {last_used.humanize()}. '
                        f'terminate when idle: {terminate.humanize(only_distance=True)}.'
                    )
                return False

            try:
                pending_jobs = self._pending_job_ids(node)
            except Exception as e:
                # a failed qselect is not "no jobs waiting": the node is kept (NM-16)
                self._logger.warning(
                    f'{self.log_tag(instance)} waiting jobs not read, node kept: {e}'
                )
                return False
            pending_jobs = len(pending_jobs)
            if pending_jobs > 0:
                self._logger.info(
                    f'{self.log_tag(instance)} {pending_jobs} jobs waiting to be executed. skip termination.'
                )
                return False
            if minutes(seconds=terminate_after_delta_secs) > 5:
                if minutes(seconds=terminate_after_delta_secs) % 5 == 0:
                    terminate = arrow.utcnow().shift(minutes=terminate_when_idle)
                    self._logger.info(
                        f'{self.log_tag(instance)} node was last used {last_used.humanize()}, '
                        f'but is not deleted yet.'
                        f'terminate when idle: {terminate.humanize(only_distance=True)}.'
                    )

        return True

    @staticmethod
    def _is_waiting_on_this_node(job: Optional[SocaJob], instance: EC2Instance) -> bool:
        """
        whether the job is queued on the stack this node belongs to. A job that is held, or
        that was already taken off this stack, is not waiting on the node: it is reclaimed.
        """
        if job is None or job.state != SocaJobState.QUEUED or not job.is_provisioned():
            return False
        stack_id = job.params.stack_id if job.params is not None else None
        instance_stack_id = instance.aws_cloudformation_stack_id
        return not (stack_id and instance_stack_id and stack_id != instance_stack_id)

    def _add_candidate_for_deletion(self, instance: EC2Instance):
        if instance.soca_capacity_type == SocaCapacityType.SPOT:
            spot_fleet_request_id = instance.aws_ec2spot_fleet_request_id
            if Utils.is_empty(spot_fleet_request_id):
                return
            if spot_fleet_request_id in self.spot_fleet_instances:
                spot_fleet = self.spot_fleet_instances[spot_fleet_request_id]
            else:
                spot_fleet = []
                self.spot_fleet_instances[spot_fleet_request_id] = spot_fleet
            spot_fleet.append(instance)
        else:
            auto_scale_group_name = instance.aws_autoscaling_group_name
            if Utils.is_empty(auto_scale_group_name):
                return
            if auto_scale_group_name in self.auto_scaling_group_instances:
                asg = self.auto_scaling_group_instances[auto_scale_group_name]
            else:
                asg = []
                self.auto_scaling_group_instances[auto_scale_group_name] = asg
            asg.append(instance)

    def _publish_node_metrics(self, node: SocaComputeNode):
        if node.has_state(SocaComputeNodeState.BUSY, SocaComputeNodeState.JOB_BUSY):
            self._context.metrics.nodes_busy(queue_type=node.queue_type)
        elif node.has_state(SocaComputeNodeState.FREE):
            self._context.metrics.nodes_idle(queue_type=node.queue_type)
        elif node.has_state(SocaComputeNodeState.OFFLINE):
            self._context.metrics.nodes_offline(queue_type=node.queue_type)
        else:
            self._context.metrics.nodes_down(queue_type=node.queue_type)

    def _publish_instance_metrics(self, instance: EC2Instance):
        if instance.state in ('running', 'pending'):
            self._context.metrics.instances_running(queue_type=instance.soca_queue_type)

    def pass1_identify_potential_candidates_for_deletion(self):
        """
        identify potential candidates for deletion

        it's important that no I/O calls should be implemented after fetching the node list from the scheduler, and
        while iterating through the loop. this is because, the SocaComputeNode.last_used_time is time sensitive and
        we want to get through this pass as soon as possible to identify the candidates for deletion.

        candidates identified for deletion are grouped as per their auto scaling group or spot fleet request.
        """

        cluster_name = self._context.cluster_name()

        nodes = self._context.scheduler.list_nodes()

        for node in nodes:
            if not node.is_provisioned():
                continue

            if not node.is_valid_idea_compute_node():
                continue

            if not node.is_current_cluster(cluster_name):
                continue

            self._publish_node_metrics(node=node)

            unavailable = node.has_state(*UNAVAILABLE_NODE_STATES)

            if not unavailable and node.has_state(
                SocaComputeNodeState.BUSY, SocaComputeNodeState.JOB_BUSY
            ):
                continue

            # scheduler returns the state as free, even if 1 of 8 is available.
            # and returns BUSY only when all cores are full
            # check if any jobs are running on the node and then mark for deletion.
            # a node the scheduler cannot reach keeps its jobs until they finish or
            # are requeued, so it is not reclaimed underneath them.
            if Utils.is_not_empty(node.jobs):
                continue

            instance = self._context.instance_cache.get_instance(
                instance_id=node.instance_id
            )

            if instance is None:
                self.nodes_to_delete.add(node)
                continue

            # manually deleted CloudFormation Stacks
            # manually stopped or terminated from EC2 Console
            if instance.state in ('stopping', 'stopped', 'shutting-down', 'terminated'):
                self.nodes_to_delete.add(node)
                continue

            self._publish_instance_metrics(instance=instance)

            self._add_to_job_group(instance=instance)

            if not self._can_terminate(instance=instance, node=node):
                continue

            self._logger.debug(
                f'{self.log_tag(instance)} adding as candidate for deletion'
            )
            self._add_candidate_for_deletion(instance=instance)

    def pass2_compute_present_capacities(self):
        """
        compute present capacities

        for each auto scaling group or spot fleet request, compute the desired capacity. if instance weighting is used,
        the capacity of the instance it's weight is identified, and present capacity is computed.
        """
        for spot_fleet_request_id, instances in self.spot_fleet_instances.items():
            self._compute_spot_fleet_capacities(
                spot_fleet_request_id=spot_fleet_request_id,
                instances=instances,
                desired=False,
            )

        for (
            auto_scaling_group_name,
            instances,
        ) in self.auto_scaling_group_instances.items():
            self._compute_auto_scaling_group_capacities(
                auto_scaling_group_name=auto_scaling_group_name,
                instances=instances,
                desired=False,
            )

    @staticmethod
    def _registered_host(node: Optional[SocaComputeNode], fallback: str) -> str:
        """
        the name the scheduler knows the node by, which is what state changes must target.
        """
        if node is not None and Utils.is_not_empty(node.host):
            return node.host
        return fallback

    def _delete_node_by_any_name(self, hosts: List[str]):
        """
        delete the node under the first name that works, raising the last error if none do.
        """
        if Utils.is_empty(hosts):
            raise exceptions.SocaException(
                error_code=errorcodes.SCHEDULER_ERROR,
                message='no registered node name to delete',
            )
        last_error = None
        for host in hosts:
            try:
                self._context.scheduler.delete_node(host=host)
                return
            except exceptions.SocaException as e:
                # a busy node is a definitive answer about a name that exists
                if e.error_code == errorcodes.SCHEDULER_NODE_BUSY:
                    raise
                last_error = e
        raise last_error

    def pass4_set_offline(self):
        """
        set offline

        after the candidates are identified in ``pass1``, we set these candidates as ``OFFLINE``, so that no jobs
        can be scheduled on these nodes, while we proceed further with housekeeping.
        """

        # if between pass1 and pass4, if there were any jobs that were provisioned on this node,
        # the node could become busy again.

        # fetch node from scheduler and filter again

        nodes_to_set_offline = set()
        # offline by the name the scheduler answered with. a node registered before the
        # switch to private ipv4 still answers to its private dns name.
        offline_hosts: Dict[str, str] = {}
        for instances in self.spot_fleet_instances.values():
            for instance in instances:
                node = self._context.scheduler.find_node(
                    hosts=instance.node_host_candidates
                )
                if node is None:
                    continue
                # PBS reports a partly used node as free: a job dispatched since the
                # first pass keeps the node (NM-04)
                if (
                    node.has_state(
                        SocaComputeNodeState.BUSY, SocaComputeNodeState.JOB_BUSY
                    )
                    or Utils.is_not_empty(node.jobs)
                ) and not node.has_state(*UNAVAILABLE_NODE_STATES):
                    continue
                offline_hosts[instance.instance_id] = self._registered_host(
                    node=node, fallback=instance.node_host
                )
                nodes_to_set_offline.add(instance)

        for instances in self.auto_scaling_group_instances.values():
            for instance in instances:
                node = self._context.scheduler.find_node(
                    hosts=instance.node_host_candidates
                )
                if node is None:
                    continue
                # PBS reports a partly used node as free: a job dispatched since the
                # first pass keeps the node (NM-04)
                if (
                    node.has_state(
                        SocaComputeNodeState.BUSY, SocaComputeNodeState.JOB_BUSY
                    )
                    or Utils.is_not_empty(node.jobs)
                ) and not node.has_state(*UNAVAILABLE_NODE_STATES):
                    continue
                offline_hosts[instance.instance_id] = self._registered_host(
                    node=node, fallback=instance.node_host
                )
                nodes_to_set_offline.add(instance)

        self.offline_hosts.update(offline_hosts)
        for instance in nodes_to_set_offline:
            self._logger.info(f'{self.log_tag(instance)} set offline')
            self._context.scheduler.set_node_state(
                host=offline_hosts[instance.instance_id],
                state=SocaComputeNodeState.OFFLINE,
            )

        # filter the updated instances from ASG and SpotFleet
        skip_spot_fleets = set()
        skip_asgs = set()

        for spot_fleet in self.spot_fleet_instances:
            instances = (
                set(self.spot_fleet_instances[spot_fleet]) & nodes_to_set_offline
            )
            if len(instances) == 0:
                skip_spot_fleets.add(spot_fleet)
            else:
                self.spot_fleet_instances[spot_fleet] = list(instances)

        for auto_scale_group_name in self.auto_scaling_group_instances:
            instances = (
                set(self.auto_scaling_group_instances[auto_scale_group_name])
                & nodes_to_set_offline
            )
            if len(instances) == 0:
                skip_asgs.add(auto_scale_group_name)
            else:
                self.auto_scaling_group_instances[auto_scale_group_name] = list(
                    instances
                )

        for spot_fleet in skip_spot_fleets:
            del self.spot_fleet_instances[spot_fleet]
        for auto_scale_group_name in skip_asgs:
            del self.auto_scaling_group_instances[auto_scale_group_name]

    def pass5_compute_desired_capacities(self):
        """
        compute desired capacities

        for each auto scaling group or spot fleet request, compute the desired capacity. if instance weighting is used,
        the capacity of the instance it's weight is identified, and desired capacity is computed.
        """
        for spot_fleet_request_id, instances in self.spot_fleet_instances.items():
            self._compute_spot_fleet_capacities(
                spot_fleet_request_id=spot_fleet_request_id,
                instances=instances,
                desired=True,
            )

        for (
            auto_scaling_group_name,
            instances,
        ) in self.auto_scaling_group_instances.items():
            self._compute_auto_scaling_group_capacities(
                auto_scaling_group_name=auto_scaling_group_name,
                instances=instances,
                desired=True,
            )

    def _live_in_pbs(self, instance) -> bool:
        """the node's job is live in PBS, or PBS cannot say"""
        try:
            return bool(self._context.scheduler.is_job_active(instance.soca_job_id))
        except Exception as e:
            self._logger.warning(
                f'{self.log_tag(instance)} job {instance.soca_job_id} not in cache and '
                f'PBS not read: {e}'
            )
            return True

    @staticmethod
    def _stack_is_shared(provisioning_util) -> bool:
        try:
            stack = provisioning_util.stack
        except Exception:
            return False
        keep_forever = getattr(stack, 'soca_keep_forever', False)
        idle = getattr(stack, 'soca_terminate_when_idle', 0)
        return keep_forever is True or (isinstance(idle, int) and idle > 0)

    def _pending_job_ids(self, node) -> List[str]:
        """the group's jobs still waiting to run; a failed qselect raises"""
        return OpenPBSQSelect(
            context=self._context,
            logger=self._logger,
            job_group=node.job_group,
            # a begun array still has subjobs to run, and PBS lists it as neither
            # queued nor held
            job_state=[
                SocaJobState.QUEUED,
                SocaJobState.HELD,
                SocaJobState.SUBJOB_BEGUN,
            ],
        ).list_jobs_ids(raise_on_error=True)

    def _set_back_online(self, instance: EC2Instance):
        """pass 4 set this kept candidate offline; it is put back to free"""
        try:
            # a node registered before the switch to private ipv4 answers to its private
            # dns name; pass 4 used the registered one
            self._context.scheduler.set_node_state(
                host=self.offline_hosts.get(instance.instance_id, instance.node_host),
                state=SocaComputeNodeState.FREE,
            )
        except Exception as e:
            self._logger.warning(f'{self.log_tag(instance)} not set back online: {e}')

    def _are_all_live_members(self, candidates: List[EC2Instance]) -> bool:
        """whether the candidates are every pending or running instance of their stack"""
        stack = candidates[0].soca_compute_stack
        live = {
            instance.instance_id
            for instance in self._context.instance_cache.list_compute_instances(
                states=['pending', 'running']
            )
            if instance.soca_compute_stack == stack
        }
        return live <= {instance.instance_id for instance in candidates}

    def pass6_finalize_resources_to_delete(self):
        """
        finalize resources to delete

        based on desired capacities computed in pass3, identify if the cloud formation stack can be deleted, or
        capacity needs to be updated.
        """

        for (
            spot_fleet_request_id,
            capacity,
        ) in self.spot_fleet_desired_capacities.items():
            instances = self.spot_fleet_instances[spot_fleet_request_id]

            for instance in instances:
                self.instances_to_terminate.add(instance)

            ref = instances[0]

            current_capacity, desired_capacity = capacity

            if desired_capacity == 0 and not self._are_all_live_members(instances):
                # weighted members can bring the target to 0 while a busy member is
                # left; deleting the stack would end its job (NM-06). nothing is scaled
                # in this pass; the group is looked at again on the next.
                self._logger.info(
                    f'{self.log_tag(ref)} target reaches 0 with other members live; '
                    f'stack {ref.soca_compute_stack} kept'
                )
                for instance in instances:
                    self.instances_to_terminate.discard(instance)
                    self._set_back_online(instance)
                continue

            if desired_capacity == 0:
                self.stack_info[ref.soca_compute_stack] = (
                    ref.soca_queue_type,
                    self.log_info(ref, 'Stack', ref.soca_compute_stack),
                )
                self._logger.debug(
                    f'{self.log_tag(ref)} marking stack for deletion: {ref.soca_compute_stack}'
                )
                self.stacks_to_delete.add(ref.soca_compute_stack)
            else:
                self.spot_fleet_info[spot_fleet_request_id] = (
                    ref.soca_queue_type,
                    self.log_info(ref, 'SpotFleet', spot_fleet_request_id),
                )
                self.spot_fleet_update_capacities[spot_fleet_request_id] = capacity

        for (
            auto_scaling_group_name,
            capacity,
        ) in self.auto_scaling_group_desired_capacities.items():
            instances = self.auto_scaling_group_instances[auto_scaling_group_name]

            instance_ids = []
            for instance in instances:
                self.instances_to_terminate.add(instance)
                instance_ids.append(instance.instance_id)

            ref = instances[0]

            current_capacity, desired_capacity = capacity

            if desired_capacity == 0 and not self._are_all_live_members(instances):
                # weighted members can bring the target to 0 while a busy member is
                # left; deleting the stack would end its job (NM-06). nothing is scaled
                # in this pass; the group is looked at again on the next.
                self._logger.info(
                    f'{self.log_tag(ref)} target reaches 0 with other members live; '
                    f'stack {ref.soca_compute_stack} kept'
                )
                for instance in instances:
                    self.instances_to_terminate.discard(instance)
                    self._set_back_online(instance)
                continue

            if desired_capacity == 0:
                self.stack_info[ref.soca_compute_stack] = (
                    ref.soca_queue_type,
                    self.log_info(ref, 'Stack', ref.soca_compute_stack),
                )
                self._logger.debug(
                    f'{self.log_tag(ref)} marking stack for deletion: {ref.soca_compute_stack}'
                )
                self.stacks_to_delete.add(ref.soca_compute_stack)
            else:
                self.auto_scaling_group_info[auto_scaling_group_name] = (
                    ref.soca_queue_type,
                    self.log_info(ref, 'ASG', auto_scaling_group_name),
                )
                self.auto_scaling_group_update_capacities[auto_scaling_group_name] = (
                    capacity
                )
                self.auto_scaling_group_detach_instances[auto_scaling_group_name] = (
                    instance_ids
                )

    def cleanup(self):
        """
        perform cleanup
            - scheduler nodes
            - terminates ec2 instances
            - deletes cloudformation stacks
            - deletes AD computer objects
            - detach applicable instances and update auto scaling group capacities
            - updates spot fleet capacities
        """

        deletion_failed_instances = set()
        for node in self.nodes_to_delete:
            self._logger.info(f'{self.log_tag(node)} deleting node')

            if isinstance(node, SocaComputeNode):
                hosts = [node.host]
                queue_type = node.queue_type
            else:
                registered = self._context.scheduler.find_node(
                    hosts=node.node_host_candidates
                )
                # a lookup that answers nothing is not proof of the name: an upgraded
                # cluster still carries nodes registered under the legacy name.
                hosts = (
                    [registered.host]
                    if registered is not None and Utils.is_not_empty(registered.host)
                    else list(node.node_host_candidates)
                )
                queue_type = node.soca_queue_type
            try:
                self._delete_node_by_any_name(hosts=hosts)
                self._context.metrics.nodes_deleted(queue_type=queue_type)
            except exceptions.SocaException as e:
                self._logger.warning(f'{self.log_tag(node)} {e.message}')
                deletion_failed_instances.add(node.instance_id)

        for instance in self.instances_to_terminate:
            if instance.instance_id in deletion_failed_instances:
                self._logger.warning(
                    f'{self.log_tag(instance)} deletion failed. skip instance termination.'
                )
                continue

            self._logger.info(f'{self.log_tag(instance)} terminating ec2 instance')

            # Use force termination for instances that are stuck or unresponsive
            # Force termination is used when instances are in shutting-down state for too long
            # or when they are unresponsive to regular termination attempts
            force_terminate = (
                instance.state in ['shutting-down', 'stopping']
                and instance.launch_time is not None
                and (arrow.utcnow() - instance.launch_time).total_seconds()
                > 300  # 5 minutes
            )

            if force_terminate:
                self._logger.warning(
                    f'{self.log_tag(instance)} using force termination with skip OS shutdown for stuck instance'
                )
                self.aws_util.ec2_terminate_instances(
                    instance_ids=[instance.instance_id],
                    force=True,
                    skip_os_shutdown=True,
                )
            else:
                self.aws_util.ec2_terminate_instances(
                    instance_ids=[instance.instance_id]
                )

            self._context.metrics.instances_terminated(
                queue_type=instance.soca_queue_type
            )

            duration = arrow.utcnow() - instance.launch_time
            self._context.metrics.instances_running_duration(
                queue_type=instance.soca_queue_type,
                duration_secs=int(duration.total_seconds()),
            )

            # Send AD automation event to delete the computer object
            try:
                # First check if directory service is properly configured
                provider = self._context.config().get_string(
                    'directoryservice.provider', default=None
                )
                if not provider or provider not in [
                    'aws_managed_activedirectory',
                    'activedirectory',
                ]:
                    self._logger.debug(
                        f'Skipping AD computer deletion for {instance.instance_id}, directory service provider is {provider}'
                    )
                    continue

                # Get AD automation queue URL from config - fail early if not configured
                ad_automation_queue_url = self._context.config().get_string(
                    'directoryservice.ad_automation.sqs_queue_url', default=None
                )
                if not ad_automation_queue_url:
                    self._logger.warning(
                        'AD automation queue URL not configured. Skipping AD computer deletion.'
                    )
                    continue

                # Try to determine the computer name for this instance
                computer_name = None

                # First try standard methods to get hostname
                if hasattr(instance, 'private_dns_name') and instance.private_dns_name:
                    # Extract hostname from private DNS name (e.g., ip-10-0-0-1.ec2.internal -> ip-10-0-0-1)
                    computer_name = instance.private_dns_name.split('.')[0]
                    self._logger.debug(
                        f'Using private_dns_name derived hostname: {computer_name}'
                    )
                elif hasattr(instance, 'host') and instance.host:
                    computer_name = instance.host
                    self._logger.debug(f'Using host as hostname: {computer_name}')

                # For Windows instances or when hostname couldn't be determined, generate using standard algorithm
                if not computer_name:
                    try:
                        # Get cluster config values for hostname generation
                        aws_region = self._context.config().get_string(
                            'cluster.aws.region', required=True
                        )
                        aws_account = self._context.config().get_string(
                            'cluster.aws.account_id', required=True
                        )
                        cluster_name = self._context.config().get_string(
                            'cluster.cluster_name', required=True
                        )

                        hostname_data = f'{aws_region}|{aws_account}|{cluster_name}|{instance.instance_id}'
                        hostname_prefix = self._context.config().get_string(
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
                            f'Generated hostname for instance {instance.instance_id}: {computer_name}'
                        )
                    except Exception as e:
                        self._logger.error(
                            f'Failed to generate hostname for instance: {str(e)}'
                        )

                if not computer_name:
                    self._logger.warning(
                        f'Unable to determine computer name for instance {instance.instance_id}. Skipping AD computer deletion.'
                    )
                    continue

                self._logger.info(
                    f'Sending AD automation delete event for computer: {computer_name}, instance: {instance.instance_id}'
                )

                # Create the AD automation request
                request = {
                    'header': {'namespace': 'ADAutomation.DeleteComputer'},
                    'payload': {
                        'computer_name': computer_name,
                        'instance_id': instance.instance_id,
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
                    f'{instance.instance_id}-{Utils.current_time_ms()}'
                )
                self._logger.debug(
                    f'Using message deduplication ID: {message_deduplication_id}'
                )

                sqs_response = (
                    self._context.aws()
                    .sqs()
                    .send_message(
                        QueueUrl=ad_automation_queue_url,
                        MessageBody=Utils.to_json(request),
                        MessageGroupId='ADAutomation.DeleteComputer',
                        MessageDeduplicationId=message_deduplication_id,
                    )
                )

                self._logger.info(
                    f'Successfully sent AD delete request for {computer_name}, SQS MessageId: {sqs_response.get("MessageId", "unknown")}'
                )
            except Exception as e:
                self._logger.warning(
                    f'Failed to send AD automation delete event: {str(e)}',
                    exc_info=True,
                )

        # todo - refactor this implementation to create a NodeHouseKeeperContext:
        #  - get rid of all the tuple returns and simplify the code.
        #  - if node deletion failed, find all the ASGs or SpotFleets which need not be updated.
        #  - find all the stacks that cannot be deleted.

        for (
            spot_fleet_request_id,
            capacity,
        ) in self.spot_fleet_update_capacities.items():
            current_capacity, target_capacity = capacity
            queue_type, info = self.spot_fleet_info[spot_fleet_request_id]
            # the provisioner may have raised the target since it was read: remove only
            # the weight terminated here from the target as it is now (NM-08)
            fresh = self.aws_util.ec2_describe_spot_fleet_request(
                spot_fleet_request_id=spot_fleet_request_id
            )
            if fresh is not None:
                target_capacity = max(
                    0, fresh.target_capacity - (current_capacity - target_capacity)
                )
                current_capacity = fresh.target_capacity
            self._logger.info(
                f'{info} updating capacity: {current_capacity} -> {target_capacity}'
            )
            self.aws_util.ec2_modify_spot_fleet_request(
                spot_fleet_request_id=spot_fleet_request_id,
                target_capacity=target_capacity,
            )
            self._context.metrics.spotfleet_capacity_decreased(
                queue_type, current_capacity - target_capacity
            )

        for (
            auto_scaling_group_name,
            instance_ids,
        ) in self.auto_scaling_group_detach_instances.items():
            queue_type, info = self.auto_scaling_group_info[auto_scaling_group_name]
            self._logger.info(f'{info} detaching {len(instance_ids)} instance(s)')
            self.aws_util.autoscaling_detach_instances(
                auto_scaling_group_name=auto_scaling_group_name,
                instance_ids=instance_ids,
            )

        for (
            auto_scaling_group_name,
            capacity,
        ) in self.auto_scaling_group_update_capacities.items():
            current_capacity, desired_capacity = capacity
            queue_type, info = self.auto_scaling_group_info[auto_scaling_group_name]
            fresh = self.aws_util.autoscaling_describe_auto_scaling_group(
                auto_scaling_group_name=auto_scaling_group_name
            )
            if fresh is not None:
                desired_capacity = max(
                    0, fresh.desired_capacity - (current_capacity - desired_capacity)
                )
                current_capacity = fresh.desired_capacity
            self._logger.info(
                f'{info} updating capacity: {current_capacity} -> {desired_capacity}'
            )
            self.aws_util.autoscaling_update_auto_scaling_group(
                auto_scaling_group_name=auto_scaling_group_name,
                desired_capacity=desired_capacity,
            )
            self._context.metrics.asg_capacity_decreased(
                queue_type, current_capacity - desired_capacity
            )

        for stack_name in self.stacks_to_delete:
            queue_type, info = self.stack_info[stack_name]
            self._logger.info(f'{info} deleting stack')
            self._logger.debug(
                f'initiating CloudFormation stack deletion: {stack_name}'
            )
            self.aws_util.cloudformation_delete_stack(stack_name=stack_name)
            time.sleep(0.3)
            self._context.metrics.stacks_deleted(queue_type)

    def _read_capacity_failure_reason(
        self, provisioning_util: JobProvisioningUtil
    ) -> Optional[str]:
        """
        read why a still-creating stack has no node yet, once the stack is old enough to
        be worth asking about and every 5 minutes after that. a stack that comes up at
        the usual pace never reaches the gate, so it costs no extra api calls.
        """
        creation_time = provisioning_util.stack.creation_time
        if creation_time is None:
            return None
        delta_secs = int((arrow.utcnow() - creation_time).total_seconds())
        if delta_secs < CAPACITY_FAILURE_REASON_MIN_STACK_AGE_SECS:
            return None
        if minutes(seconds=delta_secs) % 5 != 0:
            return None
        return provisioning_util.get_capacity_failure_reason()

    def publish_capacity_failure_reason(
        self,
        job: SocaJob,
        provisioning_util: JobProvisioningUtil,
        reasons: Dict[str, Optional[str]],
    ):
        """
        record why a job whose stack is still creating has no node yet, so the job owner
        is not left guessing while cloudformation waits out its stabilization window.

        the reason is read once per compute stack per housekeeping cycle: a batch job
        group shares one stack, and one describe per job would flood the api.
        """
        compute_stack = job.get_compute_stack()
        if compute_stack in reasons:
            reason = reasons[compute_stack]
        else:
            reason = self._read_capacity_failure_reason(
                provisioning_util=provisioning_util
            )
            reasons[compute_stack] = reason

        if Utils.is_empty(reason):
            return

        self._logger.warning(
            f'{job.log_tag} ComputeStack: {compute_stack} has not launched a node: {reason}'
        )
        self._context.job_cache.set_job_provisioning_error(
            job_id=job.job_id,
            error_code=errorcodes.CAPACITY_UNAVAILABLE,
            message=reason,
        )
        lifecycle_events = self._context.lifecycle_events
        if lifecycle_events is not None:
            lifecycle_events.capacity_wait(
                job=job,
                error_code=errorcodes.CAPACITY_UNAVAILABLE,
                message=reason,
                attempt_number=lifecycle_events.attempts_consumed(job=job),
            )

    def _instance_type_too_small(self, job: SocaJob) -> Optional[str]:
        """
        the instance type of a node of this job that stopped its own bootstrap for lack of
        memory, or None. The node says so in a tag, and it will never join the scheduler.
        Read from the instance cache, which already describes every instance; a node of an
        earlier stack of the same job is not this attempt's.
        """
        return self._node_that_stopped_bootstrap(job, BOOTSTRAP_INSUFFICIENT_MEMORY)

    def _node_that_stopped_bootstrap(self, job: SocaJob, status: str) -> Optional[str]:
        """the instance type of a node of this attempt that stopped with status, or None"""
        try:
            stack_id = job.params.stack_id if job.params is not None else None
            for instance in self._context.instance_cache.list_compute_instances(
                job_id=job.job_id, states=['pending', 'running']
            ):
                if instance.get_tag(BOOTSTRAP_STATUS_TAG) != status:
                    continue
                instance_stack_id = instance.aws_cloudformation_stack_id
                if instance_stack_id and stack_id and instance_stack_id != stack_id:
                    continue
                return instance.instance_type or 'unknown'
        except Exception as e:
            # the timeout still catches the job; only the earlier and plainer hold is lost
            self._logger.warning(
                f'{job.log_tag} bootstrap status of its nodes could not be read: {e}'
            )
        return None

    def _timed_out_stack_reason(
        self, job: SocaJob, timeout_secs: int, provisioning_util: JobProvisioningUtil
    ) -> Tuple[Optional[str], str, int]:
        """
        why a stack past the timeout has not started its job, and how many of its instances
        are up. The hold is for a node that launched and never joined the scheduler (a bad
        instance_ami or bootstrap), which a retry repeats. A spot fleet is CREATE_COMPLETE
        once its request is active, with fewer instances than it asked for while spot
        capacity is short, or none, and the ones it got join and sit free: a capacity wait,
        retried and counted.

        An instance younger than node_unavailable_timeout_seconds has not yet had the time
        any node gets to join, so it is no evidence: late spot capacity is one. While the
        stack is less than that past its own timeout, the reason class is None and the
        stack is left for a later sweep, by when the instance has joined or is old enough
        to hold for. After that any instance that has not joined holds the job, whatever its
        age: a group that keeps replacing an instance that fails its status checks always
        has a young one, and must not keep its stack waiting or be retried as capacity.
        """
        launched = 0
        try:
            node_timeout_secs = self.config.get_int(
                'scheduler.job_provisioning.node_unavailable_timeout_seconds',
                default=1800,
            )
            now = arrow.utcnow()
            stack_id = job.params.stack_id if job.params is not None else None
            instances = [
                instance
                for instance in self._context.instance_cache.list_compute_instances(
                    job_id=job.job_id, states=['pending', 'running']
                )
                if not (
                    instance.aws_cloudformation_stack_id
                    and stack_id
                    and instance.aws_cloudformation_stack_id != stack_id
                )
            ]
            launched = len(instances)
            if launched > 0:
                nodes = {
                    node.instance_id: node
                    for node in self._context.scheduler.list_nodes()
                    if node.instance_id
                }
                young = False
                hold = (
                    REASON_CLASS_STACK_TIMEOUT,
                    f'stack created but job did not start within {timeout_secs}s',
                    launched,
                )
                for instance in instances:
                    node = nodes.get(instance.instance_id)
                    if node is not None and not node.has_state(
                        *UNAVAILABLE_NODE_STATES
                    ):
                        continue
                    if (
                        instance.launch_time is not None
                        and (now - instance.launch_time).total_seconds()
                        < node_timeout_secs
                    ):
                        young = True
                        continue
                    return hold
                if young:
                    stack_created = provisioning_util.stack.creation_time
                    if (
                        stack_created is not None
                        and (now - stack_created).total_seconds()
                        < timeout_secs + node_timeout_secs
                    ):
                        return (
                            None,
                            'an instance launched late is still joining',
                            launched,
                        )
                    return hold
        except Exception as e:
            # no evidence of a node that never joined: retried and counted, not held
            self._logger.warning(
                f'{job.log_tag} nodes of its stack could not be read: {e}'
            )
        return (
            REASON_CLASS_CAPACITY,
            f'only {launched} instances launched within {timeout_secs}s'
            if launched
            else f'no instance launched within {timeout_secs}s',
            launched,
        )

    def site_hook_setting(self) -> str:
        module_id = self._context.module_id() or constants.MODULE_SCHEDULER
        return f'{module_id}.{SITE_HOOK_SETTING_KEY}'

    def bootstrap_stop_reason(self, job: SocaJob, status: str) -> str:
        """the owner-readable reason a node of this job stopped its bootstrap, no commas"""
        if status == BOOTSTRAP_SITE_HOOK_MISMATCH:
            return (
                f'the compute node site hook does not match its checksum setting '
                f'{self.site_hook_setting()}. An administrator must update the setting or the '
                f'hook file'
            )
        if status == BOOTSTRAP_SHARED_STORAGE_UNAVAILABLE:
            return shared_storage_reason(self._stopped_node_detail(job, status))
        if status == BOOTSTRAP_SCRATCH_UNAVAILABLE:
            return (
                f'the new FSx for Lustre file system made for this job in stack '
                f'{job.get_compute_stack()} did not become available in time'
            )
        fsx = job.params.fsx_lustre.existing_fsx if job.params.fsx_lustre else None
        return (
            f'a node could not mount the FSx for Lustre file system '
            f'{fsx or "the job names"} after 6 attempts. Check that it exists and that '
            f'the cluster subnets reach it'
        )

    def _waiting_reason(self, job: SocaJob) -> str:
        """': <reason>' when a shared stack's node stopped its bootstrap while the job
        waited: the stack is gone by the time the attempt is charged, and the hold text
        must still name the cause (S5)"""
        try:
            stored = self._context.job_cache.get_job(job.job_id)
        except Exception:
            return ''
        message = stored.error_message if stored else None
        if not message or not message.startswith(WAITING_PREFIX):
            return ''
        return ': ' + message[len(WAITING_PREFIX) :].rstrip('.')

    def _report_site_hook_mismatch(self, job: SocaJob):
        if _site_hook_mismatch_reported.is_set():
            return
        _site_hook_mismatch_reported.set()
        self._logger.error(
            f'compute nodes stop their bootstrap: the site hook does not match '
            f'{self.site_hook_setting()}. Every job is held until an administrator updates the '
            f'setting or the hook file (first seen on job {job.job_id}, stack '
            f'{job.get_compute_stack()}).'
        )

    def _report_cluster_stop(self, job: SocaJob, status: Optional[str]):
        """the operator log hears of a stop that is the cluster's, not the job's"""
        if status == BOOTSTRAP_SITE_HOOK_MISMATCH:
            self._report_site_hook_mismatch(job)
        elif status == BOOTSTRAP_SHARED_STORAGE_UNAVAILABLE:
            stack = job.get_compute_stack()
            if stack in _shared_storage_reported:
                return
            _shared_storage_reported.add(stack)
            directories = (
                self._stopped_node_detail(job, status) or 'not reported by the node'
            )
            self._logger.error(
                f'a compute node of stack {stack} stopped its bootstrap: a shared file '
                f'system configured for the cluster did not mount (mount directories: '
                f'{directories}). Jobs are held until an administrator restores that file '
                f'system or its network access (job {job.job_id}).'
            )

    def _stopped_node_detail(self, job: SocaJob, status: str) -> str:
        """the detail a node of this job or its stack tagged with status, commas dropped
        (qalter), or ''"""
        stack = job.get_compute_stack()
        try:
            for instance in self._context.instance_cache.list_compute_instances(
                states=['pending', 'running']
            ):
                if instance.get_tag(BOOTSTRAP_STATUS_TAG) != status:
                    continue
                if instance.soca_job_id != job.job_id and (
                    not stack or instance.soca_compute_stack != stack
                ):
                    continue
                detail = instance.get_tag(BOOTSTRAP_DETAIL_TAG) or ''
                return ' '.join(detail.replace(',', ' ').split())
        except Exception as e:
            self._logger.warning(f'{job.log_tag} bootstrap detail not read: {e}')
        return ''

    def _stack_bootstrap_status(self, job: SocaJob) -> Optional[str]:
        """a stop status a node of the job's stack reported, read by stack (shared nodes
        carry the id of the job they were made for)"""
        stack = job.get_compute_stack()
        try:
            for instance in self._context.instance_cache.list_compute_instances(
                states=['pending', 'running']
            ):
                if instance.soca_compute_stack != stack:
                    continue
                status = instance.get_tag(BOOTSTRAP_STATUS_TAG)
                if status in BOOTSTRAP_FSX_STATUSES:
                    return status
        except Exception as e:
            self._logger.warning(f'{job.log_tag} bootstrap status not read: {e}')
        return None

    def _hold_after_stack_timeout(
        self,
        job: SocaJob,
        timeout_secs: int,
        too_small: Optional[str] = None,
        fsx_unavailable: Optional[str] = None,
    ):
        scheduler = self._context.scheduler
        # no commas in either text: qalter splits a resource value on them
        if fsx_unavailable == BOOTSTRAP_SITE_HOOK_MISMATCH:
            message = (
                f'Job held: the compute node site hook does not match its checksum '
                f'setting {self.site_hook_setting()}. An administrator must update the setting '
                f'or the hook file. qrls {job.job_id} to retry after that.'
            )
            comment = (
                f'IDEA: held. The compute node site hook does not match its checksum '
                f'setting. qrls {job.job_id} to retry'
            )
        elif fsx_unavailable == BOOTSTRAP_SHARED_STORAGE_UNAVAILABLE:
            message = (
                f'Job held: {shared_storage_reason(self._stopped_node_detail(job, fsx_unavailable))}. '
                f'qrls {job.job_id} to retry after that.'
            )
            comment = (
                f'IDEA: held. Shared cluster storage did not mount on its node. '
                f'qrls {job.job_id} to retry'
            )
        elif fsx_unavailable == BOOTSTRAP_SCRATCH_UNAVAILABLE:
            message = (
                f'Job held: the new FSx for Lustre file system made for this job in '
                f'stack {job.get_compute_stack()} never became available. It is deleted '
                f'with the stack. qrls {job.job_id} to retry.'
            )
            comment = (
                f'IDEA: held. Its new FSx for Lustre never became available. '
                f'qrls {job.job_id} to retry'
            )
        elif fsx_unavailable:
            fsx = job.params.fsx_lustre.existing_fsx if job.params.fsx_lustre else None
            message = (
                f'Job held: a node could not mount the FSx for Lustre file system '
                f'{fsx or "the job names"} after 6 attempts. Check that it exists and '
                f'that the cluster subnets reach it. qrls {job.job_id} to retry.'
            )
            # the comment is short (PBS caps it): the file system id, not its DNS name
            comment = (
                f'IDEA: held. A node could not mount FSx for Lustre '
                f'{(fsx or "").split(".")[0]}. qrls {job.job_id} to retry'
            )
        elif too_small:
            message = (
                f'Job held: instance type {too_small} is too small to set up a compute '
                f'node on this image (it needs 2 GiB of memory). Use a larger instance '
                f'type or an image built for this release. qrls {job.job_id} to retry.'
            )
            comment = (
                f'IDEA: held. Instance type {too_small} is too small to set up a '
                f'compute node. qrls {job.job_id} to retry'
            )
        else:
            message = (
                f'Job held: nodes launched but the job did not start in '
                f'{max(1, timeout_secs // 60)} min. Check instance_ami. '
                f'qrls {job.job_id} to retry.'
            )
            comment = (
                f'IDEA: held. Nodes launched but the job did not start in '
                f'{max(1, timeout_secs // 60)} min (check instance_ami). '
                f'qrls {job.job_id} to retry'
            )
        try:
            scheduler.hold_job(job_id=job.job_id)
            # on record, so a later qdel reads as the platform's hold and not the owner's
            self._context.job_cache.set_job_provisioning_error(
                job_id=job.job_id,
                error_code=errorcodes.JOB_HELD_STACK_TIMEOUT,
                message=message,
            )
            scheduler.set_job_comment(job_id=job.job_id, comment=comment)
        except Exception as e:
            self._logger.warning(
                f'{job.log_tag} failed to hold after stack timeout: {e}'
            )

    def _not_started(self, job: SocaJob) -> bool:
        """
        whether PBS itself says the job has not started. The sweep below works from the job
        cache, and a row can read queued for a job that runs: its run event was lost, or the
        cache was restored from an older copy. A stack is only deleted under a job PBS has
        queued, held or waiting, and for an array only if every subjob reads the same; any
        other answer, or none, leaves the stack alone, and what PBS said is written to the
        cache so the next sweep reads it there.
        """
        try:
            live_job = self._context.scheduler.get_job(job_id=job.job_id)
        except Exception as e:
            self._logger.warning(
                f'{job.log_tag} job state could not be read; stack left in place: {e}'
            )
            return False
        if live_job is None:
            self._logger.info(f'{job.log_tag} job is gone; stack left in place')
            return False
        waiting = (SocaJobState.QUEUED, SocaJobState.HELD, SocaJobState.WAITING)
        if live_job.state not in waiting:
            self._logger.info(
                f'{job.log_tag} job is {live_job.state} in the scheduler; stack left in place'
            )
            self._context.job_cache.sync(jobs=[live_job])
            return False
        if not ModelUtils.is_array_job_id(job.job_id):
            return True

        # an array's own state is not proof that none of its subjobs runs: what PBS reports
        # for a begun array that is held and released has not been seen. Every index it was
        # submitted with has to read as not started, and anything short of that keeps the
        # stack. Not started is queued, held or waiting, or done with no start time: a
        # subjob deleted while queued never ran, and must not cost an array that never got
        # its nodes the retry. One that ran keeps its start time when it is done.
        try:
            submitted, subjobs = self._context.scheduler.get_array_subjobs(job.job_id)
        except Exception as e:
            self._logger.warning(
                f'{job.log_tag} subjobs could not be read; stack left in place: {e}'
            )
            return False
        done = (SocaJobState.FINISHED, SocaJobState.SUBJOB_EXPIRED)
        if any(
            subjob.state not in waiting
            and not (subjob.state in done and subjob.start_time is None)
            for subjob in subjobs
        ):
            self._logger.info(
                f'{job.log_tag} array is {live_job.state} in the scheduler with a subjob '
                f'begun; stack left in place'
            )
            self._context.job_cache.sync(
                jobs=[live_job.model_copy(update={'state': SocaJobState.SUBJOB_BEGUN})]
            )
            return False
        if submitted is None or len(subjobs) < submitted:
            self._logger.warning(
                f'{job.log_tag} {len(subjobs)} of {submitted} subjobs read; stack left in place'
            )
            return False
        return True

    def retry_provisioning_cleanup(self):
        """
        retry provisioning clean-up

        for all active jobs with ephemeral capacity, where job is queued but not started more than:
            {scheduler.job_provisioning.stack_provisioning_timeout_seconds}
            1. delete stacks for those jobs
            2. mark job as not provisioned.
        """

        jobs_table = self._context.job_cache.get_jobs_table()
        queued_jobs = jobs_table.find(state=(SocaJobState.QUEUED, SocaJobState.HELD))
        stack_provisioning_timeout_secs = self.config.get_int(
            'scheduler.job_provisioning.stack_provisioning_timeout_seconds'
        )

        self._logger.debug(
            'retry_provisioning_cleanup: Processing queued/held jobs from database'
        )
        self._logger.debug(
            f'retry_provisioning_cleanup: Stack provisioning timeout: {stack_provisioning_timeout_secs} seconds'
        )

        compute_stacks = {}
        capacity_failure_reasons: Dict[str, Optional[str]] = {}

        for entry in queued_jobs:
            job = None
            try:
                job = self._context.job_cache.convert_db_entry_to_job(entry)
                if job is None:
                    self._logger.debug(
                        'retry_provisioning_cleanup: Skipping entry - could not convert to job'
                    )
                    continue

                self._logger.debug(
                    f'{job.log_tag} Processing job in retry_provisioning_cleanup, state: {job.state}, provisioned: {job.provisioned}'
                )

                if job.state == SocaJobState.HELD:
                    # for jobs that were held previously, fetch the latest copy of the job from scheduler
                    self._logger.debug(
                        f'{job.log_tag} Job is HELD, fetching latest state from scheduler'
                    )
                    try:
                        live_job = self._context.scheduler.get_job(job_id=job.job_id)
                    except exceptions.SocaException as e:
                        if e.error_code != errorcodes.SCHEDULER_JOB_FINISHED:
                            raise
                        live_job = None
                    if live_job is None:
                        # deleted while held. its record is the finished job processor's
                        self._logger.debug(
                            f'{job.log_tag} held job is gone from the scheduler, skipping'
                        )
                        continue
                    job = live_job
                    if job.state == SocaJobState.HELD:
                        self._logger.debug(
                            f'{job.log_tag} Job still HELD after refresh, skipping'
                        )
                        continue
                    self._logger.info(
                        f'queue previously held job: {job.log_tag}, state: {job.state}'
                    )
                    # a released job gets a fresh provisioning retry budget, and the
                    # reason it was held is no longer its reason: left on the job, a later
                    # qdel by its owner is recorded as the platform's hold
                    self._context.job_cache.clear_job_provisioning_retries(
                        job_id=job.job_id
                    )
                    self._context.job_cache.clear_job_provisioning_error(
                        job_id=job.job_id
                    )
                    self._context.job_monitor.job_modified(job=job)
                    continue

                if not job.is_provisioned():
                    self._logger.debug(
                        f'{job.log_tag} Job not provisioned, re-queuing for provisioning'
                    )
                    provisioning_queue = (
                        self._context.queue_profiles.get_provisioning_queue(
                            queue_profile_name=job.queue_type
                        )
                    )
                    if provisioning_queue is None:
                        self._logger.warning(
                            f'{job.log_tag} No provisioning queue found for queue_type: {job.queue_type}'
                        )
                        continue
                    provisioning_queue.put(job=job)
                    self._logger.debug(f'{job.log_tag} Job re-queued for provisioning')
                    continue

                self._logger.debug(
                    f'{job.log_tag} Job is provisioned, checking stack status. Stack ID: {job.params.stack_id if job.params else "None"}'
                )

                provisioning_util = JobProvisioningUtil(
                    context=self._context, jobs=[job], logger=self._logger
                )

                # when batch jobs are being submitted and cloud formation stack is being provisioned, we need to ensure we don't create a flood of describe stack requests
                # as all batch jobs will point to same cloud formation stack.
                # implement a local cached copy of the status based on the name of the stack.
                compute_stack = job.get_compute_stack()
                self._logger.debug(f'{job.log_tag} Compute stack name: {compute_stack}')

                if compute_stack in compute_stacks:
                    provisioning_status = compute_stacks[compute_stack]
                    self._logger.debug(
                        f'{job.log_tag} Using cached provisioning status: {provisioning_status}'
                    )
                else:
                    self._logger.debug(
                        f'{job.log_tag} Checking stack status via AWS API'
                    )
                    provisioning_status = provisioning_util.check_status()
                    compute_stacks[compute_stack] = provisioning_status
                    self._logger.info(
                        f'{job.log_tag} Stack: {compute_stack}, ProvisioningStatus: {provisioning_status}'
                    )

                if provisioning_status is None:
                    # check_status returned an unmapped status; resetting the job here would
                    # detach it from a stack nothing then deletes, so it could never provision again.
                    self._logger.warning(
                        f'{job.log_tag} '
                        f'Stack: {compute_stack}, '
                        f'unmapped stack status - leaving job and stack untouched'
                    )
                    continue

                if provisioning_status in (
                    ProvisioningStatus.IN_PROGRESS,
                    ProvisioningStatus.DELETE_IN_PROGRESS,
                ):
                    self._logger.info(
                        f'{job.log_tag} '
                        f'Stack: {job.get_compute_stack()}, '
                        f'ProvisioningStatus: {provisioning_status} - Stack still in progress, skipping'
                    )
                    if provisioning_status == ProvisioningStatus.IN_PROGRESS:
                        self.publish_capacity_failure_reason(
                            job=job,
                            provisioning_util=provisioning_util,
                            reasons=capacity_failure_reasons,
                        )
                    continue

                # the job is rebuilt from the queue's current settings; a queue changed
                # from shared to single-job still has jobs on its shared stack, which the
                # stack's own tags say (NM-02)
                if (
                    job.is_shared_capacity() or self._stack_is_shared(provisioning_util)
                ) and provisioning_status == ProvisioningStatus.COMPLETED:
                    # the stack is shared and left alone, but a node of it that stopped its
                    # bootstrap says why: the owner and the operator log hear it (B-S4).
                    # the node is retired by the node-down rule and the attempt counted
                    status = self._stack_bootstrap_status(job)
                    if status is not None:
                        self._report_cluster_stop(job, status)
                        self._context.job_cache.set_job_provisioning_error(
                            job_id=job.job_id,
                            error_code=errorcodes.GENERAL_ERROR,
                            message=f'{WAITING_PREFIX}{self.bootstrap_stop_reason(job, status)}.',
                        )
                    self._logger.debug(
                        f'{job.log_tag} Shared capacity job with completed stack, skipping cleanup'
                    )
                    continue

                delete_stack = False
                stack_failure_reason_class = None
                too_small = None
                fsx_unavailable = None
                retry_scratch = False
                hold_timeout_secs = stack_provisioning_timeout_secs
                launched = 0
                self._logger.debug(
                    f'{job.log_tag} Evaluating cleanup actions for provisioning status: {provisioning_status}'
                )

                if provisioning_status in (
                    ProvisioningStatus.COMPLETED,
                    ProvisioningStatus.TIMEOUT,
                ):
                    too_small = self._instance_type_too_small(job)
                    fsx_unavailable = next(
                        (
                            status
                            for status in BOOTSTRAP_FSX_STATUSES
                            if self._node_that_stopped_bootstrap(job, status)
                            is not None
                        ),
                        None,
                    )

                self._report_cluster_stop(job, fsx_unavailable)

                if fsx_unavailable:
                    # the node will not run the job: hold at once with the reason rather
                    # than wait out the time-out and retry
                    self._logger.info(
                        f'{job.log_tag} a node of ComputeStack: {job.get_compute_stack()} '
                        f'reported {fsx_unavailable}, marking for deletion'
                    )
                    delete_stack = True
                    stack_failure_message = f'a node stopped: {fsx_unavailable}'
                    # a new file system can be slow to create; holding at once made a slow
                    # create a hold on every qrls (B-S5): that one is retried, but within
                    # its own bound whatever max_provisioning_retries says, 0 included;
                    # each attempt builds a file system and a fleet (S3)
                    retry_scratch = (
                        fsx_unavailable == BOOTSTRAP_SCRATCH_UNAVAILABLE
                        and self._context.job_cache.get_job_provisioning_retry_count(
                            job.job_id
                        )
                        + 1
                        < SCRATCH_UNAVAILABLE_MAX_ATTEMPTS
                    )
                    stack_failure_reason_class = (
                        REASON_CLASS_CLOUDFORMATION
                        if retry_scratch
                        else REASON_CLASS_STACK_TIMEOUT
                    )

                elif too_small:
                    # the node gave up on its own bootstrap and said why. waiting out the
                    # timeout tells the owner nothing and a retry launches the same node.
                    self._logger.info(
                        f'{job.log_tag} a node of ComputeStack: {job.get_compute_stack()} '
                        f'reported {BOOTSTRAP_INSUFFICIENT_MEMORY} ({too_small}), marking for deletion'
                    )
                    delete_stack = True
                    stack_failure_reason_class = REASON_CLASS_STACK_TIMEOUT
                    stack_failure_message = f'instance type {too_small} is too small to set up a compute node'

                elif provisioning_status == ProvisioningStatus.COMPLETED:
                    self._logger.debug(
                        f'{job.log_tag} Stack completed successfully, checking timeout'
                    )
                    creation_time = provisioning_util.stack.creation_time
                    if creation_time is None:
                        self._logger.warning(
                            f'{job.log_tag} Stack creation time is None, skipping timeout check'
                        )
                        continue

                    now = arrow.utcnow()
                    delta_secs = int((now - creation_time).total_seconds())
                    self._logger.debug(
                        f'{job.log_tag} Stack age: {delta_secs} seconds, timeout threshold: {stack_provisioning_timeout_secs} seconds'
                    )

                    never_joined_secs = self.jobs_whose_nodes_never_joined.get(
                        job.job_id
                    )
                    if never_joined_secs is not None:
                        # the node-down rule got there first and left the stack to this
                        # sweep, so that the job is held and the attempt counted here
                        self._logger.info(
                            f'{job.log_tag} nodes of ComputeStack: {job.get_compute_stack()} '
                            f'did not join within {never_joined_secs}s, marking for deletion'
                        )
                        delete_stack = True
                        stack_failure_reason_class = REASON_CLASS_STACK_TIMEOUT
                        stack_failure_message = (
                            f'nodes launched but did not join the scheduler within '
                            f'{never_joined_secs}s'
                        )
                        hold_timeout_secs = never_joined_secs

                    elif delta_secs < stack_provisioning_timeout_secs:
                        # print log message only after 5 mins have elapsed.
                        if minutes(seconds=delta_secs) % 5 == 0:
                            timeout_in_secs = (
                                stack_provisioning_timeout_secs - delta_secs
                            )
                            timeout = arrow.utcnow().shift(seconds=timeout_in_secs)
                            self._logger.info(
                                f'{job.log_tag} ComputeStack: {job.get_compute_stack()} will be deleted '
                                f'and retried if job does not start {timeout.humanize()}'
                            )
                        self._logger.debug(
                            f'{job.log_tag} Stack not yet timed out, continuing to wait'
                        )
                        continue

                    else:
                        self._logger.info(
                            f'{job.log_tag} Stack has timed out ({delta_secs}s > {stack_provisioning_timeout_secs}s), marking for deletion'
                        )
                        delete_stack = True
                        stack_failure_reason_class, stack_failure_message, launched = (
                            self._timed_out_stack_reason(
                                job, stack_provisioning_timeout_secs, provisioning_util
                            )
                        )

                elif provisioning_status == ProvisioningStatus.TIMEOUT:
                    # check_status reports a created stack past the timeout as TIMEOUT and
                    # never as COMPLETED, so this is where a stack whose nodes launched
                    # and never ran the job arrives, and a spot fleet that launched too few.
                    # It is not a failed create.
                    self._logger.info(
                        f'{job.log_tag} Stack was created but the job did not start within '
                        f'{stack_provisioning_timeout_secs}s, marking for deletion'
                    )
                    delete_stack = True
                    stack_failure_reason_class, stack_failure_message, launched = (
                        self._timed_out_stack_reason(
                            job, stack_provisioning_timeout_secs, provisioning_util
                        )
                    )

                elif provisioning_status == ProvisioningStatus.FAILED:
                    self._logger.info(
                        f'{job.log_tag} Stack provisioning failed (status: {provisioning_status}), marking for deletion'
                    )
                    delete_stack = True
                    stack_failure_reason_class = REASON_CLASS_CLOUDFORMATION
                    stack_failure_message = f'ProvisioningStatus: {provisioning_status}'

                if delete_stack and stack_failure_reason_class is None:
                    self._logger.info(
                        f'{job.log_tag} {stack_failure_message}; stack left in place'
                    )
                    continue

                if delete_stack and not self._not_started(job):
                    continue

                if delete_stack:
                    stack_name = job.get_compute_stack()

                    self._logger.info(
                        f'{job.log_tag} Deleting ComputeStack: {stack_name}, Retry provisioning ...'
                    )

                    try:
                        self.aws_util.cloudformation_delete_stack(stack_name=stack_name)
                        self._logger.info(
                            f'{job.log_tag} Successfully initiated stack deletion for: {stack_name}'
                        )
                    except Exception as stack_delete_error:
                        # the job keeps its stack and the next pass deletes it again; a
                        # reset now would provision a second stack beside the old one
                        self._logger.error(
                            f'{job.log_tag} Failed to delete stack {stack_name}, '
                            f'the next pass tries again: {stack_delete_error}'
                        )
                        continue

                    lifecycle_events = self._context.lifecycle_events
                    if lifecycle_events is not None:
                        lifecycle_events.stack_failed(
                            job=job,
                            error_code=errorcodes.CLOUDFORMATION_STACK_BUILDER_FAILED,
                            message=stack_failure_message,
                            reason_class=stack_failure_reason_class,
                            attempt_number=lifecycle_events.attempts_consumed(job=job),
                        )
                else:
                    self._logger.debug(f'{job.log_tag} No stack deletion required')

                self._logger.debug(f'{job.log_tag} Resetting job in scheduler')
                try:
                    self._context.scheduler.reset_job(job_id=job.job_id)
                    self._logger.debug(
                        f'{job.log_tag} Successfully reset job in scheduler'
                    )
                except Exception as reset_error:
                    self._logger.error(
                        f'{job.log_tag} Failed to reset job in scheduler: {reset_error}'
                    )
                    raise  # Re-raise to trigger the outer exception handler
                # the job holds no capacity now. its license count is recorded again when
                # it is next provisioned; left in place it would count against that retry
                # and against every other job asking for the license.
                self._context.job_cache.release_active_licenses(job.job_id)

                if stack_failure_reason_class == REASON_CLASS_STACK_TIMEOUT:
                    # nodes launched but the job never started on them, usually a node that
                    # never joined the scheduler (a bad instance_ami or bootstrap). a silent
                    # retry repeats it, so the job is held and its owner told why.
                    self._hold_after_stack_timeout(
                        job=job,
                        timeout_secs=hold_timeout_secs,
                        too_small=too_small,
                        fsx_unavailable=fsx_unavailable,
                    )
                elif fsx_unavailable == BOOTSTRAP_SCRATCH_UNAVAILABLE:
                    self._context.job_cache.set_job_provisioning_error(
                        job_id=job.job_id,
                        error_code=errorcodes.GENERAL_ERROR,
                        message=f'{self.bootstrap_stop_reason(job, fsx_unavailable)}. '
                        f'The stack is deleted and the job retried.',
                    )
                elif stack_failure_reason_class == REASON_CLASS_CAPACITY:
                    # no commas: qalter splits a resource value on them
                    self._context.job_cache.set_job_provisioning_error(
                        job_id=job.job_id,
                        error_code=errorcodes.CAPACITY_UNAVAILABLE,
                        message=(
                            (
                                'Not every node of this job could be launched'
                                if launched
                                else 'No instance could be launched for this job'
                            )
                            + f' in {max(1, stack_provisioning_timeout_secs // 60)} min'
                            ' (no capacity for its instance types). Retrying.'
                        ),
                    )

                # a stack that went from under a queued job is an attempt too, whoever
                # deleted it: no path may provision the job again uncounted. this now
                # includes a shared stack (NM-13, owner option a): a shared node that
                # never joined is retired after 30 minutes and its stack goes, and the
                # job was provisioned again every 30 minutes without end. a stack retired
                # as idle has no queued job bound to it, so it costs nothing.
                stack_gone = provisioning_status == ProvisioningStatus.NOT_PROVISIONED
                if delete_stack or stack_gone:
                    retries_exhausted = provisioning_util.track_provisioning_failure(
                        job=job,
                        message=f'CloudFormation stack {job.get_compute_stack()} '
                        + (
                            'was deleted before the job started'
                            + self._waiting_reason(job)
                            + '.'
                            if stack_gone
                            else 'was deleted: '
                            + self.bootstrap_stop_reason(job, fsx_unavailable)
                            + ('. Retrying.' if retry_scratch else '.')
                            if fsx_unavailable == BOOTSTRAP_SCRATCH_UNAVAILABLE
                            else f'launched {"too few instances" if launched else "no instance"} '
                            '(no capacity for its instance types).'
                            if stack_failure_reason_class == REASON_CLASS_CAPACITY
                            else f'provisioning failed or timed out (status: {provisioning_status}).'
                        ),
                        # the next provisioning cycle sees this same failure while
                        # cloudformation deletes the stack; naming it costs one retry
                        # rather than one per sighting.
                        stack_id=job.params.stack_id,
                    )
                    if retries_exhausted:
                        continue

                self._logger.debug(
                    f'{job.log_tag} Notifying job monitor of job modification'
                )
                try:
                    self._context.job_monitor.job_modified(job=job)
                    self._logger.debug(
                        f'{job.log_tag} Successfully notified job monitor'
                    )
                except Exception as monitor_error:
                    self._logger.error(
                        f'{job.log_tag} Failed to notify job monitor: {monitor_error}'
                    )

                if stack_failure_reason_class == REASON_CLASS_STACK_TIMEOUT:
                    self._logger.warning(
                        f'{job.log_tag} nodes launched but the job did not start. Job held.'
                    )
                else:
                    self._logger.warning(
                        f'{job.log_tag} CloudFormation Stack provisioning failed or timed-out. '
                        f'Job provisioning will be re-tried.'
                    )
            except Exception as e:
                job_tag = job.log_tag if job else 'Unknown Job'
                self._logger.exception(
                    f'{job_tag} provisioning retry clean-up failed. error: {e}'
                )
                # Log additional context for debugging
                if job:
                    self._logger.error(
                        f'{job_tag} Job details - ID: {job.job_id}, State: {job.state}, Provisioned: {job.provisioned}, Stack ID: {job.params.stack_id if job.params else "None"}'
                    )

    def expire_held_jobs(self):
        """
        delete jobs held at the provisioning retry cap for longer than
        scheduler.job_provisioning.held_job_expiry_days (0 or less: never). only a hold
        recorded as retries exhausted counts: an owner's or administrator's hold has no such
        record, and a released job loses it. a job is deleted, never released.
        """
        # read every cycle, 0 included, so the clock of a new hold starts when it is held
        held_on = self._context.job_cache.held_since(
            error_code=errorcodes.JOB_PROVISIONING_RETRIES_EXHAUSTED,
            now_ms=Utils.current_time_ms(),
        )
        days = self.config.get_int(
            'scheduler.job_provisioning.held_job_expiry_days', default=14
        )
        if days is None or days <= 0:
            return
        now_ms = Utils.current_time_ms()
        for job_id, since_ms in held_on.items():
            age_days = (now_ms - since_ms) / 86_400_000
            if age_days < days:
                continue
            try:
                # the cache can lag a qrls or qdel: act on what the scheduler holds now
                try:
                    job = self._context.scheduler.get_job(job_id=job_id)
                except exceptions.SocaException as e:
                    if e.error_code != errorcodes.SCHEDULER_JOB_FINISHED:
                        raise
                    job = None
                if job is None or job.state != SocaJobState.HELD:
                    continue
                self._context.scheduler.delete_job(job_id)
                self._context.job_cache.record_deleted_job(
                    job=job,
                    error_code=HELD_JOB_EXPIRY,
                    message=(
                        f'Deleted after {days} days held: provisioning failed. '
                        'Resubmit with changes, or contact an administrator.'
                    ),
                )
                self._logger.info(
                    f'{job.log_tag} held job expired: held {age_days:.1f} days '
                    f'(limit {days}), deleted'
                )
            except Exception as e:
                self._logger.exception(f'(JobId: {job_id}) held job expiry failed: {e}')

    def publish_cluster_metrics_and_index_in_opensearch(self):
        nodes = self._context.scheduler.list_nodes()
        if Utils.is_empty(nodes):
            return

        try:
            total_cpus = 0
            instance_type_counts = {}
            instance_type_vcpus = {}
            instance_type_ht_support_cpus = {}
            for node in nodes:
                if node.has_state(
                    SocaComputeNodeState.BUSY,
                    SocaComputeNodeState.JOB_BUSY,
                    SocaComputeNodeState.FREE,
                ) and not node.has_state(SocaComputeNodeState.DOWN):
                    resources_available = node.resources_available
                    cpus = 0
                    if resources_available is not None:
                        cpus += Utils.get_as_int(resources_available.cpus, 0)
                        total_cpus += cpus

                    # instance type counts
                    instance_type_count = Utils.get_value_as_int(
                        node.instance_type, instance_type_counts, 0
                    )
                    instance_type_count += 1
                    instance_type_counts[node.instance_type] = instance_type_count

                    # instance type vcpus
                    instance_type_vcpu_count = Utils.get_value_as_int(
                        node.instance_type, instance_type_vcpus, 0
                    )
                    ec2_instance_type = self._context.aws_util().get_ec2_instance_type(
                        node.instance_type
                    )
                    instance_type_vcpu_count += (
                        ec2_instance_type.vcpu_info_default_vcpus
                    )
                    instance_type_vcpus[node.instance_type] = instance_type_vcpu_count

                    # instance type, ht_support cpu count
                    instance_type_ht_support_cpu_count_key = f'{node.instance_type}:{Utils.get_as_bool(node.enable_ht_support, default=False)}'
                    instance_type_ht_support_cpu_count = Utils.get_value_as_int(
                        instance_type_ht_support_cpu_count_key,
                        instance_type_ht_support_cpus,
                        0,
                    )
                    instance_type_ht_support_cpu_count += cpus
                    instance_type_ht_support_cpus[
                        instance_type_ht_support_cpu_count_key
                    ] = instance_type_ht_support_cpu_count

            BaseMetrics(context=self._context, split_dimensions=False).count(
                Value=total_cpus, MetricName='cpus_total'
            )

            for instance_type, count in instance_type_counts.items():
                BaseMetrics(
                    context=self._context, split_dimensions=False
                ).with_dimension('instance_type', instance_type).count(
                    Value=count, MetricName='total'
                )

            for instance_type, vcpus in instance_type_vcpus.items():
                BaseMetrics(
                    context=self._context, split_dimensions=False
                ).with_dimension('instance_type', instance_type).count(
                    Value=vcpus, MetricName='vcpus_total'
                )

            for (
                instance_type_ht_support_count_key,
                cpus,
            ) in instance_type_ht_support_cpus.items():
                tokens = instance_type_ht_support_count_key.split(':')
                BaseMetrics(
                    context=self._context, split_dimensions=False
                ).with_dimension(
                    'instance_type',
                    tokens[0],
                ).with_dimension(
                    'ht_support',
                    tokens[1].lower(),
                ).count(Value=cpus, MetricName='cpus_total')

        except Exception as e:
            self._logger.exception(f'failed to publish hpc cluster metrics: {e}')

        try:
            self._context.document_store.add_nodes(nodes=nodes)
        except Exception as e:
            self._logger.exception(f'Failed to publish node to opensearch: {e}')

    def begin(self):
        success = False
        start_time_ms = Utils.current_time_ms()
        try:
            self._logger.debug('node housekeeping session started ...')

            # identify potential candidates for deletion
            self.pass1_identify_potential_candidates_for_deletion()

            # compute present capacities
            self.pass2_compute_present_capacities()

            # set offline
            self.pass4_set_offline()

            # compute desired capacities
            self.pass5_compute_desired_capacities()

            # finalize resources to delete
            self.pass6_finalize_resources_to_delete()

            # perform cleanup
            self.cleanup()

            # retry provisioning clean-up
            self.retry_provisioning_cleanup()

            # delete jobs held at the retry cap past their expiry
            self.expire_held_jobs()

            # publish cluster metrics and index in opensearch
            self.publish_cluster_metrics_and_index_in_opensearch()

            success = True

        except Exception as e:
            self._logger.exception(f'node housekeeping session failed: {e}')
        finally:
            if success:
                self._logger.debug('node housekeeping session completed.')
            else:
                self._context.metrics.node_housekeeping_failed()

            total_time_ms = Utils.current_time_ms() - start_time_ms
            self._context.metrics.node_housekeeping_duration(duration_ms=total_time_ms)

    def kill(self):
        pass


class NodeHouseKeeper:
    def __init__(self, context: ideascheduler.AppContext):
        self._context = context
        self._logger = self._context.logger(name='node_housekeeper')
        self._is_running = Event()
        self._house_keeping_thread: Optional[Thread] = None
        self._invoke_lock = Lock()

    def do_job(self):
        session = NodeHouseKeepingSession(context=self._context, logger=self._logger)
        session.begin()

    def invoke(self):
        # this is a fail safe in the event when instance cache or job cache is stale, or has not yet initialized.
        if not self._context.is_ready():
            self._logger.warning('job provisioning not ready. skip.')
            return

        # allow only one instance of housekeeper to run at any given time: the flag was
        # cleared as soon as the thread started, so a sweep longer than the interval ran
        # beside the next one (NM-07). the thread itself is the running state.
        with self._invoke_lock:
            thread = self._house_keeping_thread
            if thread is not None and thread.is_alive():
                return
            self._house_keeping_thread = Thread(
                name='node-housekeeper', target=self.do_job
            )
            self._house_keeping_thread.start()

    def stop(self):
        thread = self._house_keeping_thread
        if thread is None or not thread.is_alive():
            return
        thread.join()
