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

from ideasdk.protocols import (
    SocaContextProtocol,
    ApiInvocationContextProtocol,
    SocaContextProtocolType,
)
from ideasdk.auth import TokenService, ApiAuthorization, ApiAuthorizationType
from ideasdk.utils import Utils, GroupNameHelper
from ideadatamodel import (
    constants,
    get_payload_as,
    SocaEnvelope,
    SocaPayload,
    exceptions,
    errorcodes,
)

from typing import Optional, Dict, Type, TypeVar, Union, List
import logging
import re

from pydantic import ValidationError

# payload tracing writes whole requests and responses, so a field named for a credential is
# masked wherever it is nested; *_id fields (token_id) are identifiers and stay readable
_TRACE_MASKED_WORDS = (
    'password',
    'secret',
    'token',
    'credential',
    'key_material',
    'private_key',
)


def _trace_masked(value):
    if isinstance(value, dict):
        return {
            key: (
                '***'
                if isinstance(key, str)
                and not key.endswith('_id')
                and any(word in key.lower() for word in _TRACE_MASKED_WORDS)
                else _trace_masked(item)
            )
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [_trace_masked(item) for item in value]
    return value


def _traceable(payload) -> str:
    # through JSON first, so models nested in a payload are masked as plain dicts
    return Utils.to_json(_trace_masked(Utils.from_json(Utils.to_json(payload))))


T = TypeVar('T')

# Checked before any authorization, on text anyone can send: bounded runs and a literal dot,
# matched whole, so the time is linear in the (already capped) length. The longest name part
# registered today is 35 characters.
PATTERN_NAMESPACE = r'[A-Za-z0-9]{1,64}\.[A-Za-z0-9]{1,64}'
PATTERN_REQUEST_ID = r'[0-9a-zA-Z_-]{1,128}'
MAX_NAMESPACE_LENGTH = 129
MAX_REQUEST_ID_LENGTH = 128
# audit lines for these name no user or token: the API promises it does not record who called
UNATTRIBUTED_NAMESPACES = frozenset({'Portal.ReportClientError'})


class ApiInvocationContext(ApiInvocationContextProtocol):
    """
    API Invocation Context
    * wraps all applicable parameters / payload and  for a given API request and exposes functionality
    to perform authorization
    * exposes utilities for request / response flows

    A new instance of ApiInvocationContext is created for each API invocation by `SocaServer` -> `ApiInvocationHandler`
    """

    def __init__(
        self,
        context: SocaContextProtocol,
        request: Union[Dict, SocaEnvelope],
        invocation_source: str,
        group_name_helper: GroupNameHelper,
        logger: logging.Logger,
        token: Optional[Dict] = None,
        token_service: Optional[TokenService] = None,
        client_address: Optional[str] = None,
    ):
        # where the request came from, as the server established it, for limits that count
        # per address; None for the local socket
        self.client_address = client_address
        self._context = context
        self._request = request
        self._invocation_source = invocation_source
        self._group_name_helper = group_name_helper
        self._logger = logger
        self._token = token
        self._token_service = token_service

        self._start_time = Utils.current_time_ms()
        self._total_time: Optional[int] = None
        self._response: Optional[Dict] = None
        self._exception: Optional[BaseException] = None
        self._decoded_token: Optional[Dict] = None
        self._authorization: Optional[ApiAuthorization] = None

    @property
    def context(self) -> SocaContextProtocolType:
        return self._context

    @property
    def request(self) -> Dict:
        return self._request

    def get_request(self, deep_copy: bool = False) -> Dict:
        if deep_copy:
            return Utils.deep_copy(self._request)
        return self._request

    @property
    def response(self) -> Dict:
        return self._response

    def get_response(self, deep_copy: bool = False) -> Dict:
        if deep_copy:
            return Utils.deep_copy(self._response)
        return self._response

    @property
    def access_token(self) -> Optional[str]:
        token_type = Utils.get_value_as_string('token_type', self._token)
        if token_type != 'Bearer':
            return None
        return Utils.get_value_as_string('token', self._token)

    def is_scope_authorized(self, scope: str) -> bool:
        access_token = self.access_token
        if Utils.is_empty(access_token):
            return False
        if self._token_service is None:
            return False
        return self._token_service.is_scope_authorized(
            access_token=access_token, scope=scope
        )

    def is_unix_domain_socket_invocation(self) -> bool:
        """
        invocation source can be set by `SocaServer` during an api invocation

        the source of the request is set as 'unix-socket' when a user with sudo access
        performs operations via `ideactl`
        """
        return self._invocation_source == 'unix-socket'

    def is_administrator(self) -> bool:
        """
        check if user has "cluster administrator" access
        cluster administrator == sudo user.

        a "module administrator" does not imply sudo access, and is equivalent to having a "cluster manager" access scoped to the current module.
        """
        authorization = self.get_authorization()
        return authorization.type == ApiAuthorizationType.ADMINISTRATOR

    def is_manager(self) -> bool:
        """
        check if user has "cluster manager" access or "module administrator" access
        """
        authorization = self.get_authorization()

        if authorization.type == ApiAuthorizationType.MANAGER:
            return True

        if authorization.type == ApiAuthorizationType.USER:
            module_administrators_group = (
                self._group_name_helper.get_module_administrators_group(
                    module_id=self._context.module_id()
                )
            )
            return module_administrators_group in authorization.groups

        return False

    def is_authenticated_user(self) -> bool:
        """
        allow any request as long as the token is issued to a valid user
        verify the token, but don't check for any scope access
        """
        authorization = self.get_authorization()
        return authorization.type in (
            ApiAuthorizationType.USER,
            ApiAuthorizationType.ADMINISTRATOR,
            ApiAuthorizationType.MANAGER,
        )

    def can_read_reporting(self) -> bool:
        """Allow reporting for authenticated humans with the reporting capability."""
        if (
            not self.has_access_token()
            or self._token_service is None
            or self.is_unix_domain_socket_invocation()
        ):
            return False
        try:
            authorization = self.get_authorization()
        except exceptions.SocaException as error:
            if error.error_code in (
                errorcodes.UNAUTHORIZED_ACCESS,
                errorcodes.AUTH_TOKEN_EXPIRED,
            ):
                return False
            raise
        if not self.is_authenticated_user():
            return False
        module_administrators_inherit_reporting = False
        return (
            authorization.type
            in (ApiAuthorizationType.ADMINISTRATOR, ApiAuthorizationType.MANAGER)
            or (module_administrators_inherit_reporting and self.is_manager())
            or self._group_name_helper.get_cluster_operations_leads_group()
            in (authorization.groups or [])
        )

    def is_authenticated(self) -> bool:
        """
        allow any request as long as the token is valid
        verify the token, but don't check for any groups or scope access
        """
        self.get_authorization()
        return True

    def is_authorized_user(self) -> bool:
        """
        lock down API access such that only if a user is added to the <MODULE_ID>-users-module-group, then grant access
        administrators and managers get access implicitly
        """
        # administrator with sudo access
        if self.is_administrator():
            return True

        # cluster manager or module administrator
        if self.is_manager():
            return True

        # regular user with module access
        authorization = self.get_authorization()
        if authorization.type == ApiAuthorizationType.USER:
            module_users_group = self._group_name_helper.get_module_users_group(
                module_id=self._context.module_id()
            )
            return module_users_group in authorization.groups

        return False

    def is_authorized_app(self) -> bool:
        authorization = self.get_authorization()
        if authorization.type != ApiAuthorizationType.APP:
            return False
        if authorization.scopes is None or len(authorization.scopes) == 0:
            return False

        # if any scope is granted to perform read/write operations for the module, return True
        # in the future, this can be refined further to create scopes per API, eg. <MODULE_ID>/<COMPONENT>-read
        module_read_scope = f'{self._context.module_id()}/read'
        module_write_scope = f'{self._context.module_id()}/write'
        for scope in authorization.scopes:
            if scope in (module_read_scope, module_write_scope):
                return True

        return False

    def is_authorized(self, elevated_access: bool, scopes: Optional[List[str]] = None):
        """
        method to check if the invocation is authorized
        this method combines check for both user + app authorizations to simplify and abstract
        authorization check implementation across all APIs

        although scopes can be passed to this method, user and app authorization are mutually exclusive:
        * `elevated_access` is applicable for user authorization
        * `scopes` is applicable for app authorization

        :param bool elevated_access: indicate if APIs need elevated access such as admin or manager.
        :param List[str] scopes: the applicable scopes to be checked
        :return:
        """
        if elevated_access:
            authorized_user = self.is_administrator() or self.is_manager()
        else:
            authorized_user = self.is_authorized_user()

        authorized_scopes = False
        if Utils.is_not_empty(scopes):
            authorized_app = self.is_authorized_app()
            if authorized_app:
                all_scopes_authorized = True
                for scope in scopes:
                    if not self.is_scope_authorized(scope):
                        all_scopes_authorized = False
                        break
                authorized_scopes = all_scopes_authorized

        return authorized_user or authorized_scopes

    def get_username(self) -> Optional[str]:
        """
        get username from the JWT access token
        should be used for all authenticated APIs to ensure username cannot be spoofed via any payload parameters
        """
        if self._token_service is None:
            return None
        authorization = self.get_authorization()
        return authorization.username

    @response.setter
    def response(self, response: Union[SocaEnvelope, Dict]):
        if isinstance(response, SocaEnvelope):
            self._response = response.model_dump(exclude_none=True, by_alias=True)
        else:
            self._response = response

    def is_success(self) -> bool:
        response = self.response
        if Utils.is_empty(response):
            return False
        return Utils.get_value_as_bool('success', self.response, False)

    def success(self, payload: Union[SocaPayload, Dict] = None):
        if isinstance(payload, SocaPayload):
            payload_dict = payload.model_dump(exclude_none=True, by_alias=True)
        else:
            payload_dict = payload

        if self._response is None:
            self._response = {
                'header': self.header,
                'success': True,
                'payload': payload_dict,
            }
        else:
            self._response['success'] = True
            self._response['payload'] = payload_dict

    def fail(
        self, error_code: str, message: str, payload: Union[SocaPayload, Dict] = None
    ):
        payload_dict = None
        if payload is not None:
            if isinstance(payload, SocaPayload):
                payload_dict = payload.model_dump(exclude_none=True, by_alias=True)
            else:
                payload_dict = payload

        if self._response is None:
            self._response = {}

        self._response['header'] = self.header
        self._response['success'] = False
        self._response['error_code'] = error_code
        self._response['message'] = message
        self._response['payload'] = payload_dict

    def exception(self, e: BaseException):
        self._exception = e
        if isinstance(e, exceptions.SocaException):
            message = e.message
            error_code = e.error_code
            if e.ref is not None and isinstance(e.ref, Exception):
                message += f'(RootCause: {e.ref})'
        else:
            error_code = errorcodes.GENERAL_ERROR
            message = f'Unhandled Exception: {e}'
        self.fail(error_code, message)

    @property
    def exc(self) -> BaseException:
        return self._exception

    @property
    def header(self) -> Dict:
        return Utils.get_value_as_dict('header', self.request)

    @property
    def namespace(self) -> str:
        return Utils.get_value_as_string('namespace', self.header)

    @property
    def request_id(self) -> str:
        return Utils.get_value_as_string('request_id', self.header)

    @property
    def request_payload(self) -> Dict:
        return Utils.get_value_as_dict('payload', self.request, default={})

    def get_request_payload_as(self, payload_type: Type[T]) -> T:
        try:
            return get_payload_as(
                payload=self.request_payload, payload_type=payload_type
            )
        except ValidationError as e:
            # which fields are wrong, never what was sent: only the top-level name, since a
            # deeper part of the path can be a key the caller sent
            fields = sorted(
                {
                    str(error['loc'][0])[:64] if error['loc'] else 'payload'
                    for error in e.errors()
                }
            )
            raise exceptions.invalid_params(
                f'Invalid value for: {", ".join(fields[:10])}'
            ) from None

    @property
    def response_payload(self) -> Dict:
        return Utils.get_value_as_dict('payload', self.response)

    @property
    def error_code(self) -> Optional[str]:
        return Utils.get_value_as_string('error_code', self.response)

    def get_response_payload_as(self, payload_type: Type[T]):
        return get_payload_as(payload=self.response_payload, payload_type=payload_type)

    def has_access_token(self) -> bool:
        return Utils.is_not_empty(self.access_token)

    def get_decoded_token(self) -> Optional[Dict]:
        if self._decoded_token is not None:
            return self._decoded_token

        access_token = self.access_token
        if Utils.is_empty(access_token):
            return None

        self._decoded_token = self._token_service.decode_token(access_token)
        return self._decoded_token

    def get_authorization(self) -> ApiAuthorization:
        """
        decode the token and check for authorization.
        this is the central authorization logic
        """
        if self._authorization is not None:
            return self._authorization

        # Unix domain socket invocations are always authorized as 'administrator'
        # In this case the request is most likely coming from 'ideactl' command
        # Users/apps need sudo access to even perform a Unix domain socket call
        if self.is_unix_domain_socket_invocation():
            self._authorization = ApiAuthorization(
                type=ApiAuthorizationType.ADMINISTRATOR,
                username=self.context.config().get_string(
                    'cluster.administrator_username', required=True
                ),
                invocation_source=constants.API_INVOCATION_SOURCE_UNIX_SOCKET,
            )
            return self._authorization

        # For non-unix socket requests, require token authentication
        if not self.has_access_token():
            raise exceptions.SocaException(
                error_code=errorcodes.UNAUTHORIZED_ACCESS, message='Unauthorized Access'
            )

        decoded_token = self.get_decoded_token()
        result = self._token_service.get_authorization(decoded_token)
        result.invocation_source = constants.API_INVOCATION_SOURCE_HTTP

        self._authorization = result
        return self._authorization

    def get_start_time_ms(self) -> int:
        return self._start_time

    def get_total_time_ms(self) -> int:
        if self._total_time is not None:
            return self._total_time
        self._total_time = Utils.current_time_ms() - self.get_start_time_ms()
        return self._total_time

    def validate_request(self):
        header = self.header
        if Utils.is_empty(header):
            raise exceptions.invalid_params('header is required')
        namespace = self.namespace
        if Utils.is_empty(namespace):
            raise exceptions.invalid_params('namespace is required')
        if len(namespace) > MAX_NAMESPACE_LENGTH or not re.fullmatch(
            PATTERN_NAMESPACE, namespace
        ):
            raise exceptions.invalid_params(
                'namespace must be <Service>.<Operation>, letters and digits'
            )

        request_id = self.request_id
        if Utils.is_not_empty(request_id):
            if len(request_id) > MAX_REQUEST_ID_LENGTH or not re.fullmatch(
                PATTERN_REQUEST_ID, request_id
            ):
                raise exceptions.invalid_params(
                    'request_id must be up to 128 letters, digits, - or _'
                )

    def is_valid_request(self) -> bool:
        try:
            self.validate_request()
            return True
        except exceptions.SocaException as e:
            if e.error_code == errorcodes.INVALID_PARAMS:
                return False
            else:
                raise e

    # begin: audit logging methods

    def is_payload_tracing_enabled(self) -> bool:
        # sign-in codes, sessions and SSH keys: these bodies are never written
        if str(self.namespace).startswith('Auth.'):
            return False
        return self._context.config().get_bool(
            'cluster.logging.audit_logs.enable_payload_tracing', default=False
        )

    def get_log_tag(self) -> str:
        client_id = None
        token_id = None

        try:
            authorization = self.get_authorization()
            client_id = authorization.client_id
            token_id = authorization.token_id
            authorization_type = authorization.type
            if authorization_type == ApiAuthorizationType.APP:
                actor = 'app'
            elif self.namespace in UNATTRIBUTED_NAMESPACES:
                # the session only limits the rate; who called is not logged
                actor = 'user'
                token_id = None
            else:
                actor = self.get_username()
        except exceptions.SocaException:
            # an expired or refused token too: the handler refuses it with its own code, and
            # writing the log line must not turn that into a server fault
            actor = 'unknown'
            authorization_type = 'public'

        enabled_tags = self._context.config().get_list(
            'cluster.logging.audit_logs.tags', default=[]
        )

        tags = []

        if 'actor' in enabled_tags:
            tags.append(f'actor:{actor}')

        if token_id:
            tags.append(f'auth:TOKEN:{token_id}')
        elif 'auth_type' in enabled_tags:
            tags.append(f'auth:{authorization_type}')

        if 'client_id' in enabled_tags and Utils.is_not_empty(client_id):
            if client_id is not None:
                tags.append(f'client_id:{client_id}')

        if 'request_id' in enabled_tags:
            request_id = self.request_id
            # only a well-formed one: this line is also written for refused requests
            if Utils.is_not_empty(request_id) and re.fullmatch(
                PATTERN_REQUEST_ID, request_id[: MAX_REQUEST_ID_LENGTH + 1]
            ):
                tags.append(f'request_id:{request_id}')

        return f'{"|".join(tags)}'

    @property
    def loggable_namespace(self) -> str:
        """the namespace for a log line: as sent only if it is a well-formed one"""
        namespace = self.namespace
        if isinstance(namespace, str) and re.fullmatch(
            PATTERN_NAMESPACE, namespace[: MAX_NAMESPACE_LENGTH + 1]
        ):
            return namespace
        return '(invalid namespace)'

    def log_refused_request(self):
        """
        The log line for a request refused before it was understood: its body is never
        written, whatever the tracing setting, since what in it would be masked is only
        known for a request that passed validation.
        """
        self._logger.info(
            f'(req) [{self.get_log_tag()}] {self.loggable_namespace} (refused)'
        )

    def log_request(self, request: Optional[Dict] = None):
        if self.is_payload_tracing_enabled():
            if request is None:
                request = self.request
            self._logger.info(f'(req) [{self.get_log_tag()}] {_traceable(request)}')
        else:
            self._logger.info(f'(req) [{self.get_log_tag()}] {self.loggable_namespace}')

    def log_response(self, response: Optional[Dict] = None):
        success = Utils.get_value_as_bool('success', self.response, False)
        if response is None:
            response = self.response

        if success:
            if self.is_payload_tracing_enabled():
                self._logger.info(
                    f'(res) [{self.get_log_tag()}] {_traceable(response)} ({self.get_total_time_ms()} ms)'
                )
            else:
                self._logger.info(
                    f'(res) [{self.get_log_tag()}] {self.loggable_namespace} ({self.get_total_time_ms()} ms) [OK]'
                )
        else:
            if self.is_payload_tracing_enabled():
                self._logger.info(
                    f'(res) [{self.get_log_tag()}] {_traceable(response)} ({self.get_total_time_ms()} ms)'
                )
            else:
                error_code = Utils.get_value_as_string('error_code', response)
                self._logger.info(
                    f'(res) [{self.get_log_tag()}] {self.loggable_namespace} ({self.get_total_time_ms()} ms) [{error_code}]'
                )

    def log_info(self, message: str):
        self._logger.info(f'[{self.get_log_tag()}] {message}')

    def log_error(self, message: str):
        self._logger.error(f'[{self.get_log_tag()}] {message}')

    def log_exception(self, message: str):
        self._logger.exception(f'[{self.get_log_tag()}] {message}')

    def log_debug(self, message: str):
        self._logger.debug(f'[{self.get_log_tag()}] {message}')

    # end: audit logging methods
