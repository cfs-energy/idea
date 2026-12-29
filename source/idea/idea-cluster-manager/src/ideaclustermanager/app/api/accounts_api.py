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

from ideaclustermanager.app.accounts.account_reconciler import ReconcileUsersRequest
from ideaclustermanager.app.accounts.auth_utils import AuthUtils
from ideaclustermanager.app.accounts.user_home_directory import UserHomeDirectory
from ideasdk.api import BaseAPI, ApiInvocationContext
from ideadatamodel.auth import (
    RepairHomeOwnershipRequest,
    RepairHomeOwnershipResult,
    CreateUserRequest,
    CreateUserResult,
    GetUserRequest,
    GetUserResult,
    ModifyUserRequest,
    ModifyUserResult,
    EnableUserRequest,
    EnableUserResult,
    DisableUserRequest,
    DisableUserResult,
    DeleteUserRequest,
    DeleteUserResult,
    ListUsersRequest,
    ResetPasswordRequest,
    ResetPasswordResult,
    CreateGroupRequest,
    CreateGroupResult,
    ModifyGroupRequest,
    ModifyGroupResult,
    DeleteGroupRequest,
    DeleteGroupResult,
    EnableGroupRequest,
    EnableGroupResult,
    DisableGroupRequest,
    DisableGroupResult,
    GetGroupRequest,
    GetGroupResult,
    ListGroupsRequest,
    AddUserToGroupRequest,
    AddUserToGroupResult,
    RemoveUserFromGroupRequest,
    RemoveUserFromGroupResult,
    ListUsersInGroupRequest,
    AddSudoUserRequest,
    AddSudoUserResult,
    RemoveSudoUserRequest,
    GlobalSignOutRequest,
    GlobalSignOutResult,
    OpenLocalSignInRequest,
    CloseLocalSignInRequest,
)
from ideadatamodel import constants, exceptions
from ideasdk.auth.token_service import ApiAuthorizationType
from ideasdk.utils import Utils, GroupNameHelper

import re

import ideaclustermanager

# a group name IDEA writes to the directory: the portal's set, with the dot and
# underscore that personal group names carry from usernames
GROUP_NAME_PATTERN = r'[a-z0-9][a-z0-9._-]{2,}'


class AccountsAPI(BaseAPI):
    def __init__(self, context: ideaclustermanager.AppContext):
        self.context = context

        self.SCOPE_WRITE = f'{self.context.module_id()}/write'
        self.SCOPE_READ = f'{self.context.module_id()}/read'

        self.acl = {
            'Accounts.RepairHomeOwnership': {
                'scope': self.SCOPE_WRITE,
                'method': self.repair_home_ownership,
            },
            'Accounts.ReconcileUsers': {
                'scope': self.SCOPE_WRITE,
                'method': self.reconcile_users,
            },
            'Accounts.CreateUser': {
                'scope': self.SCOPE_WRITE,
                'method': self.create_user,
            },
            'Accounts.GetUser': {'scope': self.SCOPE_READ, 'method': self.get_user},
            'Accounts.ModifyUser': {
                'scope': self.SCOPE_WRITE,
                'method': self.modify_user,
            },
            'Accounts.ListUsers': {'scope': self.SCOPE_READ, 'method': self.list_users},
            'Accounts.EnableUser': {
                'scope': self.SCOPE_WRITE,
                'method': self.enable_user,
            },
            'Accounts.DisableUser': {
                'scope': self.SCOPE_WRITE,
                'method': self.disable_user,
            },
            'Accounts.DeleteUser': {
                'scope': self.SCOPE_WRITE,
                'method': self.delete_user,
            },
            'Accounts.CreateGroup': {
                'scope': self.SCOPE_WRITE,
                'method': self.create_group,
            },
            'Accounts.GetGroup': {'scope': self.SCOPE_READ, 'method': self.get_group},
            'Accounts.ModifyGroup': {
                'scope': self.SCOPE_WRITE,
                'method': self.modify_group,
            },
            'Accounts.EnableGroup': {
                'scope': self.SCOPE_WRITE,
                'method': self.enable_group,
            },
            'Accounts.DisableGroup': {
                'scope': self.SCOPE_WRITE,
                'method': self.disable_group,
            },
            'Accounts.DeleteGroup': {
                'scope': self.SCOPE_WRITE,
                'method': self.delete_group,
            },
            'Accounts.AddUserToGroup': {
                'scope': self.SCOPE_WRITE,
                'method': self.add_user_to_group,
            },
            'Accounts.RemoveUserFromGroup': {
                'scope': self.SCOPE_WRITE,
                'method': self.remove_user_from_group,
            },
            'Accounts.ListGroups': {
                'scope': self.SCOPE_READ,
                'method': self.list_groups,
            },
            'Accounts.ListUsersInGroup': {
                'scope': self.SCOPE_READ,
                'method': self.list_users_in_group,
            },
            'Accounts.AddSudoUser': {
                'scope': self.SCOPE_WRITE,
                'method': self.add_sudo_user,
            },
            'Accounts.RemoveSudoUser': {
                'scope': self.SCOPE_WRITE,
                'method': self.remove_sudo_user,
            },
            'Accounts.GlobalSignOut': {
                'scope': self.SCOPE_WRITE,
                'method': self.global_sign_out,
            },
            'Accounts.ResetPassword': {
                'scope': self.SCOPE_WRITE,
                'method': self.reset_password,
            },
            'Accounts.OpenLocalSignIn': {
                'scope': self.SCOPE_WRITE,
                'method': self.open_local_sign_in,
            },
            'Accounts.CloseLocalSignIn': {
                'scope': self.SCOPE_WRITE,
                'method': self.close_local_sign_in,
            },
        }

    @property
    def token_service(self):
        return self.context.token_service

    def is_applicable(self, context: ApiInvocationContext, scope: str) -> bool:
        decoded_token = context.get_decoded_token()

        admin_group = (
            self.context.user_pool.admin_group_name
            if self.context.user_pool is not None
            else GroupNameHelper(self.context).get_cluster_administrators_group()
        )
        groups = Utils.get_value_as_list('cognito:groups', decoded_token)
        if Utils.is_not_empty(groups) and admin_group in groups:
            return True

        token_scope = Utils.get_value_as_string('scope', decoded_token)
        if Utils.is_empty(token_scope):
            return False
        return scope in token_scope.split(' ')

    def repair_home_ownership(self, context: ApiInvocationContext):
        if not context.is_administrator():
            raise exceptions.unauthorized_access()
        request = context.get_request_payload_as(RepairHomeOwnershipRequest)
        user = self.context.accounts.get_user(request.username)
        home = UserHomeDirectory(self.context, user)
        home.validate_ownership()
        if request.dry_run:
            context.success(home.repair_ownership(dry_run=True))
            return
        task_name = 'accounts.repair-home-ownership'
        self.context.accounts.task_manager.send(
            task_name=task_name,
            payload={'username': user.username, 'dry_run': False},
            message_group_id=user.username,
        )
        context.success(
            RepairHomeOwnershipResult(
                username=user.username, dry_run=False, queued=True, task_name=task_name
            )
        )

    def reconcile_users(self, context: ApiInvocationContext):
        if not context.is_administrator():
            raise exceptions.unauthorized_access()
        request = context.get_request_payload_as(ReconcileUsersRequest)
        if request.override_max_disable_fraction:
            self.context.logger().warning(
                f'account reconciliation cap override requested by {context.get_username()} (dry_run={request.dry_run})'
            )
        context.success(
            self.context.accounts.reconciler.run_once(
                dry_run=request.dry_run,
                override_max_disable_fraction=request.override_max_disable_fraction,
            )
        )

    def create_user(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(CreateUserRequest)
        if Utils.is_empty(request.user):
            raise exceptions.invalid_params('user is required')

        email_verified = Utils.get_as_bool(request.email_verified, False)
        # joining a privileged group at creation is joining it, and needs the same right
        for group_name in Utils.get_as_list(request.user.additional_groups, default=[]):
            self.check_group_membership_authorization(context, group_name)
        self.check_explicit_ids(context, request.user.uid, request.user.gid)
        username = AuthUtils.sanitize_username(request.user.username)
        if (
            not context.is_administrator()
            and Utils.is_not_empty(username)
            and not self.context.ldap_client.is_readonly()
            and self.context.ldap_client.is_existing_user(username)
        ):
            # creating takes the entry over: its password and ids are rewritten
            raise exceptions.unauthorized_access(
                f'{username} already exists in the directory. Only an administrator '
                'can create an account for an existing directory entry.'
            )

        created_user = self.context.accounts.create_user(request.user, email_verified)
        context.success(CreateUserResult(user=created_user))

    def get_user(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(GetUserRequest)
        user = self.context.accounts.get_user(request.username)
        context.success(GetUserResult(user=user))

    def modify_user(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(ModifyUserRequest)
        email_verified = Utils.get_as_bool(request.email_verified, False)
        user = self.context.accounts.modify_user(request.user, email_verified)
        context.success(ModifyUserResult(user=user))

    def _is_protected_administrator_user(self, username: str) -> bool:
        normalized = AuthUtils.sanitize_username(username)
        if Utils.is_empty(normalized):
            return False
        if self.context.accounts.is_cluster_administrator(normalized):
            return True
        user = self.context.accounts.user_dao.get_user(normalized)
        if not isinstance(user, dict):
            return False
        if Utils.get_value_as_bool('sudo', user, False):
            return True
        admin_group = (
            GroupNameHelper(self.context)
            .get_cluster_administrators_group()
            .strip()
            .lower()
        )
        additional = {
            g.strip().lower()
            for g in Utils.get_value_as_list('additional_groups', user, [])
            if isinstance(g, str)
        }
        return admin_group in additional

    def check_target_administrator_authorization(
        self, context: ApiInvocationContext, username: str
    ):
        if context.is_administrator():
            return
        if self._is_protected_administrator_user(username):
            raise exceptions.unauthorized_access()

    def enable_user(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(EnableUserRequest)
        self.check_target_administrator_authorization(context, request.username)
        self.context.accounts.enable_user(request.username)
        context.success(EnableUserResult())

    def disable_user(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(DisableUserRequest)
        self.check_target_administrator_authorization(context, request.username)
        self.context.accounts.disable_user(request.username)
        context.success(DisableUserResult())

    def delete_user(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(DeleteUserRequest)
        self.check_target_administrator_authorization(context, request.username)
        self.context.accounts.delete_user(request.username)
        context.success(DeleteUserResult())

    def list_users(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(ListUsersRequest)
        result = self.context.accounts.list_users(request)
        context.success(result)

    def global_sign_out(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(GlobalSignOutRequest)
        self.check_target_administrator_authorization(context, request.username)
        self.context.accounts.global_sign_out(username=request.username)

        context.success(GlobalSignOutResult())

    def reset_password(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(ResetPasswordRequest)
        self.check_target_administrator_authorization(context, request.username)
        if Utils.is_not_empty(request.password):
            self.context.accounts.reset_password(
                request.username, password=request.password
            )
        else:
            self.context.accounts.reset_password(request.username)
        context.success(ResetPasswordResult())

    def open_local_sign_in(self, context: ApiInvocationContext):
        # only from inside the container: a stolen portal session must not open password sign-in
        if not context.is_unix_domain_socket_invocation():
            raise exceptions.unauthorized_access()
        request = context.get_request_payload_as(OpenLocalSignInRequest)
        actor = context.get_username() or context.invocation_source or 'cli'
        result = self.context.accounts.open_local_sign_in(
            hours=request.hours, actor=actor, public_key=request.public_key
        )
        context.success(result)

    def close_local_sign_in(self, context: ApiInvocationContext):
        if not context.is_unix_domain_socket_invocation():
            raise exceptions.unauthorized_access()
        context.get_request_payload_as(CloseLocalSignInRequest)
        actor = context.get_username() or context.invocation_source or 'cli'
        result = self.context.accounts.close_local_sign_in(actor=actor)
        context.success(result)

    def create_group(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(CreateGroupRequest)
        if request.group is not None:
            # the directory names the group after it: a comma, a case variant or any
            # character outside the portal's set reaches another entry or fails sync
            if not isinstance(request.group.name, str) or not re.fullmatch(
                GROUP_NAME_PATTERN, request.group.name
            ):
                raise exceptions.invalid_params(
                    'group.name must be lowercase letters, digits, ".", "_" and "-", '
                    'at least 3 characters'
                )
            # a row under a privileged group's name would let later calls reach it
            self.check_group_membership_authorization(context, request.group.name)
            self.check_explicit_ids(context, None, request.group.gid)
        created_group = self.context.accounts.create_group(request.group)
        context.success(CreateGroupResult(group=created_group))

    def modify_group(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(ModifyGroupRequest)
        if request.group is not None:
            self.check_group_membership_authorization(context, request.group.name)
        modified_group = self.context.accounts.modify_group(request.group)
        context.success(ModifyGroupResult(group=modified_group))

    def enable_group(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(EnableGroupRequest)
        self.check_group_membership_authorization(context, request.group_name)
        self.context.accounts.enable_group(request.group_name)
        context.success(EnableGroupResult())

    def disable_group(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(DisableGroupRequest)
        self.check_group_membership_authorization(context, request.group_name)
        self.context.accounts.disable_group(request.group_name)
        context.success(DisableGroupResult())

    def delete_group(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(DeleteGroupRequest)
        self.check_group_membership_authorization(context, request.group_name)
        self.context.accounts.delete_group(request.group_name)
        context.success(DeleteGroupResult())

    def get_group(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(GetGroupRequest)
        group = self.context.accounts.get_group(request.group_name)
        context.success(GetGroupResult(group=group))

    def list_groups(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(ListGroupsRequest)
        result = self.context.accounts.list_groups(request)
        context.success(result)

    def check_group_membership_authorization(self, context, group_name):
        """
        who may change a group's members or the group itself: a privileged group
        only an administrator, another module's administrators group only an
        administrator or a cluster manager
        """
        if context.is_administrator():
            return
        names = GroupNameHelper(self.context)
        sudoers = self.context.config().get_string(
            'directoryservice.sudoers.group_name', default=None
        )
        pool_admin = getattr(
            getattr(self.context, 'user_pool', None), 'admin_group_name', None
        )
        # compared as the directory compares names: without case
        privileged = {
            name.strip().lower()
            for name in (
                names.get_cluster_administrators_group(),
                names.get_cluster_managers_group(),
                names.get_cluster_operations_leads_group(),
                sudoers,
                pool_admin if isinstance(pool_admin, str) else None,
            )
            if name
        }
        asked = (group_name or '').strip().lower()
        if asked in privileged:
            raise exceptions.unauthorized_access()
        # protect the personal group of the cluster administrator and any sudo user
        cluster_admin = self.context.config().get_string(
            'cluster.administrator_username', default=None
        )
        if (
            cluster_admin
            and asked
            == names.get_user_group(AuthUtils.sanitize_username(cluster_admin)).lower()
        ):
            raise exceptions.unauthorized_access()
        if asked:
            group = self.context.accounts.group_dao.get_group(asked)
            if (
                isinstance(group, dict)
                and Utils.get_value_as_string('group_type', group)
                == constants.GROUP_TYPE_USER
            ):
                owner = Utils.get_value_as_string('ref', group)
                if owner and self._is_protected_administrator_user(owner):
                    raise exceptions.unauthorized_access()
        own_module = names.get_module_administrators_group(
            module_id=self.context.module_id()
        ).lower()
        if (
            asked.endswith('-administrators-module-group')
            and asked != own_module
            and context.get_authorization().type != ApiAuthorizationType.MANAGER
        ):
            # a module administrator of this module is not one of every module
            raise exceptions.unauthorized_access()

    def check_explicit_ids(self, context: ApiInvocationContext, uid, gid):
        # an id decides whose files an account opens on every host: others are given
        # the next ones in sequence (or the directory's own), and only an administrator
        # names a uid, on every directory. A read-only directory keeps its own group
        # ids, which a group mapped onto it may name.
        if context.is_administrator():
            return
        if uid is not None:
            raise exceptions.unauthorized_access(
                'Only an administrator can choose a user id (uid). Leave it out, or ask '
                'an administrator to create the account.'
            )
        if gid is not None and not self.context.ldap_client.is_readonly():
            raise exceptions.unauthorized_access()

    def add_user_to_group(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(AddUserToGroupRequest)
        self.check_group_membership_authorization(context, request.group_name)
        self.context.accounts.add_users_to_group(request.usernames, request.group_name)
        context.success(AddUserToGroupResult())

    def remove_user_from_group(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(RemoveUserFromGroupRequest)
        self.check_group_membership_authorization(context, request.group_name)
        self.context.accounts.remove_users_from_group(
            request.usernames, request.group_name
        )
        context.success(RemoveUserFromGroupResult())

    def list_users_in_group(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(ListUsersInGroupRequest)
        result = self.context.accounts.list_users_in_group(request)
        context.success(result)

    def add_sudo_user(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(AddSudoUserRequest)
        self.context.accounts.add_sudo_user(request.username)
        user = self.context.accounts.get_user(request.username)
        context.success(AddSudoUserResult(user=user))

    def remove_sudo_user(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(RemoveSudoUserRequest)
        self.context.accounts.remove_sudo_user(request.username)
        user = self.context.accounts.get_user(request.username)
        context.success(AddSudoUserResult(user=user))

    @staticmethod
    def check_sudo_authorization_services(context: ApiInvocationContext):
        """
        only a sudo user should be able to create additional sudo users or perform
        sudo user related operations
        a "manager" user should be able to add new users, but without sudo access
        a sudo user cannot be created using client credentials grant scope. needs a sudo "user" to create a sudo user.
        """

        namespace = context.namespace
        if namespace == 'Accounts.CreateUser':
            payload = context.get_request_payload_as(CreateUserRequest)
            is_sudo_authorization_required = payload.user is not None and Utils.is_true(
                payload.user.sudo
            )
        else:
            is_sudo_authorization_required = namespace in (
                'Accounts.AddSudoUser',
                'Accounts.RemoveSudoUser',
                'Accounts.ModifyUser',
                'Accounts.OpenLocalSignIn',
                'Accounts.CloseLocalSignIn',
            )

        if not is_sudo_authorization_required:
            return

        if context.is_administrator():
            return

        raise exceptions.unauthorized_access()

    def invoke(self, context: ApiInvocationContext):
        namespace = context.namespace

        acl_entry = Utils.get_value_as_dict(namespace, self.acl)
        if acl_entry is None:
            raise exceptions.unauthorized_access()

        # special check only applicable for sudo users related functionality
        self.check_sudo_authorization_services(context)

        acl_entry_scope = Utils.get_value_as_string('scope', acl_entry)
        is_authorized = context.is_authorized(
            elevated_access=True, scopes=[acl_entry_scope]
        )

        if is_authorized:
            acl_entry['method'](context)
        else:
            raise exceptions.unauthorized_access()
