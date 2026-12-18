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
from ideadatamodel import exceptions, errorcodes, constants

import re

# validators 0.36's email(), ported so the addresses accepted do not move: a dot-atom or
# quoted local part (Latin-1 and Latin Extended letters allowed) and a dotted IDNA domain
# whose last label ends in a letter. no IP literal or single-label host.
_LATIN = '\u0100-\u017f\u0180-\u024f\u00a0-\u00ff'
_ATOM = _LATIN + "0-9a-z!#$%&'*+/=?^_`{}|~\\-"
EMAIL_LOCAL_PART = re.compile(
    f'(^[{_LATIN}]|[{_ATOM}]+(\\.[{_ATOM}]+)*$'
    f'|^"([{_LATIN}\001-\010\013\014\016-\037!#-\\[\\]-\177]|\\\\[\011.])*")$',
    re.IGNORECASE,
)
EMAIL_DOMAIN = re.compile(
    r'^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9][a-z0-9-]{0,61}[a-z]$',
    re.IGNORECASE,
)


def is_valid_email(value: str) -> bool:
    if not value or value.count('@') != 1:
        return False
    local, domain = value.rsplit('@', 1)
    if len(local) > 64 or len(domain) > 253 or not EMAIL_LOCAL_PART.match(local):
        return False
    try:
        encoded = domain.encode('idna').decode('utf-8')
    except UnicodeError:
        return False
    return (
        len(encoded.rstrip('.')) <= 253
        and not re.search(r'\s|__+', domain)
        and EMAIL_DOMAIN.match(encoded) is not None
    )


class AuthUtils:
    @staticmethod
    def sanitize_username(username: str) -> str:
        if Utils.is_empty(username):
            raise exceptions.invalid_params('username is required')
        return username.strip().lower()

    @staticmethod
    def sanitize_email(email: str) -> str:
        if Utils.is_empty(email):
            raise exceptions.invalid_params('email is required')

        email = email.strip().lower()

        if not is_valid_email(email):
            raise exceptions.invalid_params(f'invalid email: {email}')

        return email

    @staticmethod
    def invalid_operation(message: str) -> exceptions.SocaException:
        return exceptions.SocaException(
            error_code=errorcodes.AUTH_INVALID_OPERATION, message=message
        )

    @staticmethod
    def check_allowed_username(username: str):
        if username.strip().lower() in (
            'root',
            'admin',
            'administrator',
            constants.IDEA_SERVICE_ACCOUNT,
            'ec2-user',
            'centos',
            'ssm-user',
            'rocky',
            'ubuntu',
            'almalinux',
            'debian',
            'fedora',
            'cloud-user',
        ):
            raise exceptions.invalid_params(
                f'invalid username: {username}. Change username to prevent conflicts with local or directory system users.'
            )
