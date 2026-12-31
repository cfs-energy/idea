"""The hk checks that have no builtin."""

from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name('hook-checks.py')


def run(kind, name, content, fix=False):
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / name
        path.write_bytes(content)
        result = subprocess.run(
            [sys.executable, str(SCRIPT), kind, *(['--fix'] if fix else []), str(path)],
            capture_output=True,
            text=True,
        )
        return result.returncode, path.read_bytes()


class HookChecksTests(unittest.TestCase):
    def test_each_check_passes_good_files_and_fails_bad_ones(self):
        cases = [
            ('json', 'a.json', b'{\n  "a": [\n    1\n  ]\n}\n', b'{"a": [1]}'),
            ('json', 'package.json', b'{"a": 1}', b'{"a": 1, "a": 2}'),
            ('toml', 'a.toml', b'a = 1\n', b'a = \n'),
            ('text', 'a.txt', b'plain\n', b'crlf\r\n'),
            ('text', 'a.txt', b'office\n', 'o\ufb03ce\n'.encode()),
            ('text', 'a.txt', b'a b\n', 'a\u00a0b\n'.encode()),
            ('tabs', 'a.txt', b'    a\n', b'\ta\n'),
        ]
        for kind, name, good, bad in cases:
            with self.subTest(kind=kind, bad=bad):
                self.assertEqual(run(kind, name, good), (0, good))
                self.assertEqual(run(kind, name, bad), (1, bad))

    def test_fix_writes_what_the_check_wants(self):
        cases = [
            ('json', 'a.json', b'{"a": "\xc3\xa9"}', b'{\n  "a": "\\u00e9"\n}\n'),
            ('text', 'a.txt', 'o\ufb03ce\u2009x\r\n'.encode(), b'office x\n'),
            ('tabs', 'a.txt', b'a\tb\n', b'a   b\n'),
        ]
        for kind, name, content, fixed in cases:
            with self.subTest(kind=kind):
                self.assertEqual(run(kind, name, content, fix=True), (1, fixed))
                self.assertEqual(run(kind, name, fixed), (0, fixed))


if __name__ == '__main__':
    unittest.main()
