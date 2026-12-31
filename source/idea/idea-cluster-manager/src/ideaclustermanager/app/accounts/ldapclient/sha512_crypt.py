"""
SHA-512 crypt ($6$) by the system's crypt(3), the same libcrypt OpenLDAP's {CRYPT} verifies with,
so cluster-manager writes exactly what the directory checks and carries no hashing code of its own.
"""

import ctypes
import ctypes.util
import functools
import secrets

_ALPHABET = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
_SALT_MAX = 16
# struct crypt_data is 32 KiB in libxcrypt and 128 KiB in glibc's own libcrypt; zeroed, as crypt_r needs
_CRYPT_DATA_SIZE = 256 * 1024


@functools.cache
def _crypt_r():
    for name in (ctypes.util.find_library('crypt'), 'libcrypt.so.2', 'libcrypt.so.1'):
        if not name:
            continue
        try:
            function = ctypes.CDLL(name).crypt_r
        except (OSError, AttributeError):
            continue
        function.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_void_p]
        function.restype = ctypes.c_char_p
        return function
    return None


def available() -> bool:
    """whether this host's crypt(3) does $6$ (Linux libcrypt does; macOS's does not)"""
    function = _crypt_r()
    if function is None:
        return False
    data = ctypes.create_string_buffer(_CRYPT_DATA_SIZE)
    result = function(b'x', b'$6$salt', data)
    return bool(result) and result.startswith(b'$6$salt$')


def sha512_crypt(password: str, setting: str) -> str:
    """
    crypt(3) for $6$: setting is "$6$[rounds=N$]salt[$...]"; any hash after the salt is ignored,
    so sha512_crypt(password, stored) == stored verifies a stored hash.
    """
    if not setting.startswith('$6$'):
        raise ValueError('not a $6$ setting')
    rest = setting[3:]
    if rest.startswith('rounds='):
        value, sep, rest = rest[7:].partition('$')
        if not sep or not value.isdigit():
            raise ValueError('invalid rounds')
        # the spec clamps rounds to 1000..999999999, as glibc does; libxcrypt refuses them instead
        rounds = min(max(int(value), 1000), 999999999)
        setting = f'$6$rounds={rounds}${rest}'
    if any(c not in _ALPHABET for c in rest.split('$', 1)[0][:_SALT_MAX]):
        raise ValueError('invalid salt')
    function = _crypt_r()
    if function is None:
        raise RuntimeError('no crypt(3) on this host')
    data = ctypes.create_string_buffer(_CRYPT_DATA_SIZE)
    result = function(password.encode('utf-8'), setting.encode('ascii'), data)
    # libxcrypt answers a failure with "*0" or "*1", glibc with NULL; neither is a $6$ hash
    if not result or not result.startswith(b'$6$'):
        raise RuntimeError('crypt(3) on this host does not do SHA-512')
    return result.decode('ascii')


def hash_password(password: str, rounds: int = 10000) -> str:
    salt = ''.join(secrets.choice(_ALPHABET) for _ in range(_SALT_MAX))
    return sha512_crypt(password, f'$6$rounds={rounds}${salt}')
