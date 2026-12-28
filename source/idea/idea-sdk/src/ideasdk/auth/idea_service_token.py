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

from typing import Callable, Dict, List, Optional, Sequence, Union
import os
import tempfile
import time
import requests

from ideadatamodel import AuthResult, constants, errorcodes, exceptions
from ideasdk.utils import GroupNameHelper, Utils


TOKEN_ISSUER_KEY = 'identity-provider.token_issuer'
TOKEN_ISSUER_COGNITO = 'cognito'
TOKEN_ISSUER_IDEA = 'idea'

SERVICE_TOKEN_TIMEOUT_SECONDS = 15
SERVICE_TOKEN_MAX_ATTEMPTS = 5
SERVICE_TOKEN_BASE_DELAY_SECONDS = 0.5
SERVICE_TOKEN_REFRESH_MARGIN_SECONDS = 60

# the internal load balancer's public certificate, injected by the module's stack
INTERNAL_CERTIFICATE_ENV = 'IDEA_INTERNAL_ALB_CERTIFICATE_PEM'
_internal_ca_file: Optional[str] = None

TRANSIENT_HTTP_STATUS = frozenset({500, 502, 503, 504})


def is_idea_token_issuer(config) -> bool:
    """
    Read identity-provider.token_issuer at call time. Absent or anything other
    than 'idea' selects the existing cognito path.
    """
    if config is None:
        return False
    value = config.get_string(TOKEN_ISSUER_KEY)
    return isinstance(value, str) and value.strip().lower() == TOKEN_ISSUER_IDEA


def user_groups_from_accounts(
    context,
    user: Dict,
    administrators_group_name: Optional[str] = None,
) -> List[str]:
    """
    Build the user's token group list from the accounts DynamoDB tables without
    calling Cognito. Mirrors the cluster and module groups Cognito carried.
    """
    admin_group = administrators_group_name
    if Utils.is_empty(admin_group):
        admin_group = GroupNameHelper(context).get_cluster_administrators_group()

    groups: List[str] = []
    seen = set()

    is_sudo = Utils.get_value_as_bool('sudo', user, False)
    if is_sudo and Utils.is_not_empty(admin_group):
        groups.append(admin_group)
        seen.add(admin_group)

    additional_groups = Utils.get_value_as_list('additional_groups', user, [])
    if not additional_groups:
        return groups

    groups_table = (
        context.aws()
        .dynamodb_table()
        .Table(f'{context.cluster_name()}.accounts.groups')
    )
    for group_name in additional_groups:
        if not isinstance(group_name, str) or not group_name or group_name in seen:
            continue
        if group_name == admin_group:
            continue
        row = groups_table.get_item(
            Key={'group_name': group_name}, ConsistentRead=True
        ).get('Item')
        if row is None:
            continue
        if not Utils.get_value_as_bool('enabled', row, True):
            continue
        group_type = Utils.get_value_as_string('group_type', row)
        if group_type in (constants.GROUP_TYPE_USER, constants.GROUP_TYPE_PROJECT):
            continue
        groups.append(group_name)
        seen.add(group_name)

    return groups


def internal_tls_verify() -> Union[str, bool]:
    """
    What requests verifies the internal load balancer against: the certificate the
    deployment hands the task, or nothing where no certificate is handed over.
    """
    pem = os.environ.get(INTERNAL_CERTIFICATE_ENV)
    if Utils.is_empty(pem):
        return False
    global _internal_ca_file
    if _internal_ca_file is None or not os.path.isfile(_internal_ca_file):
        fd, path = tempfile.mkstemp(prefix='idea-internal-ca-', suffix='.pem')
        with os.fdopen(fd, 'w') as file:
            file.write(pem)
        _internal_ca_file = path
    return _internal_ca_file


def cluster_manager_internal_api_url(context) -> str:
    config = context.config()
    endpoint = config.get_cluster_internal_endpoint()
    if Utils.is_empty(endpoint):
        raise exceptions.soca_exception(
            error_code=errorcodes.CONFIG_ERROR,
            message='cluster internal endpoint is required for service tokens',
        )
    module_id = config.get_module_id(constants.MODULE_CLUSTER_MANAGER)
    return f'{endpoint.rstrip("/")}/{module_id}/api/v1'


def request_service_token(
    context,
    client_id: str,
    client_secret: str,
    scopes: Sequence[str],
    *,
    max_attempts: int = SERVICE_TOKEN_MAX_ATTEMPTS,
    base_delay: float = SERVICE_TOKEN_BASE_DELAY_SECONDS,
    sleep: Callable[[float], None] = time.sleep,
    timeout: float = SERVICE_TOKEN_TIMEOUT_SECONDS,
) -> AuthResult:
    """
    Request a service token from Auth.IssueServiceToken on the cluster manager's
    internal API, retrying transient failures while the cluster manager restarts.
    """
    url = cluster_manager_internal_api_url(context)
    logger = context.logger('idea-service-token')
    body = {
        'header': {
            'namespace': 'Auth.IssueServiceToken',
            'request_id': Utils.uuid(),
            'version': 1,
        },
        'payload': {
            'client_id': client_id,
            'client_secret': client_secret,
            'scopes': list(scopes),
        },
    }

    last_error: Optional[Exception] = None
    attempts = max(1, int(max_attempts))

    for attempt in range(attempts):
        try:
            response = requests.post(
                url=url,
                json=body,
                timeout=timeout,
                # the body carries the client secret
                verify=internal_tls_verify(),
            )
        except (
            requests.exceptions.ConnectionError,
            requests.exceptions.Timeout,
        ) as exc:
            last_error = exc
            if attempt + 1 < attempts:
                delay = base_delay * (2**attempt)
                logger.warning(
                    f'Auth.IssueServiceToken attempt {attempt + 1}/{attempts} '
                    f'failed ({type(exc).__name__}); retrying in {delay:.1f}s'
                )
                sleep(delay)
                continue
            raise exceptions.soca_exception(
                error_code=errorcodes.GENERAL_ERROR,
                message=f'Unable to reach cluster manager for service token: {type(exc).__name__}',
            ) from None

        if response.status_code in TRANSIENT_HTTP_STATUS:
            last_error = exceptions.soca_exception(
                error_code=errorcodes.GENERAL_ERROR,
                message=f'Cluster manager returned HTTP {response.status_code} for service token',
            )
            if attempt + 1 < attempts:
                delay = base_delay * (2**attempt)
                logger.warning(
                    f'Auth.IssueServiceToken attempt {attempt + 1}/{attempts} '
                    f'got HTTP {response.status_code}; retrying in {delay:.1f}s'
                )
                sleep(delay)
                continue
            raise last_error

        try:
            data = response.json()
        except ValueError:
            raise exceptions.soca_exception(
                error_code=errorcodes.GENERAL_ERROR,
                message=f'Invalid response from Auth.IssueServiceToken (HTTP {response.status_code})',
            ) from None

        if not Utils.get_value_as_bool('success', data, False):
            err_code = Utils.get_value_as_string(
                'error_code', data, errorcodes.UNAUTHORIZED_ACCESS
            )
            message = Utils.get_value_as_string(
                'message', data, 'Service token request refused'
            )
            raise exceptions.soca_exception(error_code=err_code, message=message)

        payload = Utils.get_value_as_dict('payload', data, {})
        access_token = Utils.get_value_as_string('access_token', payload)
        if Utils.is_empty(access_token):
            raise exceptions.soca_exception(
                error_code=errorcodes.GENERAL_ERROR,
                message='Auth.IssueServiceToken returned no access token',
            )
        return AuthResult(
            access_token=access_token,
            expires_in=Utils.get_value_as_int('expires_in', payload, 3600),
            token_type=Utils.get_value_as_string('token_type', payload, 'Bearer'),
        )

    raise exceptions.soca_exception(
        error_code=errorcodes.GENERAL_ERROR,
        message=f'Unable to obtain service token: {last_error}',
    )
