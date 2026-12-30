"""
What AWS has answered so far for a launch in progress, so the portal can show each zone as it is
tried. One row per caller (a user has one create at a time), named by the launch id the portal
sent and overwritten by the next launch. Shared by the controller's tasks: the create and the
portal's reads can land on different ones.
"""

import time
from typing import Dict, List, Optional

from ideasdk.utils import Utils

EXPIRES_AFTER_SECONDS = 60 * 60

WAITING, TRYING, NO_CAPACITY, NOT_OFFERED, STARTED, FAILED = (
    'waiting',
    'trying',
    'no-capacity',
    'not-offered',
    'started',
    'failed',
)


def table_name(context) -> str:
    return f'{context.cluster_name()}.{context.module_id()}.launch-progress'


def initialize_table(context):
    """pk: the caller"""
    name = table_name(context)
    if context.aws_util().dynamodb_check_table_exists(name, True):
        return
    context.aws_util().dynamodb_create_table(
        create_table_request={
            'TableName': name,
            'AttributeDefinitions': [
                {'AttributeName': 'username', 'AttributeType': 'S'}
            ],
            'KeySchema': [{'AttributeName': 'username', 'KeyType': 'HASH'}],
            'BillingMode': 'PAY_PER_REQUEST',
        },
        wait=True,
        ttl=True,
        ttl_attribute_name='expires_at',
    )


def zone_status(error_code: str) -> str:
    if 'Capacity' in error_code:
        return NO_CAPACITY
    if error_code in ('Unsupported', 'InvalidParameterValue'):
        return NOT_OFFERED
    return FAILED


class LaunchProgress:
    """the launch loop's side. never raises: a launch does not depend on being watched."""

    def __init__(self, context, username: str, launch_id: str):
        self.context = context
        self.username = username
        self.launch_id = launch_id
        self._zones: List[Dict[str, str]] = []
        self._logger = context.logger('launch-progress')

    def begin(self, zones: List[Optional[str]]):
        """the zones in the order they will be tried"""
        self._zones = [{'zone': zone or '', 'status': WAITING} for zone in zones]

    def update(self, index: int, status: str):
        try:
            self._zones[index]['status'] = status
            self.context.aws().dynamodb_table().Table(
                table_name(self.context)
            ).put_item(
                Item={
                    'username': self.username,
                    'launch_id': self.launch_id,
                    'zones': self._zones,
                    'expires_at': int(time.time()) + EXPIRES_AFTER_SECONDS,
                }
            )
        except Exception as e:
            self._logger.warning(f'launch progress not recorded: {e}')


def read(context, username: str, launch_id: Optional[str]) -> List[Dict[str, str]]:
    """the caller's own launch, or nothing when it has not reached AWS yet"""
    if Utils.is_empty(launch_id):
        return []
    try:
        item = (
            context.aws()
            .dynamodb_table()
            .Table(table_name(context))
            .get_item(Key={'username': username}, ConsistentRead=True)
            .get('Item')
        )
    except Exception as e:
        context.logger('launch-progress').warning(f'launch progress not read: {e}')
        return []
    if not item or item.get('launch_id') != launch_id:
        return []
    return [dict(zone) for zone in item.get('zones') or []]
