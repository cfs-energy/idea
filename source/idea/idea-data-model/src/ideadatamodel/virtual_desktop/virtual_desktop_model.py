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

__all__ = (
    'VirtualDesktopOrphanInstance',
    'VirtualDesktopSessionState',
    'VirtualDesktopSessionType',
    'VirtualDesktopServer',
    'VirtualDesktopSession',
    'VirtualDesktopApplicationProfile',
    'VirtualDesktopSessionScreenshot',
    'VirtualDesktopSessionConnectionInfo',
    'VirtualDesktopBaseOS',
    'VirtualDesktopGPU',
    'VirtualDesktopArchitecture',
    'VirtualDesktopSoftwareStack',
    'VirtualDesktopTenancy',
    'DayOfWeek',
    'VirtualDesktopScheduleType',
    'VirtualDesktopSchedule',
    'VirtualDesktopWeekSchedule',
    'VirtualDesktopPermission',
    'VirtualDesktopPermissionProfile',
    'VirtualDesktopSessionPermission',
    'VirtualDesktopSessionPermissionActorType',
    'VirtualDesktopSessionBatchResponsePayload',
)

from ideadatamodel import (
    SocaBaseModel,
    SocaMemory,
    SocaBatchResponsePayload,
    Project,
    constants,
)

from typing import Dict, Optional, List
from datetime import datetime
from enum import Enum
from pydantic import Field, PrivateAttr


class VirtualDesktopSessionState(str, Enum):
    PROVISIONING = 'PROVISIONING'
    CREATING = 'CREATING'
    INITIALIZING = 'INITIALIZING'
    READY = 'READY'
    RESUMING = 'RESUMING'
    STOPPING = 'STOPPING'
    STOPPED = 'STOPPED'
    ERROR = 'ERROR'
    DELETING = 'DELETING'
    DELETED = 'DELETED'


class VirtualDesktopSessionType(str, Enum):
    CONSOLE = 'CONSOLE'
    VIRTUAL = 'VIRTUAL'


class VirtualDesktopTenancy(str, Enum):
    DEFAULT = 'default'
    DEDICATED = 'dedicated'
    HOST = 'host'


class VirtualDesktopGPU(str, Enum):
    NO_GPU = 'NO_GPU'
    NVIDIA = 'NVIDIA'
    AMD = 'AMD'


class VirtualDesktopArchitecture(str, Enum):
    X86_64 = 'x86_64'
    ARM64 = 'arm64'


class DayOfWeek(str, Enum):
    MONDAY = 'monday'
    TUESDAY = 'tuesday'
    WEDNESDAY = 'wednesday'
    THURSDAY = 'thursday'
    FRIDAY = 'friday'
    SATURDAY = 'saturday'
    SUNDAY = 'sunday'


class VirtualDesktopScheduleType(str, Enum):
    WORKING_HOURS = 'WORKING_HOURS'
    STOP_ON_IDLE = 'STOP_ON_IDLE'
    START_ALL_DAY = 'START_ALL_DAY'
    CUSTOM_SCHEDULE = 'CUSTOM_SCHEDULE'
    NO_SCHEDULE = 'NO_SCHEDULE'


class VirtualDesktopBaseOS(str, Enum):
    # AMAZON_LINUX2 is EOL, kept only for read-compatibility: base_os is the software-stacks
    # partition key, so dropping it would break existing AL2 reads; new use is rejected via constants.EOL_BASEOS.
    AMAZON_LINUX2 = constants.OS_AMAZONLINUX2
    AMAZON_LINUX2023 = constants.OS_AMAZONLINUX2023
    RHEL8 = constants.OS_RHEL8
    RHEL9 = constants.OS_RHEL9
    RHEL10 = constants.OS_RHEL10
    ROCKY8 = constants.OS_ROCKY8
    ROCKY9 = constants.OS_ROCKY9
    ROCKY10 = constants.OS_ROCKY10
    UBUNTU2204 = constants.OS_UBUNTU2204
    UBUNTU2404 = constants.OS_UBUNTU2404
    UBUNTU2604 = constants.OS_UBUNTU2604
    WINDOWS = constants.OS_WINDOWS
    WINDOWS2019 = constants.OS_WINDOWS2019
    WINDOWS2022 = constants.OS_WINDOWS2022
    WINDOWS2025 = constants.OS_WINDOWS2025


class VirtualDesktopSessionPermissionActorType(str, Enum):
    USER = 'USER'
    GROUP = 'GROUP'


class VirtualDesktopSessionScreenshot(SocaBaseModel):
    image_type: Optional[str] = Field(default=None)
    image_data: Optional[str] = Field(default=None)
    dcv_session_id: Optional[str] = Field(default=None)
    idea_session_id: Optional[str] = Field(default=None)
    idea_session_owner: Optional[str] = Field(default=None)
    create_time: Optional[str] = Field(default=None)
    failure_reason: Optional[str] = Field(default=None)


class VirtualDesktopSessionConnectionInfo(SocaBaseModel):
    dcv_session_id: Optional[str] = Field(default=None)
    idea_session_id: Optional[str] = Field(default=None)
    idea_session_owner: Optional[str] = Field(default=None)
    endpoint: Optional[str] = Field(default=None)
    username: Optional[str] = Field(default=None)
    web_url_path: Optional[str] = Field(default=None)
    access_token: Optional[str] = Field(default=None)
    failure_reason: Optional[str] = Field(default=None)


class VirtualDesktopSoftwareStack(SocaBaseModel):
    stack_id: Optional[str] = Field(default=None)
    base_os: Optional[VirtualDesktopBaseOS] = Field(default=None)
    name: Optional[str] = Field(default=None)
    description: Optional[str] = Field(default=None)
    created_on: Optional[datetime] = Field(default=None)
    updated_on: Optional[datetime] = Field(default=None)
    ami_id: Optional[str] = Field(default=None)
    # base stacks: the stock image builds start from. ami_id is what desktops launch
    # from and may be a built image; the refresh advances base_ami_id and touches
    # ami_id only while it is still a stock image
    base_ami_id: Optional[str] = Field(default=None)
    failure_reason: Optional[str] = Field(default=None)
    enabled: Optional[bool] = Field(default=None)
    min_storage: Optional[SocaMemory] = Field(default=None)
    min_ram: Optional[SocaMemory] = Field(default=None)
    architecture: Optional[VirtualDesktopArchitecture] = Field(default=None)
    gpu: Optional[VirtualDesktopGPU] = Field(default=None)
    projects: Optional[List[Project]] = Field(default=None)
    pool_enabled: Optional[bool] = Field(default=None)
    pool_asg_name: Optional[str] = Field(default=None)
    launch_tenancy: Optional[VirtualDesktopTenancy] = Field(default=None)
    allowed_instance_types: Optional[List[str]] = Field(default=None)
    # the image pipeline never repoints a pinned stack (false when absent)
    image_pinned: Optional[bool] = Field(default=None)
    # administrator override permitting new desktops on a sunset OS (false when absent)
    allow_sunset_os: Optional[bool] = Field(default=None)
    # who answers for a stack nothing rebuilds, and the date it stops being offered
    owner: Optional[str] = Field(default=None)
    expires_on: Optional[datetime] = Field(default=None)
    # an update asking to remove expires_on, which absent cannot say; never stored
    clear_expires_on: Optional[bool] = Field(default=None)
    # worked out for a listing, never stored
    effective_expires_on: Optional[datetime] = Field(default=None)
    expiry_state: Optional[str] = Field(default=None)
    expiry_warning: Optional[str] = Field(default=None)
    sunset_state: Optional[str] = Field(default=None)


class VirtualDesktopOrphanInstance(SocaBaseModel):
    instance_id: Optional[str] = Field(default=None)
    name: Optional[str] = Field(default=None)
    instance_type: Optional[str] = Field(default=None)
    state: Optional[str] = Field(default=None)
    launched_on: Optional[datetime] = Field(default=None)


class VirtualDesktopServer(SocaBaseModel):
    server_id: Optional[str] = Field(default=None)
    idea_session_id: Optional[str] = Field(default=None)
    idea_session_owner: Optional[str] = Field(default=None)
    instance_id: Optional[str] = Field(default=None)
    instance_type: Optional[str] = Field(default=None)
    private_ip: Optional[str] = Field(default=None)
    private_dns_name: Optional[str] = Field(default=None)
    public_ip: Optional[str] = Field(default=None)
    public_dns_name: Optional[str] = Field(default=None)
    availability: Optional[str] = Field(default=None)
    unavailability_reason: Optional[str] = Field(default=None)
    console_session_count: Optional[int] = Field(default=None)
    virtual_session_count: Optional[int] = Field(default=None)
    max_concurrent_sessions_per_user: Optional[int] = Field(default=None)
    max_virtual_sessions: Optional[int] = Field(default=None)
    state: Optional[str] = Field(default=None)
    locked: Optional[bool] = Field(default=None)
    root_volume_size: Optional[SocaMemory] = Field(default=None)
    root_volume_iops: Optional[int] = Field(default=None)
    instance_profile_arn: Optional[str] = Field(default=None)
    bootstrap_refresh_version: Optional[int] = Field(default=None)
    security_groups: Optional[List[str]] = Field(default=None)
    subnet_id: Optional[str] = Field(default=None)
    key_pair_name: Optional[str] = Field(default=None)


class VirtualDesktopSchedule(SocaBaseModel):
    schedule_id: Optional[str] = Field(default=None)
    idea_session_id: Optional[str] = Field(default=None)
    idea_session_owner: Optional[str] = Field(default=None)
    day_of_week: Optional[DayOfWeek] = Field(default=None)
    start_up_time: Optional[str] = Field(default=None)
    shut_down_time: Optional[str] = Field(default=None)
    schedule_type: Optional[VirtualDesktopScheduleType] = Field(default=None)
    updated_on: Optional[datetime] = Field(default=None)


class VirtualDesktopPermission(SocaBaseModel):
    key: Optional[str] = Field(default=None)
    name: Optional[str] = Field(default=None)
    description: Optional[str] = Field(default=None)
    enabled: Optional[bool] = Field(default=None)


class VirtualDesktopWeekSchedule(SocaBaseModel):
    monday: Optional[VirtualDesktopSchedule] = Field(default=None)
    tuesday: Optional[VirtualDesktopSchedule] = Field(default=None)
    wednesday: Optional[VirtualDesktopSchedule] = Field(default=None)
    thursday: Optional[VirtualDesktopSchedule] = Field(default=None)
    friday: Optional[VirtualDesktopSchedule] = Field(default=None)
    saturday: Optional[VirtualDesktopSchedule] = Field(default=None)
    sunday: Optional[VirtualDesktopSchedule] = Field(default=None)


class VirtualDesktopPermissionProfile(SocaBaseModel):
    profile_id: Optional[str] = Field(default=None)
    title: Optional[str] = Field(default=None)
    description: Optional[str] = Field(default=None)
    permissions: Optional[List[VirtualDesktopPermission]] = Field(default=None)
    created_on: Optional[datetime] = Field(default=None)
    updated_on: Optional[datetime] = Field(default=None)

    def get_permission(self, permission_key: str) -> Optional[VirtualDesktopPermission]:
        if self.permissions is None:
            return None

        for permission in self.permissions:
            if permission.key == permission_key:
                return permission
        return None


class VirtualDesktopSessionPermission(SocaBaseModel):
    idea_session_id: Optional[str] = Field(default=None)
    idea_session_owner: Optional[str] = Field(default=None)
    idea_session_name: Optional[str] = Field(default=None)
    idea_session_instance_type: Optional[str] = Field(default=None)
    idea_session_state: Optional[VirtualDesktopSessionState] = Field(default=None)
    idea_session_base_os: Optional[VirtualDesktopBaseOS] = Field(default=None)
    idea_session_created_on: Optional[datetime] = Field(default=None)
    idea_session_hibernation_enabled: Optional[bool] = Field(default=None)
    idea_session_type: Optional[VirtualDesktopSessionType] = Field(default=None)
    permission_profile: Optional[VirtualDesktopPermissionProfile] = Field(default=None)
    actor_type: Optional[VirtualDesktopSessionPermissionActorType] = Field(default=None)
    actor_name: Optional[str] = Field(default=None)
    created_on: Optional[datetime] = Field(default=None)
    updated_on: Optional[datetime] = Field(default=None)
    expiry_date: Optional[datetime] = Field(default=None)
    failure_reason: Optional[str] = Field(default=None)


class VirtualDesktopSession(SocaBaseModel):
    # Keep the database version out of API input and datetime conversions.
    _updated_on_ms: Optional[int] = PrivateAttr(default=None)
    # the stored row this object was read from: a write sends only what changed since
    _read_entry: Optional[Dict] = PrivateAttr(default=None)
    recovering: bool = Field(default=False)
    # the size before the owner last changed it, so the portal can offer to switch back
    previous_instance_type: Optional[str] = Field(default=None)
    recovery_attempts: int = Field(default=0)
    recovery_next_attempt_at: int = Field(default=0)
    recovery_deadline: int = Field(default=0)
    recovery_pending_create: bool = Field(default=False)
    recovery_health_deadline: int = Field(default=0)
    recovery_unready_observed: bool = Field(default=False)
    reboot_deadline: int = Field(default=0)
    dcv_session_id: Optional[str] = Field(default=None)
    idea_session_id: Optional[str] = Field(default=None)
    base_os: Optional[VirtualDesktopBaseOS] = Field(default=None)
    name: Optional[str] = Field(default=None)
    owner: Optional[str] = Field(default=None)
    type: Optional[VirtualDesktopSessionType] = Field(default=None)
    server: Optional[VirtualDesktopServer] = Field(default=None)
    created_on: Optional[datetime] = Field(default=None)
    updated_on: Optional[datetime] = Field(default=None)
    # when the desktop actually stopped. updated_on moves on any mutation (a rename, a
    # schedule edit, the cleanup sweep), so anything measuring how long a desktop ran
    # reads this instead. set when the session enters STOPPED, cleared when it runs again.
    stopped_on: Optional[datetime] = Field(default=None)
    state: Optional[VirtualDesktopSessionState] = Field(default=None)
    description: Optional[str] = Field(default=None)
    software_stack: Optional[VirtualDesktopSoftwareStack] = Field(default=None)
    project: Optional[Project] = Field(default=None)
    schedule: Optional[VirtualDesktopWeekSchedule] = Field(default=None)
    connection_count: Optional[int] = Field(default=None)
    force: Optional[bool] = Field(default=None)
    hibernation_enabled: Optional[bool] = Field(default=None)
    is_launched_by_admin: Optional[bool] = Field(default=None)
    locked: Optional[bool] = Field(default=None)
    # Per-session override (in minutes) for virtual-desktop-controller.dcv_session.idle_autostop_delay.
    idle_autostop_delay: Optional[int] = Field(default=None)
    # Set by an admin through VirtualDesktopAdmin.SetSessionCleanupExemption; the stopped desktop
    # cleanup leaves an exempt session alone. Never copied from a user's create or update request.
    cleanup_exempt: Optional[bool] = Field(default=None)
    cleanup_exempt_reason: Optional[str] = Field(default=None)
    # the cleanup's deletion notice: when it was sent, and the EC2 stop time it was sent for.
    # Cleared on resume, and stale once the desktop has been stopped again at another time.
    cleanup_warning_sent_on: Optional[datetime] = Field(default=None)
    cleanup_warning_stop_time: Optional[datetime] = Field(default=None)
    # Set on API responses, and persisted for a session that failed on its own: why a desktop
    # failed is only useful to whoever looks at it after the request that failed is gone.
    failure_reason: Optional[str] = Field(default=None)

    def get_effective_idle_autostop_delay(
        self, cluster_default: int, max_user_delay: int
    ) -> int:
        """
        idle autostop delay (in minutes) to apply to this session.
        the per-session override is honoured only while the admin cap is positive, and is clamped to it, so that
        lowering the cap immediately applies to overrides that were already saved.
        """
        if max_user_delay is None or max_user_delay <= 0:
            return cluster_default
        if self.idle_autostop_delay is None or self.idle_autostop_delay <= 0:
            return cluster_default
        return min(self.idle_autostop_delay, max_user_delay)


class VirtualDesktopSessionBatchResponsePayload(SocaBatchResponsePayload):
    failed: Optional[List[VirtualDesktopSession]] = Field(default=None)
    success: Optional[List[VirtualDesktopSession]] = Field(default=None)


class VirtualDesktopApplicationProfile(SocaBaseModel):
    pass
