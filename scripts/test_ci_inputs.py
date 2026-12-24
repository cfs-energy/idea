"""Keep build gates fail-closed and exercise the paths that dependency updates touch."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name('ci-inputs.sh').resolve()


class InputTests(unittest.TestCase):
    def run_gate(self, paths, event='pull_request', diff_status=0):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            git = root / 'git'
            # quotes a non-ASCII path as git does, unless core.quotePath=false is passed
            git.write_text(
                f'#!{sys.executable}\n'
                'import os, sys\n'
                "keep = 'core.quotePath=false' in sys.argv\n"
                "for path in os.environ['TEST_PATHS'].splitlines():\n"
                '    if not keep and not path.isascii():\n'
                "        path = '\"' + ''.join(c if c.isascii() else ''.join(f'\\\\{b:03o}' for b in c.encode()) for c in path) + '\"'\n"
                '    print(path)\n'
                "sys.exit(int(os.environ['TEST_STATUS']))\n"
            )
            git.chmod(0o755)
            output = root / 'outputs'
            result = subprocess.run(
                ['bash', str(SCRIPT)],
                env={
                    **os.environ,
                    'PATH': directory + os.pathsep + os.environ['PATH'],
                    'RUNNER_TEMP': directory,
                    'GITHUB_OUTPUT': str(output),
                    'GITHUB_EVENT_NAME': event,
                    'PR_BASE_SHA': 'base',
                    'TEST_PATHS': paths,
                    'TEST_STATUS': str(diff_status),
                },
                capture_output=True,
                text=True,
            )
            values = (
                dict(line.split('=') for line in output.read_text().splitlines())
                if output.exists()
                else {}
            )
            return result.returncode, values

    def test_changed_inputs_and_docs(self):
        for path, images, release, runtimes in [
            ('requirements/dev.txt', True, False, False),
            ('deployment/ecr/idea-control-plane/Dockerfile', True, False, False),
            ('source/idea/ideactl/scripts/ideactl-linux.Dockerfile', True, True, False),
            ('source/idea/idea-bootstrap/bootstrap.py', True, True, False),
            (
                'source/idea/idea-cluster-manager/webapp/package-lock.json',
                True,
                False,
                False,
            ),
            ('software_versions.yml', True, True, True),
            ('.github/workflows/build_push.yaml', True, True, True),
            ('docs/README.md', False, False, False),
            ('scripts/tooling/requirements.mjs', True, True, False),
            ('mise-tasks/unused', False, False, False),
            # git quotes non-ASCII paths unless told not to, and a quoted path matches no prefix
            (
                'source/idea/idea-cluster-manager/r\u00e9sum\u00e9.py',
                True,
                False,
                False,
            ),
        ]:
            with self.subTest(path=path):
                code, values = self.run_gate(path)
                self.assertEqual(code, 0)
                self.assertEqual(
                    values,
                    {
                        key: str(value).lower()
                        for key, value in [
                            ('images', images),
                            ('release', release),
                            ('runtimes', runtimes),
                            ('version', False),
                        ]
                    },
                )

    def test_version_changes_are_checked(self):
        for path in ['IDEA_VERSION.txt', 'idea-admin.sh']:
            with self.subTest(path=path):
                code, values = self.run_gate(path)
                self.assertEqual(code, 0)
                self.assertEqual(values['version'], 'true')
                # the wrapper names the image's version file, which the image job reads
                self.assertEqual(values['images'], 'true')

    def test_real_renames_out_of_gated_trees(self):
        for source, release in [
            ('deployment/ecr/idea-control-plane/Dockerfile', 'false'),
            ('source/idea/ideactl/resources/input.txt', 'true'),
        ]:
            with (
                self.subTest(source=source),
                tempfile.TemporaryDirectory() as directory,
            ):
                root = Path(directory)

                def git(*args):
                    return subprocess.check_output(
                        ['git', *args], cwd=root, text=True
                    ).strip()

                git('init', '-q')
                git('config', 'commit.gpgsign', 'false')
                git('config', 'core.hooksPath', '/dev/null')
                git('config', 'user.name', 'fixture')
                git('config', 'user.email', 'fixture@example.invalid')
                path = root / source
                path.parent.mkdir(parents=True)
                path.write_text('FROM scratch\n')
                git('add', '.')
                git('commit', '-qm', 'input')
                base = git('rev-parse', 'HEAD')
                (root / 'docs').mkdir()
                git('mv', source, 'docs/example.txt')
                git('commit', '-qm', 'move')
                self.assertTrue(
                    git('diff', '--name-status', '-M', base).startswith('R100')
                )
                output = root / 'outputs'
                subprocess.run(
                    ['bash', str(SCRIPT)],
                    cwd=root,
                    env={
                        **os.environ,
                        'RUNNER_TEMP': directory,
                        'GITHUB_OUTPUT': str(output),
                        'GITHUB_EVENT_NAME': 'pull_request',
                        'PR_BASE_SHA': base,
                    },
                    check=True,
                )
                self.assertEqual(
                    dict(line.split('=') for line in output.read_text().splitlines()),
                    {
                        'images': 'true',
                        'release': release,
                        'runtimes': 'false',
                        'version': 'false',
                    },
                )

    def test_push_dispatch_and_diff_failure(self):
        for event in ['push', 'workflow_dispatch', 'workflow_call']:
            code, values = self.run_gate('', event)
            self.assertEqual(code, 0)
            self.assertEqual(set(values.values()), {'true'})
        code, values = self.run_gate('', diff_status=1)
        self.assertNotEqual(code, 0)
        self.assertEqual(values, {})


if __name__ == '__main__':
    unittest.main()
