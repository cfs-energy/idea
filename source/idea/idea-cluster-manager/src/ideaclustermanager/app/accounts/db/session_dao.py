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

import hashlib
from typing import Dict, Optional

from ideasdk.context import SocaContext
from ideasdk.utils import Utils


class SessionDAO:
    """
    Stores active IDEA refresh sessions in <cluster>.accounts.sessions.
    Keys are SHA-256 hex digests of the refresh token; raw tokens are never stored.
    """

    def __init__(self, context: SocaContext, logger=None):
        self.context = context
        if logger is not None:
            self.logger = logger
        else:
            self.logger = context.logger('session-dao')
        self.table = None

    def get_table_name(self) -> str:
        return f'{self.context.cluster_name()}.accounts.sessions'

    def initialize(self):
        self.context.aws_util().dynamodb_create_table(
            create_table_request={
                'TableName': self.get_table_name(),
                'AttributeDefinitions': [
                    {'AttributeName': 'token_hash', 'AttributeType': 'S'}
                ],
                'KeySchema': [{'AttributeName': 'token_hash', 'KeyType': 'HASH'}],
                'BillingMode': 'PAY_PER_REQUEST',
            },
            wait=True,
            ttl=True,
            ttl_attribute_name='expires',
        )
        self.table = self.context.aws().dynamodb_table().Table(self.get_table_name())

    @staticmethod
    def hash_token(refresh_token: str) -> str:
        return hashlib.sha256(refresh_token.encode('utf-8')).hexdigest()

    def create_session(
        self,
        *,
        refresh_token: str,
        username: str,
        auth_time: int,
        sso: bool,
        expires: int,
    ) -> Dict:
        item = {
            'token_hash': self.hash_token(refresh_token),
            'username': username,
            'auth_time': int(auth_time),
            'sso': bool(sso),
            'expires': int(expires),
        }
        self.table.put_item(Item=item)
        return item

    def get_session(self, refresh_token: str) -> Optional[Dict]:
        if Utils.is_empty(refresh_token):
            return None
        result = self.table.get_item(
            Key={'token_hash': self.hash_token(refresh_token)},
            ConsistentRead=True,
        )
        return Utils.get_value_as_dict('Item', result)

    def delete_session(self, refresh_token: str) -> None:
        if Utils.is_empty(refresh_token):
            return
        self.table.delete_item(Key={'token_hash': self.hash_token(refresh_token)})
