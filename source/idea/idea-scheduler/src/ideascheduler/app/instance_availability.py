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

"""
Capacity hints for the cluster: the shared poller (ideasdk.aws.instance_availability) over every
enabled queue's default and allowed types and the desktop allow list. EC2 allows about 50
distinct score requests per account a day, so this is the cluster's only poller; the desktop
controller reads this table.

The HPC families have no Spot market, so EC2 gives them no placement score; they read the
scheduler's own launches instead (a node that came up, or an insufficient-capacity rejection),
which costs nothing.
"""

import re
import threading
from typing import Iterable, List, Optional, Set, Tuple

from ideasdk.aws import instance_availability as _shared
from ideasdk.aws.instance_availability import *  # noqa: F401,F403
from ideasdk.utils import Utils

CONFIG_PREFIX = 'scheduler.instance_availability'
HPC_FAMILY = re.compile(r'^hpc\d')
# "We currently do not have sufficient hpc7a.96xlarge capacity in the Availability Zone you
# requested (us-east-2b)."
CAPACITY_MESSAGE = re.compile(
    r'sufficient\s+([a-z0-9-]+\.[a-z0-9-]+)\s+capacity.*?\(([a-z]{2}-[a-z-]+-\d[a-z])\)',
    re.IGNORECASE | re.DOTALL,
)


def is_hpc(instance_type: str) -> bool:
    return bool(HPC_FAMILY.match(instance_type or ''))


def family(instance_type: str) -> str:
    return (instance_type or '').split('.')[0]


def queue_types(profiles: Iterable) -> Tuple[List[str], List[str]]:
    """
    (types and families the queues launch, HPC families among them): every enabled queue
    profile's default and allowed instance types. queues named iv-* are internal.
    """
    served: Set[str] = set()
    for profile in profiles or []:
        if not profile.is_enabled() or (profile.name or '').startswith('iv-'):
            continue
        params = profile.default_job_params
        served.update((params.instance_types if params else None) or [])
        management = profile.queue_management_params
        served.update((management.allowed_instance_types if management else None) or [])
    hpc = sorted({family(t) for t in served if is_hpc(t)})
    return sorted(served), hpc


def capacity_failure(message: Optional[str]) -> Optional[Tuple[str, str]]:
    """(instance type, zone) from an insufficient-capacity scaling activity message"""
    match = CAPACITY_MESSAGE.search(message or '')
    return (match.group(1), match.group(2)) if match else None


class SchedulerInstanceAvailability(_shared.InstanceAvailability):
    config_prefix = CONFIG_PREFIX

    def __init__(self, context, ec2_client=None, table=None):
        super().__init__(context, ec2_client=ec2_client, table=table)
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None

    def allow_deny(self) -> Tuple[List[str], List[str]]:
        served, hpc = queue_types(self.context.queue_profiles.list_queue_profiles())
        # the desktop sizes too, so the cluster asks EC2 once for both
        config = self.context.config()
        desktops = (
            config.get_list(
                'virtual-desktop-controller.dcv_session.instance_types.allow',
                default=[],
            )
            or []
        )
        desktop_deny = set(
            config.get_list(
                'virtual-desktop-controller.dcv_session.instance_types.deny', default=[]
            )
            or []
        )
        served = sorted(
            set(served)
            | {t for t in desktops if t not in desktop_deny and not is_hpc(t)}
        )
        # the HPC families read launches, not Spot scores
        return served, hpc

    def first(self) -> List[str]:
        """desktop sizes before queue types: a user picks from the launch list"""
        return list(
            self.context.config().get_list(
                'virtual-desktop-controller.dcv_session.instance_types.allow',
                default=[],
            )
            or []
        )

    def record_launch(self, instance_type: str, zone: Optional[str], started: bool):
        """a real launch of an HPC family: the only reading those families get. never raises."""
        try:
            if not is_hpc(instance_type) or Utils.is_empty(zone):
                return
            key = family(instance_type)
            stored = self.table().get_item(Key={'instance_type': key}).get('Item')
            item = _shared.record_launch_result(
                stored, zone, started, Utils.current_time_ms()
            )
            item['instance_type'] = key
            self.table().put_item(Item=item)
            self._logger.info(
                f'capacity_outcome action=launch instance_type={instance_type} zone={zone} '
                f'outcome={"started" if started else "InsufficientInstanceCapacity"}'
            )
        except Exception as e:
            self._logger.debug(f'launch result not recorded: {e}')

    def start(self):
        def loop():
            while not self._stop.wait(60):
                try:
                    if self.context.is_leader():
                        self.maybe_poll()
                except Exception as e:
                    self._logger.warning(
                        f'Instance availability check failed: {" ".join(str(e).splitlines())}'
                    )

        self._thread = threading.Thread(
            name='instance-availability', target=loop, daemon=True
        )
        self._thread.start()

    def stop(self):
        self._stop.set()
