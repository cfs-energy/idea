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
import re

REDACTED = '*****'

_NAMES = (
    r'(?:[\w.-]*[_.-])?'
    r'(?:password|passwd|passphrase|secret|client_secret|secret_?access_?key'
    r'|(?:session|security|access|refresh|id|auth|api|bearer)?token'
    r'|api_?key|private_?key|authorization|cookie)'
)

# each match keeps what names the value and drops the value
_RULES = [
    (
        re.compile(
            r'-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----.*?(?:-----END \1-----|\Z)',
            re.DOTALL,
        ),
        r'-----BEGIN \1-----' + REDACTED,
    ),
    # signed tokens: header.payload.signature
    (re.compile(r'\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*'), REDACTED),
    (
        re.compile(r'\b(Bearer|Basic|SSWS)\s+[A-Za-z0-9._~+/=-]{8,}'),
        r'\1 ' + REDACTED,
    ),
    # signed URLs
    (
        re.compile(
            r'(X-Amz-(?:Signature|Credential|Security-Token)=)[^&\s"\']+', re.IGNORECASE
        ),
        r'\1' + REDACTED,
    ),
    # "name": "value" as JSON and Python write it, also escaped inside another string
    (
        re.compile(
            r'(?P<head>\\*["\']' + _NAMES + r'\\*["\']\s*:\s*\\*(?P<quote>["\']))'
            r'(?:\\.|(?!(?P=quote))[^\\])*',
            re.IGNORECASE,
        ),
        r'\g<head>' + REDACTED,
    ),
    # name=value, name="value", --name value
    (
        re.compile(
            r'(?<![\w.-])(?P<head>(?:--)?'
            + _NAMES
            + r'=)(?:"[^"]*"|\'[^\']*\'|[^\s,;&)\'"]+)',
            re.IGNORECASE,
        ),
        r'\g<head>' + REDACTED,
    ),
    (
        re.compile(
            r'(?P<head>(?<!\S)--(?:[\w-]*-)?(?:password|secret|token)\s+)(?!-)\S+',
            re.IGNORECASE,
        ),
        r'\g<head>' + REDACTED,
    ),
]


def redact(text: str) -> str:
    """
    replaces passwords, tokens, keys and signed URL parameters in a line about to be logged.

    logs leave the cluster, so this is the last stop, not the only one: code still must not
    log a secret, and one with no name beside it and no known shape passes through here.
    """
    for pattern, replacement in _RULES:
        text = pattern.sub(replacement, text)
    return text


class RedactingFormatter(logging.Formatter):
    """redacts the finished line, so arguments and tracebacks are covered too"""

    def format(self, record: logging.LogRecord) -> str:
        return redact(super().format(record))
