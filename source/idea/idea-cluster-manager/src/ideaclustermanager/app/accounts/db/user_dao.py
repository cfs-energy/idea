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
import logging

import botocore.exceptions

from ideasdk.utils import Utils
from ideadatamodel import ListUsersRequest, ListUsersResult, SocaPaginator, User
from ideasdk.context import SocaContext

from ideaclustermanager.app.accounts.auth_utils import AuthUtils
from ideaclustermanager.app.accounts.cognito_user_pool import CognitoUserPool

from typing import Optional, Dict
from boto3.dynamodb.conditions import Attr


class UserDAO:
    def __init__(self, context: SocaContext, user_pool: CognitoUserPool, logger=None):
        self.context = context
        if logger is not None:
            self.logger = logger
        else:
            self.logger = context.logger('user-dao')
        self.user_pool = user_pool
        self.table = None

    def get_table_name(self) -> str:
        return f'{self.context.cluster_name()}.accounts.users'

    def initialize(self):
        self.context.aws_util().dynamodb_create_table(
            create_table_request={
                'TableName': self.get_table_name(),
                'AttributeDefinitions': [
                    {'AttributeName': 'username', 'AttributeType': 'S'}
                ],
                'KeySchema': [{'AttributeName': 'username', 'KeyType': 'HASH'}],
                'BillingMode': 'PAY_PER_REQUEST',
            },
            wait=True,
        )
        self.table = self.context.aws().dynamodb_table().Table(self.get_table_name())

    def convert_from_db(self, user: Dict) -> User:
        user_entry = User(
            **{
                'last_task_failure': Utils.get_value_as_dict('last_task_failure', user),
                'username': Utils.get_value_as_string('username', user),
                'email': Utils.get_value_as_string('email', user),
                'uid': Utils.get_value_as_int('uid', user),
                'gid': Utils.get_value_as_int('gid', user),
                'group_name': Utils.get_value_as_string('group_name', user),
                'login_shell': Utils.get_value_as_string('login_shell', user),
                'home_dir': Utils.get_value_as_string('home_dir', user),
                'sudo': Utils.get_value_as_bool('sudo', user),
                'enabled': Utils.get_value_as_bool('enabled', user),
                'password_last_set': Utils.get_value_as_int('password_last_set', user),
                'password_max_age': Utils.get_value_as_int('password_max_age', user),
                'additional_groups': Utils.get_value_as_list('additional_groups', user),
                'created_on': Utils.get_value_as_int('created_on', user),
                'updated_on': Utils.get_value_as_int('updated_on', user),
                'landing_page': Utils.get_value_as_string('landing_page', user),
                'instance_type_exceptions': user.get('instance_type_exceptions'),
            }
        )

        # The Cognito status lookup was removed for performance considerations
        # over multiple/looped API calls for bulk users. This takes place on
        # singleton lookups/get_user.

        return user_entry

    @staticmethod
    def convert_to_db(user: User) -> Dict:
        db_user = {'username': user.username}
        if user.email is not None:
            db_user['email'] = user.email
        if user.uid is not None:
            db_user['uid'] = user.uid
        if user.gid is not None:
            db_user['gid'] = user.gid
        if user.group_name is not None:
            db_user['group_name'] = user.group_name
        if user.login_shell is not None:
            db_user['login_shell'] = user.login_shell
        if user.home_dir is not None:
            db_user['home_dir'] = user.home_dir
        if user.sudo is not None:
            db_user['sudo'] = user.sudo
        if user.enabled is not None:
            db_user['enabled'] = user.enabled
        if user.password_last_set is not None:
            db_user['password_last_set'] = int(
                user.password_last_set.timestamp() * 1000
            )
        if user.password_max_age is not None:
            db_user['password_max_age'] = int(user.password_max_age)
        if user.additional_groups is not None:
            db_user['additional_groups'] = user.additional_groups
        if user.landing_page is not None:
            db_user['landing_page'] = user.landing_page
        if user.instance_type_exceptions is not None:
            db_user['instance_type_exceptions'] = user.instance_type_exceptions

        return db_user

    def create_user(self, user: Dict) -> Dict:
        username = Utils.get_value_as_string('username', user)
        username = AuthUtils.sanitize_username(username)

        created_user = {
            **user,
            'username': username,
            'created_on': Utils.current_time_ms(),
            'updated_on': Utils.current_time_ms(),
        }

        self.table.put_item(
            Item=created_user, ConditionExpression=Attr('username').not_exists()
        )
        return created_user

    def get_user(self, username: str) -> Optional[Dict]:
        username = AuthUtils.sanitize_username(username)
        _lu_start = Utils.current_time_ms()
        result = self.table.get_item(Key={'username': username}, ConsistentRead=True)
        _lu_stop = Utils.current_time_ms()
        if self.logger.isEnabledFor(logging.DEBUG):
            self.logger.debug(
                f'user_lookup: Took {_lu_stop - _lu_start}ms : {Utils.get_value_as_dict("Item", result)}'
            )
        return Utils.get_value_as_dict('Item', result)

    def update_user(self, user: Dict) -> Dict:
        username = Utils.get_value_as_string('username', user)
        username = AuthUtils.sanitize_username(username)
        user['updated_on'] = Utils.current_time_ms()

        update_expression_tokens = []
        expression_attr_names = {}
        expression_attr_values = {}

        for key, value in user.items():
            if key in ('username', 'created_on'):
                continue
            update_expression_tokens.append(f'#{key} = :{key}')
            expression_attr_names[f'#{key}'] = key
            expression_attr_values[f':{key}'] = value

        result = self.table.update_item(
            Key={'username': username},
            ConditionExpression=Attr('username').eq(username),
            UpdateExpression='SET ' + ', '.join(update_expression_tokens),
            ExpressionAttributeNames=expression_attr_names,
            ExpressionAttributeValues=expression_attr_values,
            ReturnValues='ALL_NEW',
        )

        updated_user = result['Attributes']
        updated_user['username'] = username
        return updated_user

    def link_sso_identity(self, username: str, issuer: str, subject: str) -> bool:
        """
        records who signs in as this account at the identity provider, once. a link made
        under another issuer is replaced: the cluster has moved to a new provider since.
        :return: False when the account is linked to someone else at this issuer
        """
        identity = f'{issuer}#{subject}'
        linked = Attr('sso_identity')
        try:
            self.table.update_item(
                Key={'username': AuthUtils.sanitize_username(username)},
                ConditionExpression=Attr('username').exists()
                & (linked.eq(identity) | ~linked.begins_with(f'{issuer}#')),
                UpdateExpression='SET sso_identity = :identity',
                ExpressionAttributeValues={':identity': identity},
            )
        except botocore.exceptions.ClientError as e:
            if e.response['Error']['Code'] == 'ConditionalCheckFailedException':
                return False
            raise
        return True

    def delete_user(self, username: str):
        username = AuthUtils.sanitize_username(username)
        self.table.delete_item(Key={'username': username})

    def list_users(self, request: ListUsersRequest) -> ListUsersResult:
        scan_request = {}

        cursor = request.cursor
        last_evaluated_key = None
        if Utils.is_not_empty(cursor):
            last_evaluated_key = Utils.from_json(Utils.base64_decode(cursor))
        if last_evaluated_key is not None:
            scan_request['ExclusiveStartKey'] = last_evaluated_key

        scan_filter = None
        if Utils.is_not_empty(request.filters):
            scan_filter = {}
            for filter_ in request.filters:
                if filter_.eq is not None:
                    scan_filter[filter_.key] = {
                        'AttributeValueList': [filter_.eq],
                        'ComparisonOperator': 'EQ',
                    }
                if filter_.like is not None:
                    scan_filter[filter_.key] = {
                        'AttributeValueList': [filter_.like],
                        'ComparisonOperator': 'CONTAINS',
                    }
        if scan_filter is not None:
            scan_request['ScanFilter'] = scan_filter

        _scan_start = Utils.current_time_ms()
        db_users = Utils.scan_all(self.table, scan_request)
        _scan_end = Utils.current_time_ms()

        if self.logger.isEnabledFor(logging.DEBUG):
            self.logger.debug(
                f'DDB Table scan took {_scan_end - _scan_start}ms for {len(db_users)} users'
            )

        users = []

        _idp_start = Utils.current_time_ms()
        for db_user in db_users:
            user = self.convert_from_db(db_user)
            users.append(user)
        _idp_end = Utils.current_time_ms()

        if self.logger.isEnabledFor(logging.DEBUG):
            self.logger.debug(
                f'User status took {_idp_end - _idp_start}ms for {len(users)} users'
            )

        return ListUsersResult(listing=users, paginator=SocaPaginator())
