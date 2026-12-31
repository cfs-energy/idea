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

from ideasdk.utils import Utils
from ideadatamodel import exceptions, AuthResult
from ideasdk.context import SocaContext

from typing import Optional, Dict
import base64
import hashlib
import json

from boto3.dynamodb.conditions import Attr
import botocore.exceptions
from cryptography.fernet import Fernet

TOKEN_FIELDS = ('access_token', 'refresh_token', 'id_token', 'expires_in', 'token_type')


class SingleSignOnStateDAO:
    # how long a sign-in has to come back from the identity provider and be redeemed
    STATE_SECONDS = 10 * 60

    def __init__(self, context: SocaContext, logger=None):
        self.context = context
        if logger is not None:
            self.logger = logger
        else:
            self.logger = context.logger('single-sign-on-state-dao')
        self.table = None

    def get_table_name(self) -> str:
        return f'{self.context.cluster_name()}.accounts.sso-state'

    def initialize(self):
        self.context.aws_util().dynamodb_create_table(
            create_table_request={
                'TableName': self.get_table_name(),
                'AttributeDefinitions': [
                    {'AttributeName': 'state', 'AttributeType': 'S'}
                ],
                'KeySchema': [{'AttributeName': 'state', 'KeyType': 'HASH'}],
                'BillingMode': 'PAY_PER_REQUEST',
            },
            wait=True,
            ttl=True,
            ttl_attribute_name='ttl',
        )
        self.table = self.context.aws().dynamodb_table().Table(self.get_table_name())

    @staticmethod
    def _token_cipher(browser_key: str) -> Fernet:
        # the browser alone holds the key: the row has another hash of it, which opens nothing
        digest = hashlib.sha256(f'idea-sso-tokens:{browser_key}'.encode()).digest()
        return Fernet(base64.urlsafe_b64encode(digest))

    @classmethod
    def convert_from_db(cls, sso_state: Dict, browser_key: str) -> AuthResult:
        sealed = Utils.get_value_as_string('sealed_tokens', sso_state)
        if sealed is None:
            # finished by a replica of the release before, still running during an upgrade
            tokens = {name: sso_state.get(name) for name in TOKEN_FIELDS}
        else:
            opened = cls._token_cipher(browser_key).decrypt(sealed.encode())
            tokens = json.loads(opened)
        return AuthResult(**tokens)

    def create_sso_state(self, sso_state: Dict) -> Dict:
        state = Utils.get_value_as_string('state', sso_state)
        if Utils.is_empty(state):
            raise exceptions.invalid_params('state is required')

        created_state = {
            **sso_state,
            # DynamoDB expires rows by epoch seconds
            'ttl': Utils.current_time() + self.STATE_SECONDS,
            'created_on': Utils.current_time_ms(),
            'updated_on': Utils.current_time_ms(),
        }
        self.table.put_item(
            Item=created_state, ConditionExpression=Attr('state').not_exists()
        )
        return created_state

    def save_tokens(self, state: str, browser_key: str, auth: AuthResult) -> None:
        """
        Keeps a finished sign-in's tokens until the browser redeems them, encrypted with the
        browser's own key: reading the table gives no one a session.
        """
        tokens = json.dumps({name: getattr(auth, name) for name in TOKEN_FIELDS})
        self.table.update_item(
            Key={'state': state},
            ConditionExpression=Attr('state').eq(state),
            UpdateExpression='SET sealed_tokens = :tokens, updated_on = :now',
            ExpressionAttributeValues={
                ':tokens': self._token_cipher(browser_key)
                .encrypt(tokens.encode())
                .decode(),
                ':now': Utils.current_time_ms(),
            },
        )

    def get_sso_state(self, state: str) -> Optional[Dict]:
        if Utils.is_empty(state):
            raise exceptions.invalid_params('state is required')
        result = self.table.get_item(Key={'state': state})
        return Utils.get_value_as_dict('Item', result)

    def claim_sso_state(self, state: str, browser_key_hash: str) -> Optional[Dict]:
        """
        Takes the one-time values out of a started sign-in and returns the row as it was,
        once: only when it holds them, has not expired and was started by the browser whose
        key hashes to browser_key_hash.
        :return: None when any of those is not so, or another request claimed it first
        """
        try:
            result = self.table.update_item(
                Key={'state': state},
                ConditionExpression=Attr('browser_key_hash').eq(browser_key_hash)
                & Attr('nonce').exists()
                & Attr('code_verifier').exists()
                & Attr('ttl').gt(Utils.current_time()),
                UpdateExpression='REMOVE nonce, code_verifier',
                ReturnValues='ALL_OLD',
            )
        except botocore.exceptions.ClientError as e:
            if e.response['Error']['Code'] == 'ConditionalCheckFailedException':
                return None
            raise
        return Utils.get_value_as_dict('Attributes', result)

    def claim_hosted_sso_state(
        self, state: str, browser_key_hash: str
    ) -> Optional[Dict]:
        """
        Marks a hosted sign-in state as used and returns the row as it was, once:
        only when it is not a direct OIDC state, has not already been claimed or
        completed, has not expired, and was started by the browser whose key
        hashes to browser_key_hash.
        :return: None when any of those is not so, or another request claimed it first
        """
        if Utils.is_empty(state) or Utils.is_empty(browser_key_hash):
            return None
        try:
            result = self.table.update_item(
                Key={'state': state},
                ConditionExpression=Attr('browser_key_hash').eq(browser_key_hash)
                & Attr('direct').not_exists()
                & Attr('claimed').not_exists()
                & Attr('access_token').not_exists()
                & Attr('sealed_tokens').not_exists()
                & Attr('ttl').gt(Utils.current_time()),
                UpdateExpression='SET claimed = :claimed',
                ExpressionAttributeValues={':claimed': True},
                ReturnValues='ALL_OLD',
            )
        except botocore.exceptions.ClientError as e:
            if e.response['Error']['Code'] == 'ConditionalCheckFailedException':
                return None
            raise
        return Utils.get_value_as_dict('Attributes', result)

    def redeem_sso_state(self, state: str, browser_key_hash: str) -> Optional[Dict]:
        """
        Deletes the state and returns what it held, once: only when it has tokens, has
        not expired and was started by the browser whose key hashes to browser_key_hash.
        :return: None when any of those is not so, or another call redeemed it first
        """
        if Utils.is_empty(state) or Utils.is_empty(browser_key_hash):
            return None
        try:
            result = self.table.delete_item(
                Key={'state': state},
                ConditionExpression=Attr('browser_key_hash').eq(browser_key_hash)
                & (Attr('sealed_tokens').exists() | Attr('access_token').exists())
                & Attr('ttl').gt(Utils.current_time()),
                ReturnValues='ALL_OLD',
            )
        except botocore.exceptions.ClientError as e:
            if e.response['Error']['Code'] == 'ConditionalCheckFailedException':
                return None
            raise
        return Utils.get_value_as_dict('Attributes', result)
