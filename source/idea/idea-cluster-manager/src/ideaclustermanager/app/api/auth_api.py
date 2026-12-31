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

from ideasdk.api import BaseAPI, ApiInvocationContext
from ideadatamodel.auth import (
    CreateApiTokenRequest,
    ListApiTokensRequest,
    DeleteApiTokenRequest,
    DeleteApiTokenResult,
    GetUserResult,
    UpdateMyPreferencesRequest,
    UpdateMyPreferencesResult,
    InitiateAuthRequest,
    RespondToAuthChallengeRequest,
    ForgotPasswordRequest,
    ForgotPasswordResult,
    ChangePasswordRequest,
    ChangePasswordResult,
    ConfirmForgotPasswordRequest,
    ConfirmForgotPasswordResult,
    GetGroupResult,
    AddUserToGroupRequest,
    AddUserToGroupResult,
    RemoveUserFromGroupRequest,
    RemoveUserFromGroupResult,
    ListUsersInGroupRequest,
    GetUserPrivateKeyRequest,
    GetUserPrivateKeyResult,
    SignOutRequest,
    SignOutResult,
    GlobalSignOutRequest,
    GlobalSignOutResult,
    IssueServiceTokenRequest,
)
from ideadatamodel import User, exceptions
from ideasdk.utils import Utils

import ideaclustermanager
from ideaclustermanager.app.accounts.user_home_directory import UserHomeDirectory


class AuthAPI(BaseAPI):
    def __init__(self, context: ideaclustermanager.AppContext):
        self.context = context

    @staticmethod
    def _signed_in_user_only(context: ApiInvocationContext):
        # a token expires so it must be replaced by a signed-in user; a leaked token
        # must not mint a longer one or revoke its siblings.
        if not context.is_authenticated_user() or context.get_authorization().token_id:
            raise exceptions.unauthorized_access()

    def create_api_token(self, context: ApiInvocationContext):
        self._signed_in_user_only(context)
        request = context.get_request_payload_as(CreateApiTokenRequest)
        # a session token still inside its hour after the account's tokens were ended
        # must not mint a token that outlives it
        # auth_time: when the person signed in, which a token refresh does not renew
        decoded = context.get_decoded_token() or {}
        signed_in_at = decoded.get('auth_time', decoded.get('iat'))
        if signed_in_at is None:
            raise exceptions.unauthorized_access()
        context.success(
            self.context.token_service.create_api_token(
                context.get_username(), request, signed_in_at=signed_in_at
            )
        )

    def list_api_tokens(self, context: ApiInvocationContext):
        if not context.is_authenticated_user():
            raise exceptions.unauthorized_access()
        request = context.get_request_payload_as(ListApiTokensRequest)
        username = request.username or context.get_username()
        if username != context.get_username() and not context.is_administrator():
            raise exceptions.unauthorized_access()
        context.success(self.context.token_service.list_api_tokens(username))

    def delete_api_token(self, context: ApiInvocationContext):
        self._signed_in_user_only(context)
        request = context.get_request_payload_as(DeleteApiTokenRequest)
        self.context.token_service.delete_api_token(
            request.token_id, context.get_username(), context.is_administrator()
        )
        context.success(DeleteApiTokenResult())

    @staticmethod
    def _client_address(context: ApiInvocationContext):
        # the sign-in page's limits count per client address, which the server records
        # on the invocation; without one only the per-username bound applies
        return getattr(context, 'client_address', None)

    def initiate_auth(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(InitiateAuthRequest)
        result = self.context.accounts.initiate_auth(
            request, self._client_address(context)
        )
        context.success(result)

    def issue_service_token(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(IssueServiceTokenRequest)
        result = self.context.accounts.issue_service_token(
            request, self._client_address(context)
        )
        context.success(result)

    def respond_to_auth_challenge(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(RespondToAuthChallengeRequest)
        result = self.context.accounts.respond_to_auth_challenge(
            request, self._client_address(context)
        )
        context.success(result)

    def forgot_password(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(ForgotPasswordRequest)
        self.context.accounts.forgot_password(
            request.username, self._client_address(context)
        )
        context.success(ForgotPasswordResult())

    def confirm_forgot_password(self, context: ApiInvocationContext):
        request = context.get_request_payload_as(ConfirmForgotPasswordRequest)
        self.context.accounts.confirm_forgot_password(
            request.username,
            request.password,
            request.confirmation_code,
            self._client_address(context),
        )
        context.success(ConfirmForgotPasswordResult())

    def change_password(self, context: ApiInvocationContext):
        username = context.get_username()
        if Utils.is_empty(username):
            raise exceptions.unauthorized_access()

        request = context.get_request_payload_as(ChangePasswordRequest)
        self.context.accounts.change_password(
            context.access_token,
            username,
            request.old_password,
            request.new_password,
            source=self._client_address(context),
        )

        context.success(ChangePasswordResult())

    def get_user(self, context: ApiInvocationContext):
        username = context.get_username()
        if Utils.is_empty(username):
            raise exceptions.unauthorized_access()

        user = self.context.accounts.get_user(username)
        context.success(GetUserResult(user=user))

    def get_user_group(self, context: ApiInvocationContext):
        username = context.get_username()
        if Utils.is_empty(username):
            raise exceptions.unauthorized_access()

        group_name = self.context.accounts.group_name_helper.get_user_group(username)
        group = self.context.accounts.get_group(group_name)
        context.success(GetGroupResult(group=group))

    def add_user_to_group(self, context: ApiInvocationContext):
        username = context.get_username()
        if Utils.is_empty(username):
            raise exceptions.unauthorized_access()

        group_name = self.context.accounts.group_name_helper.get_user_group(username)

        request = context.get_request_payload_as(AddUserToGroupRequest)
        self.context.accounts.add_users_to_group(request.usernames, group_name)

        context.success(AddUserToGroupResult())

    def remove_user_from_group(self, context: ApiInvocationContext):
        username = context.get_username()
        if Utils.is_empty(username):
            raise exceptions.unauthorized_access()

        group_name = self.context.accounts.group_name_helper.get_user_group(username)

        request = context.get_request_payload_as(RemoveUserFromGroupRequest)
        self.context.accounts.remove_users_from_group(request.usernames, group_name)

        context.success(RemoveUserFromGroupResult())

    def sign_out(self, context: ApiInvocationContext):
        if not context.is_authenticated():
            raise exceptions.unauthorized_access()

        request = context.get_request_payload_as(SignOutRequest)
        self.context.accounts.sign_out(
            refresh_token=request.refresh_token,
            sso_auth=Utils.get_as_bool(request.sso_auth, False),
        )

        context.success(SignOutResult())

    def global_sign_out(self, context: ApiInvocationContext):
        self._signed_in_user_only(context)

        request = context.get_request_payload_as(GlobalSignOutRequest)
        if (
            Utils.is_not_empty(request.username)
            and request.username != context.get_username()
        ):
            raise exceptions.unauthorized_access()

        self.context.accounts.global_sign_out(username=context.get_username())

        context.success(GlobalSignOutResult())

    def get_user_private_key(self, context: ApiInvocationContext):
        if not context.is_authorized_user():
            raise exceptions.unauthorized_access()

        request = context.get_request_payload_as(GetUserPrivateKeyRequest)
        key_format = request.key_format
        platform = request.platform

        user = self.context.accounts.get_user(context.get_username())
        # a token stays valid for its hour after the account is disabled
        if not user.enabled:
            raise exceptions.unauthorized_access()
        if not context.get_authorization().token_id:
            # a session from before the account's sessions ended, or before the name
            # was given to this account, gets none of its key
            self.context.accounts.session_signed_in_ms(
                context.get_username(), context.get_decoded_token()
            )
        home_dir = UserHomeDirectory(self.context, user)

        key_name = home_dir.get_key_name(key_format)
        key_material = home_dir.get_key_material(key_format, platform)

        context.success(
            GetUserPrivateKeyResult(name=key_name, key_material=key_material)
        )

    @staticmethod
    def _member_view(user: User) -> User:
        # what the portal's people pickers use: the name and email to show, and the
        # admin flag and module groups that decide who may be given a desktop
        return User(
            username=user.username,
            email=user.email,
            enabled=user.enabled,
            sudo=user.sudo,
            additional_groups=[
                group
                for group in user.additional_groups or []
                if group.endswith('-module-group')
            ],
        )

    def list_users_in_group(self, context: ApiInvocationContext):
        # people only: the services list group members through Accounts.ListUsersInGroup
        if not context.is_authenticated_user():
            raise exceptions.unauthorized_access()
        request = context.get_request_payload_as(ListUsersInGroupRequest)
        result = self.context.accounts.list_users_in_group(request)
        if not context.is_administrator():
            result = result.model_copy(
                update={
                    'listing': [
                        user
                        if user.username == context.get_username()
                        else self._member_view(user)
                        for user in result.listing or []
                    ]
                }
            )
        context.success(result)

    def update_my_preferences(self, context: ApiInvocationContext):
        # The signed-in user's own record only: the username comes from the token.
        if not context.is_authorized_user():
            raise exceptions.unauthorized_access()
        request = context.get_request_payload_as(UpdateMyPreferencesRequest)
        user = self.context.accounts.update_my_preferences(
            context.get_username(), request.landing_page
        )
        context.success(UpdateMyPreferencesResult(user=user))

    def invoke(self, context: ApiInvocationContext):
        namespace = context.namespace
        if namespace == 'Auth.CreateApiToken':
            self.create_api_token(context)
        elif namespace == 'Auth.ListApiTokens':
            self.list_api_tokens(context)
        elif namespace == 'Auth.DeleteApiToken':
            self.delete_api_token(context)
        elif namespace == 'Auth.GlobalSignOut':
            self.global_sign_out(context)
        elif namespace == 'Auth.UpdateMyPreferences':
            self.update_my_preferences(context)
        elif namespace == 'Auth.SignOut':
            self.sign_out(context)
        elif namespace == 'Auth.InitiateAuth':
            self.initiate_auth(context)
        elif namespace == 'Auth.IssueServiceToken':
            self.issue_service_token(context)
        elif namespace == 'Auth.RespondToAuthChallenge':
            self.respond_to_auth_challenge(context)
        elif namespace == 'Auth.ForgotPassword':
            self.forgot_password(context)
        elif namespace == 'Auth.ConfirmForgotPassword':
            self.confirm_forgot_password(context)
        elif namespace == 'Auth.ChangePassword':
            self.change_password(context)
        elif namespace == 'Auth.GetUser':
            self.get_user(context)
        elif namespace == 'Auth.GetGroup':
            self.get_user_group(context)
        elif namespace == 'Auth.AddUserToGroup':
            self.add_user_to_group(context)
        elif namespace == 'Auth.RemoveUserFromGroup':
            self.remove_user_from_group(context)
        elif namespace == 'Auth.GetUserPrivateKey':
            self.get_user_private_key(context)
        elif namespace == 'Auth.ListUsersInGroup':
            self.list_users_in_group(context)
