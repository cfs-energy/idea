import json
import logging
import time

import pytest

from ideasdk.logging.redaction import RedactingFormatter, redact

MARK = 'Marker!' * 3
TOKEN = '.'.join(['eyJ' + 'h' * 12, 'p' * 20, 's' * 20])


@pytest.mark.parametrize(
    'line',
    [
        f'password={MARK}',
        f'ldap bind --password {MARK} next',
        f'client_secret="{MARK}" ok',
        json.dumps({'user': 'a', 'password': MARK}),
        json.dumps({'AWS_SECRET_ACCESS_KEY': MARK}),
        json.dumps({'body': json.dumps({'refresh_token': MARK})}),
        str({'new_password': MARK, 'n': 1}),
        json.dumps({'secret': f'a"{MARK}'}),
        f'https://b.example.invalid/k?X-Amz-Signature={MARK}&x=1',
        f'Authorization: Bearer {TOKEN}',
        f'token was {TOKEN}',
        f'-----BEGIN RSA PRIVATE KEY-----\n{MARK}\n-----END RSA PRIVATE KEY-----',
        f'-----BEGIN PRIVATE KEY-----\n{MARK}',
    ],
)
def test_a_secret_is_dropped(line):
    clean = redact(line)
    assert MARK not in clean
    assert TOKEN not in clean
    assert '*****' in clean


@pytest.mark.parametrize(
    'line',
    [
        'password_last_set=1700000000 password_max_age=90',
        '"root_password_secret_arn": "arn:aws:secretsmanager:us-east-2:1:secret:x"',
        'Invalid password: must have at least 14 characters',
        'next_token was not given; paginator done',
        "job 12 {'queue': 'normal', 'tokens': 5}",
        'uid=5001 gid=5001 path=/apps/key',
    ],
)
def test_an_ordinary_line_is_unchanged(line):
    assert redact(line) == line


def test_json_stays_json():
    clean = json.loads(redact(json.dumps({'password': 'a"b\\', 'user': 'x'})))
    assert clean == {'password': '*****', 'user': 'x'}


def test_the_formatter_covers_arguments_and_tracebacks():
    formatter = RedactingFormatter('%(message)s')
    try:
        raise ValueError(f'password={MARK}')
    except ValueError as error:
        info = (type(error), error, error.__traceback__)
    record = logging.LogRecord('n', 40, 'f', 1, 'x %s', (f'token={MARK}',), info)
    assert MARK not in formatter.format(record)


def test_a_long_line_is_quick():
    started = time.monotonic()
    for text in ('a' * 200_000, 'a-' * 100_000, '"' * 100_000, 'eyJ' * 60_000):
        redact(text)
    assert time.monotonic() - started < 5
