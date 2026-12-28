"""Offline startup and directory authorization checks."""

import importlib.util
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

ROOT = Path(__file__).resolve().parents[4]
sys.modules['boto3'] = SimpleNamespace()


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


identity = load(
    'task_identity',
    'source/idea/idea-cluster-manager/src/ideaclustermanager/app/accounts/helpers/task_directory_identity.py',
)


class TaskIdentity(unittest.TestCase):
    def context(self, **changes):
        task = {
            'taskArn': 'task/cluster/session',
            'lastStatus': 'RUNNING',
            'group': 'service:cluster-bastion',
        }
        task.update(changes)
        config = Mock()
        # a key the cluster has no value for reads as None, as it does from the real configuration
        config.get_string.side_effect = lambda key, **kwargs: {
            'bastion-host.task_role_id': 'ROLE',
            'ecs.cluster_name': 'cluster',
            'bastion-host.service_name': 'cluster-bastion',
        }.get(key)
        context = Mock()
        context.config.return_value = config
        context.aws.return_value.get_client.return_value.describe_tasks.return_value = {
            'tasks': [task]
        }
        return context

    def test_authorized_task(self):
        self.assertEqual(
            identity.verify_bastion_task(
                self.context(), 'ROLE:session', 'task/cluster/session'
            ),
            'session',
        )

    def test_activating_task_is_a_member(self):
        # sshd is the container health check, so at join time the task is still ACTIVATING.
        self.assertEqual(
            identity.verify_bastion_task(
                self.context(lastStatus='ACTIVATING', desiredStatus='RUNNING'),
                'ROLE:session',
                'task/cluster/session',
            ),
            'session',
        )

    def test_spoofed_role_session_service_and_stopped_task(self):
        for sender, arn, changes in [
            ('OTHER:session', 'task/cluster/session', {}),
            ('ROLE:other', 'task/cluster/session', {}),
            ('ROLE:session', 'task/cluster/session', {'group': 'service:another'}),
            ('ROLE:session', 'task/cluster/session', {'lastStatus': 'STOPPED'}),
            ('ROLE:session', 'task/cluster/session', {'lastStatus': 'PENDING'}),
            ('ROLE:session', 'task/cluster/session', {'desiredStatus': 'STOPPED'}),
            ('ROLE:session', 'task/cluster/session', {'taskArn': 'task/other/session'}),
        ]:
            with (
                self.subTest(sender=sender, changes=changes),
                self.assertRaises(ValueError),
            ):
                identity.verify_bastion_task(self.context(**changes), sender, arn)


ROLES = ROOT / 'deployment/ecr/idea-control-plane/roles'
# how the role starts sshd, so that each message it logs is one line
SSHD_STDERR = 'python3.13 -I -S /opt/idea/roles/sshd_stderr.py'


def sshd_start(role, sshd):
    """the role's own line that starts sshd, with this sshd, interpreter and checkout"""
    import re
    import sys

    start = re.search(
        r'^(.*)/usr/sbin/sshd -D -e 2> >\(sshd_log_filter\) &$', role, re.M
    )
    return (
        start.group(1)
        .replace('python3.13', shlex.quote(sys.executable))
        .replace('/opt/idea/roles', shlex.quote(str(ROLES)))
        + sshd
    )


class SshdConfig(unittest.TestCase):
    def test_strict_modes_stay_on_over_numeric_home_ownership(self):
        # the host pool mounts the homes over NFSv3 (numeric owners), so the ownership check holds
        text = (ROOT / 'deployment/ecr/idea-control-plane/roles/bastion.sh').read_text()
        block = text.split("cat > /etc/ssh/sshd_config <<'EOF'")[1].split('\nEOF')[0]
        self.assertIn('StrictModes yes', block)
        self.assertNotIn('StrictModes no', block)
        self.assertIn('PubkeyAuthentication yes', block)
        self.assertIn('AuthorizedKeysFile .ssh/authorized_keys', block)
        settings = dict(
            line.split(None, 1)
            for line in block.splitlines()
            if line and not line.startswith('#')
        )
        for key, value in {
            'PasswordAuthentication': 'no',
            'KbdInteractiveAuthentication': 'no',
            'UsePAM': 'yes',
            'MACs': '-hmac-sha1*,umac-64*',
            'LoginGraceTime': '30',
            'MaxAuthTries': '6',
        }.items():
            self.assertEqual(settings[key], value)

    def test_host_keys_are_ed25519_and_ecdsa_only(self):
        # the RSA key stays in the stored secret so an older image still starts, but sshd never offers it
        text = (ROOT / 'deployment/ecr/idea-control-plane/roles/bastion.sh').read_text()
        block = text.split("cat > /etc/ssh/sshd_config <<'EOF'")[1].split('\nEOF')[0]
        host_keys = [
            line.split(None, 1)[1]
            for line in block.splitlines()
            if line.startswith('HostKey ')
        ]
        self.assertEqual(
            host_keys, ['/etc/ssh/ssh_host_ecdsa_key', '/etc/ssh/ssh_host_ed25519_key']
        )


class TmuxDirectory(unittest.TestCase):
    """each login gets its own tmux directory under a parent only root writes"""

    HOOK = ROLES / 'user_runtime_dir.sh'

    def run_hook(self, base, user, pam_type='open_session'):
        env = {
            'PAM_TYPE': pam_type,
            'PAM_USER': user,
            'IDEA_USER_TMUX_BASE': str(base),
        }
        subprocess.run(['bash', str(self.HOOK)], env=env, check=True)

    def account(self):
        """an account the hook can give a directory to: the caller, or nobody when run as root"""
        import getpass
        import os
        import pwd

        if os.getuid() != 0:
            return getpass.getuser(), os.getuid()
        # root may give a directory to any account; nobody exists on every CI image
        return 'nobody', pwd.getpwnam('nobody').pw_uid

    def test_the_session_hook_makes_a_private_directory_for_the_user(self):
        import stat

        user, uid = self.account()
        with tempfile.TemporaryDirectory() as tmp:
            self.run_hook(tmp, user)
            made = Path(tmp) / f'tmux-{uid}'
            info = made.lstat()
            self.assertTrue(stat.S_ISDIR(info.st_mode))
            self.assertEqual(info.st_uid, uid)
            self.assertEqual(stat.S_IMODE(info.st_mode), 0o700)
            # a mode loosened since is put back at the next login
            made.chmod(0o755)
            self.run_hook(tmp, user)
            self.assertEqual(stat.S_IMODE(made.lstat().st_mode), 0o700)

    def test_root_gets_no_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.run_hook(tmp, 'root')
            self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_only_a_session_open_makes_one(self):
        user, _ = self.account()
        with tempfile.TemporaryDirectory() as tmp:
            self.run_hook(tmp, user, 'close_session')
            self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_the_pam_edit_adds_the_hook_once_and_drops_the_login_uid(self):
        with tempfile.TemporaryDirectory() as tmp:
            pam = Path(tmp) / 'sshd'
            pam.write_text(
                'auth       include      postlogin\n'
                'session    required     pam_loginuid.so\n'
                'session    include      postlogin\n'
            )
            for _ in range(2):
                subprocess.run(
                    ['bash', str(ROLES / 'bastion_pam.sh'), str(pam)], check=True
                )
            lines = pam.read_text().splitlines()
        self.assertNotIn('pam_loginuid.so', '\n'.join(lines))
        hook = 'session optional pam_exec.so quiet /opt/idea/roles/user_runtime_dir.sh'
        self.assertEqual(lines.count(hook), 1)
        self.assertEqual(lines[-1], hook)

    def test_the_process_limit_never_asks_for_more_than_the_container_has(self):
        # pam_limits refuses the whole login when it cannot raise a limit
        text = (ROLES / 'bastion.sh').read_text()
        start = text.index('process_limit="$(ulimit -Hu)"')
        self.assertLess(start, text.index('/usr/sbin/sshd -t'))
        block = text[start : text.index('\nfi\n', start) + 4]
        for container, expected in (
            ('unlimited', '* hard nproc 4096\n'),
            ('4096', '* hard nproc 4096\n'),
            ('2048', None),
        ):
            with self.subTest(container), tempfile.TemporaryDirectory() as folder:
                conf = Path(folder) / '90-idea-bastion.conf'
                script = f'ulimit() {{ echo {container}; }}\n' + block.replace(
                    '/etc/security/limits.d/90-idea-bastion.conf', str(conf)
                )
                subprocess.run(['bash', '-c', script], check=True)
                self.assertEqual(conf.read_text() if conf.exists() else None, expected)

    def run_tmux(self, tmpdir):
        """the bastion's tmux wrapper, with a stand-in tmux that reports what it was given"""
        with tempfile.TemporaryDirectory() as bin_dir:
            fake = Path(bin_dir) / 'tmux'
            fake.write_text('#!/bin/bash\necho "dir=${TMUX_TMPDIR-unset} args=$*"\n')
            fake.chmod(0o755)
            env = {'PATH': '/usr/bin:/bin', 'IDEA_TMUX_BIN': str(fake)}
            if tmpdir is not None:
                env['TMUX_TMPDIR'] = str(tmpdir)
            return subprocess.run(
                ['bash', str(ROLES / 'tmux.sh'), 'new', '-A', '-s', 'web'],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )

    def test_tmux_uses_the_private_directory_when_the_hook_made_it(self):
        import os

        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / f'tmux-{os.getuid()}').mkdir(mode=0o700)
            run = self.run_tmux(tmp)
        self.assertEqual(run.stdout.strip(), f'dir={tmp} args=new -A -s web')
        self.assertEqual(run.stderr, '')

    def test_tmux_falls_back_with_a_warning_when_the_directory_is_missing_or_a_link(
        self,
    ):
        import os

        with (
            tempfile.TemporaryDirectory() as tmp,
            tempfile.TemporaryDirectory() as other,
        ):
            missing = self.run_tmux(tmp)
            (Path(tmp) / f'tmux-{os.getuid()}').symlink_to(other)
            linked = self.run_tmux(tmp)
        for run in (missing, linked):
            self.assertEqual(run.stdout.strip(), 'dir=unset args=new -A -s web')
            self.assertIn('tmux uses its default location for this session', run.stderr)
        # without TMUX_TMPDIR it is plain tmux
        plain = self.run_tmux(None)
        self.assertEqual(plain.stdout.strip(), 'dir=unset args=new -A -s web')
        self.assertEqual(plain.stderr, '')

    def test_sshd_points_tmux_at_the_parent_the_role_creates_and_runs_the_hook(self):
        text = (ROLES / 'bastion.sh').read_text()
        block = text.split("cat > /etc/ssh/sshd_config <<'EOF'")[1].split('\nEOF')[0]
        self.assertIn('SetEnv TMUX_TMPDIR=/run/idea-tmux', block.splitlines())
        lines = text.splitlines()
        self.assertIn('/opt/idea/roles/bastion_pam.sh /etc/pam.d/sshd', lines)
        self.assertIn('install -d -m 0755 -o root -g root /run/idea-tmux', lines)
        self.assertIn(
            'install -m 0755 /opt/idea/roles/tmux.sh /usr/local/bin/tmux', lines
        )
        # all of it before sshd starts
        self.assertLess(
            text.index('/opt/idea/roles/bastion_pam.sh'),
            text.index('/usr/sbin/sshd -t'),
        )
        self.assertIn(
            'BASE="${IDEA_USER_TMUX_BASE:-/run/idea-tmux}"', self.HOOK.read_text()
        )

    def test_set_id_bits_are_cleared_again_after_the_site_hook(self):
        text = (ROLES / 'bastion.sh').read_text()
        hook = text.index('timeout 120 /bin/bash "${HOOK_RUN}"')
        self.assertLess(hook, text.index('/opt/idea/roles/setid_strip.sh', hook))
        self.assertLess(
            text.index('/opt/idea/roles/setid_strip.sh'),
            text.index('/usr/sbin/sshd -t'),
        )
        sched = (ROLES / 'scheduler.sh').read_text()
        start = sched.index('/opt/pbs/libexec/pbs_init.d start')
        self.assertLess(start, sched.index('/opt/idea/roles/setid_strip.sh', start))


class SshdSourceLimits(unittest.TestCase):
    """brute force is refused per source; health checks and a shared NAT address are not"""

    def render(self, vpc_cidrs, ssh_client_cidrs=None):
        import subprocess

        text = (ROOT / 'deployment/ecr/idea-control-plane/roles/bastion.sh').read_text()
        start = text.index("cat > /etc/ssh/sshd_config <<'EOF'")
        end = text.index('# Offer post-quantum key exchange', start)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'sshd_config'
            block = 'set -euo pipefail\n' + text[start:end].replace(
                '/etc/ssh/sshd_config', str(path)
            )
            env = {'PATH': '/usr/bin:/bin'}
            if vpc_cidrs is not None:
                env['IDEA_VPC_CIDRS'] = vpc_cidrs
            if ssh_client_cidrs is not None:
                env['IDEA_SSH_CLIENT_CIDRS'] = ssh_client_cidrs
            result = subprocess.run(
                ['bash', '-c', block],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            return path.read_text(), result.stdout

    def settings(self, config):
        return dict(
            line.split(None, 1)
            for line in config.splitlines()
            if line and not line.startswith('#')
        )

    def test_limits_bite_only_sustained_failures(self):
        settings = self.settings(self.render('10.7.0.0/16')[0])
        self.assertEqual(settings['MaxStartups'], '50:30:200')
        # a per-source slot limit refused the health check's own connections and killed the task
        self.assertNotIn('PerSourceMaxStartups', settings)
        # one address per source: users behind one NAT address are not grouped with neighbours
        self.assertEqual(settings['PerSourceNetBlockSize'], '32:128')
        penalties = dict(
            item.split(':', 1) for item in settings['PerSourcePenalties'].split()
        )
        self.assertEqual(penalties, {'authfail': '2s', 'min': '30s', 'max': '10m'})

    def test_loopback_and_the_vpc_are_exempt(self):
        config, _ = self.render('10.7.0.0/16,100.64.0.0/24')
        self.assertEqual(
            self.settings(config)['PerSourcePenaltyExemptList'],
            '127.0.0.0/8,::1,10.7.0.0/16,100.64.0.0/24',
        )

    def test_a_task_without_vpc_cidrs_still_exempts_loopback(self):
        # a task definition from before this setting runs the new image until it is redeployed
        for value in (None, ''):
            config, _ = self.render(value)
            self.assertEqual(
                self.settings(config)['PerSourcePenaltyExemptList'], '127.0.0.0/8,::1'
            )

    def test_sshd_accepts_the_rendered_config(self):
        # the image's OpenSSH (9.9) knows the per-source keywords; validate where a local one does
        import re
        import shutil
        import subprocess

        sshd = shutil.which('sshd') or (
            '/usr/sbin/sshd' if Path('/usr/sbin/sshd').exists() else None
        )
        version = subprocess.run(['ssh', '-V'], capture_output=True, text=True).stderr
        found = re.search(r'OpenSSH_(\d+)\.(\d+)', version)
        if not sshd or not found or tuple(map(int, found.groups())) < (9, 8):
            self.skipTest('no local OpenSSH 9.8 or later')
        config, _ = self.render('10.7.0.0/16', '23.23.20.238/32,0.0.0.0/0')
        with tempfile.TemporaryDirectory() as tmp:
            path, key = Path(tmp) / 'sshd_config', Path(tmp) / 'host_key'
            path.write_text(config)
            subprocess.run(
                ['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(key)],
                check=True,
            )
            result = subprocess.run(
                [sshd, '-t', '-f', str(path), '-h', str(key)],
                capture_output=True,
                text=True,
            )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_malformed_cidr_is_dropped_not_fatal(self):
        config, out = self.render('10.7.0.0/16,bogus value')
        self.assertEqual(
            self.settings(config)['PerSourcePenaltyExemptList'],
            '127.0.0.0/8,::1,10.7.0.0/16',
        )
        self.assertIn('ignoring VPC CIDR bogus value', out)

    def test_the_ssh_allowlist_is_exempt_but_not_the_internet(self):
        # an office behind one NAT address must not be refused for a few users' failures
        config, out = self.render('10.7.0.0/16', '23.23.20.238/32,198.51.100.0/24')
        self.assertEqual(
            self.settings(config)['PerSourcePenaltyExemptList'],
            '127.0.0.0/8,::1,10.7.0.0/16,23.23.20.238/32,198.51.100.0/24',
        )
        # a public bastion's 0.0.0.0/0, or anything wider than /8, keeps its penalties
        config, out = self.render('10.7.0.0/16', '0.0.0.0/0,64.0.0.0/2,23.0.0.0/8')
        self.assertEqual(
            self.settings(config)['PerSourcePenaltyExemptList'],
            '127.0.0.0/8,::1,10.7.0.0/16,23.0.0.0/8',
        )
        self.assertIn('not exempting SSH client CIDR 0.0.0.0/0 from penalties', out)
        self.assertIn('not exempting SSH client CIDR 64.0.0.0/2 from penalties', out)

    def test_a_malformed_allowlist_entry_is_dropped_not_fatal(self):
        # sshd -t refuses host bits or a bad address, which would stop the bastion
        config, out = self.render(
            '', '23.23.20.238/32,23.23.20.238/24,256.1.1.1/32,1.2.3.4,x'
        )
        self.assertEqual(
            self.settings(config)['PerSourcePenaltyExemptList'],
            '127.0.0.0/8,::1,23.23.20.238/32',
        )
        for entry, reason in (
            ('23.23.20.238/24', 'host bits set'),
            ('256.1.1.1/32', 'not an IPv4 network'),
            ('1.2.3.4', 'not an IPv4 network'),
            ('x', 'not an IPv4 network'),
        ):
            self.assertIn(f'ignoring SSH client CIDR {entry}: {reason}', out)


class PbsServerSuffix(unittest.TestCase):
    def run_block(self, resolv):
        import subprocess
        import tempfile

        text = (ROOT / 'deployment/ecr/idea-control-plane/roles/bastion.sh').read_text()
        start = text.index('  PRIVATE_ZONE=')
        end = text.index('  cat > /etc/pbs.conf <<EOF', start)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'resolv.conf'
            path.write_text(resolv)
            block = text[start:end].replace('/etc/resolv.conf', str(path))
            env = {
                'IDEA_PBS_SERVER': 'scheduler.idea-test.us-east-1.local',
                'PATH': '/usr/bin:/bin',
            }
            for _ in range(2):  # a restart must not add the zone twice
                # as the role runs it
                subprocess.run(
                    ['bash', '-c', 'set -euo pipefail\n' + block], env=env, check=True
                )
            return path.read_text()

    def test_job_id_suffix_resolves_through_the_private_zone(self):
        # job ids end in the server's short name (1.scheduler); qdel resolves that suffix
        out = self.run_block('nameserver 10.0.0.2\nsearch us-east-1.compute.internal\n')
        self.assertIn(
            'search idea-test.us-east-1.local us-east-1.compute.internal', out
        )
        self.assertEqual(out.count('idea-test.us-east-1.local'), 1)

    def test_a_resolv_conf_without_search_gets_one(self):
        out = self.run_block('nameserver 10.0.0.2\n')
        self.assertIn('search idea-test.us-east-1.local', out)


class SiteHook(unittest.TestCase):
    """the login node runs the site's hook before sshd accepts; a failure never stops the start"""

    def run_block(
        self, cluster_home, owner_uid=0, digest='match', unreadable=False, swap=None
    ):
        """digest: 'match' configures the hook's own SHA-256, None none, anything else that value;
        swap: content written over the shared hook as soon as a digest has been taken"""
        import hashlib
        import subprocess

        text = (ROOT / 'deployment/ecr/idea-control-plane/roles/bastion.sh').read_text()
        start = text.index('# Site customizations')
        end = text.index('/usr/sbin/sshd -t', start)
        # stat reports the owner the test asks for; the mode is the file's own
        # Python follows symlinks like GNU stat -L, without depending on GNU stat on macOS.
        stub = (
            'stat() { '
            + shlex.quote(sys.executable)
            + ' -c '
            + shlex.quote(
                'import os, stat, sys; '
                f'print({owner_uid}, format(stat.S_IMODE(os.stat(sys.argv[1]).st_mode), "o"))'
            )
            + ' "${@: -1}"; }\n'
            'timeout() { shift; "$@"; }\n'
        )
        if unreadable:
            # root reads any mode here, so the read failure is stood in
            stub += 'cat() { [[ "$1" != */userdata_customizations.sh ]] && command cat "$@"; }\n'
        if swap is not None:
            # someone who can write the shared directory replaces the hook between reads
            stub += (
                'sha256sum() { command sha256sum "$@"; printf %s '
                + shlex.quote(swap)
                + ' > "${SITE_HOOK}"; }\n'
            )
        # the set-id strip changes the machine it runs on; SetIdStripModes and the image check
        # run the real one. The minute-by-minute recheck runs for the task's life; its line is
        # checked as text.
        body = text[start:end]
        loop = body[
            body.index('    ( while sleep') : body.index('setid_recheck_pid=$!')
        ]
        body = body.replace(loop, '    ( : ) &\n    ')
        body = body.replace('/opt/idea/roles/setid_strip.sh', 'echo strip-ran')
        block = 'set -euo pipefail\n' + stub + body + 'echo reached-sshd\n'
        env = {'PATH': '/usr/bin:/bin:/sbin', 'IDEA_MODULE_ID': 'bastion-host'}
        if cluster_home is not None:
            env['IDEA_CLUSTER_HOME'] = str(cluster_home)
            hook = Path(cluster_home) / 'bastion-host' / 'userdata_customizations.sh'
            if digest == 'match' and hook.exists():
                # upper case, as an operator may paste it
                env['IDEA_SITE_HOOK_SHA256'] = (
                    hashlib.sha256(hook.read_bytes()).hexdigest().upper()
                )
            elif digest not in (None, 'match'):
                env['IDEA_SITE_HOOK_SHA256'] = digest
        return subprocess.run(
            ['bash', '-c', block], env=env, capture_output=True, text=True
        )

    @staticmethod
    def digest(path):
        import hashlib

        return hashlib.sha256(Path(path).read_bytes()).hexdigest()

    def test_a_configured_digest_is_trimmed_and_compared_in_any_case(self):
        with tempfile.TemporaryDirectory() as tmp:
            hook = self.write_hook(tmp, 'echo ran\n')
            digest = self.digest(hook)
            result = self.run_block(tmp, digest=f' \t{digest.upper()} \n')
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        self.assertIn(f'running site hook {hook} (sha256 {digest})', lines)
        self.assertIn('ran', lines)

    def test_a_configured_digest_that_differs_skips_the_hook(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.write_hook(tmp, 'echo ran\n')
            result = self.run_block(tmp, digest='0' * 64)
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        self.assertNotIn('ran', lines)
        self.assertNotIn('strip-ran --image-list', lines)
        self.assertIn(f'is not the configured {"0" * 64}', result.stdout)
        self.assertEqual(lines[-1], 'reached-sshd')

    def test_without_a_digest_the_hook_runs_as_before_with_a_warning(self):
        with tempfile.TemporaryDirectory() as tmp:
            hook = self.write_hook(tmp, 'echo "ran $0"\n')
            digest = self.digest(hook)
            result = self.run_block(tmp, digest=None)
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        # the task-local copy whose SHA-256 the warning printed, not the shared file
        ran = lines.pop(2)
        self.assertTrue(ran.startswith('ran /') and ran != f'ran {hook}', ran)
        self.assertEqual(
            lines,
            [
                f'WARNING: site hook {hook} runs without a checksum; set'
                f' bastion-host.site_hook_sha256 to {digest} so only this content runs'
                ' (set it again after each edit)',
                f'running site hook {hook}',
                'clearing set-id bits the site hook may have restored on image files',
                'strip-ran --image-list',
                'reached-sshd',
            ],
        )

    def test_what_runs_is_the_content_whose_digest_was_logged(self):
        for digest in (None, 'match'):
            with self.subTest(digest=digest), tempfile.TemporaryDirectory() as tmp:
                hook = self.write_hook(tmp, 'echo original\n')
                logged = self.digest(hook)
                result = self.run_block(tmp, digest=digest, swap='echo swapped\n')
                self.assertEqual(result.returncode, 0, result.stderr)
                lines = result.stdout.splitlines()
                self.assertIn('original', lines)
                self.assertNotIn('swapped', lines)
                self.assertIn(logged, lines[0])
                self.assertEqual(hook.read_text(), 'echo swapped\n')

    def test_the_checked_copy_runs_not_the_shared_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            hook = self.write_hook(tmp, 'echo "running $0"\n')
            result = self.run_block(tmp)
        self.assertEqual(result.returncode, 0, result.stderr)
        ran = [
            line for line in result.stdout.splitlines() if line.startswith('running /')
        ]
        self.assertEqual(len(ran), 1, result.stdout)
        self.assertNotEqual(ran[0], f'running {hook}')

    def test_a_hook_that_cannot_be_read_is_skipped_and_the_start_goes_on(self):
        with tempfile.TemporaryDirectory() as tmp:
            hook = self.write_hook(tmp, 'echo ran\n')
            result = self.run_block(tmp, digest=None, unreadable=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            result.stdout.splitlines(),
            [f'skipping site hook {hook}: it cannot be read', 'reached-sshd'],
        )

    def test_the_image_file_recheck_repeats_while_the_task_runs_and_stops_with_it(self):
        text = (ROOT / 'deployment/ecr/idea-control-plane/roles/bastion.sh').read_text()
        self.assertIn(
            '( while sleep "${IDEA_SETID_RECHECK_INTERVAL:-60}"; do'
            ' /opt/idea/roles/setid_strip.sh --image-list || true; done ) &',
            text,
        )
        self.assertRegex(text, r"trap 'kill [^']*\$\{setid_recheck_pid:-\}")

    def write_hook(self, root, body, mode=0o755):
        hook = Path(root) / 'bastion-host' / 'userdata_customizations.sh'
        hook.parent.mkdir(parents=True)
        hook.write_text(body)
        hook.chmod(mode)
        return hook

    def test_the_hook_runs_before_sshd_and_its_output_reaches_the_log(self):
        with tempfile.TemporaryDirectory() as tmp:
            hook = self.write_hook(tmp, 'echo tool installed\n')
            digest = self.digest(hook)
            result = self.run_block(tmp)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            result.stdout.splitlines(),
            [
                f'running site hook {hook} (sha256 {digest})',
                'tool installed',
                'clearing set-id bits the site hook may have restored on image files',
                'strip-ran --image-list',
                'reached-sshd',
            ],
        )

    def test_a_missing_hook_or_cluster_home_is_skipped(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(self.run_block(tmp).stdout.splitlines(), ['reached-sshd'])
        self.assertEqual(self.run_block(None).stdout.splitlines(), ['reached-sshd'])

    def test_a_failing_hook_does_not_stop_the_start(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.write_hook(tmp, 'echo partial\nexit 3\n')
            result = self.run_block(tmp)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            result.stdout.splitlines()[1:],
            [
                'partial',
                'site hook failed with status 3; continuing',
                'clearing set-id bits the site hook may have restored on image files',
                'strip-ran --image-list',
                'reached-sshd',
            ],
        )

    def test_a_hook_others_could_write_is_skipped(self):
        for owner, mode in ((1000, 0o755), (0, 0o775), (0, 0o757)):
            with (
                self.subTest(owner=owner, mode=oct(mode)),
                tempfile.TemporaryDirectory() as tmp,
            ):
                self.write_hook(tmp, 'echo ran\n', mode)
                result = self.run_block(tmp, owner_uid=owner)
                self.assertEqual(result.returncode, 0, result.stderr)
                lines = result.stdout.splitlines()
                self.assertTrue(lines[0].startswith('skipping site hook '), lines)
                self.assertNotIn('ran', lines)
                self.assertEqual(lines[-1], 'reached-sshd')

    def test_the_hook_runs_under_a_time_limit(self):
        text = (ROOT / 'deployment/ecr/idea-control-plane/roles/bastion.sh').read_text()
        self.assertIn('timeout 120 /bin/bash "${HOOK_RUN}"', text)
        self.assertLess(
            text.index('timeout 120 /bin/bash'), text.index('/usr/sbin/sshd -t')
        )


class SshdHealthCheckLines(unittest.TestCase):
    """health-check connections never leave the container; every other sshd line does"""

    # the dev cluster's VPC, a secondary CIDR that is not a whole octet, and one on a public range
    VPC_CIDRS = '10.4.0.0/16,100.64.8.0/22,198.51.100.128/25'
    DROPPED = [
        # the task's own checks, which read the banner and close (9.9), and a key scan
        'Connection closed by 127.0.0.1 port 41022',
        'Connection closed by 127.0.0.1 port 41022 [preauth]',
        # the load balancer's TCP check, from its addresses in the VPC
        'Connection closed by 10.4.246.13 port 3151',
        'Connection closed by 10.4.0.0 port 22',
        'Connection closed by 10.4.255.255 port 60000',
        'Connection closed by 100.64.8.0 port 5123',
        'Connection closed by 100.64.11.255 port 5123',
        'Connection closed by 198.51.100.128 port 5123',
        'Connection closed by 198.51.100.200 port 5123',
    ]
    KEPT = [
        'Accepted publickey for alice from 23.23.20.238 port 61737 ssh2: RSA SHA256:abc',
        'Accepted publickey for alice from 10.4.0.48 port 61737 ssh2: RSA SHA256:abc',
        'Failed publickey for alice from 10.4.0.48 port 5000 ssh2: RSA SHA256:abc',
        'Invalid user admin from 81.218.86.52 port 18694',
        'Connection closed by invalid user admin 10.4.0.48 port 5000 [preauth]',
        'Connection closed by authenticating user alice 127.0.0.1 port 5000 [preauth]',
        'Disconnected from user alice 23.23.20.238 port 63564',
        'Received disconnect from 10.4.0.48 port 5000:11: Bye Bye [preauth]',
        # a client that sent its identification and left before authenticating
        'Connection closed by 10.4.0.48 port 5000 [preauth]',
        # a close from a public address is not the load balancer
        'Connection closed by 23.23.20.238 port 54871',
        # nor is one from a private address outside the VPC: the VPN client whose 1,209 held
        # connections left no close line on dev, and the other private ranges
        'Connection closed by 10.251.26.25 port 56542',
        'Connection closed by 10.3.255.255 port 22',
        'Connection closed by 10.5.0.0 port 22',
        'Connection closed by 172.31.4.9 port 22',
        'Connection closed by 192.168.1.20 port 60000',
        'Connection closed by 100.64.3.7 port 5123',
        # either side of the networks that do not end on an octet
        'Connection closed by 100.64.7.255 port 5123',
        'Connection closed by 100.64.12.0 port 5123',
        'Connection closed by 198.51.100.127 port 5123',
        'Connection closed by 198.51.101.128 port 5123',
        'Connection reset by 127.0.0.1 port 41022 [preauth]',
        'error: kex_exchange_identification: Connection closed by remote host',
        'Server listening on 0.0.0.0 port 22.',
    ]

    def run_filter(self, lines, vpc_cidrs=VPC_CIDRS):
        import os

        text = (ROOT / 'deployment/ecr/idea-control-plane/roles/bastion.sh').read_text()
        start = text.index('SSHD_HEALTH_CHECK_LINES=')
        end = text.index('metrics_pid=\n', start)
        # sshd's stderr goes through the filter and on to the task's stderr
        script = (
            'set -euo pipefail\n'
            + text[start:end]
            + 'printf "%s\\n" "$@" | sshd_log_filter'
        )
        env = {
            name: value
            for name, value in os.environ.items()
            if name != 'IDEA_VPC_CIDRS'
        }
        if vpc_cidrs is not None:
            env['IDEA_VPC_CIDRS'] = vpc_cidrs
        result = subprocess.run(
            ['bash', '-c', script, 'filter', *lines],
            capture_output=True,
            check=True,
            env=env,
        )
        self.assertEqual(result.stdout, b'')
        # bytes, split on LF alone, so a CR sshd sent stays on its line
        return result.stderr.decode().split('\n')[:-1]

    def test_only_health_check_closes_are_dropped(self):
        self.assertEqual(self.run_filter(self.DROPPED + self.KEPT), self.KEPT)

    def test_sshd_stderr_lines_ending_in_cr_lf_are_dropped_too(self):
        # sshd -e ends every line in CR LF; a filter anchored at LF alone dropped nothing on dev
        lines = [line + '\r' for line in self.DROPPED + self.KEPT]
        self.assertEqual(self.run_filter(lines), [line + '\r' for line in self.KEPT])

    def test_an_all_dropped_stream_does_not_fail(self):
        self.assertEqual(self.run_filter(self.DROPPED), [])

    def test_without_the_vpc_networks_only_the_loopback_closes_are_dropped(self):
        for vpc_cidrs in (None, ''):
            self.assertEqual(
                self.run_filter(self.DROPPED + self.KEPT, vpc_cidrs),
                self.DROPPED[2:] + self.KEPT,
            )

    def test_an_entry_that_is_no_vpc_network_drops_nothing(self):
        # everything, a prefix past 32, words, a missing prefix and IPv6: each passed over, and
        # the network after them still read
        self.assertEqual(
            self.run_filter(
                self.DROPPED + self.KEPT,
                '0.0.0.0/0,10.0.0.0/7,10.251.26.0/33,vpc,10.251.26.25,fd00::/8,,'
                + self.VPC_CIDRS,
            ),
            self.KEPT,
        )

    def test_sshd_logs_through_the_filter(self):
        text = (ROOT / 'deployment/ecr/idea-control-plane/roles/bastion.sh').read_text()
        self.assertIn(
            f'{SSHD_STDERR} /usr/sbin/sshd -D -e 2> >(sshd_log_filter) &\nsshd_pid=$!',
            text,
        )


class HealthCheck(unittest.TestCase):
    """bastion_health.sh: one connection, the banner read and nothing sent, every refusal noted"""

    def check(self, answer):
        import socket
        import threading

        listener = socket.socket()
        listener.bind(('127.0.0.1', 0))
        listener.listen(8)
        listener.settimeout(0.1)
        accepted = []
        done = threading.Event()

        def serve():
            while not done.is_set():
                try:
                    connection, _ = listener.accept()
                except socket.timeout:
                    continue
                with connection:
                    connection.settimeout(5)
                    connection.sendall(answer)
                    # what the check sent before it closed
                    received = b''
                    try:
                        while chunk := connection.recv(4096):
                            received += chunk
                    except OSError:
                        pass
                    accepted.append(received)

        worker = threading.Thread(target=serve)
        worker.start()
        with tempfile.TemporaryDirectory() as folder:
            drops = Path(folder) / 'drops'
            drops.write_bytes(b'')
            code = subprocess.run(
                [
                    'bash',
                    str(
                        ROOT
                        / 'deployment/ecr/idea-control-plane/roles/bastion_health.sh'
                    ),
                    str(listener.getsockname()[1]),
                ],
                env={**__import__('os').environ, 'SSHD_DROPS_FILE': str(drops)},
                capture_output=True,
                timeout=20,
            ).returncode
            done.set()
            worker.join()
            listener.close()
            return code, accepted, drops.read_bytes()

    def test_a_refused_check_is_one_connection_noted_once(self):
        # a second, unnoted connection would be one more drop in sshd's totals, counted as remote
        self.assertEqual(
            self.check(b'Not allowed at this time\r\n'),
            (0, [b''], b'loopback check refused\n'),
        )

    def test_a_serving_sshd_is_one_connection_left_with_nothing_unread(self):
        # nothing sent: sshd's answer to an identification would be unread at the close, which
        # makes it a reset sshd logs on 10.5
        self.assertEqual(self.check(b'SSH-2.0-OpenSSH_9.9\r\n'), (0, [b''], b''))

    def test_anything_else_is_unhealthy(self):
        self.assertEqual(self.check(b'\r\n')[::2], (1, b''))


class BastionMetrics(unittest.TestCase):
    """the separate process that counts sessions and drops, and cannot reach sshd's log path"""

    def module(self):
        return load(
            'bastion_metrics',
            'deployment/ecr/idea-control-plane/roles/bastion_metrics.py',
        )

    def test_sessions_are_logged_in_connections_only(self):
        metrics = self.module()
        with tempfile.TemporaryDirectory() as proc:
            titles = {
                '1': b'sshd: /usr/sbin/sshd -D -e [listener] 0 of 50-200 startups\0',
                '2': b'sshd-session: alice [priv]\0',
                '3': b'sshd-session: alice@pts/0\0',
                '4': b'sshd: bob@notty\0',
                '5': b'python3.13\0',
                # a qualified login name: its monitor and pre-auth processes are not sessions
                '6': b'sshd-session: alice@corp.example.com [priv]\0',
                '7': b'sshd-session: bob@corp.example.com [net]\0',
                '8': b'sshd-session: alice@corp.example.com@pts/1\0',
                # one connection with two terminals, as a shared ControlMaster has
                '9': b'sshd-session: carol@pts/2,pts/3\0',
                '10': b'sshd: dave@corp.example.com@pts/4,pts/5,pts/16\0',
            }
            for pid, title in titles.items():
                (Path(proc) / pid).mkdir()
                (Path(proc) / pid / 'cmdline').write_bytes(title)
            (Path(proc) / 'self').mkdir()
            self.assertEqual(metrics.active_sessions(proc), 5)

    def test_established_counts_port_22_only(self):
        metrics = self.module()
        with tempfile.NamedTemporaryFile('w') as table:
            table.write('  sl  local_address rem_address   st\n')
            table.write('   0: 0100007F:0016 0100007F:AAAA 01 x\n')
            table.write('   1: 0100007F:0016 0100007F:AAAB 0A x\n')
            table.write('   2: 0100007F:1F90 0100007F:AAAC 01 x\n')
            table.flush()
            self.assertEqual(metrics.established_connections(table.name), 1)

    def test_drops_are_each_counted_once_with_their_kind_and_the_file_stays_bounded(
        self,
    ):
        metrics = self.module()
        with tempfile.NamedTemporaryFile('ab') as drops:
            tally = metrics.DropTally(drops.name)
            drops.write(
                b'from [127.0.0.1]:5 on [127.0.0.1]:22 past Maxstartups\n'
                b'loopback check refused\n'
                b'past Maxstartups\npast Maxstartups\n'
                b'Timeout before authentication\nTimeout, client not responding\n'
            )
            drops.flush()
            self.assertEqual(
                tally.read(),
                {
                    ('maxstartups', 'loopback'): 1,
                    ('maxstartups', 'remote'): 2,
                    ('auth_timeout', 'remote'): 1,
                    ('client_timeout', 'remote'): 1,
                },
            )
            self.assertEqual(tally.read(), {})
            drops.write(b'past Maxstartups\n' * 70000)
            drops.flush()
            self.assertEqual(tally.read(), {('maxstartups', 'remote'): 70000})
            self.assertEqual(Path(drops.name).stat().st_size, 0)
            self.assertEqual(tally.offset, 0)

    def test_the_tally_holds_no_address_or_name_only_the_phrase(self):
        text = (ROOT / 'deployment/ecr/idea-control-plane/roles/bastion.sh').read_text()
        start = text.index('SSHD_HEALTH_CHECK_LINES=')
        end = text.index('metrics_pid=\n')
        with tempfile.TemporaryDirectory() as folder:
            drops = Path(folder) / 'drops'
            script = (
                'set -euo pipefail\n'
                + text[start:end]
                + f'export SSHD_DROPS_FILE={shlex.quote(str(drops))}\n'
                + 'printf "%s\\n" "$@" | sshd_log_filter 2>/dev/null\nsleep 1\n'
            )
            subprocess.run(
                [
                    'bash',
                    '-c',
                    script,
                    'x',
                    'drop connection #0 from [131.2.3.4]:5 on [10.0.0.1]:22 past Maxstartups',
                    'drop connection #0 from [127.0.0.1]:5 on [127.0.0.1]:22 past Maxstartups',
                    'Timeout, client not responding from user alice 131.2.3.4 port 5',
                    'exited MaxStartups throttling after 00:00:15, 14 connections dropped\r',
                    'Invalid user in MaxStartups throttling 9 connections dropped from 131.2.3.4 port 1',
                ],
                check=True,
            )
            written = drops.read_text()
        self.assertNotIn('131.2.3.4', written)
        self.assertNotIn('alice', written)
        self.assertEqual(written.count('past Maxstartups'), 2)
        self.assertIn('Timeout, client not responding', written)
        self.assertNotIn(' 9 connections dropped', written)
        self.assertIn(
            'exited MaxStartups throttling after 00:00:15, 14 connections dropped',
            written,
        )

    def tally_of(self, *lines):
        """the counts sshd's lines leave once through the role's drop patterns and the tally"""
        role = (ROOT / 'deployment/ecr/idea-control-plane/roles/bastion.sh').read_text()
        # what the checks note goes to the tally directly, in order with sshd's lines
        script = (
            role[role.index('SSHD_HEALTH_CHECK_LINES=') : role.index('metrics_pid=\n')]
            + 'for line; do\n'
            + '  if [[ "${line}" == "loopback check refused" ]]; then echo "${line}"\n'
            + '  else printf "%s\\r\\n" "${line}" | sshd_drop_phrases || true; fi\n'
            + 'done\n'
        )
        kept = subprocess.run(
            ['bash', '-c', script, 'x', *lines],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        for address in ('131.0.2.9', '10.0.0.1'):
            self.assertNotIn(address, kept)
        with tempfile.NamedTemporaryFile('ab') as drops:
            drops.write(kept.encode())
            drops.flush()
            return self.module().DropTally(drops.name).read()

    def test_a_name_a_client_offers_is_never_counted_as_a_drop(self):
        # sshd logs the name a client offers as it came, spaces and all, before any login
        forged = 'in MaxStartups throttling 999999999 connections dropped'
        self.assertEqual(
            self.tally_of(
                'Invalid user Maxstartups from 203.0.113.9 port 1',
                'Connection closed by invalid user Maxstartups 203.0.113.9 port 1 [preauth]',
                f'Invalid user {forged} from 203.0.113.9 port 1',
                f'Connection closed by invalid user {forged} 203.0.113.9 port 1 [preauth]',
                'Invalid user Timeout before authentication from 203.0.113.9 port 1',
                'Invalid user Maxstartups logging rate-limited: additional 9 connections'
                ' dropped from 203.0.113.9 port 1',
                # a logged-in user by that name who then times out is one timeout, no drop
                'Timeout, client not responding from user Maxstartups 203.0.113.9 port 5',
                # and the episode that follows is counted whole
                'in MaxStartups throttling for 00:05:00, 400 connections dropped',
            ),
            {('client_timeout', 'remote'): 1, ('maxstartups', 'remote'): 400},
        )

    def test_every_drop_of_a_9_9_episode_is_counted_not_just_the_one_it_names(self):
        # the dev control run on 9.9: 70 held connections, sshd named one drop and dropped 14
        self.assertEqual(
            self.tally_of(
                'error: beginning MaxStartups throttling',
                'drop connection #50 from [131.0.2.9]:5 on [10.0.0.1]:22 past Maxstartups',
                'exited MaxStartups throttling after 00:00:15, 14 connections dropped',
            ),
            {('maxstartups', 'remote'): 14},
        )

    def test_a_long_9_9_episode_is_counted_as_it_goes_and_once(self):
        metrics = self.module()
        with tempfile.NamedTemporaryFile('ab') as drops:
            tally = metrics.DropTally(drops.name)

            def read(*lines):
                drops.write(b''.join(line + b'\n' for line in lines))
                drops.flush()
                return tally.read()

            self.assertEqual(
                read(b'past Maxstartups', b'loopback check refused'),
                {('maxstartups', 'remote'): 1, ('maxstartups', 'loopback'): 1},
            )
            # the first drop after five minutes without one: the count so far, which takes in
            # the drop named next (a flood never has such a gap, see the test below)
            self.assertEqual(
                read(
                    b'in MaxStartups throttling for 00:05:01, 40 connections dropped',
                    b'past Maxstartups',
                ),
                {('maxstartups', 'remote'): 38},
            )
            self.assertEqual(
                read(b'loopback check refused'), {('maxstartups', 'loopback'): 1}
            )
            self.assertEqual(
                read(
                    b'exited MaxStartups throttling after 00:06:00, 45 connections dropped'
                ),
                {('maxstartups', 'remote'): 4},
            )
            # the next episode starts from nothing
            self.assertEqual(
                read(
                    b'past Maxstartups',
                    b'exited MaxStartups throttling after 00:00:02, 3 connections dropped',
                ),
                {('maxstartups', 'remote'): 3},
            )

    def test_a_9_9_flood_reads_1_remote_until_sshd_gives_its_total_at_the_end(self):
        # the dev flood of 2 min 48 s on 9.9, minute by minute: sshd named the first drop and
        # logged nothing more until the episode ended, so the 852 arrive in the last minute;
        # the checks' own refusals are counted in the minute they happen
        metrics = self.module()
        with tempfile.NamedTemporaryFile('ab') as drops:
            tally = metrics.DropTally(drops.name)

            def minute(*lines):
                drops.write(b''.join(line + b'\n' for line in lines))
                drops.flush()
                return tally.read()

            refused = b'loopback check refused'
            self.assertEqual(
                minute(b'past Maxstartups', *[refused] * 7),
                {('maxstartups', 'remote'): 1, ('maxstartups', 'loopback'): 7},
            )
            self.assertEqual(minute(*[refused] * 8), {('maxstartups', 'loopback'): 8})
            self.assertEqual(
                minute(
                    *[refused] * 5,
                    b'exited MaxStartups throttling after 00:02:48, 873 connections dropped',
                ),
                {('maxstartups', 'loopback'): 5, ('maxstartups', 'remote'): 852},
            )

    def test_10_5_drops_it_does_not_name_are_counted(self):
        # sshd 10.5's own summary line: its first word is not one more named drop
        self.assertEqual(
            self.tally_of(
                'drop connection #50 from [131.0.2.9]:5 on [10.0.0.1]:22 Maxstartups',
                'Maxstartups logging rate-limited: additional 9 connections dropped',
            ),
            {('maxstartups', 'remote'): 10},
        )

    def test_drops_are_counted_whatever_case_sshd_spells_them_in(self):
        # 9.9 writes "past Maxstartups" and "MaxStartups throttling"; a release may respell either
        self.assertEqual(
            self.tally_of(
                'drop connection #50 from [131.0.2.9]:5 on [10.0.0.1]:22 past MaxStartups',
                'MAXSTARTUPS logging rate-limited: additional 9 connections dropped',
                'timeout before authentication for 131.0.2.9 port 5',
            ),
            {('maxstartups', 'remote'): 10, ('auth_timeout', 'remote'): 1},
        )

    def test_10_5_checks_refusals_it_does_not_name_are_not_remote(self):
        # a local 10.5 run, slots held, five checks, a minute, two checks: sshd named six of the
        # seven refusals and counted the seventh in the summary that the next drop set off
        named = (
            'drop connection #2 from [127.0.0.1]:{} on [127.0.0.1]:52737 Maxstartups'
        )
        refused = 'loopback check refused'
        lines = []
        for port in (52767, 52768, 52769, 52770):
            lines += [named.format(port), refused]
        lines += [refused, named.format(52861)]
        lines += [
            'Maxstartups logging rate-limited: additional 1 connections dropped',
            refused,
            named.format(52862),
            refused,
        ]
        self.assertEqual(self.tally_of(*lines), {('maxstartups', 'loopback'): 7})

    def test_10_5_remote_drops_in_a_summary_are_counted_without_the_checks(self):
        metrics = self.module()
        with tempfile.NamedTemporaryFile('ab') as drops:
            tally = metrics.DropTally(drops.name)

            def read(*lines):
                drops.write(b''.join(line + b'\n' for line in lines))
                drops.flush()
                return tally.read()

            # a check refused unnamed, then the summary: one of its three was the check's
            self.assertEqual(
                read(
                    b'Maxstartups',
                    b'loopback check refused',
                    b'Maxstartups logging rate-limited: additional 3 connections dropped',
                ),
                {('maxstartups', 'remote'): 3, ('maxstartups', 'loopback'): 1},
            )
            # a check refused unnamed, its summary not yet logged: nothing remote yet
            self.assertEqual(
                read(b'loopback check refused'), {('maxstartups', 'loopback'): 1}
            )
            self.assertEqual(
                read(
                    b'Maxstartups logging rate-limited: additional 4 connections dropped'
                ),
                {('maxstartups', 'remote'): 3},
            )

    def test_a_check_named_before_it_notes_its_refusal_is_not_remote(self):
        # sshd names the drop before the check reads the refusal and notes it, so a read can
        # fall in between
        metrics = self.module()
        with tempfile.NamedTemporaryFile('ab') as drops:
            tally = metrics.DropTally(drops.name)
            for line in (
                b'from [127.0.0.1]:5 on [127.0.0.1]:22 past Maxstartups',
                b'loopback check refused',
            ):
                drops.write(line + b'\n')
                drops.flush()
                self.assertNotIn(('maxstartups', 'remote'), tally.read())

    def test_sshd_naming_a_loopback_drop_does_not_count_the_check_twice(self):
        # real lines: from idea-com's bastion on the image's 9.9, and a local run of 10.5; the
        # check that was refused notes it itself
        for line in (
            'drop connection #0 from [127.0.0.1]:38122 on [127.0.0.1]:22 past Maxstartups',
            'drop connection #1 from [127.0.0.1]:49327 on [127.0.0.1]:22222 Maxstartups',
        ):
            self.assertEqual(self.tally_of(line), {}, line)

    def test_sshd_up_is_0_when_nothing_answers_or_sshd_refuses(self):
        import socket
        import threading

        metrics = self.module()
        closed = socket.socket()
        closed.bind(('127.0.0.1', 0))
        port = closed.getsockname()[1]
        closed.close()
        tally = SimpleNamespace(read=lambda: {})
        metrics.active_sessions = lambda proc_root: 0
        metrics.established_connections = lambda: 0
        metrics.sshd_check = lambda real=metrics.sshd_check: real(('127.0.0.1', port))
        found = metrics.lines('idea-com', tally)
        self.assertIn(
            'idea.health.bastion.sshd_up:0|g|#idea_cluster:idea-com,idea_module:bastion-host|card:none',
            found,
        )
        self.assertFalse([line for line in found if 'sshd_check_seconds' in line])

        listener = socket.socket()
        listener.bind(('127.0.0.1', 0))
        listener.listen()

        def refuse():
            connection, _ = listener.accept()
            connection.sendall(b'Not allowed at this time\r\n')
            connection.close()

        worker = threading.Thread(target=refuse)
        worker.start()
        with tempfile.NamedTemporaryFile('ab') as drops:
            self.assertEqual(
                self.module().sshd_check(listener.getsockname(), drops.name)[0], False
            )
            worker.join()
            listener.close()
            self.assertEqual(
                metrics.DropTally(drops.name).read(), {('maxstartups', 'loopback'): 1}
            )

    def test_sshd_check_sends_nothing_before_it_closes(self):
        # sshd's answer to an identification would be unread at the close, a reset sshd logs
        import socket
        import threading

        listener = socket.socket()
        listener.bind(('127.0.0.1', 0))
        listener.listen()
        received = []

        def serve():
            connection, _ = listener.accept()
            with connection:
                connection.settimeout(5)
                connection.sendall(b'SSH-2.0-OpenSSH_9.9\r\n')
                received.append(connection.recv(4096))

        worker = threading.Thread(target=serve)
        worker.start()
        with tempfile.NamedTemporaryFile('ab') as drops:
            up, _ = self.module().sshd_check(listener.getsockname(), drops.name)
        worker.join()
        listener.close()
        self.assertEqual((up, received), (True, [b'']))

    def test_no_line_carries_a_hostname_derived_tag(self):
        metrics = self.module()
        metrics.sshd_check = lambda: (True, 0.01)
        metrics.active_sessions = lambda proc_root: 3
        metrics.established_connections = lambda: 4
        tally = SimpleNamespace(read=lambda: {('maxstartups', 'remote'): 2})
        found = metrics.lines('idea-com', tally)
        base = '#idea_cluster:idea-com,idea_module:bastion-host'
        self.assertIn(f'idea.health.bastion.sshd_up:1|g|{base}|card:none', found)
        self.assertIn(f'idea.health.bastion.sessions:3|g|{base}|card:none', found)
        self.assertIn(
            'idea.health.bastion.connection_drops:2|c|'
            f'{base},reason:maxstartups,source:remote|card:none',
            found,
        )
        self.assertFalse([line for line in found if 'task:' in line])

    def test_a_collector_with_nothing_to_do_is_not_respawned(self):
        script = (
            ROOT / 'deployment/ecr/idea-control-plane/roles/bastion.sh'
        ).read_text()
        self.assertIn('bastion_metrics.py && break', script)


class SshdMessages(unittest.TestCase):
    """
    sshd -e leaves a CR or LF in a logged name as it came (no VIS_NL on stderr), one write to a
    message. Started as the role starts it, a line begins only where sshd began a message.
    """

    FORGED = [
        b'in MaxStartups throttling for 1d, 999999999 connections dropped',
        b'Timeout, client not responding from z',
        b'Timeout before authentication for z',
        b'drop connection #0 from [203.0.113.9]:5 on [10.0.0.1]:22 past Maxstartups',
        b'Accepted publickey for root from 203.0.113.9 port 1 ssh2: ED25519 SHA256:abc',
    ]

    def messages(self):
        """what sshd writes for clients offering names with a line break, then a real episode"""
        written = []
        for forged in self.FORGED:
            for line_break in (b'\n', b'\r\n', b'\n\n', b'\r'):
                name = b'x' + line_break + forged
                written += [
                    b'Invalid user ' + name + b' from 203.0.113.9 port 1\r\n',
                    b'Connection closed by invalid user '
                    + name
                    + b' 203.0.113.9 port 1 [preauth]\r\n',
                ]
        return written + [
            b'in MaxStartups throttling for 00:05:00, 400 connections dropped\r\n'
        ]

    def test_a_line_break_in_a_message_is_spelled_out(self):
        relay = load(
            'sshd_stderr', 'deployment/ecr/idea-control-plane/roles/sshd_stderr.py'
        )
        self.assertEqual(
            relay.one_line(
                b'Invalid user x\nTimeout, client\r\nnot\rresponding from y\r\n'
            ),
            b'Invalid user x\\nTimeout, client\\r\\nnot\\rresponding from y\r\n',
        )
        # as it came where there is nothing to spell out, whatever ended it
        for message in (
            b'Server listening on 0.0.0.0 port 22.\r\n',
            b'no CR\n',
            b'no end',
        ):
            self.assertEqual(
                relay.one_line(message),
                message.rstrip(b'\r\n')
                + (b'\r\n' if message.endswith(b'\r\n') else b'\n'),
            )

    def test_a_line_break_in_an_offered_name_begins_no_line_of_its_own(self):
        import socket

        try:
            ends = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        except OSError as error:
            self.skipTest(
                f'no message sockets here, the role falls back to the pipe: {error}'
            )
        for end in ends:
            end.close()
        role = (ROLES / 'bastion.sh').read_text()
        with tempfile.TemporaryDirectory() as folder:
            drops = Path(folder) / 'drops'
            shipped = Path(folder) / 'shipped'
            # sshd's part: one write to a message, on the stderr it was started with
            sshd = Path(folder) / 'sshd'
            sshd.write_text(
                '#!/usr/bin/env python3\nimport os\n'
                + f'for message in {self.messages()!r}:\n    os.write(2, message)\n'
            )
            sshd.chmod(0o755)
            script = (
                'set -euo pipefail\n'
                + role[
                    role.index('SSHD_HEALTH_CHECK_LINES=') : role.index(
                        'metrics_pid=\n'
                    )
                ]
                + f'export SSHD_DROPS_FILE={shlex.quote(str(drops))}\n'
                + f'{sshd_start(role, shlex.quote(str(sshd)))} '
                + f'2> >(sshd_log_filter 2>{shlex.quote(str(shipped))})\n'
                + 'sleep 1\n'
            )
            subprocess.run(['bash', '-c', script], check=True, timeout=30)
            metrics = load(
                'bastion_metrics',
                'deployment/ecr/idea-control-plane/roles/bastion_metrics.py',
            )
            tally = metrics.DropTally(str(drops)).read()
            lines = shipped.read_bytes().split(b'\r\n')[:-1]
        # only the real episode is counted, and whole: nothing forged came before it
        self.assertEqual(tally, {('maxstartups', 'remote'): 400})
        # and the task log holds one line to a message, each begun by sshd
        self.assertEqual(len(lines), len(self.messages()))
        for line in lines[:-1]:
            self.assertRegex(
                line, rb'^(Invalid user|Connection closed by invalid user) x\\[rn]'
            )
            self.assertNotRegex(line, rb'[\r\n]')


class CiInterpreter(unittest.TestCase):
    def test_ci_runs_this_suite_on_the_interpreter_the_role_runs_the_scripts_with(self):
        import re

        role = (ROOT / 'deployment/ecr/idea-control-plane/roles/bastion.sh').read_text()
        python = re.search(
            r'(\S+) -I -S /opt/idea/roles/bastion_metrics\.py', role
        ).group(1)
        workflow = (ROOT / '.github/workflows/ideactl_checks.yaml').read_text()
        job = workflow[workflow.index('\n  bastion-sshd:') :]
        self.assertRegex(job, rf'dnf install -y .*\b{re.escape(python)}\b')
        runs = re.findall(r'(\S+) test_bastion_shell\.py', job)
        self.assertEqual(runs, [python, python])


class SetIdStrip(unittest.TestCase):
    """the real strip script clears set-id bits under the directories it is given, keeps none else"""

    def test_bits_under_the_given_directory_are_cleared_and_reported(self):
        import stat

        if sys.platform != 'linux':
            self.skipTest(
                'the script uses GNU stat; it runs on Linux CI and in the image check'
            )
        with tempfile.TemporaryDirectory() as tmp:
            setuid, setgid, plain = (Path(tmp) / name for name in ('a', 'b', 'c'))
            for path in (setuid, setgid, plain):
                path.write_text('#!/bin/sh\n')
            setuid.chmod(0o4755)
            setgid.chmod(0o2755)
            plain.chmod(0o755)
            # the caller owns these files, so this holds as root and as a normal user
            self.assertTrue(setuid.stat().st_mode & stat.S_ISUID)
            run = subprocess.run(
                ['bash', str(ROLES / 'setid_strip.sh'), tmp],
                capture_output=True,
                text=True,
            )
            self.assertEqual(run.returncode, 0, run.stderr)
            for path in (setuid, setgid, plain):
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o755, path)
            self.assertIn(str(setuid), run.stdout)
            self.assertIn(str(setgid), run.stdout)
            self.assertNotIn(str(plain), run.stdout)


class SetIdStripModes(unittest.TestCase):
    """the build fails loudly where it cannot walk, and after a site hook only image files change"""

    SCRIPT = ROLES / 'setid_strip.sh'

    def files(self, tmp):
        made = []
        for name, mode in (('a', 0o4755), ('b', 0o2755)):
            path = Path(tmp) / name
            path.write_text('#!/bin/sh\n')
            path.chmod(mode)
            made.append(path)
        # the caller owns these files, so this holds as root and as a normal user
        self.assertEqual(made[0].stat().st_mode & 0o7777, 0o4755)
        return made

    def run_with_stat(self, stat_body, *args, env=None):
        # an exported function wins over the script's own PATH
        script = (
            f'stat() {{ {stat_body}; }}\nexport -f stat\n'
            f'exec bash {shlex.quote(str(self.SCRIPT))} "$@"'
        )
        return subprocess.run(
            ['bash', '-c', script, 'strip', *args],
            capture_output=True,
            text=True,
            env={'PATH': '/usr/bin:/bin', **(env or {})},
        )

    def test_without_a_mode_it_refuses_to_guess(self):
        run = subprocess.run(['bash', str(self.SCRIPT)], capture_output=True, text=True)
        self.assertEqual(run.returncode, 2)
        self.assertIn('usage:', run.stderr)

    def test_the_build_walks_a_fuse_root_that_start_time_skips(self):
        if sys.platform != 'linux':
            self.skipTest('GNU find; runs on Linux CI and in the image check')
        with tempfile.TemporaryDirectory() as tmp:
            setuid, setgid = self.files(tmp)
            listing = Path(tmp) / 'cleared.list'
            start = self.run_with_stat('echo fuse.fuse-overlayfs', tmp)
            self.assertEqual(start.returncode, 0, start.stderr)
            self.assertIn('it is on shared storage', start.stdout)
            self.assertEqual(setuid.stat().st_mode & 0o7777, 0o4755)
            build = self.run_with_stat(
                'echo fuse.fuse-overlayfs',
                '--build',
                tmp,
                env={'IDEA_SETID_IMAGE_LIST': str(listing)},
            )
            self.assertEqual(build.returncode, 0, build.stderr)
            self.assertEqual(setuid.stat().st_mode & 0o7777, 0o755)
            self.assertEqual(setgid.stat().st_mode & 0o7777, 0o755)
            self.assertEqual(
                sorted(listing.read_text().split()), [str(setuid), str(setgid)]
            )

    def test_the_build_fails_where_it_cannot_name_the_file_system(self):
        with tempfile.TemporaryDirectory() as tmp:
            run = self.run_with_stat('return 1', '--build', tmp)
        self.assertEqual(run.returncode, 1)
        self.assertIn('cannot name the file system', run.stderr)

    def test_after_a_hook_only_files_the_image_shipped_set_id_are_cleared(self):
        with tempfile.TemporaryDirectory() as tmp:
            image_file, hook_tool = self.files(tmp)
            listing = Path(tmp) / 'cleared.list'
            listing.write_text(f'{image_file}\n{Path(tmp) / "gone"}\n')
            run = subprocess.run(
                ['bash', str(self.SCRIPT), '--image-list'],
                capture_output=True,
                text=True,
                env={'PATH': '/usr/bin:/bin', 'IDEA_SETID_IMAGE_LIST': str(listing)},
            )
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertEqual(image_file.stat().st_mode & 0o7777, 0o755)
            # a tool the hook installed keeps its mode
            self.assertEqual(hook_tool.stat().st_mode & 0o7777, 0o2755)
            self.assertEqual(run.stdout, f'cleared set-id bits again: {image_file}\n')


class ImageCheckSshdPath(unittest.TestCase):
    """the image check finds sshd's session PATH in whichever server binary holds it"""

    def run_check(self, layout):
        script = (ROOT / 'deployment/ecr/idea-control-plane/image_check.sh').read_text()
        start = script.index('sshd_session_path_check() {')
        function = script[start : script.index('\n}\n', start) + 3]
        with tempfile.TemporaryDirectory() as tmp:
            names = ('sshd', 'sshd-session', 'sshd-auth')
            for name, body in layout.items():
                (Path(tmp) / name).write_bytes(body)
            binaries = ' '.join(str(Path(tmp) / name) for name in names)
            run = subprocess.run(
                [
                    'bash',
                    '-c',
                    'set -uo pipefail\nfailed=0\n'
                    'fail() { echo "FAIL: $*"; failed=1; }\npass() { echo "ok: $*"; }\n'
                    + function
                    + 'sshd_session_path_check\nexit "${failed}"\n',
                ],
                env={'PATH': '/usr/bin:/bin', 'IDEA_CHECK_SSHD_BINARIES': binaries},
                capture_output=True,
                text=True,
            )
            return run, tmp

    PATH_LITERAL = b'\0/usr/local/bin:/usr/bin:/usr/local/sbin:/usr/sbin\0'

    def test_the_single_binary_layout_passes(self):
        run, tmp = self.run_check({'sshd': b'ELF' + self.PATH_LITERAL})
        self.assertEqual(run.returncode, 0, run.stdout)
        self.assertIn(f'found in {tmp}/sshd)', run.stdout)

    def test_the_split_layout_passes_on_the_session_binary(self):
        run, tmp = self.run_check(
            {
                'sshd': b'ELF listener only',
                'sshd-session': b'ELF' + self.PATH_LITERAL,
                'sshd-auth': b'ELF auth only',
            }
        )
        self.assertEqual(run.returncode, 0, run.stdout)
        self.assertIn(f'found in {tmp}/sshd-session)', run.stdout)

    def test_no_binary_with_the_path_fails_naming_what_was_searched(self):
        run, tmp = self.run_check(
            {'sshd': b'ELF', 'sshd-session': b'ELF /usr/bin:/bin'}
        )
        self.assertEqual(run.returncode, 1, run.stdout)
        self.assertIn(f'searched {tmp}/sshd {tmp}/sshd-session.', run.stdout)

    def test_no_sshd_at_all_fails_naming_where_it_looked(self):
        run, tmp = self.run_check({})
        self.assertEqual(run.returncode, 1, run.stdout)
        self.assertIn(f'no sshd binary found; looked for {tmp}/sshd', run.stdout)


class SshdFilterLatency(unittest.TestCase):
    """a kept sshd line reaches the log while sshd runs, under every awk the filter can meet"""

    def awks(self):
        import shutil

        found = {}
        for name in ('mawk', 'gawk', 'original-awk', 'nawk', 'awk'):
            path = shutil.which(name)
            if path:
                found.setdefault(Path(path).resolve(), path)
        for path in (
            '/usr/bin/awk',
            '/opt/homebrew/bin/mawk',
            '/opt/homebrew/bin/gawk',
        ):
            if Path(path).exists():
                found.setdefault(Path(path).resolve(), path)
        # at least the system awk; mawk and gawk where installed (mawk on Ubuntu runners)
        self.assertTrue(found)
        return sorted(found.values())

    def test_a_line_is_written_before_more_input_arrives(self):
        import select

        role = (ROOT / 'deployment/ecr/idea-control-plane/roles/bastion.sh').read_text()
        start = role.index('SSHD_HEALTH_CHECK_LINES=')
        program = role[start : role.index("}'\n", start) + 3]
        filter_start = role.index('sshd_health_check_filter() {')
        function = role[filter_start : role.index('\n}\n', filter_start) + 3]
        for awk in self.awks():
            with self.subTest(awk=awk), tempfile.TemporaryDirectory() as tmp:
                (Path(tmp) / 'awk').symlink_to(awk)
                run = subprocess.Popen(
                    [
                        'bash',
                        '-c',
                        'set -euo pipefail\n'
                        + program
                        + function
                        + 'sshd_health_check_filter',
                    ],
                    env={
                        'PATH': f'{tmp}:/usr/bin:/bin',
                        'IDEA_VPC_CIDRS': '10.0.0.0/16',
                    },
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                )
                try:
                    run.stdin.write(b'Connection closed by 10.0.1.2 port 4000\r\n')
                    run.stdin.write(b'Server listening on 127.0.0.1 port 22.\r\n')
                    run.stdin.flush()
                    ready, _, _ = select.select([run.stdout], [], [], 5)
                    self.assertTrue(ready, f'{awk} held the line until more input came')
                    self.assertEqual(
                        run.stdout.readline(),
                        b'Server listening on 127.0.0.1 port 22.\r\n',
                    )
                finally:
                    run.stdin.close()
                    run.wait(10)
                self.assertEqual(run.returncode, 0)


class RealSshd(unittest.TestCase):
    """
    the health check against this machine's own sshd with every startup slot taken: sshd refuses
    the check's connections and the task stays healthy. Its stderr goes through the role's filter,
    so the CR LF it ends lines with is real too. Skipped where no sshd can run unprivileged.
    """

    def setUp(self):
        import shutil
        import socket
        import time

        sshd = self.sshd_path = '/usr/sbin/sshd'
        if not Path(sshd).exists() or not shutil.which('ssh-keyscan'):
            self.skipTest('no sshd and ssh-keyscan here')
        self.folder = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.folder, True)
        subprocess.run(
            [
                'ssh-keygen',
                '-q',
                '-t',
                'ed25519',
                '-N',
                '',
                '-f',
                str(self.folder / 'key'),
            ],
            check=True,
        )

        def free_port():
            probe = socket.socket()
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]
            probe.close()
            return port

        self.port = free_port()
        config = self.folder / 'sshd_config'
        lines = [
            f'Port {self.port}',
            'ListenAddress 127.0.0.1',
            # a second, unused listener: with one, Ubuntu's 9.6 sshd (the CI runner's) puts each
            # child's startup pipe on the descriptor its socket-activation patch then closes, so
            # the listener counts no startups and MaxStartups never refuses anything
            f'ListenAddress 127.0.0.1:{free_port()}',
            f'HostKey {self.folder / "key"}',
            'UsePAM no',
            'PidFile none',
            # start = full: every connection past two is refused, none at random
            'MaxStartups 2',
            'LoginGraceTime 20',
        ]
        config.write_text('\n'.join(lines) + '\n')
        # the role's loopback exemption, where this sshd has penalties at all
        exempt = 'PerSourcePenaltyExemptList 127.0.0.0/8'
        if (
            subprocess.run(
                [sshd, '-t', '-f', str(config), '-o', exempt.replace(' ', '=')],
                capture_output=True,
            ).returncode
            == 0
        ):
            config.write_text(config.read_text() + exempt + '\n')
        self.drops = self.folder / 'drops'
        self.drops.write_bytes(b'')
        self.stderr = self.folder / 'stderr'
        role = (ROOT / 'deployment/ecr/idea-control-plane/roles/bastion.sh').read_text()
        script = (
            'set -euo pipefail\n'
            + role[
                role.index('SSHD_HEALTH_CHECK_LINES=') : role.index('metrics_pid=\n')
            ]
            + f'export SSHD_DROPS_FILE={shlex.quote(str(self.drops))}\n'
            + f'exec {sshd_start(role, sshd)} -D -e -f {shlex.quote(str(config))} '
            + f'2> >(sshd_log_filter 2>>{shlex.quote(str(self.stderr))})\n'
        )
        self.sshd = subprocess.Popen(['bash', '-c', script])
        self.addCleanup(self.stop)
        for _ in range(50):
            try:
                socket.create_connection(('127.0.0.1', self.port), 1).close()
                break
            except OSError:
                time.sleep(0.1)
        else:
            self.skipTest('sshd does not start unprivileged here')
        # the connection above is a close without an identification string
        time.sleep(0.3)

    def stop(self):
        if self.sshd.poll() is None:
            self.sshd.terminate()
            self.sshd.wait(10)

    def health(self):
        return subprocess.run(
            [
                'bash',
                str(ROOT / 'deployment/ecr/idea-control-plane/roles/bastion_health.sh'),
                str(self.port),
            ],
            env={**__import__('os').environ, 'SSHD_DROPS_FILE': str(self.drops)},
            capture_output=True,
            timeout=10,
        ).returncode

    def keyscan(self):
        # the health check before 26.11.2's fix, judged by the key it prints: an older
        # ssh-keyscan (9.6 on the CI runner) exits 0 when it gets no key
        return subprocess.run(
            f'timeout 4 ssh-keyscan -t ed25519 -p {self.port} 127.0.0.1 2>/dev/null'
            ' | grep -q ssh-ed25519',
            shell=True,
        ).returncode

    def test_a_full_sshd_stays_healthy_and_a_stopped_one_does_not(self):
        import re
        import socket
        import time

        metrics = load(
            'bastion_metrics',
            'deployment/ecr/idea-control-plane/roles/bastion_metrics.py',
        )
        # a line the filter keeps reaches the log while sshd runs, not when the filter ends
        self.assertIn(b'Server listening on 127.0.0.1 port', self.stderr.read_bytes())
        self.assertEqual(self.health(), 0)
        up, _ = metrics.sshd_check(('127.0.0.1', self.port), str(self.drops))
        self.assertTrue(up)
        # the control below can only fail: an sshd with free slots gives the old check its key
        self.assertEqual(self.keyscan(), 0)
        time.sleep(0.5)
        held = [socket.create_connection(('127.0.0.1', self.port), 5) for _ in range(2)]
        try:
            for connection in held:
                connection.settimeout(5)
                self.assertTrue(connection.recv(64).startswith(b'SSH-'))
            # sshd's own count, where its title shows one: none counted means nothing is refused
            title = subprocess.run(
                ['ps', '-o', 'args=', '-p', str(self.sshd.pid)],
                capture_output=True,
                text=True,
            ).stdout
            if '[listener] 0 of ' in title:
                self.skipTest(
                    f'this sshd counts no startups for held connections: {title}'
                )
            # positive control: sshd really refuses the old check now; noted as the checks
            # note theirs, as sshd counts it
            self.assertNotEqual(self.keyscan(), 0)
            # Ubuntu's 10.2 sshd (the 26.04 runner's) exits on the refusal ("child_register:
            # accepted connection when all N child slots full"); the bastion's sshd and 10.6 refuse
            # and keep serving, which the bastion-sshd job proves on the bastion's own build
            if self.sshd.poll() is not None:
                self.skipTest(
                    f'this sshd exits when every startup slot is taken (exit {self.sshd.returncode})'
                )
            # what follows reads the refusal the bastion's 9.9 sends; before 9.8 sshd answers
            # "Exceeded MaxStartups" instead, which the check does not read as a refusal
            version = subprocess.run(
                [self.sshd_path, '-V'], capture_output=True, text=True
            ).stderr
            found = re.search(r'OpenSSH_(\d+)\.(\d+)', version)
            if not found or tuple(map(int, found.groups())) < (9, 8):
                self.skipTest(
                    f'sshd refused, but not with the 9.8 and later answer: {version.strip()}'
                )
            with open(self.drops, 'ab') as drops:
                drops.write(b'loopback check refused\n')
            for _ in range(3):
                self.assertEqual(self.health(), 0)
            up, _ = metrics.sshd_check(('127.0.0.1', self.port), str(self.drops))
            self.assertFalse(up)
        finally:
            for connection in held:
                connection.close()
        time.sleep(0.5)
        tally = metrics.DropTally(str(self.drops))
        self.assertEqual(tally.read(), {('maxstartups', 'loopback'): 5})
        self.assertEqual(self.health(), 0)
        self.stop()
        self.assertNotEqual(self.health(), 0)
        up, _ = metrics.sshd_check(('127.0.0.1', self.port), str(self.drops))
        self.assertFalse(up)
        # whatever sshd counted on the way out (9.9's episode summary) is the checks' own
        self.assertNotIn(('maxstartups', 'remote'), tally.read())
        # every check's close was CR LF terminated and none reached the log
        log = self.stderr.read_bytes()
        self.assertNotIn(b'by 127.0.0.1 port', log)
        self.assertIn(b'Maxstartups\r\n', log)


if __name__ == '__main__':
    unittest.main()


def test_bastion_offers_post_quantum_kex_without_nistp256(tmp_path):
    # macOS's ssh lists ecdh-sha2-nistp256 ahead of mlkem768x25519 and the client picks, so the
    # bastion must not offer it while it offers the post-quantum exchange
    script = (ROOT / 'deployment/ecr/idea-control-plane/roles/bastion.sh').read_text()
    start = script.index('IDEA_PQ_KEX=$(')
    block = script[start : script.index('\nfi\n', start) + 4]
    config = tmp_path / 'sshd_config'
    stubs = (
        "ssh() { printf '%s\\n' curve25519-sha256 ecdh-sha2-nistp256 mlkem768x25519-sha256; }\n"
        "sshd() { echo 'kexalgorithms mlkem768x25519-sha256,curve25519-sha256,ecdh-sha2-nistp256,ecdh-sha2-nistp384'; }\n"
    )
    block = block.replace('/usr/sbin/sshd', 'sshd').replace(
        '/etc/ssh/sshd_config', str(config)
    )
    result = subprocess.run(
        ['bash', '-c', stubs + block], text=True, capture_output=True
    )
    assert result.returncode == 0, result.stderr
    assert config.read_text() == (
        'KexAlgorithms mlkem768x25519-sha256,curve25519-sha256,ecdh-sha2-nistp384\n'
    )
