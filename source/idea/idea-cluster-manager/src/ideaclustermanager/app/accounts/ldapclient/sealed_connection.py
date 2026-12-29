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


"""
The directory connection for Active Directory without LDAPS: Kerberos proves the account, so its
password is never sent, and GSSAPI encrypts everything after it with the ticket's own key.
"""

import os
import subprocess
import tempfile
import threading
import time
from typing import Optional

import ldap
import ldap.sasl
from ldappool import StateConnector

# what kinit says when the directory answered and the answer is no. Anything else means it did not answer.
KERBEROS_REFUSALS = (
    'password incorrect',
    'preauthentication failed',
    'credentials have been revoked',
    'not found in kerberos database',
    'password has expired',
    'password expired',
    'must change',
    'kdc policy rejects',
)

# a connection weaker than this is refused, never used unencrypted
MINIMUM_KEY_BITS = 128

# well inside the ten hours a domain controller gives a ticket
TICKET_REFRESH_SECONDS = 3600


def kinit(principal: str, password: str, tickets: str, timeout: float) -> Optional[str]:
    """
    Get a ticket into the file `tickets`. None when the password is right, what kinit said when
    the directory refused it. Raises when the directory could not be asked.
    """
    realm = principal.rpartition('@')[2]
    with tempfile.TemporaryDirectory(prefix='idea-krb5-') as folder:
        config = os.path.join(folder, 'krb5.conf')
        with open(config, 'w') as file:
            file.write(
                f'[libdefaults]\n default_realm = {realm}\n dns_lookup_kdc = true\n'
                ' dns_lookup_realm = false\n udp_preference_limit = 1\n'
                ' forwardable = false\n'
            )
        try:
            result = subprocess.run(
                ['kinit', '-c', f'FILE:{tickets}', principal],
                input=f'{password}\n',
                env={
                    'PATH': os.environ.get('PATH', '/usr/bin:/bin'),
                    'KRB5_CONFIG': config,
                    'LC_ALL': 'C',
                },
                capture_output=True,
                text=True,
                timeout=timeout,
            )
        except subprocess.TimeoutExpired:
            raise ldap.TIMEOUT({'desc': 'Kerberos check timed out'}) from None
        except OSError as error:
            raise ldap.SERVER_DOWN(
                {'desc': f'Kerberos check could not run: {type(error).__name__}'}
            ) from None
    if result.returncode == 0:
        return None
    # kinit names the principal and the reason here, never the password
    said = result.stderr.strip()[:300]
    if any(refusal in said.lower() for refusal in KERBEROS_REFUSALS):
        return said
    raise ldap.SERVER_DOWN({'desc': 'Kerberos check failed', 'info': said})


class Tickets:
    """The one ticket file of this process, which is where GSSAPI looks for it."""

    def __init__(self):
        self._lock = threading.Lock()
        self._folder: Optional[str] = None
        self._held = None
        self._obtained = 0.0

    def ensure(self, principal: str, password: str, timeout: float) -> None:
        with self._lock:
            if (
                self._held == (principal, password)
                and time.monotonic() - self._obtained < TICKET_REFRESH_SECONDS
            ):
                return
            if self._folder is None:
                self._folder = tempfile.mkdtemp(prefix='idea-directory-')
            current = os.path.join(self._folder, 'tickets')
            fresh = f'{current}.new'
            refused = kinit(principal, password, fresh, timeout)
            if refused is not None:
                raise ldap.INVALID_CREDENTIALS({'desc': refused})
            # swapped in whole: another thread may be reading the one in use
            os.replace(fresh, current)
            os.environ['KRB5CCNAME'] = f'FILE:{current}'
            self._held = (principal, password)
            self._obtained = time.monotonic()


TICKETS = Tickets()


def controller_uri(uri: str, domain: str, timeout: float) -> str:
    """
    One domain controller's own address. Kerberos has a name for each controller and none for the
    domain, so a connection to the domain's address cannot be proved.
    """
    conn = ldap.initialize(uri)
    try:
        conn.set_option(ldap.OPT_NETWORK_TIMEOUT, timeout)
        conn.set_option(ldap.OPT_TIMEOUT, timeout)
        entry = conn.search_s('', ldap.SCOPE_BASE, '(objectClass=*)', ['dnsHostName'])
        names = entry[0][1].get('dnsHostName') if entry else None
        name = names[0].decode().lower() if names else ''
    finally:
        conn.unbind_ext_s()
    # the answer is not proved yet: a name outside the domain is not followed
    if not name.endswith(f'.{domain.lower()}'):
        raise ldap.CONNECT_ERROR(
            {'desc': 'the directory did not name a domain controller of its own domain'}
        )
    return f'ldap://{name}'


class SealedConnector(StateConnector):
    """A pool connection whose bind is Kerberos and whose traffic is encrypted."""

    def __init__(self, uri, *args, domain: str, bind_timeout: float, **kwargs):
        self._domain_uri = uri
        self._domain = domain
        self._bind_timeout = bind_timeout
        self._account = None
        super().__init__(controller_uri(uri, domain, bind_timeout), *args, **kwargs)
        self.set_option(ldap.OPT_NETWORK_TIMEOUT, bind_timeout)
        # the name came from the controller: reverse DNS has nothing to add
        self.set_option(ldap.OPT_X_SASL_NOCANON, 1)
        self.set_option(ldap.OPT_X_SASL_SSF_MIN, MINIMUM_KEY_BITS)

    def simple_bind_s(self, who='', cred='', serverctrls=None, clientctrls=None):
        """The pool's bind. The password goes to kinit on this host and no further."""
        user = who.partition('@')[0]
        account = (f'{user}@{self._domain.upper()}', cred)
        TICKETS.ensure(*account, self._bind_timeout)
        self._account = account
        self.sasl_interactive_bind_s('', ldap.sasl.gssapi(''))
        self.connected = True
        self.who = who
        self.cred = cred
        if self._connection_time is None:
            self._connection_time = time.time()

    def reconnect(self, uri, retry_max=1, retry_delay=60.0, force=True):
        if force or not hasattr(self, '_l'):
            # the controller this was on may be the one that is gone
            uri = self._uri = controller_uri(
                self._domain_uri, self._domain, self._bind_timeout
            )
            # python-ldap repeats the last bind itself, and the ticket may have run out since
            if self._account is not None:
                TICKETS.ensure(*self._account, self._bind_timeout)
        return super().reconnect(uri, retry_max, retry_delay, force)
