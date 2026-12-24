"""
App code must not import cli modules, and the controller cli entry point is smoke-tested
with the controller dependencies.
"""

import pathlib
import re
import subprocess
import sys

import ideavirtualdesktopcontroller

APP_DIR = pathlib.Path(ideavirtualdesktopcontroller.__file__).parent / 'app'
CLI_IMPORT = re.compile(
    r'^\s*(from|import)\s+ideavirtualdesktopcontroller\.cli\b', re.M
)


def test_no_app_module_imports_cli_code():
    offenders = []
    for path in sorted(APP_DIR.rglob('*.py')):
        if CLI_IMPORT.search(path.read_text()):
            offenders.append(str(path.relative_to(APP_DIR)))
    assert offenders == [], f'app modules importing cli code: {offenders}'


def test_cli_main_imports_with_controller_dependencies():
    script = 'import ideavirtualdesktopcontroller.cli.cli_main\nprint("ok")\n'
    result = subprocess.run(
        [sys.executable, '-c', script], capture_output=True, text=True, timeout=120
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == 'ok'
