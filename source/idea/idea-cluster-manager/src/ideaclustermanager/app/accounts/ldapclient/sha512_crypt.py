"""
SHA-512 crypt ($6$), as published in Ulrich Drepper's "Unix crypt using SHA-256 and SHA-512"
(https://www.akkadia.org/drepper/SHA-crypt.txt). Output matches glibc crypt(3) and passlib's sha512_crypt.
"""

import hashlib
import secrets

_ALPHABET = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
_ROUNDS_DEFAULT = 5000
_ROUNDS_MIN = 1000
_ROUNDS_MAX = 999999999
_SALT_MAX = 16
# byte order of the final digest in the output encoding, three bytes per four characters
_ORDER = [
    tuple(((i + 21 * k) % 63) for k in ((0, 1, 2), (1, 2, 0), (2, 0, 1))[i % 3])
    for i in range(21)
]


def _repeat(digest: bytes, length: int) -> bytes:
    return (digest * (length // len(digest) + 1))[:length]


def _encode(final: bytes) -> str:
    out = []
    for groups, count in [(g, 4) for g in _ORDER] + [((None, None, 63), 2)]:
        value = 0
        for index in groups:
            value = (value << 8) | (final[index] if index is not None else 0)
        for _ in range(count):
            out.append(_ALPHABET[value & 0x3F])
            value >>= 6
    return ''.join(out)


def sha512_crypt(password: str, setting: str) -> str:
    """
    crypt(3) for $6$: setting is "$6$[rounds=N$]salt[$...]"; any hash after the salt is ignored,
    so sha512_crypt(password, stored) == stored verifies a stored hash.
    """
    if not setting.startswith('$6$'):
        raise ValueError('not a $6$ setting')
    rest = setting[3:]
    rounds = _ROUNDS_DEFAULT
    rounds_custom = False
    if rest.startswith('rounds='):
        value, sep, rest = rest[7:].partition('$')
        if not sep or not value.isdigit():
            raise ValueError('invalid rounds')
        rounds = min(max(int(value), _ROUNDS_MIN), _ROUNDS_MAX)
        rounds_custom = True
    salt_text = rest.split('$', 1)[0][:_SALT_MAX]
    if any(c not in _ALPHABET for c in salt_text):
        raise ValueError('invalid salt')

    key = password.encode('utf-8')
    salt = salt_text.encode('ascii')

    b = hashlib.sha512(key + salt + key).digest()
    a_ctx = hashlib.sha512(key + salt + _repeat(b, len(key)))
    length = len(key)
    while length > 0:
        a_ctx.update(b if length & 1 else key)
        length >>= 1
    a = a_ctx.digest()

    p = _repeat(hashlib.sha512(key * len(key)).digest(), len(key))
    s = _repeat(hashlib.sha512(salt * (16 + a[0])).digest(), len(salt))

    c = a
    for i in range(rounds):
        ctx = hashlib.sha512(p if i & 1 else c)
        if i % 3:
            ctx.update(s)
        if i % 7:
            ctx.update(p)
        ctx.update(c if i & 1 else p)
        c = ctx.digest()

    prefix = f'$6$rounds={rounds}$' if rounds_custom else '$6$'
    return f'{prefix}{salt_text}${_encode(c)}'


def hash_password(password: str, rounds: int = 10000) -> str:
    salt = ''.join(secrets.choice(_ALPHABET) for _ in range(_SALT_MAX))
    return sha512_crypt(password, f'$6$rounds={rounds}${salt}')
