import subprocess
from unittest.mock import Mock

import pytest

from ideasdk.shell.log_tail import LogTail


def _context():
    context = Mock()
    context.lines = []
    context.echo.side_effect = lambda line, end='': context.lines.append(line)
    context.print.side_effect = lambda text: context.lines.append(str(text))
    return context


@pytest.fixture
def log(tmp_path):
    path = tmp_path / 'app.log'
    path.write_text(
        ''.join(f'line {n} {"error" if n % 2 else "ok"}\n' for n in range(1, 6))
    )
    return str(path)


def test_tail_prints_the_last_lines(log):
    context = _context()
    LogTail(context, [log], None, tail=2).invoke()
    assert context.lines == ['line 4 ok\n', 'line 5 error\n']


def test_tail_filters_on_any_token_or_all_tokens(log):
    context = _context()
    LogTail(context, [log], ['error'], tail=100).invoke()
    assert context.lines == ['line 1 error', 'line 3 error', 'line 5 error']

    context = _context()
    LogTail(context, [log], ['5', 'error'], tail=100, **{'and': True}).invoke()
    assert context.lines == ['line 5 error']


def test_command_mode_prints_the_command_without_running_it(log):
    context = _context()
    LogTail(context, [log], ['error'], tail=10, command=True).invoke()
    printed = context.print.call_args.args[0]
    assert printed.endswith(f"-10 {log} | grep -E '(error)'")
    assert context.echo.call_count == 0


def test_a_missing_file_fails(tmp_path):
    with pytest.raises(subprocess.CalledProcessError):
        LogTail(_context(), [str(tmp_path / 'missing.log')], None).invoke()
