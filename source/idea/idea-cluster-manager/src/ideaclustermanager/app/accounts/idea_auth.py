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

import base64
from datetime import datetime, timezone
import math
import re
import secrets
import string
import time
from typing import Callable, Dict, List, Optional, Tuple

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import mlkem
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
import ldap  # noqa

from ideadatamodel import (
    AuthResult,
    CloseLocalSignInResult,
    InitiateAuthRequest,
    InitiateAuthResult,
    ListUsersRequest,
    OpenLocalSignInResult,
    User,
    exceptions,
)
from ideasdk.context import SocaContext
from ideasdk.utils import Utils

from ideaclustermanager.app.accounts.auth_utils import AuthUtils
from ideaclustermanager.app.accounts.idea_token_issuer import IdeaTokenIssuer


LOCAL_SIGN_IN_OPEN_UNTIL_KEY = 'identity-provider.local_sign_in.open_until'
# the administrator's new password, readable only by the key of the command that asked for it
LOCAL_SIGN_IN_SEALED_PASSWORD_KEY = 'identity-provider.local_sign_in.sealed_password'
# in its place when the directory is not IDEA's to write to
DIRECTORY_PASSWORD_APPLIES = 'directory'
IDEA_PASSWORD_MIN_LENGTH = 14
IDEA_PASSWORD_MAX_LENGTH = 256
BREAK_GLASS_PASSWORD_SYMBOLS = '!@#%&*+-=?^_'
BREAK_GLASS_PASSWORD_LENGTH = 24
ADMIN_BOOTSTRAP_MAX_ATTEMPTS = 5
ADMIN_BOOTSTRAP_BASE_DELAY_SECONDS = 1.0


class IdeaAuthService:
    """
    Directory-backed password sign-in, local sign-in break-glass window, password
    policy checks without Cognito, and SSO/bootstrap guards for the IDEA issuer path.
    """

    def __init__(
        self,
        context: SocaContext,
        accounts,
        token_issuer: IdeaTokenIssuer,
        logger=None,
    ):
        self.context = context
        self.accounts = accounts
        self.token_issuer = token_issuer
        self.logger = logger or context.logger('idea-auth')

    def get_local_sign_in_open_until(self) -> int:
        """
        Read identity-provider.local_sign_in.open_until consistently from the
        cluster-settings table. A table that cannot be read means closed.
        """
        config = self.context.config()
        db = getattr(config, 'db', None)
        if db is not None:
            try:
                entry = db.get_config_entry(LOCAL_SIGN_IN_OPEN_UNTIL_KEY)
                if entry is None:
                    return 0
                return Utils.get_as_int(entry.get('value'), default=0)
            except Exception as exc:
                # the cached copy may still say open after it was closed
                self.logger.error(
                    f'Could not read {LOCAL_SIGN_IN_OPEN_UNTIL_KEY} '
                    f'({type(exc).__name__}): local sign-in stays closed'
                )
                return 0
        return Utils.get_as_int(
            config.get_int(LOCAL_SIGN_IN_OPEN_UNTIL_KEY, default=0), default=0
        )

    def _set_local_sign_in_open_until(self, value: int, sealed_password: str) -> None:
        config = self.context.config()
        db = getattr(config, 'db', None)
        # the password first: a reader that sees the window open must find it
        for key, entry in (
            (LOCAL_SIGN_IN_SEALED_PASSWORD_KEY, sealed_password),
            (LOCAL_SIGN_IN_OPEN_UNTIL_KEY, int(value)),
        ):
            if db is not None:
                db.set_config_entry(key, entry, source='break-glass')
            if hasattr(config, 'put'):
                config.put(key, entry)

    @staticmethod
    def _sealing_key(public_key: Optional[str]) -> mlkem.MLKEM768PublicKey:
        if Utils.is_empty(public_key):
            raise exceptions.invalid_params(
                'public_key is required: sessions in this container are recorded, so the '
                'password is not printed here. Run: idea-admin.sh local-sign-in open'
            )
        try:
            padded = public_key + '=' * (-len(public_key) % 4)
            key = serialization.load_der_public_key(
                base64.b64decode(padded, altchars=b'-_', validate=True)
            )
        except Exception:
            key = None
        if not isinstance(key, mlkem.MLKEM768PublicKey):
            raise exceptions.invalid_params('public_key must be an ML-KEM-768 key')
        return key

    @staticmethod
    def _seal(key: mlkem.MLKEM768PublicKey, password: str) -> str:
        """ML-KEM-768 ciphertext, 12-byte nonce, then AES-256-GCM output, in base64"""
        shared_secret, ciphertext = key.encapsulate()
        nonce = secrets.token_bytes(12)
        box = AESGCM(shared_secret).encrypt(nonce, password.encode('utf-8'), None)
        return base64.b64encode(ciphertext + nonce + box).decode('ascii')

    def password_policy_rules(self) -> Tuple[int, str, List[Tuple[bool, str, str]]]:
        needs = [
            (True, 'an uppercase letter', '[A-Z]'),
            (True, 'a lowercase letter', '[a-z]'),
            (True, 'a number', '[0-9]'),
            (True, 'a symbol', self.accounts.PASSWORD_SYMBOLS),
        ]
        parts = [name for required, name, _ in needs if required]
        message = (
            f'The new password needs at least {IDEA_PASSWORD_MIN_LENGTH} characters, '
            f'with {", ".join(parts)}.'
        )
        return IDEA_PASSWORD_MIN_LENGTH, message, needs

    def check_password_policy(self, password: str) -> None:
        if Utils.is_empty(password):
            raise exceptions.invalid_params('Password is required')
        if len(password) > IDEA_PASSWORD_MAX_LENGTH:
            raise exceptions.invalid_params('Password can be up to 256 characters')
        minimum_length, message, needs = self.password_policy_rules()
        if len(password) < minimum_length or any(
            required and re.search(pattern, password) is None
            for required, _, pattern in needs
        ):
            raise exceptions.invalid_params(message)

    def generate_break_glass_password(self) -> str:
        rng = secrets.SystemRandom()
        chars = [
            rng.choice(string.ascii_uppercase),
            rng.choice(string.ascii_uppercase),
            rng.choice(string.ascii_lowercase),
            rng.choice(string.ascii_lowercase),
            rng.choice(string.digits),
            rng.choice(string.digits),
            rng.choice(BREAK_GLASS_PASSWORD_SYMBOLS),
            rng.choice(BREAK_GLASS_PASSWORD_SYMBOLS),
        ]
        alphabet = (
            string.ascii_uppercase
            + string.ascii_lowercase
            + string.digits
            + BREAK_GLASS_PASSWORD_SYMBOLS
        )
        while len(chars) < BREAK_GLASS_PASSWORD_LENGTH:
            chars.append(rng.choice(alphabet))
        rng.shuffle(chars)
        return ''.join(chars)

    def local_sign_in_deadline(
        self, username: str, now: Optional[int] = None
    ) -> Optional[int]:
        """
        Enforce SSO local sign-in policy.
        - SSO off: everyone may sign in with a password (returns None, no cap).
        - SSO on: every password sign-in is refused with the same message as a wrong
          password, except the cluster administrator while open_until is in the future
          (returns open_until so the session and its refreshes end there).
        """
        if not self.accounts.is_sso_enabled():
            return None
        current = int(time.time()) if now is None else int(now)
        if not self.accounts.is_cluster_administrator(username):
            raise exceptions.unauthorized_access('Invalid username or password')
        open_until = self.get_local_sign_in_open_until()
        if open_until <= current:
            raise exceptions.unauthorized_access('Invalid username or password')
        return open_until

    def initiate_username_password_auth(
        self, request: InitiateAuthRequest
    ) -> InitiateAuthResult:
        username = request.username
        if Utils.is_empty(username):
            raise exceptions.invalid_params('username is required.')
        password = request.password
        if password is None or not isinstance(password, str) or len(password) == 0:
            raise exceptions.invalid_params('password is required.')

        sanitized = AuthUtils.sanitize_username(username)
        now = int(time.time())
        deadline = self.local_sign_in_deadline(sanitized, now=now)

        user = self.accounts.user_dao.get_user(sanitized)
        if user is None or not Utils.get_value_as_bool('enabled', user, False):
            raise exceptions.unauthorized_access('Invalid username or password')

        try:
            valid = self.accounts.ldap_client.verify_password(sanitized, password)
        except ldap.LDAPError as exc:
            self.logger.error(
                f'Directory password check failed for {sanitized}: {type(exc).__name__}'
            )
            raise exceptions.general_exception(
                'Unable to verify password right now. Try again.'
            ) from None

        if not valid:
            raise exceptions.unauthorized_access('Invalid username or password')

        auth_result = self.token_issuer.issue_user_session(
            user=user,
            sso=False,
            max_exp=deadline,
        )
        return InitiateAuthResult(auth=auth_result)

    def refresh_access_token(
        self, *, username: str, refresh_token: str, sso: bool = False
    ) -> InitiateAuthResult:
        deadline = None
        if not sso and self.accounts.is_sso_enabled():
            sanitized = AuthUtils.sanitize_username(username)
            if not self.accounts.is_cluster_administrator(sanitized):
                raise exceptions.unauthorized_access('Refresh token invalid or expired')
            open_until = self.get_local_sign_in_open_until()
            if open_until <= int(time.time()):
                raise exceptions.unauthorized_access('Refresh token invalid or expired')
            deadline = open_until

        return self.token_issuer.refresh_access_token(
            username=username,
            refresh_token=refresh_token,
            sso=sso,
            max_exp=deadline,
        )

    def sign_in_sso_user(self, username: str) -> AuthResult:
        refused = 'single sign-on refused'
        sanitized = AuthUtils.sanitize_username(username)
        if Utils.is_empty(sanitized) or self.accounts.is_cluster_administrator(
            sanitized
        ):
            raise exceptions.unauthorized_access(refused)
        user = self.accounts.user_dao.get_user(sanitized)
        if user is None or not Utils.get_value_as_bool('enabled', user, False):
            raise exceptions.unauthorized_access(refused)
        return self.token_issuer.issue_user_session(user=user, sso=True)

    def change_password(
        self,
        username: str,
        old_password: str,
        new_password: str,
        source: Optional[str] = None,
    ) -> None:
        if self.accounts.ldap_client.is_readonly():
            raise exceptions.general_exception(
                'Password changes are managed by the directory.'
            )
        sanitized = AuthUtils.sanitize_username(username)
        if Utils.is_empty(old_password):
            raise exceptions.invalid_params('old_password is required')
        self.check_password_policy(new_password)

        if self.accounts._password_refused(sanitized, source):
            raise exceptions.unauthorized_access('Invalid username or password')

        user = self.accounts.user_dao.get_user(sanitized)
        if user is None or not Utils.get_value_as_bool('enabled', user, False):
            raise exceptions.unauthorized_access('Invalid username or password')

        try:
            valid = self.accounts.ldap_client.verify_password(sanitized, old_password)
        except ldap.LDAPError as exc:
            self.logger.error(
                f'Directory password check failed for {sanitized}: {type(exc).__name__}'
            )
            raise exceptions.general_exception(
                'Unable to verify password right now. Try again.'
            ) from None

        if not valid:
            self.accounts._password_refused(sanitized, source, count=True)
            raise exceptions.unauthorized_access('Invalid username or password')

        self.accounts.ldap_client.change_password(sanitized, new_password)
        self.accounts.user_dao.update_user(
            {'username': sanitized, 'password_last_set': Utils.current_time_ms()}
        )
        self.accounts._clear_password_refusals_for_source(sanitized, source)

    def reset_password(self, username: str, password: Optional[str] = None) -> None:
        sanitized = AuthUtils.sanitize_username(username)
        if Utils.is_empty(sanitized):
            raise exceptions.invalid_params('username is required')
        self.accounts.get_user(sanitized)
        if self.accounts.ldap_client.is_readonly():
            raise exceptions.general_exception(
                'Passwords are managed by the directory.'
            )
        if Utils.is_empty(password):
            raise exceptions.invalid_params(
                'Password reset by email is not available. Provide a new password.'
            )
        self.check_password_policy(password)
        self.accounts._end_sessions(sanitized)
        self.accounts.revoke_user_api_tokens(sanitized)
        self.accounts.ldap_client.change_password(sanitized, password)
        self.accounts.user_dao.update_user(
            {'username': sanitized, 'password_last_set': Utils.current_time_ms()}
        )
        self.accounts._clear_password_refusals(sanitized)

    def _sync_user_to_directory_now(self, db_user: Dict) -> None:
        username = db_user['username']
        group_name = Utils.get_value_as_string('group_name', db_user)
        gid = Utils.get_value_as_int('gid', db_user)
        if Utils.is_not_empty(group_name) and gid is not None:
            if not self.accounts.ldap_client.is_existing_group(group_name):
                self.accounts.ldap_client.sync_group(group_name=group_name, gid=gid)
        self.accounts.ldap_client.sync_user(
            uid=Utils.get_value_as_int('uid', db_user),
            gid=gid,
            username=username,
            email=Utils.get_value_as_string('email', db_user, ''),
            login_shell=Utils.get_value_as_string('login_shell', db_user, '/bin/bash'),
            home_dir=Utils.get_value_as_string(
                'home_dir', db_user, f'/home/{username}'
            ),
        )
        if Utils.get_value_as_bool('sudo', db_user, False):
            self.accounts.ldap_client.add_sudo_user(username)

    def open_local_sign_in(
        self, hours: float, actor: str = 'cli', public_key: Optional[str] = None
    ) -> OpenLocalSignInResult:
        if (
            isinstance(hours, bool)
            or not isinstance(hours, (int, float))
            or not math.isfinite(hours)
            or hours <= 0
        ):
            raise exceptions.invalid_params('hours must be greater than 0')

        now = int(time.time())
        open_until = now + max(1, int(round(hours * 3600)))
        try:
            until_iso = datetime.fromtimestamp(open_until, tz=timezone.utc).isoformat()
        except (ValueError, OverflowError, OSError):
            raise exceptions.invalid_params('hours is too large') from None
        admin_username = self.context.config().get_string(
            'cluster.administrator_username', required=True
        )
        sanitized_admin = AuthUtils.sanitize_username(admin_username)
        readonly = self.accounts.ldap_client.is_readonly()
        sealed_password = DIRECTORY_PASSWORD_APPLIES

        if not readonly:
            sealing_key = self._sealing_key(public_key)
            db_admin = self.accounts.user_dao.get_user(sanitized_admin)
            if db_admin is None:
                raise exceptions.general_exception(
                    f'Cluster administrator account {sanitized_admin} does not exist.'
                )
            if not self.accounts.ldap_client.is_existing_user(sanitized_admin):
                self._sync_user_to_directory_now(db_admin)
            password = self.generate_break_glass_password()
            sealed_password = self._seal(sealing_key, password)
            self.accounts.ldap_client.change_password(sanitized_admin, password)
            self.accounts.user_dao.update_user(
                {
                    'username': sanitized_admin,
                    'password_last_set': Utils.current_time_ms(),
                }
            )

        self._set_local_sign_in_open_until(open_until, sealed_password)
        self.accounts._clear_password_refusals(sanitized_admin)

        when_iso = datetime.fromtimestamp(now, tz=timezone.utc).isoformat()
        # never log the password
        self.logger.warning(
            f'Local sign-in opened by {actor} at {when_iso} for {hours:g} hours '
            f'(until {until_iso})'
        )
        return OpenLocalSignInResult(
            username=sanitized_admin,
            open_until=open_until,
            readonly_directory=readonly,
        )

    def close_local_sign_in(self, actor: str = 'cli') -> CloseLocalSignInResult:
        now = int(time.time())
        admin_username = self.context.config().get_string(
            'cluster.administrator_username', required=True
        )
        sanitized_admin = AuthUtils.sanitize_username(admin_username)

        self._set_local_sign_in_open_until(0, '')
        self.accounts._end_sessions(sanitized_admin)

        when_iso = datetime.fromtimestamp(now, tz=timezone.utc).isoformat()
        self.logger.warning(f'Local sign-in closed by {actor} at {when_iso}')
        return CloseLocalSignInResult(closed=True)

    def ensure_sso_administrator_exists(self) -> None:
        """
        Refuse turning SSO on unless another enabled administrator with an email
        address exists, naming the command to create one.
        """
        admin_username = AuthUtils.sanitize_username(
            self.context.config().get_string(
                'cluster.administrator_username', required=True
            )
        )
        result = self.accounts.user_dao.list_users(ListUsersRequest())
        users = result.listing or []
        for user in users:
            uname = AuthUtils.sanitize_username(user.username or '')
            if uname == admin_username:
                continue
            if (
                Utils.is_true(user.enabled)
                and Utils.is_true(user.sudo)
                and Utils.is_not_empty(user.email)
            ):
                return
        raise exceptions.invalid_params(
            'Turning single sign-on on requires another enabled administrator with an '
            'email address. Create one first with: '
            'accounts create-user --username <username> --email <email> --sudo'
        )

    def create_cluster_administrator(
        self,
        admin_username: str,
        admin_email: Optional[str] = None,
        *,
        max_attempts: int = ADMIN_BOOTSTRAP_MAX_ATTEMPTS,
        base_delay: float = ADMIN_BOOTSTRAP_BASE_DELAY_SECONDS,
        sleep: Callable[[float], None] = time.sleep,
    ) -> User:
        """
        Create the cluster administrator account with no usable password.
        Retries while the directory is starting up and rolls back on failure so
        half an account is never left behind.
        """
        sanitized = AuthUtils.sanitize_username(admin_username)
        created = self.accounts.create_user(
            user=User(username=sanitized, email=admin_email or '', sudo=True),
            email_verified=False,
        )
        if self.accounts.ldap_client.is_readonly():
            return created

        db_user = self.accounts.user_dao.get_user(sanitized)
        attempts = max(1, int(max_attempts))
        last_error: Optional[Exception] = None
        for attempt in range(attempts):
            try:
                self._sync_user_to_directory_now(db_user)
                return created
            except Exception as exc:
                last_error = exc
                if attempt + 1 < attempts:
                    delay = base_delay * (2**attempt)
                    self.logger.warning(
                        f'Directory not ready for cluster administrator {sanitized} '
                        f'(attempt {attempt + 1}/{attempts}: {type(exc).__name__}); '
                        f'retrying in {delay:.1f}s'
                    )
                    sleep(delay)

        # directory never became ready: undo the partial account completely
        group_name = Utils.get_value_as_string('group_name', db_user, '')
        joined_groups = list(Utils.get_value_as_list('additional_groups', db_user, []))
        self.accounts._rollback_create_user(
            username=sanitized,
            group_name=group_name,
            joined_groups=joined_groups,
            created_pool_user=False,
            created_group=bool(group_name),
            created_db_user=True,
        )
        raise exceptions.general_exception(
            f'Cluster administrator account {sanitized} could not be synced to the '
            f'directory after {attempts} attempts: {type(last_error).__name__}'
        ) from last_error
