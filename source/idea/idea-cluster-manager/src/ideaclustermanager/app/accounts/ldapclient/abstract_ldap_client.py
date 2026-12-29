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
from pydantic import Field

from ideadatamodel import (
    exceptions,
    errorcodes,
    constants,
    SocaBaseModel,
    SocaFilter,
    SocaPaginator,
)
from ideasdk.context import SocaContext
from ideasdk.utils import Utils
from ideaclustermanager.app.accounts.ldapclient.ldap_utils import LdapUtils

from typing import Callable, Optional, Dict, List, Tuple
import ast
import ldap  # noqa
from ldap.dn import escape_dn_chars  # noqa
from ldap.filter import escape_filter_chars  # noqa
from ldap.ldapobject import LDAPObject  # noqa
from ldap.controls import SimplePagedResultsControl  # noqa
from ldap.controls.vlv import VLVRequestControl, VLVResponseControl  # noqa
from ldap.controls.sss import SSSRequestControl, SSSResponseControl  # noqa
from ldappool import ConnectionManager, StateConnector  # noqa
from abc import abstractmethod
from contextlib import contextmanager, nullcontext
import base64
import threading


class LdapClientOptions(SocaBaseModel):
    uri: Optional[str] = Field(default=None)
    domain_name: Optional[str] = Field(default=None)
    root_username: Optional[str] = Field(default=None)
    root_password: Optional[str] = Field(default=None)
    root_username_secret_arn: Optional[str] = Field(default=None)
    root_password_secret_arn: Optional[str] = Field(default=None)
    root_username_file: Optional[str] = Field(default=None)
    root_password_file: Optional[str] = Field(default=None)
    connection_pool_enabled: Optional[bool] = Field(default=None)
    connection_pool_size: Optional[int] = Field(default=None)
    connection_retry_max: Optional[int] = Field(default=None)
    connection_retry_delay: Optional[float] = Field(default=None)
    connection_timeout: Optional[float] = Field(default=None)
    ad_netbios: Optional[str] = Field(default=None)
    directory_id: Optional[str] = Field(default=None)
    password_max_age: Optional[float] = Field(default=None)


# each task worker (10 at most) can hold one for the length of a task, see one_server
DEFAULT_LDAP_CONNECTION_POOL_SIZE = 20
DEFAULT_LDAP_CONNECTION_RETRY_MAX = 60
DEFAULT_LDAP_CONNECTION_RETRY_DELAY = 10
DEFAULT_LDAP_CONNECTION_TIMEOUT = 10
DEFAULT_LDAP_ENABLE_CONNECTION_POOL = True
DEFAULT_LDAP_PAGE_SIZE = 100
DEFAULT_LDAP_PAGE_START = 0
DEFAULT_LDAP_COOKIE = ''

UID_MIN = 5000
UID_MAX = 65533  # 65534 is for "nobody" and 65535 is reserved
GID_MIN = 5000
GID_MAX = 65533


ROOT_BIND_TIMEOUT_SECONDS = 10

# a password or its hash: the trace of a change names these, never their values
PASSWORD_ATTRIBUTES = {'userpassword', 'unicodepwd'}


def _trace_attribute(key, values) -> str:
    if key.lower() in PASSWORD_ATTRIBUTES:
        return f'{key}=*****'
    return f'{key}={",".join(Utils.from_bytes(value) for value in values)}'


class AbstractLDAPClient:
    def __init__(self, context: SocaContext, options: LdapClientOptions, logger=None):
        self.context = context

        if logger is not None:
            self.logger = logger
        else:
            self.logger = context.logger('ldap-client')

        self.options = options

        if Utils.is_empty(self.domain_name):
            raise exceptions.general_exception('options.domain_name is required')

        self._root_username: Optional[str] = None
        self._root_password: Optional[str] = None

        self.refresh_root_username_password()

        # initialize pooled connection manager for LDAP to conserve resources
        # Set any LDAP options that may be needed
        self.logger.debug('Setting LDAP options..')
        default_ldap_options = [
            {'name': 'Referrals', 'code': ldap.OPT_REFERRALS, 'value': ldap.OPT_OFF},
            {
                'name': 'Protocol Version',
                'code': ldap.OPT_PROTOCOL_VERSION,
                'value': ldap.VERSION3,
            },
        ]
        for option in default_ldap_options:
            self.logger.debug(
                f'Setting default option: {option.get("name")}({option.get("code")}) -> {option.get("value")}'
            )
            ldap.set_option(option.get('code'), option.get('value'))
            self.logger.debug(
                f'Confirming default option: {option.get("name")}({option.get("code")}) -> {ldap.get_option(option.get("code"))}'
            )

        configured_ldap_options = self.context.config().get_list(
            'directoryservice.ldap_options', default=[]
        )
        if configured_ldap_options:
            self.logger.debug(
                f'Obtained LDAP options from directoryservice.ldap_options: {configured_ldap_options}'
            )
            for option in configured_ldap_options:
                # a literal only: the stored string is never run as code
                opt_d = dict(ast.literal_eval(option))
                if isinstance(opt_d, dict):
                    self.logger.debug(
                        f'Setting configured option: {opt_d.get("name")}({opt_d.get("code")}) -> {opt_d.get("value")}'
                    )
                    ldap.set_option(opt_d.get('code'), opt_d.get('value'))
                    self.logger.debug(
                        f'Confirming configured option: {opt_d.get("name")}({opt_d.get("code")}) -> {ldap.get_option(opt_d.get("code"))}'
                    )

        self._one_server = threading.local()
        self.logger.debug(f'Starting LDAP connection pool to {self.ldap_uri}')
        self.connection_manager = ConnectionManager(
            uri=self.ldap_uri,
            size=Utils.get_as_int(
                options.connection_pool_size, DEFAULT_LDAP_CONNECTION_POOL_SIZE
            ),
            retry_max=Utils.get_as_int(
                options.connection_retry_max, DEFAULT_LDAP_CONNECTION_RETRY_MAX
            ),
            retry_delay=Utils.get_as_float(
                options.connection_retry_delay, DEFAULT_LDAP_CONNECTION_RETRY_DELAY
            ),
            timeout=Utils.get_as_float(
                options.connection_timeout, DEFAULT_LDAP_CONNECTION_TIMEOUT
            ),
            use_pool=Utils.get_as_bool(
                options.connection_pool_enabled, DEFAULT_LDAP_ENABLE_CONNECTION_POOL
            ),
            connector_cls=self.connector_class(),
        )

    # ldap wrapper methods
    def add_s(self, dn, modlist):
        trace_message = (
            f'ldapadd -x -D "{self.ldap_root_bind}" -H {self.ldap_uri} "{dn}"'
        )
        attributes = [_trace_attribute(key, values) for key, values in modlist]
        self.logger.info(f'> {trace_message}, attributes: ({" ".join(attributes)})')
        with self.get_ldap_root_connection() as conn:
            conn.add_s(dn, modlist)

    def modify_s(self, dn, modlist):
        trace_message = (
            f'ldapmodify -x -D "{self.ldap_root_bind}" -H {self.ldap_uri} "{dn}"'
        )
        attributes = [_trace_attribute(key, values) for _, key, values in modlist]
        self.logger.info(f'> {trace_message}, attributes: ({" ".join(attributes)})')
        with self.get_ldap_root_connection() as conn:
            conn.modify_s(dn, modlist)

    def delete_s(self, dn):
        trace_message = (
            f'ldapdelete -x -D "{self.ldap_root_bind}" -H {self.ldap_uri} "{dn}"'
        )
        self.logger.info(f'> {trace_message}')
        with self.get_ldap_root_connection() as conn:
            conn.delete_s(dn)

    def search_s(
        self,
        base,
        scope=ldap.SCOPE_SUBTREE,
        filterstr=None,
        attrlist=None,
        attrsonly=0,
        trace=True,
    ):
        if trace:
            trace_message = f'ldapsearch -x -b "{base}" -D "{self.ldap_root_bind}" -H {self.ldap_uri} "{filterstr}"'
            if attrlist is not None:
                trace_message = f'{trace_message} {" ".join(attrlist)}'
            self.logger.info(f'> {trace_message}')
        with self.get_ldap_root_connection() as conn:
            return conn.search_s(base, scope, filterstr, attrlist, attrsonly)

    def simple_paginated_search(
        self,
        base,
        scope=ldap.SCOPE_SUBTREE,
        filterstr=None,
        attrlist=None,
        attrsonly=0,
        timeout=-1,
        page_size: int = None,
        cookie: str = None,
    ) -> Dict:
        trace_message = f'ldapsearch -x -b "{base}" -D "{self.ldap_root_bind}" -H {self.ldap_uri} "{filterstr}"'
        if attrlist is not None:
            trace_message = f'{trace_message} {" ".join(attrlist)}'
        self.logger.info(f'> {trace_message}')
        result = []
        with self.get_ldap_root_connection() as conn:
            page_size = Utils.get_as_int(page_size, DEFAULT_LDAP_PAGE_SIZE)
            if cookie is None:
                cookie_b = DEFAULT_LDAP_COOKIE
            else:
                cookie_b = base64.b64decode(cookie)
            serverctrls = [
                SimplePagedResultsControl(True, size=page_size, cookie=cookie_b)
            ]

            message_id = conn.search_ext(
                base, scope, filterstr, attrlist, attrsonly, serverctrls, None, timeout
            )
            rtype, rdata, rmsgid, res_serverctrls = conn.result3(message_id)

            result.extend(rdata)
            controls = [
                control
                for control in res_serverctrls
                if control.controlType == SimplePagedResultsControl.controlType
            ]
            if controls and len(controls) > 0:
                return {
                    'result': result,
                    'total': None,
                    'cookie': Utils.from_bytes(base64.b64encode(controls[0].cookie)),
                }
            else:
                return {'result': result, 'total': None, 'cookie': None}

    def sssvlv_paginated_search(
        self,
        base,
        sort_by: str,
        scope=ldap.SCOPE_SUBTREE,
        filterstr=None,
        attrlist=None,
        attrsonly=0,
        timeout=-1,
        start=0,
        page_size: int = None,
    ) -> Dict:
        """
        Server Side Sorting and Virtual List View (SSSVLV) based search and paging for LDAP
        Refer to https://ldapwiki.com/wiki/Virtual%20List%20View%20Control for more details

        start: 0 based offset
        ldap offsets are 1 based, but to normalize pagination across all soca services,
        all paging offsets must start with 0 for SOCA services

        sort_by: <attributeName>:<matchingRule>
        e.g.
            1. gidNumber:integerOrderingMatch
            2. uidNumber:integerOrderingMatch
            3. cn:caseIgnoreOrderingMatch
        Refer to https://ldapwiki.com/wiki/MatchingRule for more details.

        :param base:
        :param sort_by:
        :param scope:
        :param filterstr:
        :param attrlist:
        :param attrsonly:
        :param timeout: float
        :param start: int, default 0
        :param page_size: int, default: 20
        :return:
        """
        trace_message = f'ldapsearch -x -b "{base}" -D "{self.ldap_root_bind}" -H {self.ldap_uri} "{filterstr}"'
        if attrlist is not None:
            trace_message = f'{trace_message} {" ".join(attrlist)}'
        self.logger.debug(f'> {trace_message}')
        result = []

        # sssvlv has a limit on no. of concurrent paginated result sets per connection to manage memory.
        # and does not offer a clean way to manage or clean up paginated results.
        # to overcome this, create a new connection each time instead of using a pooled connection
        # this comes at a significant performance hit and needs to be assessed based on no. of users and size of directory
        conn = None
        try:
            conn = self.connector_class()(self.ldap_uri)
            conn.simple_bind_s(self.ldap_root_bind, self.ldap_root_password)

            page_size = Utils.get_as_int(page_size, DEFAULT_LDAP_PAGE_SIZE)
            page_start = Utils.get_as_int(start, DEFAULT_LDAP_PAGE_START)

            serverctrls = [
                VLVRequestControl(
                    criticality=True,
                    before_count=0,
                    after_count=page_size - 1,
                    offset=page_start + 1,
                    content_count=0,
                ),
                SSSRequestControl(criticality=True, ordering_rules=[sort_by]),
            ]

            message_id = conn.search_ext(
                base, scope, filterstr, attrlist, attrsonly, serverctrls, None, timeout
            )
            rtype, rdata, rmsgid, res_serverctrls = conn.result3(message_id)

            total = 0
            for res_control in res_serverctrls:
                if res_control.controlType == VLVResponseControl.controlType:
                    total = res_control.content_count

            result.extend(rdata)
            return {'result': result, 'total': total}

        except ldap.VLV_ERROR:
            return {'result': result, 'total': 0}
        finally:
            try:
                if conn:
                    conn.unbind_s()
            except AttributeError:
                pass

    @property
    def ds_provider(self) -> str:
        return self.context.config().get_string(
            'directoryservice.provider', required=True
        )

    def is_activedirectory(self) -> bool:
        return self.ds_provider in (
            constants.DIRECTORYSERVICE_AWS_MANAGED_ACTIVE_DIRECTORY,
            constants.DIRECTORYSERVICE_ACTIVE_DIRECTORY,
        )

    def is_readonly(self) -> bool:
        return self.ds_provider in (constants.DIRECTORYSERVICE_ACTIVE_DIRECTORY)

    @property
    def domain_name(self) -> str:
        return self.options.domain_name

    @property
    def ldap_base(self) -> str:
        tokens = self.domain_name.split('.')
        return f'dc={",dc=".join(tokens)}'

    @property
    def ldap_uri(self) -> str:
        if Utils.is_not_empty(self.options.uri):
            return self.options.uri
        return 'ldap://localhost'

    @property
    def is_ldaps(self) -> bool:
        return self.ldap_uri.startswith('ldaps://')

    @property
    def password_max_age(self) -> Optional[float]:
        return self.options.password_max_age

    def fetch_root_username(self) -> str:
        if Utils.is_not_empty(self.options.root_username):
            return self.options.root_username

        file = self.options.root_username_file
        if Utils.is_not_empty(file) and Utils.is_file(file):
            with open(file, 'r') as f:
                return f.read().strip()

        secret_arn = self.options.root_username_secret_arn
        if Utils.is_not_empty(secret_arn):
            result = (
                self.context.aws()
                .secretsmanager()
                .get_secret_value(SecretId=secret_arn)
            )
            return Utils.get_value_as_string('SecretString', result)

        raise exceptions.soca_exception(
            error_code=errorcodes.GENERAL_ERROR,
            message='DS root username/password not configured',
        )

    def fetch_root_password(self) -> str:
        if Utils.is_not_empty(self.options.root_password):
            return self.options.root_password

        file = self.options.root_password_file
        if Utils.is_not_empty(file) and Utils.is_file(file):
            with open(file, 'r') as f:
                return f.read().strip()

        secret_arn = self.options.root_password_secret_arn
        if Utils.is_not_empty(secret_arn):
            result = (
                self.context.aws()
                .secretsmanager()
                .get_secret_value(SecretId=secret_arn)
            )
            return Utils.get_value_as_string('SecretString', result)

        raise exceptions.soca_exception(
            error_code=errorcodes.GENERAL_ERROR,
            message='DS root username/password not configured',
        )

    def update_root_password(self, password: str):
        if Utils.is_not_empty(self.options.root_password):
            self.options.root_password = password

        file = self.options.root_password_file
        if Utils.is_not_empty(file) and Utils.is_file(file):
            with open(file, 'w') as f:
                f.write(password)

        secret_arn = self.options.root_password_secret_arn
        if Utils.is_not_empty(secret_arn):
            self.context.aws().secretsmanager().put_secret_value(
                SecretId=secret_arn, SecretString=password
            )

        self._root_password = password

    def stage_root_password(self, password: str) -> bool:
        """Store a password as the pending secret version before the directory changes it."""
        secret_arn = self.options.root_password_secret_arn
        if Utils.is_empty(secret_arn):
            return False
        self.context.aws().secretsmanager().put_secret_value(
            SecretId=secret_arn, SecretString=password, VersionStages=['AWSPENDING']
        )
        return True

    def fetch_pending_root_password(self) -> Optional[str]:
        secret_arn = self.options.root_password_secret_arn
        if Utils.is_empty(secret_arn):
            return None
        try:
            result = (
                self.context.aws()
                .secretsmanager()
                .get_secret_value(SecretId=secret_arn, VersionStage='AWSPENDING')
            )
        except Exception:  # no pending version, or it cannot be read
            return None
        return Utils.get_value_as_string('SecretString', result)

    def connector_class(self) -> Callable[..., StateConnector]:
        """What opens a connection for the root account, in the pool and outside it."""
        return StateConnector

    def root_password_binds(self, password: str) -> bool:
        """Try a bind as the root user with a candidate password, outside the connection pool."""
        try:
            conn = ldap.initialize(self.ldap_uri)
            # a half-open connection to a directory otherwise waits for ever
            conn.set_option(ldap.OPT_NETWORK_TIMEOUT, ROOT_BIND_TIMEOUT_SECONDS)
            conn.set_option(ldap.OPT_TIMEOUT, ROOT_BIND_TIMEOUT_SECONDS)
            conn.bind_s(who=self.ldap_root_bind, cred=password, method=ldap.AUTH_SIMPLE)
            conn.unbind_ext_s()
            return True
        except ldap.INVALID_CREDENTIALS:
            return False

    def resolve_user_bind_dn(self, username: str) -> Optional[str]:
        """Return the bind DN for a user simple bind."""
        return self.build_user_dn(escape_dn_chars(username))

    def verify_password(self, username: str, password: str) -> bool:
        """
        Verify a user's password with a simple bind over the directory client's
        configured URI and TLS options, outside the root connection pool.
        Refuses empty passwords before binding so anonymous binds never succeed.
        """
        if (
            Utils.is_empty(username)
            or not isinstance(password, str)
            or len(password) == 0
        ):
            return False
        bind_dn = self.resolve_user_bind_dn(username)
        if Utils.is_empty(bind_dn):
            return False
        timeout = Utils.get_as_float(
            self.options.connection_timeout, DEFAULT_LDAP_CONNECTION_TIMEOUT
        )
        conn = ldap.initialize(self.ldap_uri)
        try:
            conn.set_option(ldap.OPT_PROTOCOL_VERSION, ldap.VERSION3)
            conn.set_option(ldap.OPT_REFERRALS, ldap.OPT_OFF)
            conn.set_option(ldap.OPT_NETWORK_TIMEOUT, timeout)
            conn.set_option(ldap.OPT_TIMEOUT, timeout)
            conn.bind_s(who=bind_dn, cred=password, method=ldap.AUTH_SIMPLE)
            return True
        except (ldap.INVALID_CREDENTIALS, ldap.UNWILLING_TO_PERFORM):
            return False
        finally:
            try:
                conn.unbind_ext_s()
            except Exception:
                pass

    def refresh_root_username_password(self):
        self._root_username = self.fetch_root_username()
        self._root_password = self.fetch_root_password()

    @property
    def ldap_root_username(self) -> str:
        return self._root_username

    @property
    def ldap_root_password(self) -> str:
        return self._root_password

    def get_ldap_root_connection(self) -> LDAPObject:
        """
        returns an LDAP connection object bound to ROOT user from the connection pool
        """
        held = getattr(self._one_server, 'held', None)
        if held is not None:
            conn, reconnects = held
            if getattr(conn, '_reconnects_done', 0) != reconnects:
                raise exceptions.general_exception(
                    'the directory connection was replaced part way through a task; '
                    'what the task read may be from another server'
                )
            return nullcontext(conn)
        res = self.connection_manager.connection(
            bind=self.ldap_root_bind, passwd=self.ldap_root_password
        )
        # if self.logger.isEnabledFor(logging.DEBUG):
        #    self.logger.debug(f"LDAP CM returning conn ({res})")

        return res

    @contextmanager
    def one_server(self):
        """
        every directory call this thread makes inside the block uses one connection.

        The pool's connections can be to different domain controllers, and a change
        takes seconds to pass from one to the next. A read on one and the write it
        decides on another adds an entry twice, or skips removing one. A connection
        that had to be re-opened may be to another server, so the next call fails and
        the caller starts again.
        """
        if getattr(self._one_server, 'held', None) is not None:
            yield
            return
        with self.connection_manager.connection(
            bind=self.ldap_root_bind, passwd=self.ldap_root_password
        ) as conn:
            self._one_server.held = (conn, getattr(conn, '_reconnects_done', 0))
            try:
                yield
            finally:
                self._one_server.held = None

    @staticmethod
    def convert_ldap_group(ldap_group: Dict) -> Optional[Dict]:
        if Utils.is_empty(ldap_group):
            return None
        name = LdapUtils.get_string_value('cn', ldap_group)
        gid = LdapUtils.get_int_value('gidNumber', ldap_group)
        users = LdapUtils.get_string_list('memberUid', ldap_group)

        return {'name': name, 'gid': gid, 'users': users}

    def is_existing_group(self, group_name: str) -> bool:
        if Utils.is_empty(group_name):
            raise exceptions.invalid_params('group_name is required')

        result = self.search_s(
            base=self.ldap_group_base,
            filterstr=self.build_group_filterstr(group_name),
            attrlist=['cn'],
        )

        return len(result) > 0

    def is_existing_user(self, username: str) -> bool:
        if Utils.is_empty(username):
            raise exceptions.invalid_params('username is required')

        results = self.search_s(
            base=self.ldap_user_base,
            filterstr=self.build_user_filterstr(username),
            attrlist=['cn'],
        )

        return len(results) > 0

    def is_sudo_user(self, username: str) -> bool:
        results = self.search_s(
            base=self.ldap_sudoers_base,
            filterstr=self.build_sudoer_filterstr(username),
            attrlist=['cn'],
        )

        return len(results) > 0

    @property
    @abstractmethod
    def ldap_computers_base(self) -> str: ...

    @property
    @abstractmethod
    def ldap_user_base(self) -> str: ...

    @property
    @abstractmethod
    def ldap_user_filterstr(self) -> str: ...

    def build_computer_dn(self, computer: str) -> str:
        return f'cn={computer},{self.ldap_computers_base}'

    def build_user_dn(self, username: str) -> str:
        return f'cn={username},{self.ldap_user_base}'

    @staticmethod
    def filter_pattern(soca_filter: Optional[SocaFilter]) -> Optional[str]:
        """
        the value of a search filter, for the build_*_filterstr methods with escape=False.
        what was typed is escaped, so it is matched as written: `*`, `(`, `)` and `\\` are
        plain characters, never a wildcard or more filter. the only wildcards are the ones
        the kind of match adds here.
        """
        if soca_filter is None:
            return None
        if Utils.is_not_empty(soca_filter.eq):
            return escape_filter_chars(soca_filter.eq)
        if Utils.is_not_empty(soca_filter.starts_with):
            return f'{escape_filter_chars(soca_filter.starts_with)}*'
        if Utils.is_not_empty(soca_filter.ends_with):
            return f'*{escape_filter_chars(soca_filter.ends_with)}'
        if Utils.is_not_empty(soca_filter.like):
            return f'*{escape_filter_chars(soca_filter.like)}*'
        return None

    def build_user_filterstr(self, username: str, escape: bool = True) -> str:
        if escape:
            username = escape_filter_chars(username)
        return f'(&{self.ldap_user_filterstr}(cn={username}))'

    @property
    @abstractmethod
    def ldap_group_base(self) -> str: ...

    @property
    @abstractmethod
    def ldap_group_filterstr(self) -> str: ...

    def build_group_dn(self, group_name: str) -> str:
        return f'cn={group_name},{self.ldap_group_base}'

    def build_group_filterstr(
        self, group_name: str = None, username: str = None, escape: bool = True
    ) -> str:
        filterstr = self.ldap_group_filterstr
        if group_name is not None:
            # Check if we have a fully qualified
            is_dn = group_name.upper().startswith('CN=')
            if escape:
                group_name = escape_filter_chars(group_name)
            if is_dn:
                filterstr = f'{filterstr}(distinguishedName={group_name})'
            else:
                filterstr = f'{filterstr}(cn={group_name})'
        if username is not None:
            if escape:
                username = escape_filter_chars(username)
            filterstr = f'{filterstr}(memberUid={username})'
        return f'(&{filterstr})'

    @property
    @abstractmethod
    def ldap_sudoers_base(self) -> str: ...

    @property
    @abstractmethod
    def ldap_sudoer_filterstr(self) -> str: ...

    def build_sudoer_filterstr(self, username: str) -> str:
        return f'(&{self.ldap_sudoer_filterstr}(cn={escape_filter_chars(username)}))'

    @property
    @abstractmethod
    def ldap_root_bind(self) -> str: ...

    @abstractmethod
    def change_password(self, username: str, password: str): ...

    def convert_ldap_user(self, ldap_user: Dict) -> Optional[Dict]:
        if Utils.is_empty(ldap_user):
            return None

        cn = LdapUtils.get_string_value('cn', ldap_user)
        username = LdapUtils.get_string_value('uid', ldap_user)
        if Utils.is_empty(username):
            username = LdapUtils.get_string_value('sAMAccountName', ldap_user)
        email = LdapUtils.get_string_value('mail', ldap_user)
        uid = LdapUtils.get_int_value('uidNumber', ldap_user)
        gid = LdapUtils.get_int_value('gidNumber', ldap_user)
        login_shell = LdapUtils.get_string_value('loginShell', ldap_user)
        home_dir = LdapUtils.get_string_value('homeDirectory', ldap_user)

        # UserAccountControl from ActiveDirectory
        if self.is_activedirectory():
            user_account_control = LdapUtils.get_int_value(
                'userAccountControl', ldap_user
            )
        else:
            user_account_control = None

        password_last_set = None
        password_last_set_win = LdapUtils.get_int_value('pwdLastSet', ldap_user)
        if password_last_set_win is not None and password_last_set_win != 0:
            password_last_set = Utils.from_win_timestamp(password_last_set_win)

        result = {
            'cn': cn,
            'username': username,
            'email': email,
            'uid': uid,
            'gid': gid,
            'login_shell': login_shell,
            'home_dir': home_dir,
            'user_account_control': user_account_control,
        }

        if password_last_set:
            result['password_last_set'] = password_last_set
            result['password_max_age'] = self.password_max_age

        return result

    def get_group(self, group_name: str) -> Optional[Dict]:
        self.logger.debug(
            f'abstract_ldap-get_group(): Attempting to lookup {group_name} . Base: {self.ldap_group_base}'
        )
        result = self.search_s(
            base=self.ldap_group_base, filterstr=self.build_group_filterstr(group_name)
        )

        if len(result) == 0:
            return None

        return self.convert_ldap_group(result[0][1])

    @abstractmethod
    def sync_group(self, group_name: str, gid: int) -> Dict: ...

    def get_all_groups_with_user(self, username: str) -> List[str]:
        ldap_result = self.search_s(
            base=self.ldap_group_base,
            filterstr=self.build_group_filterstr(username=username),
            attrlist=['cn'],
        )

        result = []
        for ldap_group in ldap_result:
            name = LdapUtils.get_string_value('cn', ldap_group[1])
            result.append(name)

        return result

    def search_groups(
        self,
        group_name_filter: SocaFilter = None,
        username_filter: SocaFilter = None,
        page_size: int = None,
        start: int = 0,
    ) -> Tuple[List[Dict], SocaPaginator]:
        result = []

        group_name_token = self.filter_pattern(group_name_filter)
        username_token = self.filter_pattern(username_filter)

        if Utils.are_empty(group_name_token, username_token):
            filterstr = self.ldap_group_filterstr
        else:
            filterstr = self.build_group_filterstr(
                group_name=group_name_token, username=username_token, escape=False
            )

        if self.is_activedirectory():
            search_result = self.simple_paginated_search(
                base=self.ldap_group_base, filterstr=filterstr
            )

            ldap_result = Utils.get_value_as_list('result', search_result, default=[])
            total = len(ldap_result)

        else:
            search_result = self.sssvlv_paginated_search(
                base=self.ldap_group_base,
                sort_by='gidNumber:integerOrderingMatch',
                filterstr=filterstr,
                page_size=page_size,
                start=start,
            )

            ldap_result = Utils.get_value_as_list('result', search_result)
            total = Utils.get_value_as_int('total', search_result)

        if ldap_result:
            self.logger.debug(
                f'search_groups Start: {start} - LDAP result count: {len(ldap_result)} - Results Total: {total}'
            )
            for ldap_group in ldap_result:
                user_group = self.convert_ldap_group(ldap_group[1])
                if Utils.is_empty(user_group):
                    continue
                result.append(user_group)

        return result, SocaPaginator(page_size=page_size, start=start, total=total)

    def add_user_to_group(self, usernames: List[str], group_name: str):
        try:
            group_dn = self.build_group_dn(group_name)
            group_attrs = []
            for username in usernames:
                group_attrs.append(
                    (ldap.MOD_ADD, 'memberUid', [Utils.to_bytes(username)])
                )
            self.modify_s(group_dn, group_attrs)
        except ldap.TYPE_OR_VALUE_EXISTS:
            pass

    def remove_user_from_group(self, usernames: List[str], group_name: str):
        group_dn = self.build_group_dn(group_name)
        mod_attrs = []
        for username in usernames:
            mod_attrs.append((ldap.MOD_DELETE, 'memberUid', [Utils.to_bytes(username)]))
        self.modify_s(group_dn, mod_attrs)

    def delete_group(self, group_name: str):
        if not self.is_existing_group(group_name):
            return

        group_dn = self.build_group_dn(group_name)
        self.delete_s(group_dn)

    @abstractmethod
    def add_sudo_user(self, username: str): ...

    @abstractmethod
    def remove_sudo_user(self, username: str): ...

    def get_user(self, username: str, trace=True) -> Optional[Dict]:
        results = self.search_s(
            base=self.ldap_user_base,
            filterstr=self.build_user_filterstr(username),
            trace=trace,
        )

        if len(results) == 0:
            return None

        return self.convert_ldap_user(results[0][1])

    @abstractmethod
    def create_service_account(self, username: str, password: str): ...

    @abstractmethod
    def sync_user(
        self,
        *,
        uid: int,
        gid: int,
        username: str,
        email: str,
        login_shell: str,
        home_dir: str,
    ) -> Dict: ...

    def update_computer_description(self, computer: str, description: str):
        computer_dn = self.build_computer_dn(computer)
        computer_attrs = [
            (ldap.MOD_REPLACE, 'description', [Utils.to_bytes(description)])
        ]
        self.modify_s(computer_dn, computer_attrs)

    def delete_user(self, username: str):
        user_dn = self.build_user_dn(username)
        self.delete_s(user_dn)

    def search_users(
        self, username_filter: SocaFilter, page_size: int = None, start: int = 0
    ) -> Tuple[List[Dict], SocaPaginator]:
        result = []

        filterstr = self.ldap_user_filterstr
        username_token = self.filter_pattern(username_filter)
        if username_token is not None:
            filterstr = self.build_user_filterstr(username_token, escape=False)

        if self.is_activedirectory():
            search_result = self.simple_paginated_search(
                base=self.ldap_user_base, filterstr=filterstr
            )

            # no match reads as no list at all
            ldap_result = Utils.get_value_as_list('result', search_result, default=[])
            total = len(ldap_result)

        else:
            search_result = self.sssvlv_paginated_search(
                base=self.ldap_user_base,
                sort_by='uidNumber:integerOrderingMatch',
                filterstr=filterstr,
                page_size=page_size,
                start=start,
            )

            ldap_result = Utils.get_value_as_list('result', search_result)
            total = Utils.get_value_as_int('total', search_result)

        if ldap_result:
            self.logger.debug(
                f'search_users Start: {start} - LDAP result count: {len(ldap_result)} - Results Total: {total}'
            )
            for ldap_user in ldap_result:
                user = self.convert_ldap_user(ldap_user[1])
                if Utils.is_empty(user):
                    continue
                result.append(user)

        return result, SocaPaginator(page_size=page_size, start=start, total=total)
