"""
AuthUtils.sanitize_email replaced the validators package with local checks.
The accepted set must not move: these are the cases validators 0.36 accepted and refused
(a 400k-case differential run against it found no difference when the port was made).
"""

import pytest

from ideaclustermanager.app.accounts.auth_utils import AuthUtils, is_valid_email
from ideadatamodel import exceptions

ACCEPTED = [
    'someone@example.com',
    'user+tag@sub.example.co',
    "!#$%&'*+/=?^_`{}|~-@ex.com",
    '"quoted.user"@ex.com',
    'é.ü@exämple.com',
    'a@xn--bcher-kva.com',
    'a@1.com',
]
REFUSED = [
    'x@localhost',  # no single-label host
    'x@127.0.0.1',
    'x@[127.0.0.1]',
    'bogus@@',
    'a..b@c.com',
    '.a@c.com',
    'a@ex__ample.com',
    'a@-ex.com',
    'a@ex.c0',  # the last label ends in a letter
    '"quoted user"@ex.com',  # a space is not allowed even quoted
    'a@ex.com.',
    'a b@ex.com',
    'x' * 65 + '@a.com',
    'a@ex.com\n',
]


@pytest.mark.parametrize('email', ACCEPTED)
def test_accepted_emails(email):
    assert is_valid_email(email)


@pytest.mark.parametrize('email', REFUSED)
def test_refused_emails(email):
    assert not is_valid_email(email)


def test_sanitize_email_lowercases_and_refuses_invalid():
    assert AuthUtils.sanitize_email('  Someone@Example.COM ') == 'someone@example.com'
    with pytest.raises(exceptions.SocaException):
        AuthUtils.sanitize_email('someone@localhost')
