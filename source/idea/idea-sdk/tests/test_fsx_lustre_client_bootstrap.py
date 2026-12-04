"""
a Lustre client that cannot be installed stops a host that mounts Lustre with its reason; it
never reboots into the same failure until the reboot-loop guard gives up. a host that only
installs the client because the cluster has Lustre logs the failure and carries on.
"""

import subprocess

import pytest

from ideadatamodel import SocaAnyPayload
from test_bootstrap_shell_syntax import Config, IDEA_BOOTSTRAP_DIR
from test_image_bake_bootstrap import render

# the commands the client install reaches, against a stock EL image with no client
STUBS = r"""
sleep() { :; }
nproc() { echo 2; }
free() { echo 'Mem: 16'; }
instance_id() { echo i-0; }
uname() { if [[ "$1" == -r ]]; then echo "$RUNNING_KERNEL"; else echo "${MACHINE:-x86_64}"; fi; }
rpm() { :; }
# the FSx .repo file as published: el/<major>/ only, which the script edits to its point release
curl() {
  [[ "$1" == *.repo ]] || return 0
  printf 'baseurl=%s/$basearch/\n' "${1%/fsx-lustre-client.repo}" > "$3"
}
sudo() { "$@"; }
sed() {
  if [[ "$1" == -i && "$3" == *aws-fsx.repo ]]; then
    command sed "$2" "$3" > "$3.new" && mv "$3.new" "$3"
  elif [[ "$1" != -i ]]; then
    command sed "$@"
  fi
}
yum() {
  echo "yum $*" >> "$CALLS"
  if [[ " $* " == *" remove "* ]]; then
    [[ -z "$FAIL_REMOVE" ]] || return 1
    rm -f "$CALLS.installed"
  fi
  if [[ " $* " == *" install "* && "$*" == *kmod-lustre-client* ]]; then
    local build=newest arguments="$*"
    [[ "$*" != *kmod-lustre-client-* ]] || { build=${arguments##*kmod-lustre-client-}; build=${build%% *}; }
    echo "${build}" > "$CALLS.installed"
  fi
  [[ "$1" != clean && -n "$FAIL_INSTALL" ]] || return 0
  echo 'Error: GPG check FAILED'
  return 1
}
# BUILDS: the repository's client builds, oldest first, as "<evr>:<kernel it was built for>".
# Each provides "kernel-modules >= <that kernel>"; libsolv matches it to "kernel-modules = K"
# when the build kernel sorts at or below K, which sort -V models for these release strings.
built_for() { [[ "$(printf '%s\n%s\n' "${1#*:}" "$2" | sort -V | head -1)" == "${1#*:}" ]]; }
dnf() {
  if [[ "$*" == *" makecache "* ]]; then
    # FAIL_MAKECACHE: how many repository fetches fail before one succeeds
    echo "dnf makecache" >> "$CALLS"
    [[ $(grep -c '^dnf makecache' "$CALLS") -gt ${FAIL_MAKECACHE:-0} ]]
    return
  fi
  [[ "$*" == *"repoquery "* ]] || { echo "dnf $*" >> "$CALLS"; return 0; }
  [[ "$*" == *" -C "* ]] || { echo "repoquery without the cache" >> "$CALLS"; return 1; }
  [[ -z "$FAIL_QUERY" ]] || return 1
  local arguments="$*" kernel build newest=""
  kernel=${arguments##*kernel-modules = }
  kernel=${kernel%% *}
  for build in ${BUILDS}; do
    [[ "${arguments}" != *"--exclude=kmod-lustre-client-${build%%:*} "* ]] || continue
    built_for "${build}" "${kernel}" && newest=${build%%:*}
  done
  [[ -z "${newest}" ]] || echo "${newest}"
}
# weak-modules links a build's module into a kernel at or above the one it was built for, unless
# the build is in NO_MODULE (its symbols changed under that kernel)
modinfo() {
  [[ -n "${BUILDS}" ]] || return 0
  local installed build
  installed=$(cat "$CALLS.installed" 2>/dev/null)
  [[ -n "${installed}" && " ${NO_MODULE} " != *" ${installed} "* ]] || return 1
  for build in ${BUILDS}; do
    [[ "${installed}" != newest ]] || installed=${build%%:*}
  done
  for build in ${BUILDS}; do
    [[ "${build%%:*}" != "${installed}" ]] || { built_for "${build}" "$2"; return; }
  done
  return 1
}
grubby() { echo "/boot/vmlinuz-${DEFAULT_KERNEL:-$RUNNING_KERNEL}"; }
aws() { echo "aws $*" >> "$CALLS"; }
crontab() { :; }
reboot_after_cloud_init() { echo reboot >> "$CALLS"; }
"""


def lustre_config():
    # mounted by compute nodes of every queue profile, and by no infrastructure host
    config = Config()
    config.put(
        'shared-storage.scratch',
        {
            'provider': 'fsx_lustre',
            'mount_dir': '/scratch-lustre',
            'mount_options': 'lustre defaults,noatime,flock,_netdev 0 0',
            'scope': ['scheduler:queue-profile'],
            'fsx_lustre': {'dns': 'fs.example.invalid', 'mount_name': 'test'},
        },
    )
    return config


def run_install(tmp_path, template, base_os, running, **environment):
    job = SocaAnyPayload(
        job_id='1', job_uid='u', owner='o', job_group='g', job_name='n'
    )
    variables = {}
    if template.startswith('compute-node'):
        variables = {'job': job, 'job_directory': '/data/job'}
    if template.startswith('compute-node/'):
        variables['queue_profile'] = 'normal'
    text = render(
        template,
        base_os,
        drivers=('fsx_lustre',),
        config=lustre_config(),
        variables=variables,
    )
    # through the reboot decision; the mounts after it are not under test
    storage = text.split('# Begin: Mount Shared Storage')[1].split(
        'IDEA_SHARED_MOUNT_DIRS=('
    )[0]
    for path in (
        '/var/lib/idea/',
        '/etc/modprobe.d/',
        '/root/bootstrap/',
        '/etc/yum.repos.d/',
    ):
        storage = storage.replace(path, f'{tmp_path}/')
    (tmp_path / 'image_checks.sh').write_text(
        f'echo "image_checks $(head -1 {tmp_path}/bake-failed)" >> "$CALLS"\nexit 1\n'
    )
    calls = tmp_path / 'calls'
    calls.write_text('')
    script = tmp_path / 'run.sh'
    script.write_text(
        f'source "{IDEA_BOOTSTRAP_DIR}/common/bootstrap_common.sh"\n'
        + f'BOOTSTRAP_DIR="{tmp_path}"\n'
        + f'SCRIPT_DIR="{tmp_path}"\n'
        + STUBS
        + storage
        # reaching here means the install neither stopped nor rebooted
        + '\necho fell-through >> "$CALLS"\n'
    )
    result = subprocess.run(
        ['bash', str(script)],
        env={
            'PATH': '/usr/bin:/bin',
            'CALLS': str(calls),
            'RUNNING_KERNEL': running,
            **environment,
        },
        capture_output=True,
        text=True,
    )
    history = tmp_path / 'reboot_history.log'
    return (
        result.returncode,
        result.stdout,
        calls.read_text(),
        history.read_text() if history.exists() else '',
    )


@pytest.mark.parametrize(
    'template, base_os, running',
    [
        (
            'compute-node-ami-builder/setup.sh.jinja2',
            'rocky10',
            '6.12.0-211.el10.x86_64',
        ),
        ('compute-node-ami-builder/setup.sh.jinja2', 'rhel9', '5.14.0-570.el9.x86_64'),
        ('compute-node/setup.sh.jinja2', 'rocky10', '6.12.0-124.el10.x86_64'),
        ('compute-node/setup.sh.jinja2', 'rhel8', '4.18.0-553.el8.x86_64'),
    ],
)
def test_a_failed_client_install_stops_with_its_reason(
    tmp_path, template, base_os, running
):
    code, out, calls, history = run_install(
        tmp_path, template, base_os, running, FAIL_INSTALL='1'
    )
    assert code == 1
    assert 'reboot' not in calls and 'fell-through' not in calls
    assert 'FSx for Lustre client installed' not in out + history
    assert (tmp_path / 'reboot_required.txt').read_text() == 'no'
    errors = [line for line in out.splitlines() if 'reason code:' in line]
    assert len(errors) == 1 and '[ERROR]' in errors[0]
    assert '(reason code: lustre-client-install-failed)' in errors[0]
    # a compute bake records the reason where its in-bake checks report it, then tags
    bake = template.startswith('compute-node-ami-builder/')
    assert ('image_checks lustre: Unable to install' in calls) == bake


@pytest.mark.parametrize(
    'template',
    ['compute-node-ami-builder/setup.sh.jinja2', 'compute-node/setup.sh.jinja2'],
)
def test_an_installed_client_still_reboots_once(tmp_path, template):
    code, out, calls, history = run_install(
        tmp_path, template, 'rocky10', '6.12.0-211.el10.x86_64'
    )
    assert code == 0
    assert calls.splitlines()[-1] == 'reboot'
    assert 'FSx for Lustre client installed' in history


def test_an_unsupported_kernel_reboots_only_into_a_new_kernel(tmp_path):
    (tmp_path / 'initramfs-5.14.0-687.el9.x86_64.img').write_text('x')
    template = 'compute-node/setup.sh.jinja2'
    # the image boots a kernel the FSx repository has no client for: terminal
    code, out, calls, _ = run_install(
        tmp_path, template, 'rocky10', '6.12.0-55.el10.x86_64'
    )
    assert code == 1 and 'reboot' not in calls
    assert '(reason code: lustre-module-missing)' in out
    # a kernel was just installed as the boot default: the reboot can help
    code, out, calls, history = run_install(
        tmp_path,
        template,
        'rhel9',
        '5.14.0-284.el9.x86_64',
        DEFAULT_KERNEL='5.14.0-687.el9.x86_64',
        KERNEL_BOOT_DIR=str(tmp_path),
    )
    assert code == 0 and calls.splitlines()[-1] == 'reboot'
    assert 'Kernel installed for FSx for Lustre client' in history


def test_a_compute_node_reports_why_it_will_not_join(tmp_path):
    code, out, _, _ = run_install(
        tmp_path,
        'compute-node/setup.sh.jinja2',
        'rocky10',
        '6.12.0-211.el10.x86_64',
        FAIL_INSTALL='1',
    )
    assert code == 1
    assert '(reason code: lustre-client-install-failed)' in out
    assert 'Aborting bootstrap, this node will not join the cluster.' in out


def test_optional_lustre_failure_preserves_an_earlier_reboot(tmp_path):
    text = render(
        '_templates/linux/fsx_lustre_client.jinja2', 'rocky10', config=lustre_config()
    )
    body = text.split('function fail_lustre_client () {', 1)[1].split('\n}', 1)[0]
    result = subprocess.run(
        [
            'bash',
            '-c',
            f'source "{IDEA_BOOTSTRAP_DIR}/common/bootstrap_common.sh"\n'
            f'BOOTSTRAP_DIR="{tmp_path}"\nLUSTRE_REQUIRED=no\n'
            'set_reboot_required "Earlier kernel update"\n'
            'function fail_lustre_client () {' + body + '\n}\n'
            'fail_lustre_client missing "Optional client missing"\n',
        ],
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    assert (tmp_path / 'reboot_required.txt').read_text() == 'yes'


FSX = 'https://fsx-lustre-client-repo.s3.amazonaws.com'


def repository(tmp_path):
    repo = tmp_path / 'aws-fsx.repo'
    return repo.read_text().strip() if repo.exists() else ''


@pytest.mark.parametrize('machine', ['x86_64', 'aarch64'])
@pytest.mark.parametrize(
    'base_os, running, point_release',
    [
        # Rocky 9.9 base images boot 741; FSx published el/9.9 for it on 2026-11-13
        ('rocky9', '5.14.0-741.22.1.el9_9', '9.9'),
        ('rhel9', '5.14.0-741.22.1.el9_9', '9.9'),
        # older series keep their own point release
        ('rocky9', '5.14.0-687.66.1.el9_8', '9.8'),
        ('rhel9', '5.14.0-570.12.1.el9_6', '9.6'),
    ],
)
def test_el9_installs_the_client_from_its_point_release(
    tmp_path, machine, base_os, running, point_release
):
    code, out, calls, history = run_install(
        tmp_path,
        'compute-node-ami-builder/setup.sh.jinja2',
        base_os,
        f'{running}.{machine}',
        MACHINE=machine,
    )
    assert code == 0, out
    assert repository(tmp_path) == f'baseurl={FSX}/el/{point_release}/$basearch/'
    # the running kernel is supported: no other kernel is installed for the client
    assert 'yum install -y kernel kernel-devel' not in calls
    assert 'install -y kmod-lustre-client lustre-client' in calls
    assert calls.splitlines()[-1] == 'reboot'
    assert 'FSx for Lustre client installed' in history


def test_el10_on_a_series_fsx_has_no_client_for_stops_with_the_lustre_reason(tmp_path):
    # Rocky 10.3's only kernel, 6.12.0-264: FSx publishes el/10 (10.2) and el/10.1 only
    code, out, calls, _ = run_install(
        tmp_path,
        'compute-node-ami-builder/setup.sh.jinja2',
        'rocky10',
        '6.12.0-264.16.1.el10_3.x86_64',
    )
    assert code == 1 and 'reboot' not in calls
    assert 'kmod-lustre-client' not in calls and repository(tmp_path) == ''
    failed = (tmp_path / 'bake-failed').read_text()
    assert '6.12.0-264.16.1.el10_3.x86_64' in failed
    assert '(reason code: lustre-module-missing)' in failed


def test_el10_whose_client_cannot_install_stops_with_its_reason(tmp_path):
    # Rocky 10.2 images once the repository moved to 10.3: the client for 211 needs kernel
    # modules the repository no longer carries, and dnf refuses the install
    code, out, calls, _ = run_install(
        tmp_path,
        'compute-node-ami-builder/setup.sh.jinja2',
        'rocky10',
        '6.12.0-211.26.1.el10_2.x86_64',
        FAIL_INSTALL='1',
    )
    assert code == 1 and 'reboot' not in calls
    assert repository(tmp_path) == f'baseurl={FSX}/el/10/$basearch/'
    failed = (tmp_path / 'bake-failed').read_text()
    assert '(reason code: lustre-client-install-failed)' in failed


# el/8.10 as of 2026-11-27: builds name no kernel symbols, so dnf alone took fsx14 on any kernel
EL8_BUILDS = (
    '2.12.8-1.fsx9.el8:4.18.0-553.5.1.el8_10 '
    '2.12.8-1.fsx13.el8:4.18.0-553.50.1.el8_10 '
    '2.12.8-1.fsx14.el8:4.18.0-553.190.1.el8_10'
)


@pytest.mark.parametrize('machine', ['x86_64', 'aarch64'])
@pytest.mark.parametrize(
    'base_os, running, build',
    [
        # the dev images of 2026-11-30: fsx14 has no module for them
        ('rhel8', '4.18.0-553.172.1.el8_10', 'fsx13'),
        ('rocky8', '4.18.0-553.137.1.el8_10', 'fsx13'),
        ('rhel8', '4.18.0-553.190.1.el8_10', 'fsx14'),
        ('rocky8', '4.18.0-553.200.1.el8_10', 'fsx14'),
    ],
)
def test_el8_installs_the_newest_client_built_for_its_kernel(
    tmp_path, machine, base_os, running, build
):
    code, out, calls, history = run_install(
        tmp_path,
        'compute-node-ami-builder/setup.sh.jinja2',
        base_os,
        f'{running}.{machine}',
        MACHINE=machine,
        BUILDS=EL8_BUILDS,
    )
    assert code == 0, out
    evr = f'2.12.8-1.{build}.el8'
    assert f'install -y kmod-lustre-client-{evr} lustre-client-{evr}' in calls
    assert calls.splitlines()[-1] == 'reboot'
    assert 'FSx for Lustre client installed' in history


def test_el8_picks_the_client_for_the_kernel_it_boots_next(tmp_path):
    # a kernel update earlier in the pass made 553.190.1 the default: the reboot boots it
    code, out, calls, _ = run_install(
        tmp_path,
        'compute-node/setup.sh.jinja2',
        'rhel8',
        '4.18.0-553.172.1.el8_10.x86_64',
        DEFAULT_KERNEL='4.18.0-553.190.1.el8_10.x86_64',
        BUILDS=EL8_BUILDS,
    )
    assert code == 0, out
    assert 'kmod-lustre-client-2.12.8-1.fsx14.el8' in calls
    assert calls.splitlines()[-1] == 'reboot'


def test_el8_kernel_older_than_every_client_stops_with_the_reason(tmp_path):
    kernel = '4.18.0-553.1.1.el8_10.x86_64'
    code, out, calls, history = run_install(
        tmp_path,
        'compute-node-ami-builder/setup.sh.jinja2',
        'rhel8',
        kernel,
        BUILDS=EL8_BUILDS,
    )
    assert code == 1 and 'reboot' not in calls
    assert 'FSx for Lustre client installed' not in history
    # removed, so a later bootstrap installs again rather than skipping it
    assert 'remove -y kmod-lustre-client lustre-client' in calls
    failed = (tmp_path / 'bake-failed').read_text()
    assert f'Kernel {kernel} has no FSx for Lustre client module' in failed
    assert 'Client builds tried and removed: no build is for this kernel; ' in failed
    assert '(reason code: lustre-module-missing)' in failed


def test_el8_tries_the_next_older_client_when_the_newest_leaves_no_module(tmp_path):
    # fsx13 is the newest build for 553.172.1 but weak-modules does not link it: fsx9 does
    code, out, calls, history = run_install(
        tmp_path,
        'compute-node-ami-builder/setup.sh.jinja2',
        'rhel8',
        '4.18.0-553.172.1.el8_10.x86_64',
        BUILDS=EL8_BUILDS,
        NO_MODULE='2.12.8-1.fsx13.el8',
    )
    assert code == 0, out
    installs = [c for c in calls.splitlines() if ' install -y kmod-lustre-client' in c]
    assert [i.split('kmod-lustre-client-')[1].split()[0] for i in installs] == [
        '2.12.8-1.fsx13.el8',
        '2.12.8-1.fsx9.el8',
    ]
    assert 'remove -y kmod-lustre-client lustre-client' in calls
    assert calls.splitlines()[-1] == 'reboot'
    assert 'FSx for Lustre client installed' in history


def test_el8_stops_after_three_clients_leave_no_module(tmp_path):
    kernel = '4.18.0-553.172.1.el8_10.x86_64'
    builds = EL8_BUILDS + ' 2.12.8-1.fsx8.el8:4.18.0-553.1.1.el8_10'
    code, out, calls, history = run_install(
        tmp_path,
        'compute-node-ami-builder/setup.sh.jinja2',
        'rhel8',
        kernel,
        BUILDS=builds,
        NO_MODULE='2.12.8-1.fsx13.el8 2.12.8-1.fsx9.el8 2.12.8-1.fsx8.el8',
    )
    assert code == 1 and 'reboot' not in calls
    assert calls.count(' install -y kmod-lustre-client') == 3
    failed = (tmp_path / 'bake-failed').read_text()
    assert f'Kernel {kernel} has no FSx for Lustre client module' in failed
    for build in ('fsx13', 'fsx9', 'fsx8'):
        assert f'kmod-lustre-client-2.12.8-1.{build}.el8' in failed
    assert '(reason code: lustre-module-missing)' in failed


def test_el8_a_failed_build_query_stops_instead_of_installing_the_newest(tmp_path):
    code, out, calls, history = run_install(
        tmp_path,
        'compute-node-ami-builder/setup.sh.jinja2',
        'rhel8',
        '4.18.0-553.172.1.el8_10.x86_64',
        BUILDS=EL8_BUILDS,
        FAIL_QUERY='1',
    )
    assert code == 1 and 'reboot' not in calls
    assert ' install -y kmod-lustre-client' not in calls
    failed = (tmp_path / 'bake-failed').read_text()
    assert 'Unable to list the FSx for Lustre client builds' in failed
    assert '(reason code: lustre-client-install-failed)' in failed


def test_el8_a_client_that_cannot_be_removed_stops_with_the_reason(tmp_path):
    code, out, calls, history = run_install(
        tmp_path,
        'compute-node-ami-builder/setup.sh.jinja2',
        'rhel8',
        '4.18.0-553.172.1.el8_10.x86_64',
        BUILDS=EL8_BUILDS,
        NO_MODULE='2.12.8-1.fsx13.el8',
        FAIL_REMOVE='1',
    )
    assert code == 1 and 'reboot' not in calls
    assert calls.count(' install -y kmod-lustre-client') == 1
    failed = (tmp_path / 'bake-failed').read_text()
    assert 'Unable to remove kmod-lustre-client' in failed
    assert '(reason code: lustre-client-install-failed)' in failed


def test_el8_a_transient_repository_error_is_retried_before_the_build_query(tmp_path):
    """review: the build query became the repository's first fetch and had no retry"""
    code, out, calls, history = run_install(
        tmp_path,
        'compute-node-ami-builder/setup.sh.jinja2',
        'rhel8',
        '4.18.0-553.172.1.el8_10.x86_64',
        BUILDS=EL8_BUILDS,
        FAIL_MAKECACHE='2',
    )
    assert calls.count('dnf makecache') == 3
    assert 'repoquery without the cache' not in calls
    assert ' install -y kmod-lustre-client-' in calls
    assert not (tmp_path / 'bake-failed').exists()


def test_el8_a_repository_that_stays_unreadable_stops_with_the_reason(tmp_path):
    code, out, calls, history = run_install(
        tmp_path,
        'compute-node-ami-builder/setup.sh.jinja2',
        'rhel8',
        '4.18.0-553.172.1.el8_10.x86_64',
        BUILDS=EL8_BUILDS,
        FAIL_MAKECACHE='99',
    )
    assert code == 1 and 'reboot' not in calls
    assert ' install -y kmod-lustre-client' not in calls
    failed = (tmp_path / 'bake-failed').read_text()
    assert 'Unable to read the FSx for Lustre client repository' in failed
    assert '(reason code: lustre-client-install-failed)' in failed
