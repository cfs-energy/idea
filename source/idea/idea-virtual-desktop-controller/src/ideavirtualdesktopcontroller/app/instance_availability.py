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
Desktop sizes' capacity hints, read from the scheduler's table: EC2 allows about 50 distinct
score requests per account a day, so the scheduler is the cluster's only poller and scores the
desktop allow list with the queues' types. Levels are judged against the desktop subnets' zones.
"""

from typing import List, Tuple

from ideasdk.aws import instance_availability as _shared
from ideasdk.aws.instance_availability import *  # noqa: F401,F403
from ideasdk.utils import Utils

CONFIG_PREFIX = 'virtual-desktop-controller.dcv_session.instance_availability'


class InstanceAvailability(_shared.InstanceAvailability):
    config_prefix = CONFIG_PREFIX

    def table_name(self) -> str:
        scheduler = self.context.config().get_module_id('scheduler')
        return f'{self.context.cluster_name()}.{scheduler}.{_shared.TABLE_SUFFIX}'

    def maybe_poll(self):
        """the scheduler polls for the cluster"""

    def allow_deny(self) -> Tuple[List[str], List[str]]:
        config = self.context.config()
        return (
            config.get_list(
                'virtual-desktop-controller.dcv_session.instance_types.allow',
                default=[],
            ),
            config.get_list(
                'virtual-desktop-controller.dcv_session.instance_types.deny',
                default=[],
            ),
        )

    def launch_subnets(self) -> List[str]:
        subnets = self.context.config().get_list(
            'vdc.dcv_session.network.private_subnets', default=[]
        )
        if Utils.is_empty(subnets):
            subnets = self.context.config().get_list(
                'cluster.network.private_subnets', required=True
            )
        return list(subnets)
