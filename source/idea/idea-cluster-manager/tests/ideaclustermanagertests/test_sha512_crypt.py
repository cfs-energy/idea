"""
LDAP passwords are SHA-512 crypt ($6$) strings from the system's crypt(3). They must match the
published spec vectors and the hashes passlib 1.7.4 wrote into existing directories. macOS's
crypt(3) has no $6$, so these run on Linux (CI and the control-plane image) only.
"""

import pytest

from ideaclustermanager.app.accounts.ldapclient.ldap_utils import LdapUtils
from ideaclustermanager.app.accounts.ldapclient.sha512_crypt import (
    available,
    hash_password,
    sha512_crypt,
)

pytestmark = pytest.mark.skipif(not available(), reason='no $6$ crypt(3) on this host')

# SHA-512 test vectors from https://www.akkadia.org/drepper/SHA-crypt.txt
SPEC_VECTORS = [
    (
        '$6$saltstring',
        'Hello world!',
        '$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1',
    ),
    (
        '$6$rounds=10000$saltstringsaltstring',
        'Hello world!',
        '$6$rounds=10000$saltstringsaltst$OW1/O6BYHV6BcXZu8QVeXbDWra3Oeqh0sbHbbMCVNSnCM/UrjmM0Dp8vOuZeHBy/YTBmSK6H9qs/y3RnOaw5v.',
    ),
    (
        '$6$rounds=5000$toolongsaltstring',
        'This is just a test',
        '$6$rounds=5000$toolongsaltstrin$lQ8jolhgVRVhY4b5pZKaysCLi0QBxGoNeKQzQ3glMhwllF7oGDZxUhx1yxdYcz/e1JSbq3y6JMxxl8audkUEm0',
    ),
    (
        '$6$rounds=1400$anotherlongsaltstring',
        'a very much longer text to encrypt.  This one even stretches over morethan one line.',
        '$6$rounds=1400$anotherlongsalts$POfYwTEok97VWcjxIiSOjiykti.o/pQs.wPvMxQ6Fm7I6IoYN3CmLs66x9t0oSwbtEW7o7UmJEiDwGqd8p4ur1',
    ),
    (
        '$6$rounds=77777$short',
        'we have a short salt string but not a short password',
        '$6$rounds=77777$short$WuQyW2YR.hBNpjjRhpYD/ifIw05xdfeEyQoMxIXbkvr0gge1a1x3yRULJ5CCaUeOxFmtlcGZelFl5CxtgfiAc0',
    ),
    (
        '$6$rounds=123456$asaltof16chars..',
        'a short string',
        '$6$rounds=123456$asaltof16chars..$BtCwjqMJGx5hrJhZywWvt0RLE8uZ4oPwcelCjmw2kSYu.Ec6ycULevoBK25fs2xXgMNrCzIMVcgEJAstJeonj1',
    ),
    (
        '$6$rounds=10$roundstoolow',
        'the minimum number is still observed',
        '$6$rounds=1000$roundstoolow$kUMsbe306n21p9R.FRkW3IGn.S9NPN0x50YhH1xhLsPuWGsUSklZt58jaTfF4ZEQpyUNGc0dqbpBYYBaHHrsX.',
    ),
]

# generated with passlib 1.7.4: sha512_crypt.using(rounds=10000).hash(password), and the default rounds
PASSLIB_HASHES = [
    (
        'Hello world!',
        '$6$rounds=10000$a.sDyXQuemJEGZXx$toHEwsli.dHqhyuSUo7UDfkCHAB4xkeNP70Abiv2FSe2nlcL5nObxT7mcDm7r/qsd33DqT6JUFUsPjTFmZFKD/',
    ),
    (
        'correct horse battery staple',
        '$6$rounds=10000$hAUSdpMNbjcX9IcI$bS.TGK8S7LI3gtpFP6wWhTB2i7pcB9nBD1etADd5NB2e5nbZphYPXfKTFYkYRWBQvjkbM4g1cv/VDth2tSg.e1',
    ),
    (
        'pässwörd-ünïcode',
        '$6$rounds=10000$2RhaobNyjNI8QxAi$tIej4YAsjKSLXJXdN59WMH0lnJcnBn5QWg3k4zxnh2i4bL0ZEY2L5pFGqpDh5MWcIZRWTBQsWnojaSFI68kQd.',
    ),
    (
        'x',
        '$6$rounds=10000$y7d0Oryjx8SeXe9m$/KuEL6ERNS2jxzCjkYWh.O/eQqPW1aCfssFDwiCy81fW9pxQijzq7UB92CTC89pWtl/3Wgjl9P2FKwCSVC3V30',
    ),
    (
        'Hello world!',
        '$6$Jys3bXX5jQA7BpuX$3nA.p9DUezLpvSz0Za5hLze8RqbpiQrAmJ13lA.IlQTrLGKc1XB2AXV2mQNJVxLmMW5TbNyIZEFrgn9TGfBzc/',
    ),
]


@pytest.mark.parametrize('setting,password,expected', SPEC_VECTORS)
def test_spec_vectors(setting, password, expected):
    assert sha512_crypt(password, setting) == expected


@pytest.mark.parametrize('password,stored', PASSLIB_HASHES)
def test_passlib_hashes_verify_and_reproduce(password, stored):
    # the stored string as setting reproduces it exactly: same salt and rounds
    assert sha512_crypt(password, stored) == stored
    assert sha512_crypt(password + '!', stored) != stored


def test_hash_password_uses_random_salt_and_10000_rounds():
    first = hash_password('secret')
    second = hash_password('secret')
    assert first != second
    assert first.startswith('$6$rounds=10000$')
    assert len(first.split('$')[3]) == 16
    assert sha512_crypt('secret', first) == first


def test_ldap_utils_wraps_crypt():
    value = LdapUtils.encrypt_password('secret')
    assert value.startswith('{CRYPT}$6$rounds=10000$')
    assert sha512_crypt('secret', value[len('{CRYPT}') :]) == value[len('{CRYPT}') :]


@pytest.mark.parametrize('setting', ['$5$salt', '$6$rounds=x$salt', '$6$sa*lt'])
def test_rejects_bad_settings(setting):
    with pytest.raises(ValueError):
        sha512_crypt('pw', setting)
