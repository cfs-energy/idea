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

import ideaclustermanager
from ideasdk.api import ApiInvocationContext
from ideasdk.protocols import ApiInvokerProtocol
from ideasdk.auth import TokenService
from ideasdk.utils import Utils
from ideadatamodel.auth import (
    CreateUserRequest,
    InitiateAuthRequest,
    InitiateAuthResult,
    ListUsersResult,
    ListGroupsResult,
    RespondToAuthChallengeRequest,
    RespondToAuthChallengeResult,
    ChangePasswordRequest,
    ConfirmForgotPasswordRequest,
    GetUserPrivateKeyResult,
    SignOutRequest,
    IssueServiceTokenRequest,
    IssueServiceTokenResult,
    OpenLocalSignInResult,
    ResetPasswordRequest,
)
from ideadatamodel.filesystem import ReadFileResult, TailFileResult, SaveFileRequest

from ideasdk.app import SocaAppAPI
from ideasdk.filesystem.filebrowser_api import FileBrowserAPI
from ideaclustermanager.app.api.file_browser_api import ClusterFileBrowserAPI
from ideaclustermanager.app.api.cluster_settings_api import ClusterSettingsAPI
from ideaclustermanager.app.api.analytics_api import AnalyticsAPI
from ideaclustermanager.app.api.projects_api import ProjectsAPI
from ideaclustermanager.app.api.accounts_api import AccountsAPI
from ideaclustermanager.app.api.auth_api import AuthAPI
from ideaclustermanager.app.api.email_templates_api import EmailTemplatesAPI
from ideaclustermanager.app.api.my_costs_api import MyCostsAPI
from ideaclustermanager.app.api.costs_api import CostsAPI
from ideaclustermanager.app.api.reporting_api import ReportingAPI

from ideaclustermanager.app.api.terminal_api import TerminalAPI
from ideaclustermanager.app.api.client_errors_api import ClientErrorsAPI

from typing import Optional, Dict


class ClusterManagerApiInvoker(ApiInvokerProtocol):
    def __init__(self, context: ideaclustermanager.AppContext):
        self._context = context
        self.app_api = SocaAppAPI(context)
        self.file_browser_api = ClusterFileBrowserAPI(context)
        self.cluster_settings_api = ClusterSettingsAPI(context)
        self.analytics_api = AnalyticsAPI(context)
        self.projects_api = ProjectsAPI(context)
        self.auth_api = AuthAPI(context)
        self.accounts_api = AccountsAPI(context)
        self.email_templates_api = EmailTemplatesAPI(context)
        self.my_costs_api = MyCostsAPI(context)
        self.costs_api = CostsAPI(context)
        self.reporting_api = ReportingAPI(context)
        self.terminal_api = TerminalAPI(context)
        self.client_errors_api = ClientErrorsAPI(context)
        self.max_listings_for_logging = 10
        self.auto_truncate_responses = {
            'Accounts.ListUsers': ListUsersResult,
            'Accounts.ListGroups': ListGroupsResult,
        }

    # every namespace a handler answers here: each has its own metric series
    NAMESPACES = (
        frozenset(
            {
                'Accounts.AddSudoUser',
                'Accounts.AddUserToGroup',
                'Accounts.CloseLocalSignIn',
                'Accounts.CreateGroup',
                'Accounts.CreateUser',
                'Accounts.DeleteGroup',
                'Accounts.DeleteUser',
                'Accounts.DisableGroup',
                'Accounts.DisableUser',
                'Accounts.EnableGroup',
                'Accounts.EnableUser',
                'Accounts.GetGroup',
                'Accounts.GetUser',
                'Accounts.GlobalSignOut',
                'Accounts.ListGroups',
                'Accounts.ListUsers',
                'Accounts.ListUsersInGroup',
                'Accounts.ModifyGroup',
                'Accounts.ModifyUser',
                'Accounts.OpenLocalSignIn',
                'Accounts.ReconcileUsers',
                'Accounts.RemoveSudoUser',
                'Accounts.RemoveUserFromGroup',
                'Accounts.RepairHomeOwnership',
                'Accounts.ResetPassword',
                'Analytics.OpenSearchQuery',
                'Auth.AddUserToGroup',
                'Auth.ChangePassword',
                'Auth.ConfirmForgotPassword',
                'Auth.CreateApiToken',
                'Auth.DeleteApiToken',
                'Auth.ForgotPassword',
                'Auth.GetGroup',
                'Auth.GetUser',
                'Auth.GetUserPrivateKey',
                'Auth.GlobalSignOut',
                'Auth.InitiateAuth',
                'Auth.IssueServiceToken',
                'Auth.ListApiTokens',
                'Auth.ListUsersInGroup',
                'Auth.RemoveUserFromGroup',
                'Auth.RespondToAuthChallenge',
                'Auth.SignOut',
                'Auth.UpdateMyPreferences',
                'ClusterSettings.BackfillCostMetrics',
                'ClusterSettings.DescribeInstanceTypes',
                'ClusterSettings.DescribeSettingsCatalog',
                'ClusterSettings.FetchPricingRates',
                'ClusterSettings.GetCostMetricsBackfill',
                'ClusterSettings.GetModuleSettings',
                'ClusterSettings.ListClusterHosts',
                'ClusterSettings.ListClusterModules',
                'ClusterSettings.ListClusterServices',
                'ClusterSettings.UpdateModuleSettings',
                'Costs.GetUserCosts',
                'Costs.GetUserSummary',
                'Costs.ListUserCosts',
                'EmailTemplates.CreateEmailTemplate',
                'EmailTemplates.DeleteEmailTemplate',
                'EmailTemplates.GetEmailTemplate',
                'EmailTemplates.ListEmailTemplates',
                'EmailTemplates.UpdateEmailTemplate',
                'FileBrowser.CancelOperation',
                'FileBrowser.DeleteFolder',
                'FileBrowser.DismissOperation',
                'FileBrowser.GetStorageUsage',
                'FileBrowser.ListOperations',
                'FileBrowser.ListTrash',
                'FileBrowser.RestoreTrash',
                'FileBrowser.StartOperation',
                'FileBrowser.TrashFiles',
                'MyCosts.GetCostTicker',
                'MyCosts.GetCosts',
                'MyCosts.GetInsights',
                'MyCosts.GetInstanceTypeRates',
                'MyCosts.GetSummary',
                'MyCosts.Refresh',
                'Portal.ReportClientError',
                'Projects.CreateProject',
                'Projects.DisableProject',
                'Projects.EnableProject',
                'Projects.GetProject',
                'Projects.GetUserProjects',
                'Projects.ListBedrockUsage',
                'Projects.ListProjects',
                'Projects.UpdateProject',
                'Reporting.ExportCsv',
                'Reporting.GetCapabilities',
                'Reporting.GetInsights',
                'Reporting.GetSummary',
                'Reporting.ListRows',
                'Terminal.CreateTicket',
                'Terminal.ListTargets',
            }
        )
        | FileBrowserAPI.NAMESPACES
        | SocaAppAPI.NAMESPACES
    )

    def get_namespaces(self):
        return self.NAMESPACES

    def get_token_service(self) -> Optional[TokenService]:
        return self._context.token_service

    # noinspection HardcodedPassword
    def get_request_logging_payload(
        self, context: ApiInvocationContext
    ) -> Optional[Dict]:
        namespace = context.namespace
        if namespace and namespace.startswith('Auth.'):
            try:
                return self._request_logging_payload(context)
            except Exception:
                # a payload that does not parse is never logged as sent: it may hold
                # a password, a code or a token in any field
                request = context.get_request(deep_copy=True)
                request['payload'] = {'redacted': True}
                return request
        return self._request_logging_payload(context)

    def _request_logging_payload(self, context: ApiInvocationContext) -> Optional[Dict]:
        namespace = context.namespace

        if namespace.startswith(('Reporting.', 'Terminal.', 'Portal.')):
            request = context.get_request(deep_copy=True)
            request['payload'] = {'redacted': True}
            return request

        if namespace == 'Auth.InitiateAuth':
            request = context.get_request(deep_copy=True)
            payload = context.get_request_payload_as(InitiateAuthRequest)
            if payload.password is not None:
                payload.password = '*****'
            if payload.authorization_code is not None:
                payload.authorization_code = '*****'
            if payload.refresh_token is not None:
                payload.refresh_token = '*****'
            request['payload'] = Utils.to_dict(payload)
            return request
        elif namespace == 'Auth.SignOut':
            request = context.get_request(deep_copy=True)
            payload = context.get_request_payload_as(SignOutRequest)
            payload.refresh_token = '*****'
            request['payload'] = Utils.to_dict(payload)
            return request
        elif namespace == 'Auth.RespondToAuthChallenge':
            request = context.get_request(deep_copy=True)
            payload = context.get_request_payload_as(RespondToAuthChallengeRequest)
            payload.new_password = '*****'
            if payload.session is not None:
                payload.session = '*****'
            request['payload'] = Utils.to_dict(payload)
            return request
        elif namespace == 'Auth.ConfirmForgotPassword':
            request = context.get_request(deep_copy=True)
            payload = context.get_request_payload_as(ConfirmForgotPasswordRequest)
            payload.password = '*****'
            if payload.confirmation_code is not None:
                payload.confirmation_code = '*****'
            request['payload'] = Utils.to_dict(payload)
            return request
        elif namespace == 'Auth.ChangePassword':
            request = context.get_request(deep_copy=True)
            payload = context.get_request_payload_as(ChangePasswordRequest)
            payload.old_password = '*****'
            payload.new_password = '*****'
            request['payload'] = Utils.to_dict(payload)
            return request
        elif namespace == 'Accounts.CreateUser':
            request = context.get_request(deep_copy=True)
            payload = context.get_request_payload_as(CreateUserRequest)
            if payload.user is not None and Utils.is_not_empty(payload.user.password):
                payload.user.password = '*****'
            request['payload'] = Utils.to_dict(payload)
            return request
        elif namespace == 'Accounts.ResetPassword':
            request = context.get_request(deep_copy=True)
            payload = context.get_request_payload_as(ResetPasswordRequest)
            if Utils.is_not_empty(payload.password):
                payload.password = '*****'
            request['payload'] = Utils.to_dict(payload)
            return request
        elif namespace == 'Auth.IssueServiceToken':
            request = context.get_request(deep_copy=True)
            payload = context.get_request_payload_as(IssueServiceTokenRequest)
            if payload.client_secret is not None:
                payload.client_secret = '*****'
            request['payload'] = Utils.to_dict(payload)
            return request
        elif namespace == 'FileBrowser.SaveFile':
            request = context.get_request(deep_copy=True)
            payload = context.get_request_payload_as(SaveFileRequest)
            if payload.content is not None and Utils.is_not_empty(payload.content):
                payload.content = '*****'
            request['payload'] = Utils.to_dict(payload)
            return request

    def get_response_logging_payload(
        self, context: ApiInvocationContext
    ) -> Optional[Dict]:
        if context.namespace.startswith(('Reporting.', 'Terminal.')):
            response = context.get_response(deep_copy=True)
            response['payload'] = {'redacted': True}
            return response
        if not context.is_success():
            return None

        namespace = context.namespace

        # Namespaces that are subject to listing truncating
        # to keep the logs usable in larger environments.

        if namespace == 'Auth.InitiateAuth':
            response = context.get_response(deep_copy=True)
            payload = context.get_response_payload_as(InitiateAuthResult)
            if payload.auth is not None:
                payload.auth.access_token = '*****'
                if payload.auth.id_token is not None:
                    payload.auth.id_token = '*****'
                if payload.auth.refresh_token is not None:
                    payload.auth.refresh_token = '*****'
            # a challenge's session continues the sign-in: not for the log
            if payload.session is not None:
                payload.session = '*****'
            response['payload'] = Utils.to_dict(payload)
            return response
        elif namespace == 'Auth.RespondToAuthChallenge':
            response = context.get_response(deep_copy=True)
            payload = context.get_response_payload_as(RespondToAuthChallengeResult)
            if payload.auth is not None:
                payload.auth.access_token = '*****'
                if payload.auth.id_token is not None:
                    payload.auth.id_token = '*****'
                if payload.auth.refresh_token is not None:
                    payload.auth.refresh_token = '*****'
            if payload.session is not None:
                payload.session = '*****'
            response['payload'] = Utils.to_dict(payload)
            return response
        elif namespace == 'Auth.GetUserPrivateKey':
            response = context.get_response(deep_copy=True)
            payload = context.get_response_payload_as(GetUserPrivateKeyResult)
            key_size = Utils.get_as_int(payload.key_material, default=0)
            payload.key_material = f'**key_material_length=={key_size}**'
            response['payload'] = Utils.to_dict(payload)
            return response
        elif namespace == 'Auth.IssueServiceToken':
            response = context.get_response(deep_copy=True)
            payload = context.get_response_payload_as(IssueServiceTokenResult)
            if payload.access_token is not None:
                payload.access_token = '*****'
            response['payload'] = Utils.to_dict(payload)
            return response
        elif namespace == 'Accounts.OpenLocalSignIn':
            response = context.get_response(deep_copy=True)
            payload = context.get_response_payload_as(OpenLocalSignInResult)
            if payload.password is not None:
                payload.password = '*****'
            response['payload'] = Utils.to_dict(payload)
            return response
        elif namespace == 'FileBrowser.ReadFile':
            response = context.get_response(deep_copy=True)
            payload = context.get_response_payload_as(ReadFileResult)
            payload.content = '****'
            response['payload'] = Utils.to_dict(payload)
            return response
        elif namespace == 'FileBrowser.TailFile':
            response = context.get_response(deep_copy=True)
            payload = context.get_response_payload_as(TailFileResult)
            payload.lines = ['****']
            response['payload'] = Utils.to_dict(payload)
            return response
        elif namespace in self.auto_truncate_responses:
            request = context.get_response(deep_copy=True)
            payload = context.get_response_payload_as(
                self.auto_truncate_responses.get(namespace)
            )
            payload_listing_count = Utils.get_as_int(
                len(Utils.get_as_list(payload.listing, default=[])), default=0
            )

            if payload_listing_count > self.max_listings_for_logging:
                # This would normally be a log_debug() but the API response log line comes out as INFO
                # We want to make sure we do not confuse the admin log-user by showing a truncated list
                context.log_info(
                    f'Truncated {payload_listing_count - self.max_listings_for_logging} entries from payload logging for {namespace} ({payload_listing_count} non-truncated listings)'
                )
                payload.listing = payload.listing[0 : self.max_listings_for_logging]
            request['payload'] = Utils.to_dict(payload)
            return request

    def invoke(self, context: ApiInvocationContext):
        namespace = context.namespace
        if namespace.startswith('Auth.'):
            self.auth_api.invoke(context)
        elif namespace.startswith('App.'):
            return self.app_api.invoke(context)
        elif namespace.startswith('FileBrowser.'):
            self.file_browser_api.invoke(context)
        elif namespace.startswith('ClusterSettings.'):
            self.cluster_settings_api.invoke(context)
        elif namespace.startswith('Analytics.'):
            self.analytics_api.invoke(context)
        elif namespace.startswith('Projects.'):
            self.projects_api.invoke(context)
        elif namespace.startswith('Accounts.'):
            self.accounts_api.invoke(context)
        elif namespace.startswith('EmailTemplates.'):
            self.email_templates_api.invoke(context)
        elif namespace.startswith('MyCosts.'):
            self.my_costs_api.invoke(context)
        elif namespace.startswith('Costs.'):
            self.costs_api.invoke(context)
        elif namespace.startswith('Reporting.'):
            self.reporting_api.invoke(context)
        elif namespace.startswith('Terminal.'):
            self.terminal_api.invoke(context)
        elif namespace.startswith('Portal.'):
            self.client_errors_api.invoke(context)
