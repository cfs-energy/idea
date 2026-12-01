"""Release gating, scrub ordering and executable failure checks for baked desktops."""

import json
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest
from jinja2 import Environment, FileSystemLoader

from ideasdk.context import BootstrapContext
from ideadatamodel import SocaAnyPayload
from test_bootstrap_shell_syntax import Config, DESKTOP_BASE_OS, IDEA_BOOTSTRAP_DIR

LINUX = [os for os in DESKTOP_BASE_OS if not os.startswith('windows')]
WINDOWS = [os for os in DESKTOP_BASE_OS if os.startswith('windows')]

MUTTER_SYMBOLS = [
    'org.gnome.Mutter.RemoteDesktop',
    'org.gnome.Mutter.RemoteDesktop.Session',
    'CreateSession',
    'NotifyPointerMotionRelative',
]


@pytest.mark.parametrize('base_os', ['rhel10', 'rocky10', 'ubuntu2604'])
@pytest.mark.parametrize('missing', [None, 'library', *MUTTER_SYMBOLS])
def test_mutter_contract_is_advisory_and_publishes(tmp_path, base_os, missing):
    library = tmp_path / 'libmutter-18.so.0'
    if missing != 'library':
        # Synthetic binary data; omit the longer interface too when its prefix is missing.
        library.write_bytes(
            b'\x00'.join(
                s.encode()
                for s in MUTTER_SYMBOLS
                if missing is None or missing not in s
            )
        )
    script = render('dcv-host-ami-builder/image_checks.sh.jinja2', base_os)
    assert 'check --warning mutter-lock ' in script
    script = script.replace('source /etc/environment', ':')
    script = script.replace('/var/lib/idea', str(tmp_path))
    script = script.replace('/usr/lib64/libmutter-*.so.*', str(library))
    script = script.replace('/usr/lib/*/libmutter-*.so.*', str(library))
    script = script.replace(
        'BAKE_PYTHON=$(command -v python3 || command -v /usr/libexec/platform-python)',
        f'BAKE_PYTHON={sys.executable}',
    )
    # Exercise the actual reporter and publish path; all unrelated checks are out of scope.
    script = re.sub(r'^check (?!--warning mutter-lock).*$', ':', script, flags=re.M)
    script = (
        'aws() { echo "stub aws $*"; }\nrpm() { echo "mutter 48.2-test"; }\ndpkg-query() { echo "mutter-common 48.2-test"; }\n'
        + script
    )
    path = tmp_path / 'checks.sh'
    path.write_text(script)
    (tmp_path / 'baked-release').write_text('test-release')
    env = {**os.environ, 'IDEA_MODULE_VERSION': 'test-release'}
    result = subprocess.run(
        ['bash', str(path)], env=env, capture_output=True, text=True
    )
    assert result.returncode == 0, result.stderr
    checks = json.loads((tmp_path / 'image-checks.json').read_text())['checks']
    assert len(checks) == 1
    check = checks[0]
    assert check['name'] == 'mutter-lock' and check['ok'] is True
    assert check['level'] == ('warning' if missing else 'pass')
    if missing:
        assert 'WARNING' in result.stdout and '48.2-test' in check['detail']
        for symbol in MUTTER_SYMBOLS if missing == 'library' else [missing]:
            assert symbol in check['detail']
    published = subprocess.run(
        ['bash', str(path), '--publish'], env=env, capture_output=True, text=True
    )
    assert published.returncode == 0, published.stderr
    assert 'Value=complete' in published.stdout
    if missing:
        assert 'WARNING' in published.stdout


def render(
    name,
    base_os='amazonlinux2023',
    instance_type='m7i.large',
    lustre=True,
    drivers=(),
    config=None,
    variables=None,
):
    context = BootstrapContext(
        config=config or Config(),
        module_name='virtual-desktop-controller',
        module_id='vdc',
        module_set='default',
        base_os=base_os,
        instance_type=instance_type,
    )
    context.vars.ami_dir = '/apps/example/ami'
    context.vars.ami_name = 'sample-image'
    context.vars.session = SocaAnyPayload(type='console')
    context.vars.bedrock_env = {}
    context.vars.bedrock_model_messages = []
    context.vars.enabled_drivers = drivers
    for key, value in (variables or {}).items():
        setattr(context.vars, key, value)
    if lustre:
        context.has_storage_provider = lambda provider: provider == 'fsx_lustre'
    else:
        context.has_storage_provider = lambda provider: False
    return (
        Environment(loader=FileSystemLoader(IDEA_BOOTSTRAP_DIR))
        .get_template(name)
        .render(context=context)
    )


@pytest.mark.parametrize('base_os', LINUX)
@pytest.mark.parametrize('instance_type', ['m7i.large', 'g5.xlarge', 'g4ad.xlarge'])
def test_linux_bake_checks_and_host_release_guards(base_os, instance_type):
    checks = render(
        'dcv-host-ami-builder/image_checks.sh.jinja2', base_os, instance_type
    )
    for check in ('bootstrap', 'kernel', 'lustre', 'dcv', 'directory', 'ssm'):
        assert f'check {check} ' in checks
    assert ('check gpu ' in checks) == (instance_type != 'm7i.large')
    assert 'modprobe -n lustre' in checks
    assert 'LoadState' in checks
    assert 'systemctl is-enabled --quiet dcv' not in checks
    for name in ('setup', 'configure_dcv_host'):
        host = render(
            f'virtual-desktop-host-linux/{name}.sh.jinja2', base_os, instance_type
        )
        assert (
            '"$(cat /var/lib/idea/baked-release 2>/dev/null)" != "${IDEA_MODULE_VERSION}"'
            in host
        )
        assert 'idea_preinstalled_packages.log' not in host
        assert 'idea_system_upgraded.log' not in host
    setup = render('virtual-desktop-host-linux/setup.sh.jinja2', base_os, instance_type)
    assert setup.index('# Begin: Mount Shared Storage') < setup.index(
        'PACKAGES_INSTALLED=no'
    )
    # Join and host configuration remain outside the package-skip block.
    assert setup.index('Join') > setup.index('skipping package installation')
    assert '/configure_dcv_host.sh' in setup
    scrub = render('dcv-host-ami-builder/image_scrub.sh.jinja2', base_os, instance_type)
    assert 'cloud-init clean --logs --seed' in scrub
    assert 'cloud-init.disabled' not in scrub
    assert 'rm -rf /root/bootstrap/logs' in scrub


def test_lustre_check_is_only_required_when_configured():
    assert 'check lustre ' not in render(
        'dcv-host-ami-builder/image_checks.sh.jinja2', lustre=False
    )


@pytest.mark.parametrize('drivers', [(), ('fsx_lustre',)])
def test_compute_bake_shares_checks_without_dcv(drivers):
    checks = render(
        'compute-node-ami-builder/image_checks.sh.jinja2', 'rocky9', drivers=drivers
    )
    for check in ('bootstrap', 'kernel', 'directory', 'ssm'):
        assert f'check {check} ' in checks
    assert 'check dcv ' not in checks
    assert ('check lustre ' in checks) == bool(drivers)
    assert 'for stage in setup packages drivers' in checks
    assert 'IDEA_COMPUTE_NODE_AMI_BUILDER_LOGS_DIR' in checks
    scrub = render('compute-node-ami-builder/image_scrub.sh.jinja2', 'rocky9')
    assert 'dcvserver' not in scrub and ': > /etc/machine-id' in scrub
    post = render(
        'compute-node-ami-builder/compute_node_ami_builder_post_reboot.sh.jinja2',
        'rocky9',
    )
    # only the publish step tags complete, after checks, scrub and the release marker
    assert 'Value=complete' not in post
    order = [
        post.index('image_checks.sh" ||'),
        post.index('image_scrub.sh"'),
        post.index('> /var/lib/idea/baked-release'),
        post.index('image_checks.sh" --publish'),
    ]
    assert order == sorted(order)
    node = Path(IDEA_BOOTSTRAP_DIR, 'compute-node/compute_node.sh.jinja2').read_text()
    assert (
        '"$(cat /var/lib/idea/baked-release 2>/dev/null)" != "${IDEA_MODULE_VERSION}"'
        in node
    )
    assert 'idea_preinstalled_packages.log' not in node


@pytest.mark.parametrize('base_os', WINDOWS)
@pytest.mark.parametrize('instance_type', ['m7i.large', 'g5.xlarge', 'g4ad.xlarge'])
def test_windows_bake_reuses_installer_and_separates_finalize(base_os, instance_type):
    script = render(
        'dcv-host-ami-builder-windows/Setup.ps1.jinja2', base_os, instance_type
    )
    assert 'Install-WindowsEC2Instance -Update -ModuleVersion $Release' in script
    assert 'C:\\ProgramData\\IDEA' in script
    for name in ('dcv', 'ssm', 'bootstrap', 'release'):
        assert f"Add-ImageCheck '{name}'" in script
    assert 'image-checks.json' in script
    assert 'failed:$($Failed.name)' in script
    assert 'if ($Finalize)' in script
    assert 'sysprep --shutdown=true' in script
    assert 'Rename-Computer' not in script
    assert 'Send-SQSMessage' not in script
    assert 'Join-Domain' not in script
    assert ('Install-NvidiaGpuDrivers' in script) == (instance_type == 'g5.xlarge')
    assert ('Install-AMDGpuDrivers' in script) == (instance_type == 'g4ad.xlarge')


STUBS = r"""
aws() { printf '%s\n' "$*" >> "$CALLS"; }
uname() { echo test-kernel; }
grubby() { [[ "$FAIL" != kernel ]] && echo /boot/vmlinuz-test-kernel || echo /boot/vmlinuz-other; }
rpm() {
  if [[ "$1" == -V && -n "${RPM_MISSING:-}" ]]; then echo "$RPM_MISSING"; return 1; fi
  [[ "$FAIL" != directory || "$*" != *adcli* ]] &&
  [[ "$FAIL" != dcv || "$*" != *nice-dcv-server* ]] &&
  [[ "$FAIL" != ssm || "$*" != *amazon-ssm-agent* ]]
}
systemctl() {
  [[ "$*" != *LoadState* ]] || echo loaded
  [[ "$FAIL" != dcv-launcher || "$*" != 'is-active --quiet dcvsessionlauncher.service' ]]
}
modprobe() { [[ "$FAIL" != lustre ]]; }
dnf() {
  printf 'dnf %s\n' "$*" >> "$CALLS"
  case "$FAIL" in
    openssh) echo 'openssh-server.x86_64 9.9p1-16 baseos'; return 100 ;;
    openssh-repo) echo 'repository unreachable'; return 1 ;;
  esac
}
nvidia-smi() { [[ "$FAIL" != gpu ]]; }
# like the real ldd: a script is not a dynamic executable, and libdcv.so resolves only
# through the pkglibdir the dcvserver wrapper puts on LD_LIBRARY_PATH
ldd() {
  if [[ "$(head -c 3 "$1" 2>/dev/null)" != ELF ]]; then
    echo "  not a dynamic executable"
    return 1
  fi
  if [[ ":${LD_LIBRARY_PATH:-}:" == *"/lib64/dcv:"* ]]; then
    echo "    libdcv.so => ${LD_LIBRARY_PATH%%:*}/libdcv.so (0x1)"
  else
    echo "    libdcv.so => not found"
  fi
  [[ "$FAIL" != dcv-libs ]] || echo "    libgtk-3.so.0 => not found"
  echo "    libc.so.6 => /lib64/libc.so.6 (0x1)"
}
"""


def fake_dcvserver(tmp_path):
    """the RPM layout: /usr/bin/dcvserver is a bash wrapper around libexec/dcv/dcvserver"""
    root = tmp_path / 'dcvroot'
    (root / 'libexec' / 'dcv').mkdir(parents=True, exist_ok=True)
    binary = root / 'libexec' / 'dcv' / 'dcvserver'
    binary.write_text('ELF')
    binary.chmod(0o755)
    wrapper = root / 'dcvserver-wrapper'
    wrapper.write_text(
        '#!/bin/bash\n'
        f'prefix={root}\n'
        'exec_prefix=${prefix}\n'
        'pkglibdir=${exec_prefix}/lib64/dcv\n'
        'programsdir=${exec_prefix}/libexec/dcv\n'
        'export LD_LIBRARY_PATH="${pkglibdir}:${LD_LIBRARY_PATH}"\n'
        'exec "${programsdir}/dcvserver" "$@"\n'
    )
    wrapper.chmod(0o755)
    return wrapper


def run_checks(
    tmp_path,
    fail='',
    mode='',
    base_os='amazonlinux2023',
    stages=('setup', 'packages', 'dcv'),
):
    state = tmp_path / 'state'
    state.mkdir(exist_ok=True)
    logs = tmp_path / 'logs'
    logs.mkdir(exist_ok=True)
    (logs / 'bootstrap.log').write_text(
        'ERROR: installation failed\n'
        if fail == 'bootstrap'
        else 'INFO: stages finished\n'
    )
    for stage in stages:
        (state / f'bake-{stage}.ok').touch()
    (state / 'baked-release').write_text('test-release\n')
    calls = tmp_path / 'calls'
    calls.write_text('')
    script = render('dcv-host-ami-builder/image_checks.sh.jinja2', base_os, 'g5.xlarge')
    script = script.replace('source /etc/environment', ':').replace(
        '/var/lib/idea', str(state)
    )
    qstat = tmp_path / 'pbs' / 'qstat'
    if fail != 'scheduler':
        qstat.parent.mkdir(exist_ok=True)
        qstat.write_text('#!/bin/bash\n')
        qstat.chmod(0o755)
    script = script.replace('/opt/pbs/bin/qstat', str(qstat))
    script = script.replace('/usr/bin/dcvserver', str(fake_dcvserver(tmp_path)))
    path = tmp_path / 'checks.sh'
    path.write_text(STUBS + script)
    result = subprocess.run(
        ['bash', str(path), mode],
        text=True,
        capture_output=True,
        env={
            **os.environ,
            'CALLS': str(calls),
            'FAIL': fail,
            'IDEA_MODULE_VERSION': 'test-release',
            'AWS_INSTANCE_ID': 'i-test',
            'AWS_REGION': 'us-east-1',
            'BOOTSTRAP_DIR': str(tmp_path),
            'IDEA_DCV_HOST_AMI_BUILDER_LOGS_DIR': str(logs),
        },
    )
    return (
        result,
        json.loads((state / 'image-checks.json').read_text()),
        calls.read_text(),
    )


@pytest.mark.parametrize(
    'failed',
    [
        'bootstrap',
        'kernel',
        'lustre',
        'dcv',
        'dcv-launcher',
        'directory',
        'scheduler',
        'ssm',
        'gpu',
    ],
)
def test_failed_check_writes_json_and_never_tags_complete(tmp_path, failed):
    result, report, calls = run_checks(tmp_path, failed)
    assert result.returncode == 1, result.stderr
    assert report['release'] == 'test-release'
    assert [c['name'] for c in report['checks'] if not c['ok']] == [failed]
    assert all(isinstance(c['seconds'], int) for c in report['checks'])
    assert f'Key=idea:AmiBuilderStatus,Value=failed:{failed}' in calls
    assert 'Value=complete' not in calls
    assert not (tmp_path / 'state' / 'baked-release').exists()


def test_success_is_only_published_after_scrub(tmp_path):
    result, report, calls = run_checks(tmp_path)
    assert result.returncode == 0, result.stderr
    assert all(c['ok'] for c in report['checks'])
    assert 'create-tags' not in calls
    result, _, calls = run_checks(tmp_path, mode='--publish')
    assert result.returncode == 0, result.stderr
    assert 'bootstrap_i-test' in calls
    assert 'Value=complete' in calls


def test_stage_error_survives_later_success_and_subshell(tmp_path):
    source = Path(
        IDEA_BOOTSTRAP_DIR, 'dcv-host-ami-builder/image_bake_stage.sh'
    ).read_text()
    source = source.replace('/var/lib/idea', str(tmp_path))
    result = subprocess.run(
        ['bash', '-c', source + '\nBAKE_STAGE=packages; (false; true); true'],
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0
    # the record names the stage, the command and its status
    assert (tmp_path / 'bake-failed').read_text().strip() == 'packages: false (exit 1)'
    result, report, calls = run_checks(tmp_path)
    # Move the persistent error into the check state and prove it overrides stage OK files.
    (tmp_path / 'state' / 'bake-failed').write_text(
        'setup: source "$HOME/.cargo/env" (exit 1)\nsetup: make rpm (exit 2)\n'
    )
    result, report, calls = run_checks(tmp_path)
    assert result.returncode == 1
    assert not report['checks'][0]['ok']
    # the first failure is the reason the page shows
    assert (
        report['checks'][0]['detail']
        == 'a command failed: setup: source "$HOME/.cargo/env" (exit 1)'
    )
    assert 'Value=failed:bootstrap' in calls


# every crontab edit a bake stage can reach, including the Lustre and kernel reboot paths
BAKE_CRONTAB_SOURCES = [
    'dcv-host-ami-builder/setup.sh.jinja2',
    'dcv-host-ami-builder/dcv_host_ami_builder.sh.jinja2',
    '_templates/linux/mount_shared_storage.jinja2',
    '_templates/linux/set_kernel.jinja2',
    '_templates/linux/gpu_drivers.jinja2',
]


@pytest.mark.parametrize('name', BAKE_CRONTAB_SOURCES)
def test_crontab_edits_survive_an_empty_crontab(tmp_path, name):
    # root has no crontab before the first bake reboot: crontab -l exits 1
    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir()
    fake = bin_dir / 'crontab'
    fake.write_text(
        '#!/bin/sh\n[ "$1" = -l ] && { echo "no crontab for root" >&2; exit 1; }\ncat >/dev/null\n'
    )
    fake.chmod(0o755)
    lines = [
        line.strip()
        for line in Path(IDEA_BOOTSTRAP_DIR, name).read_text().splitlines()
        if 'crontab -l' in line
    ]
    assert lines
    source = Path(
        IDEA_BOOTSTRAP_DIR, 'dcv-host-ami-builder/image_bake_stage.sh'
    ).read_text()
    source = source.replace('/var/lib/idea', str(tmp_path))
    result = subprocess.run(
        ['bash', '-c', source + '\nBAKE_STAGE=setup\n' + '\n'.join(lines)],
        capture_output=True,
        text=True,
        env={**os.environ, 'PATH': f'{bin_dir}:{os.environ["PATH"]}'},
    )
    assert result.returncode == 0, result.stderr
    assert not (tmp_path / 'bake-failed').exists(), (
        tmp_path / 'bake-failed'
    ).read_text()


MOUNT_CALLERS = [
    'dcv-host-ami-builder/dcv_host_ami_builder.sh.jinja2',
    'compute-node-ami-builder/compute_node_ami_builder.sh.jinja2',
    '_templates/linux/mount_shared_storage.jinja2',
]


def _mount_stubs(tmp_path, mounted):
    # util-linux returns 32 for "already mounted" and for every real failure alike
    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir()
    (bin_dir / 'mount').write_text(
        f'#!/bin/sh\necho mount >> {tmp_path}/mounts\nexit 32\n'
    )
    mounted_list = tmp_path / 'mounted'
    mounted_list.write_text(''.join(f'{m}\n' for m in mounted))
    # like mountpoint(1), a trailing slash does not matter
    (bin_dir / 'mountpoint').write_text(
        f'#!/bin/sh\nd="${{2%/}}"\ngrep -qx -e "$d" -e "$d/" {mounted_list}\n'
    )
    for stub in ('mount', 'mountpoint'):
        (bin_dir / stub).chmod(0o755)
    fstab = tmp_path / 'fstab'
    fstab.write_text(
        'UUID=root / xfs defaults 0 0\n'
        'fs-1.efs.example.invalid:/ /apps/ efs _netdev 0 0\n'
        'svm.example.invalid:/data /data/ nfs defaults 0 0\n'
    )
    common = Path(IDEA_BOOTSTRAP_DIR, 'common/bootstrap_common.sh').read_text()
    source = Path(
        IDEA_BOOTSTRAP_DIR, 'dcv-host-ami-builder/image_bake_stage.sh'
    ).read_text()
    return (
        bin_dir,
        source.replace('/var/lib/idea', str(tmp_path))
        + common.replace('/etc/fstab', str(fstab)),
    )


@pytest.mark.parametrize('mounted', [['/apps/', '/data/'], ['/data/']])
def test_shared_mounts_are_checked_not_trusted_from_mount_status(tmp_path, mounted):
    for name in MOUNT_CALLERS:
        text = Path(IDEA_BOOTSTRAP_DIR, name).read_text()
        assert 'mount_shared_filesystems' in text and 'mount -a' not in text, name
    bin_dir, source = _mount_stubs(tmp_path, mounted)
    result = subprocess.run(
        # the builders call it mid-stage, so the stage goes on and only the record remains
        [
            'bash',
            '-c',
            source + '\nBAKE_STAGE=packages\nmount_shared_filesystems\ntrue',
        ],
        capture_output=True,
        text=True,
        env={**os.environ, 'PATH': f'{bin_dir}:{os.environ["PATH"]}'},
    )
    assert result.returncode == 0, result.stderr
    failed = tmp_path / 'bake-failed'
    if '/apps/' in mounted:
        assert not failed.exists(), failed.read_text()
    else:
        # the bake records the check by name, and the log says which mount is missing
        assert failed.read_text().splitlines()[0] == (
            'packages: [[ ${#not_mounted[@]} -eq 0 ]] (exit 1)'
        )
        assert 'Shared storage not mounted: /apps/' in result.stdout


@pytest.mark.parametrize(
    'cluster_dirs,failed',
    [('"/data"', False), ('"/data" "/apps"', True), (None, True)],
)
def test_only_this_clusters_shared_storage_must_be_mounted(
    tmp_path, cluster_dirs, failed
):
    # /apps/ is in fstab but not mounted: a leftover entry is warned about and ignored, the
    # cluster's own entry fails the check; without the rendered list every entry counts
    bin_dir, source = _mount_stubs(tmp_path, ['/data/'])
    setup = '' if cluster_dirs is None else f'IDEA_SHARED_MOUNT_DIRS=({cluster_dirs})\n'
    result = subprocess.run(
        ['bash', '-c', source + '\n' + setup + 'mount_shared_filesystems'],
        capture_output=True,
        text=True,
        env={**os.environ, 'PATH': f'{bin_dir}:{os.environ["PATH"]}'},
    )
    assert (result.returncode != 0) == failed, result.stdout + result.stderr
    assert ('Ignoring fstab entry /apps/' in result.stdout) == (
        cluster_dirs == '"/data"'
    )


@pytest.mark.parametrize('name', MOUNT_CALLERS)
def test_every_mount_check_knows_the_clusters_mount_points(name):
    text = render(name, 'rocky9', lustre=False)
    start = text.index('IDEA_SHARED_MOUNT_DIRS=(')
    dirs = text[start : text.index(')', start)]
    assert "/apps'" in dirs and "/data'" in dirs
    assert text.index('IDEA_SHARED_MOUNT_DIRS=(') < text.rindex(
        'mount_shared_filesystems'
    )


def test_the_mount_retry_loop_gives_up_loudly(tmp_path):
    script = render(
        '_templates/linux/mount_shared_storage.jinja2', 'rocky9', lustre=False
    )
    marker = 'fail_bootstrap shared-storage-unavailable'
    start = script.index('function mount_shared_storage ()')
    block = script[start : script.index('\n  fi\n', script.index(marker)) + 6]
    bin_dir, source = _mount_stubs(tmp_path, ['/data/'])  # /apps/ never mounts
    stubs = (
        'mkdir() { :; }\nsleep() { :; }\n'
        # the instance tag the scheduler and the desktop controller read
        f'curl() {{ echo i-0; }}\naws() {{ echo "aws $*" >> {tmp_path}/tags; }}\n'
        'timeout() { shift; "$@"; }\n'
        + ''.join(f'{fn}() {{ :; }}\n' for fn in re.findall(r'add_\w+_to_fstab', block))
    )
    result = subprocess.run(
        [
            'bash',
            '-c',
            source + f'\nBAKE_STAGE=setup\nBOOTSTRAP_DIR={tmp_path}\n' + stubs + block,
        ],
        capture_output=True,
        text=True,
        env={**os.environ, 'PATH': f'{bin_dir}:{os.environ["PATH"]}'},
    )
    # five attempts, then the host stops with a status that says it is the storage
    assert result.returncode == 1, result.stdout + result.stderr
    assert (tmp_path / 'mounts').read_text().count('mount') == 5
    assert (tmp_path / 'bake-failed').read_text().splitlines()[0] == (
        'setup: [[ ${#not_mounted[@]} -eq 0 ]] (exit 1)'
    )
    assert result.stdout.count('Shared storage not mounted: /apps/') == 5
    assert (
        '[ERROR] Shared storage did not mount after 5 attempts: /apps/. Check'
        in result.stdout
    )
    # the directories survive the node in a tag written after the status, in a call of its
    # own: a role that may not write the detail still records the status
    tags = (tmp_path / 'tags').read_text().splitlines()
    assert [t.split('--tags ')[1] for t in tags] == [
        'Key=idea:BootstrapStatus,Value=shared-storage-unavailable',
        'Key=idea:BootstrapDetail,Value=/apps/',
    ]


def test_a_host_whose_storage_mounts_goes_on(tmp_path):
    script = render(
        '_templates/linux/mount_shared_storage.jinja2', 'rocky9', lustre=False
    )
    start = script.index('function mount_shared_storage ()')
    block = script[
        start : script.index(
            '\n  fi\n', script.index('fail_bootstrap shared-storage-unavailable')
        )
        + 6
    ]
    bin_dir, source = _mount_stubs(tmp_path, ['/data/', '/apps/'])
    stubs = 'mkdir() { :; }\nsleep() { :; }\naws() { echo tagged; }\n' + ''.join(
        f'{fn}() {{ :; }}\n' for fn in re.findall(r'add_\w+_to_fstab', block)
    )
    result = subprocess.run(
        ['bash', '-c', source + '\n' + stubs + block + '\necho went-on\n'],
        capture_output=True,
        text=True,
        env={**os.environ, 'PATH': f'{bin_dir}:{os.environ["PATH"]}'},
    )
    assert result.returncode == 0 and 'went-on' in result.stdout
    assert 'tagged' not in result.stdout


def test_parent_stage_preserves_the_reported_failure(tmp_path):
    report = tmp_path / 'image-checks.json'
    report.write_text(json.dumps({'checks': [{'name': 'kernel', 'ok': False}]}))
    source = Path(
        IDEA_BOOTSTRAP_DIR, 'dcv-host-ami-builder/image_bake_stage.sh'
    ).read_text()
    source = source.replace('/var/lib/idea', str(tmp_path))
    result = subprocess.run(
        ['bash', '-c', source + '\nBAKE_STAGE=packages; SCRIPT_DIR=/missing; exit 1'],
        capture_output=True,
        text=True,
    )
    assert result.returncode == 1
    assert '/missing' not in result.stderr
    assert json.loads(report.read_text())['checks'][0]['name'] == 'kernel'


@pytest.mark.parametrize(
    'marker,expected', [(None, 'full'), ('old', 'full'), ('current', 'skip')]
)
def test_host_package_guard_uses_release_contents(tmp_path, marker, expected):
    import re

    host = render('virtual-desktop-host-linux/setup.sh.jinja2')
    guard = re.search(r'if \[\[.*baked-release.* != .*; then', host).group()
    guard = guard.replace('/var/lib/idea', str(tmp_path))
    if marker is not None:
        (tmp_path / 'baked-release').write_text(marker + '\n')
    result = subprocess.run(
        ['bash', '-c', guard + '\necho full\nelse\necho skip\nfi'],
        env={**os.environ, 'IDEA_MODULE_VERSION': 'current'},
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0
    assert result.stdout.strip() == expected


@pytest.mark.parametrize(
    'selection,running,expected',
    [
        ('0', 'first', 0),
        ('0', 'old', 1),
        ('Advanced options>second-id', 'second', 0),
        ('missing-id', 'first', 1),
    ],
)
def test_ubuntu_check_resolves_the_actual_default_grub_entry(
    tmp_path, selection, running, expected
):
    script = render('dcv-host-ami-builder/image_checks.sh.jinja2', 'ubuntu2404')
    function = script[
        script.index('kernel_ok() {') : script.index('packages_installed() {')
    ]
    config = """set default="${next_entry}"
set default="${saved_entry}"
menuentry 'Ubuntu' --id first-id {
    linux /boot/vmlinuz-first root=UUID=example
}
submenu 'Advanced options' --id advanced-id {
    menuentry 'Second kernel' --id second-id {
        linux /boot/vmlinuz-second root=UUID=example
    }
}
"""
    (tmp_path / 'grub.cfg').write_text(config)
    command = tmp_path / 'grub-editenv'
    command.write_text('#!/bin/sh\nprintf "saved_entry=%s\\n" "$GRUB_SELECTION"\n')
    command.chmod(0o755)
    result = subprocess.run(
        [
            'bash',
            '-c',
            f'source "{IDEA_BOOTSTRAP_DIR}/common/bootstrap_common.sh"\n'
            'BAKE_PYTHON=$(command -v python3)\nuname() { echo "$RUNNING"; }\n'
            + function
            + '\nkernel_ok',
        ],
        capture_output=True,
        text=True,
        env={
            **os.environ,
            'PATH': str(tmp_path) + os.pathsep + os.environ['PATH'],
            'GRUB_SELECTION': selection,
            'GRUB_DIR': str(tmp_path),
            'RUNNING': running,
        },
    )
    assert result.returncode == expected, result.stderr


def run_kernel_check(tmp_path, grub_cfg, running, saved_entry=''):
    """kernel_ok from the Ubuntu checks against a grub.cfg; (returncode, stdout, stderr)"""
    script = render('dcv-host-ami-builder/image_checks.sh.jinja2', 'ubuntu2204')
    function = script[
        script.index('kernel_ok() {') : script.index('packages_installed() {')
    ]
    (tmp_path / 'grub.cfg').write_text(grub_cfg)
    command = tmp_path / 'grub-editenv'
    command.write_text('#!/bin/sh\nprintf "saved_entry=%s\\n" "$GRUB_SELECTION"\n')
    command.chmod(0o755)
    result = subprocess.run(
        [
            'bash',
            '-c',
            f'source "{IDEA_BOOTSTRAP_DIR}/common/bootstrap_common.sh"\n'
            'BAKE_PYTHON=$(command -v python3)\nuname() { echo "$RUNNING"; }\n'
            + function
            + '\nkernel_ok',
        ],
        capture_output=True,
        text=True,
        env={
            **os.environ,
            'PATH': str(tmp_path) + os.pathsep + os.environ['PATH'],
            'GRUB_SELECTION': saved_entry,
            'GRUB_DIR': str(tmp_path),
            'RUNNING': running,
        },
    )
    return result.returncode, result.stdout.strip(), result.stderr.strip()


def test_ubuntu_check_reads_the_vendor_grub_layout(tmp_path):
    # the stock image's grub.cfg: tab-separated "linux<TAB>/boot/vmlinuz-..." and set default="0"
    grub_cfg = Path(__file__).with_name('fixtures').joinpath('ubuntu2204-grub.cfg')
    config = grub_cfg.read_text()
    assert 'linux\t/boot/vmlinuz-' in config
    assert run_kernel_check(tmp_path, config, '6.8.0-1066-aws') == (0, '', '')
    code, out, _ = run_kernel_check(tmp_path, config, '6.8.0-1000-aws')
    assert code == 1
    assert out == 'running 6.8.0-1000-aws, default boot entry is 6.8.0-1066-aws'


@pytest.mark.parametrize(
    'log,expected',
    [
        # package and file names, make's ignored errors and rustup's warning are not failures
        (
            'Installing : perl-Error-1:0.17030-2.noarch\n'
            '-rw-r--r-- root/root 1661 src/error.rs\n'
            'make[1]: [Makefile:272: libhogweed.so] Error 1 (ignored)\n'
            'warn: continuing (because the -y flag is set and the error is ignorable)\n'
            'Failed to enable unit: Unit file chrony.service does not exist.\n',
            None,
        ),
        (
            'Dependencies resolved.\nError: Transaction test error:\n',
            'install.log:2:Error: Transaction test error:',
        ),
        (
            "dpkg: error: failed to write status database stanza about 'x'\n",
            "install.log:1:dpkg: error: failed to write status database stanza about 'x'",
        ),
        (
            'E: Write error - write (28: No space left on device)\n',
            'install.log:1:E: Write error - write (28: No space left on device)',
        ),
        (
            'make: *** [Makefile:66: rpm-only] Error 1\n',
            'install.log:1:make: *** [Makefile:66: rpm-only] Error 1',
        ),
        (
            './x.sh: line 3: remove_from_fstab: command not found\n',
            'install.log:1:./x.sh: line 3: remove_from_fstab: command not found',
        ),
        (
            '[2026-10-02 18:41:16,865] [ERROR] mount failed\n',
            'install.log:1:[2026-10-02 18:41:16,865] [ERROR] mount failed',
        ),
        # xtrace lines quote the literals a template may print later
        ("+ echo 'Error: never printed'\n", None),
    ],
)
def test_bootstrap_log_scan_matches_fatal_lines_only(tmp_path, log, expected):
    state = tmp_path / 'state'
    logs = tmp_path / 'logs'
    state.mkdir()
    logs.mkdir()
    # run_checks writes a clean bootstrap.log of its own; the scan covers every *.log
    (logs / 'install.log').write_text(log)
    result, report, _ = run_checks(tmp_path)
    bootstrap = report['checks'][0]
    assert bootstrap['name'] == 'bootstrap'
    if expected is None:
        assert bootstrap['ok'], bootstrap['detail']
        assert result.returncode == 0
    else:
        assert not bootstrap['ok']
        assert bootstrap['detail'] == expected
        assert result.returncode == 1


@pytest.mark.parametrize(
    'failed,detail',
    [
        ('kernel', 'running test-kernel, default boot entry is other'),
        ('dcv', 'package nice-dcv-server is not installed'),
        ('directory', 'package adcli is not installed'),
        ('ssm', 'package amazon-ssm-agent is not installed'),
        ('scheduler', 'OpenPBS was not installed'),
    ],
)
def test_a_failed_check_reports_what_it_found(tmp_path, failed, detail):
    _, report, _ = run_checks(tmp_path, failed)
    assert {c['name']: c['detail'] for c in report['checks']}[failed] == detail
    # passing checks keep their description
    assert {c['name']: c['detail'] for c in report['checks']}['desktop'] == (
        'GNOME display manager is installed'
    )


def test_dcv_check_fails_when_a_library_is_missing(tmp_path):
    """package presence is not enough: a %post 127 left libgtk unresolved and the check said ok"""
    result, report, _ = run_checks(tmp_path, 'dcv-libs')
    assert result.returncode == 1
    dcv = next(check for check in report['checks'] if check['name'] == 'dcv')
    assert dcv['ok'] is False
    assert 'not found' in dcv['detail']
    assert 'Value=complete' not in _


def test_dcv_check_reads_the_binary_behind_the_wrapper(tmp_path):
    """ldd on the /usr/bin/dcvserver wrapper says 'not a dynamic executable' on every host"""
    result, report, _ = run_checks(tmp_path)
    dcv = next(check for check in report['checks'] if check['name'] == 'dcv')
    assert dcv['ok'] is True, dcv['detail']
    assert result.returncode == 0


def test_a_missing_stage_marker_names_the_stage(tmp_path):
    _, report, _ = run_checks(tmp_path, stages=('setup', 'packages'))
    assert report['checks'][0]['detail'] == 'stage dcv did not finish'


def test_templates_tolerate_the_builder_environment():
    # user data has no HOME; rustup and the efs-utils spec rely on it
    efs = render('_templates/linux/efs_mount_helper.jinja2', 'rhel9')
    assert 'export HOME="${HOME:-/root}"' in efs
    assert efs.index('export HOME=') < efs.index('rustup-init" -o')
    # files that only RHEL ships, and a cron file AL2023 may not have, are not failures
    dcv = render('_templates/linux/dcv_server.jinja2', 'rocky9')
    for name in (
        '/etc/xdg/autostart/org.gnome.SettingsDaemon.Subscription.desktop',
        '/lib/systemd/user/org.gnome.SettingsDaemon.Subscription.service',
    ):
        assert f'[[ ! -f {name} ]] || sed -i' in dcv
    assert 'rm -f /etc/cron.d/update-motd' in render(
        '_templates/linux/disable_motd_update.jinja2', 'amazonlinux2023'
    )
    # the compute post-reboot scrub calls remove_from_fstab from the common library
    common = Path(IDEA_BOOTSTRAP_DIR, 'common/bootstrap_common.sh').read_text()
    assert 'function remove_from_fstab' in common
    # the EL package names are not asked of apt
    pbs = render('_templates/linux/openpbs.jinja2', 'ubuntu2204')
    assert 'apt install -y $(echo ${OPENPBS_PKGS[*]})' not in pbs
    assert 'OPENPBS_PKGS_DEB="' in pbs
    assert '[[ -z "${OPENPBS_PKGS_DEB}" ]] || apt install -y ${OPENPBS_PKGS_DEB}' in pbs
    for base_os in LINUX:
        checks = render('dcv-host-ami-builder/image_checks.sh.jinja2', base_os)
        unit = 'gdm3' if base_os.startswith('ubuntu') else 'gdm'
        assert 'check desktop ' in checks and f'unit_installed {unit}.service' in checks
    assert 'check desktop ' not in render(
        'compute-node-ami-builder/image_checks.sh.jinja2', 'rocky9'
    )
    windows = render('dcv-host-ami-builder-windows/Setup.ps1.jinja2', 'windows2022')
    assert 'throw "Could not remove $Path"' in windows
    assert 'foreach ($Attempt in 1..5)' in windows


@pytest.mark.parametrize('builder', ['dcv-host', 'compute-node'])
@pytest.mark.parametrize('base_os', LINUX)
def test_scrub_removes_bake_crash_reports(tmp_path, builder, base_os):
    scrub = render(f'{builder}-ami-builder/image_scrub.sh.jinja2', base_os)
    paths = ['/var/crash', '/var/spool/abrt', '/var/lib/systemd/coredump']
    block = '\n'.join(
        line
        for line in scrub.splitlines()
        if line.startswith('rm ') and any(path in line for path in paths)
    )
    for path in paths:
        block = block.replace(path, str(tmp_path / path.lstrip('/')))
    # Missing optional spools must not fail a set -e scrub.
    subprocess.run(['bash', '-ec', block], check=True)
    crash = tmp_path / 'var/crash'
    crash.mkdir(parents=True)
    keep = crash / 'unrelated.txt'
    keep.write_text('keep')
    if base_os.startswith('ubuntu'):
        reports = [
            crash / f'_usr_bin_cloud-init.0.{ext}'
            for ext in ('crash', 'upload', 'uploaded')
        ]
        for report in reports:
            report.write_text('bake crash')
    else:
        abrt = tmp_path / 'var/spool/abrt/ccpp-bake'
        abrt.mkdir(parents=True)
        (abrt / 'reason').write_text('bake crash')
        core = tmp_path / 'var/lib/systemd/coredump/core.bake.zst'
        core.parent.mkdir(parents=True)
        core.write_text('bake core')
        reports = [abrt, core]
    subprocess.run(['bash', '-ec', block], check=True)
    assert all(not report.exists() for report in reports)
    assert keep.read_text() == 'keep'
    # Cleanup stays repeatable once the reports have gone.
    subprocess.run(['bash', '-ec', block], check=True)


@pytest.mark.parametrize('has_dbus_dir', [False, True])
def test_scrub_machine_id_works_with_and_without_var_lib_dbus(tmp_path, has_dbus_dir):
    """dbus-broker images (EL9 and later, AL2023) have no /var/lib/dbus"""
    scrub = render('compute-node-ami-builder/image_scrub.sh.jinja2', 'rocky9')
    start = scrub.index(': > /etc/machine-id')
    block = scrub[start : scrub.index('rm -f /etc/ssh/ssh_host_*')]
    root = tmp_path / 'root'
    (root / 'etc').mkdir(parents=True)
    (root / 'etc/machine-id').write_text('abc\n')
    if has_dbus_dir:
        (root / 'var/lib/dbus').mkdir(parents=True)
    block = block.replace('/etc/', f'{root}/etc/').replace(
        '/var/lib/dbus', f'{root}/var/lib/dbus'
    )
    result = subprocess.run(['bash', '-ec', block], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    assert (root / 'etc/machine-id').read_text() == ''
    link = root / 'var/lib/dbus/machine-id'
    assert link.is_symlink() == has_dbus_dir


def _stub_systemctl(tmp_path, enabled, restart_rc=0):
    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir()
    calls = tmp_path / 'systemctl.log'
    stub = bin_dir / 'systemctl'
    stub.write_text(
        '#!/bin/bash\n'
        f'echo "$*" >> {calls}\n'
        f'[[ "$1" != is-enabled ]] || exit {0 if enabled else 1}\n'
        f'[[ "$1" != restart ]] || exit {restart_rc}\n'
    )
    stub.chmod(0o755)
    return {**os.environ, 'PATH': f'{bin_dir}:{os.environ["PATH"]}'}, calls


@pytest.mark.parametrize('builder', ['dcv-host', 'compute-node'])
@pytest.mark.parametrize('enabled,restart_rc', [(True, 0), (True, 1), (False, 0)])
def test_scrub_restarts_kdump_after_its_last_fstab_write(
    tmp_path, builder, enabled, restart_rc
):
    """
    kdump rebuilds its initrd on any boot that finds /etc/fstab newer than it. The scrub's
    sed -i rewrote fstab after kdump had built, so every clone rebuilt on its first boot.
    """
    scrub = render(f'{builder}-ami-builder/image_scrub.sh.jinja2', 'rocky9')
    restart = scrub.index('systemctl restart kdump.service')
    last_fstab_write = max(
        i
        for i, line in enumerate(scrub.splitlines())
        # sed -i, or a filtered copy written back over fstab
        if '/etc/fstab' in line
        and (line.startswith('sed -i') or '> /etc/fstab' in line)
    )
    assert scrub.count('\n', 0, restart) > last_fstab_write
    start = scrub.rindex('\nif ', 0, restart)
    block = scrub[start : scrub.index('\nfi\n', restart) + 4]
    env, calls = _stub_systemctl(tmp_path, enabled, restart_rc)
    # a kdump that will not start costs each clone a rebuild, not the bake
    subprocess.run(['bash', '-ec', block], check=True, env=env)
    assert ('restart kdump.service' in calls.read_text()) == enabled


@pytest.mark.parametrize('builder', ['dcv-host', 'compute-node'])
@pytest.mark.parametrize('rebuilt_by_restart', [True, False])
def test_scrub_rebuilds_a_kdump_initrd_the_restart_left_older_than_fstab(
    tmp_path, builder, rebuilt_by_restart
):
    """
    EL9 compute clones still rebuilt: the restart returned 0 with the crash kernel still
    loaded ("already running"), so the initrd stayed older than fstab and nothing said so.
    """
    scrub = render(f'{builder}-ami-builder/image_scrub.sh.jinja2', 'rocky9')
    restart = scrub.index('systemctl restart kdump.service')
    start = scrub.rindex('\nif ', 0, restart)
    block = scrub[start : scrub.index('\nfi\n', restart) + 4]
    root = tmp_path / 'root'
    (root / 'boot').mkdir(parents=True)
    (root / 'etc').mkdir()
    initrd = root / 'boot/initramfs-5.14.0-687.66.1.el9_8.x86_64kdump.img'
    initrd.write_text('built at boot')
    fstab = root / 'etc/fstab'
    fstab.write_text('UUID=1 / xfs defaults 0 0\n')
    os.utime(initrd, (1000, 1000))
    os.utime(fstab, (2000, 2000))
    env, calls = _stub_systemctl(tmp_path, enabled=True)
    stub = tmp_path / 'bin/systemctl'
    if rebuilt_by_restart:
        stub.write_text(
            stub.read_text().replace(
                '#!/bin/bash\n',
                f'#!/bin/bash\n[[ "$1" != restart ]] || touch -d @3000 {initrd}\n',
            )
        )
    for name, body in (
        ('uname', 'echo 5.14.0-687.66.1.el9_8.x86_64'),
        ('journalctl', 'echo "kdumpctl[1]: kdump: Kdump already running: [WARNING]"'),
        ('kdumpctl', f'echo "$*" >> {tmp_path}/kdumpctl.log; touch -d @3000 {initrd}'),
    ):
        tool = tmp_path / 'bin' / name
        tool.write_text(f'#!/bin/bash\n{body}\n')
        tool.chmod(0o755)
    block = block.replace('/boot/', f'{root}/boot/').replace(
        '/etc/fstab', f'{root}/etc/fstab'
    )
    result = subprocess.run(
        ['bash', '-ec', block], check=True, env=env, capture_output=True, text=True
    )
    rebuilds = tmp_path / 'kdumpctl.log'
    assert rebuilds.exists() != rebuilt_by_restart
    if not rebuilt_by_restart:
        assert rebuilds.read_text() == 'rebuild\n'
    assert initrd.stat().st_mtime >= fstab.stat().st_mtime
    # the builder log names what kdump said and both times: the journal is deleted next
    assert 'kdump: kdumpctl[1]: kdump: Kdump already running' in result.stdout
    assert str(initrd) in result.stdout and str(fstab) in result.stdout
    assert ('older than' in result.stdout) != rebuilt_by_restart


def test_scrub_is_traced_in_the_builder_log(tmp_path):
    scrub = render('compute-node-ami-builder/image_scrub.sh.jinja2', 'rocky9')
    lines = scrub.splitlines()
    # after the environment is read, before the first command that changes the host
    assert lines.index('set -x') < next(
        i for i, line in enumerate(lines) if line.startswith('systemctl ')
    )


def test_compute_cleanup_keeps_the_private_tmp_of_running_services(tmp_path):
    """
    kdump.service on EL9 has PrivateTmp: with its directory deleted the service cannot be
    stopped, and the scrub's restart rebuilt nothing.
    """
    post = render(
        'compute-node-ami-builder/compute_node_ami_builder_post_reboot.sh.jinja2',
        'rocky9',
    )
    root = tmp_path / 'root'
    kept, removed = [], []
    for base in ('tmp', 'var/tmp'):
        private = root / base / 'systemd-private-0819df-kdump.service-AbCdEf/tmp'
        private.mkdir(parents=True)
        kept.append(private)
        hidden = root / base / '.font-unix'
        hidden.mkdir()
        kept.append(hidden)
        for name in ('cloud-init', 'pbs_boot_check'):
            (root / base / name).mkdir()
            (root / base / name / 'file').write_text('x')
            removed.append(root / base / name)
    (root / 'var/crash').mkdir(parents=True)
    roots = {
        '/tmp': str(root / 'tmp'),
        '/var/tmp': str(root / 'var/tmp'),
        '/var/crash': str(root / 'var/crash'),
    }
    subprocess.run(['bash', '-ec', bake_cleanup_segment(post, roots)], check=True)
    assert all(path.is_dir() for path in kept)
    assert not any(path.exists() for path in removed)
    # still after kdump has been started, so nothing is deleted under a build in progress
    assert post.index('systemctl start kdump.service') < post.index(
        'for cleanup_root in /var/tmp /tmp'
    )


@pytest.mark.parametrize('builder', ['dcv-host', 'compute-node'])
@pytest.mark.parametrize('base_os', ['rocky9', 'ubuntu2404'])
def test_scrub_leaves_no_builder_lines_for_a_clones_log_stream(
    tmp_path, builder, base_os
):
    scrub = render(f'{builder}-ami-builder/image_scrub.sh.jinja2', base_os)
    start = re.search(r'^systemctl stop (syslog\.socket|rsyslog)', scrub, re.M).start()
    block = scrub[start : scrub.index('/bin/sync')]
    root = tmp_path / 'root'
    journal = root / 'var/log/journal'
    (journal / 'builder-machine-id').mkdir(parents=True)
    (journal / 'builder-machine-id/system.journal').write_text('builder')
    (root / 'var/lib/rsyslog').mkdir(parents=True)
    (root / 'var/lib/rsyslog/imjournal.state').write_text('cursor')
    for name in ('messages', 'messages-20261109', 'syslog', 'syslog.1', 'secure'):
        (root / 'var/log' / name).write_text('builder')
    block = block.replace('/var/', f'{root}/var/')
    env, calls = _stub_systemctl(tmp_path, enabled=True)
    # ubuntu's rsyslog is socket activated: left listening, syslog.socket starts it again on
    # the next line and it writes a new /var/log/syslog after the scrub has removed it
    stub = tmp_path / 'bin/systemctl'
    stub.write_text(
        stub.read_text()
        + f'[[ "$*" != "stop rsyslog" ]] || grep -qx "stop syslog.socket" {calls}'
        f' || touch {tmp_path}/reactivated\n'
    )
    subprocess.run(['bash', '-ec', block], check=True, env=env)
    assert 'stop rsyslog' in calls.read_text().splitlines()
    assert not (tmp_path / 'reactivated').exists()
    assert sorted(p.name for p in (root / 'var/log').iterdir()) == ['journal', 'secure']
    # the directory stays: journald keeps the clone's journal persistent only if it exists
    assert list(journal.iterdir()) == []
    assert not (root / 'var/lib/rsyslog/imjournal.state').exists()
    # the cloudwatch agent is stopped before rsyslog, so it ships nothing more from the builder
    assert scrub.index('systemctl stop amazon-cloudwatch-agent') < start


@pytest.mark.parametrize('builder', ['dcv-host', 'compute-node'])
@pytest.mark.parametrize('base_os', ['amazonlinux2023', 'rocky9', 'ubuntu2404'])
def test_a_clone_does_not_boot_the_builders_cloudwatch_agent(
    tmp_path, builder, base_os
):
    """
    the image kept the agent enabled, so a clone started it at boot with the builder's
    settings and its bootstrap stopped it 34 s later: 90 s lost to a stop that hung (AL2023).
    """
    scrub = render(f'{builder}-ami-builder/image_scrub.sh.jinja2', base_os)
    lines = [
        x for x in scrub.splitlines() if 'amazon-cloudwatch-agent' in x and x[0] != '#'
    ]
    env, calls = _stub_systemctl(tmp_path, enabled=True)
    subprocess.run(['bash', '-ec', '\n'.join(lines)], check=True, env=env)
    assert calls.read_text().splitlines()[:2] == [
        'stop amazon-cloudwatch-agent',
        'disable amazon-cloudwatch-agent',
    ]
    # a host without the agent installed must not fail its scrub
    stub = tmp_path / 'bin/systemctl'
    stub.write_text('#!/bin/bash\nexit 5\n')
    subprocess.run(['bash', '-ec', '\n'.join(lines)], check=True, env=env)
    # what turns it back on: the host's bootstrap starts it through the agent's own tool,
    # whose start enables the unit
    host = Path(
        IDEA_BOOTSTRAP_DIR, '_templates/linux/cloudwatch_agent.jinja2'
    ).read_text()
    assert 'amazon-cloudwatch-agent-ctl -a fetch-config -m ec2 -s ' in host
    for name in (
        'virtual-desktop-host-linux/setup.sh.jinja2',
        'compute-node/compute_node.sh.jinja2',
    ):
        assert (
            "include '_templates/linux/cloudwatch_agent.jinja2'"
            in Path(IDEA_BOOTSTRAP_DIR, name).read_text()
        )


@pytest.mark.parametrize('builder', ['dcv-host', 'compute-node'])
@pytest.mark.parametrize('base_os', ['amazonlinux2023', 'rocky9', 'ubuntu2404'])
def test_an_al2023_clone_does_not_log_under_its_builders_name(
    tmp_path, builder, base_os
):
    """
    every line of an AL2023 compute clone's system log carried its builder's host name, and
    a desktop's until its first reboot: rsyslog keeps the name it read at its start, and the
    image started it at boot, before cloud-init had named the clone.
    """
    scrub = render(f'{builder}-ami-builder/image_scrub.sh.jinja2', base_os)
    lines = [
        x
        for x in scrub.splitlines()
        if re.match(r'systemctl \w+ (rsyslog|syslog\.socket)\b', x)
    ]
    env, calls = _stub_systemctl(tmp_path, enabled=True)
    subprocess.run(['bash', '-ec', '\n'.join(lines)], check=True, env=env)
    expected = ['stop syslog.socket', 'stop rsyslog']
    # only where IDEA adds rsyslog itself; elsewhere it is the system's and starts after
    # the host has its name
    if base_os == 'amazonlinux2023':
        expected.append('disable rsyslog')
    assert calls.read_text().splitlines() == expected
    # a host without the unit must not fail its scrub
    (tmp_path / 'bin/systemctl').write_text('#!/bin/bash\nexit 5\n')
    subprocess.run(['bash', '-ec', '\n'.join(lines)], check=True, env=env)
    # what turns it back on, on the same hosts: every clone's bootstrap, image or not
    host = render('_templates/linux/rsyslog.jinja2', base_os)
    assert ('systemctl enable rsyslog --now' in host) == (base_os == 'amazonlinux2023')
    for name in (
        'virtual-desktop-host-linux/setup.sh.jinja2',
        'compute-node/setup.sh.jinja2',
    ):
        setup = Path(IDEA_BOOTSTRAP_DIR, name).read_text()
        start = setup.index("include '_templates/linux/rsyslog.jinja2'")
        # not inside a branch a baked host skips
        assert 'baked-release' not in setup[setup.rindex('\nfi\n', 0, start) : start]


def test_a_failed_scrub_names_the_command(tmp_path):
    scrub = render('compute-node-ami-builder/image_scrub.sh.jinja2', 'rocky9')
    trap = next(line for line in scrub.splitlines() if line.startswith('trap '))
    state = tmp_path / 'bake-failed'
    script = (
        trap.replace('/var/lib/idea/bake-failed', str(state))
        + '\nset -e\nfalse --scrub-step\n'
    )
    result = subprocess.run(['bash', '-c', script], capture_output=True, text=True)
    assert result.returncode != 0
    assert state.read_text().strip() == 'scrub: false --scrub-step (exit 1)'


def _ubuntu_desktop_install(tmp_path, base_os, snap_ok_on):
    dcv = render('_templates/linux/dcv_server.jinja2', base_os)
    apt = dcv.index('package_transaction apt-get install -y ubuntu-desktop-minimal')
    loop = dcv[dcv.rindex('for delay in', 0, apt) : dcv.index('\n', apt)]
    calls = tmp_path / 'calls'
    stubs = (
        f'snap() {{ echo "snap $*" >> {calls}; [[ $(wc -l < {calls}) -ge {snap_ok_on} ]]; }}\n'
        f'sleep() {{ echo "sleep $1" >> {calls}; }}\n'
        f'package_transaction() {{ echo "pt $1 $2 $DEBIAN_FRONTEND" >> {calls}; }}\n'
        'log_warning() { :; }\nset -e\n'
    )
    result = subprocess.run(
        ['bash', '-c', stubs + loop], capture_output=True, text=True
    )
    assert result.returncode == 0, result.stderr
    return calls.read_text().splitlines()


@pytest.mark.parametrize('base_os', ['ubuntu2204', 'ubuntu2404', 'ubuntu2604'])
def test_ubuntu_desktop_install_survives_a_snap_store_outage(tmp_path, base_os):
    """the firefox deb's preinst installs the snap once; a 4-minute store outage failed 3 bakes (2026-12-01)"""
    calls = _ubuntu_desktop_install(tmp_path, base_os, snap_ok_on=7)
    snaps = [c for c in calls if c.startswith('snap')]
    assert snaps == ['snap install firefox'] * 4
    assert [c for c in calls if c.startswith('sleep')] == [
        'sleep 30',
        'sleep 60',
        'sleep 120',
    ]
    assert calls[-1] == 'pt apt-get install noninteractive'


@pytest.mark.parametrize('base_os', ['ubuntu2204', 'ubuntu2404', 'ubuntu2604'])
def test_ubuntu_desktop_install_still_runs_the_retried_apt_when_the_store_stays_down(
    tmp_path, base_os
):
    """after ~7.5 min of snap retries the apt transaction (and its preinst) gets its own retries"""
    calls = _ubuntu_desktop_install(tmp_path, base_os, snap_ok_on=99)
    assert [c for c in calls if c.startswith('sleep')] == [
        'sleep 30',
        'sleep 60',
        'sleep 120',
        'sleep 240',
    ]
    assert calls.count('snap install firefox') == 5
    assert calls[-1] == 'pt apt-get install noninteractive'


@pytest.mark.parametrize('base_os', WINDOWS)
def test_windows_log_is_read_before_ec2launch_v2_replaces_v1(base_os):
    """the v2 installer removes the v1 Launch folder that holds the installer log (2019)"""
    import re

    setup = render('dcv-host-ami-builder-windows/Setup.ps1.jinja2', base_os)
    assert setup.index('Select-String -Path $LogFile') < setup.index(
        'AmazonEC2Launch.msi'
    )
    assert "Add-ImageCheck 'bootstrap' ($Installed -and $CleanLog) $LogDetail" in setup
    pattern = re.search(r"-CaseSensitive -Pattern '([^']+)'", setup).group(1)
    assert re.search(pattern, '2026-10-02 22:00:01 ERROR: DCV install failed')
    assert re.search(pattern, '2026-10-02 22:00:01 FATAL: no network')
    for line in (
        '2026-10-02 22:00:01 INFO: retrying after error 3010',
        '2026-10-02 22:00:01 INFO: Set-Service -ErrorAction Stop',
        '2026-10-02 22:00:01 WARNING: Error : {}',
    ):
        assert not re.search(pattern, line), line


def test_desktop_bake_installs_openpbs_and_checks_it():
    """a desktop from the image otherwise compiles OpenPBS on first boot (minutes past the gate)"""
    post = render(
        'dcv-host-ami-builder/dcv_host_ami_builder_post_reboot.sh.jinja2', 'rocky9'
    )
    assert 'install_openpbs_' in post
    assert post.index('install_openpbs_') < post.index('image_checks.sh')
    assert 'systemctl start pbs' not in post  # the host configures and starts it
    checks = render('dcv-host-ami-builder/image_checks.sh.jinja2', 'rocky9')
    assert "check scheduler 'OpenPBS is installed' pbs_ok" in checks


@pytest.mark.parametrize('installed', [True, False])
@pytest.mark.parametrize('base_os', ['rocky9', 'rocky8'])
def test_openpbs_dependencies_install_only_with_openpbs(tmp_path, installed, base_os):
    """a baked host (OpenPBS present) must not spend first-boot time on build dependencies"""
    config = Config()
    version = config.get_string('global-settings.package_config.openpbs.version')
    commit = config.get_string(
        'global-settings.package_config.openpbs.commit', default=''
    )
    script = render('_templates/linux/openpbs_client.jinja2', base_os)
    script = script[: script.index('# End: Install OpenPBS')]
    pbs = tmp_path / 'opt/pbs'
    script = script.replace('/opt/pbs', str(pbs))
    if installed:
        (pbs / 'bin').mkdir(parents=True)
        (pbs / 'bin/qstat').write_text(f'#!/bin/bash\necho "pbs_version = {version}"\n')
        (pbs / 'bin/qstat').chmod(0o755)
        (pbs / '.idea_openpbs_commit').write_text(commit)
    calls = tmp_path / 'calls'
    stubs = ''.join(
        f'{cmd}() {{ echo "{cmd} $*" >> {calls}; return 1; }}\n'
        for cmd in ('yum', 'apt', 'git', 'wget', 'pushd', 'popd', 'mkdir', 'log_info')
    )
    stubs = stubs.replace(
        f'log_info() {{ echo "log_info $*" >> {calls}; return 1; }}',
        'log_info() { :; }',
    )
    common = (
        f'source "{IDEA_BOOTSTRAP_DIR}/common/bootstrap_common.sh"\nsleep() {{ :; }}\n'
    )
    subprocess.run(
        ['bash', '-c', common + stubs + script], capture_output=True, text=True
    )
    called = calls.read_text().split('\n') if calls.exists() else []
    assert any(c.startswith('yum ') for c in called) is (not installed), called


def test_ad_authorization_is_polled_quickly_at_first(tmp_path):
    """the first authorization poll used to sleep 8-40 s even when the agent answered in 2 s"""
    # the loop has no template expressions; the mock cluster has no directory settings
    script = (
        Path(IDEA_BOOTSTRAP_DIR) / '_templates/linux/join_activedirectory.jinja2'
    ).read_text()
    start = script.index('function ad_automation_wait_for_authorization_and_join')
    loop = script[start : script.index('local AUTHORIZATION_STATUS', start)] + '\n}\n'
    sleeps = tmp_path / 'sleeps'
    stubs = (
        'log_info() { :; }\n'
        f'sleep() {{ echo "$1" >> {sleeps}; }}\n'
        # called in a subshell, so the count lives in the sleeps file
        'ad_automation_get_authorization() {\n'
        f'  [[ $(cat {sleeps} 2>/dev/null | wc -l) -ge 3 ]] && echo \'{{"status":"success"}}\'\n'
        '  return 0\n}\n'
    )
    result = subprocess.run(
        ['bash', '-c', stubs + loop + 'ad_automation_wait_for_authorization_and_join'],
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    assert sleeps.read_text().split() == ['3', '3', '3']


def gnu_sed():
    # the scrub runs on Linux hosts; BSD sed reads -i differently
    probe = subprocess.run(['sed', '--version'], capture_output=True, text=True)
    if probe.returncode != 0 or 'GNU' not in probe.stdout:
        pytest.skip('GNU sed is required to run the scrub block')


AL2023_FSTAB = """#
UUID=331f3ba8-b141-4edf-86a1-9b9e293a44cf     /           xfs    defaults,noatime  1   1
UUID=9C8A-6014        /boot/efi       vfat    defaults,noatime,uid=0,gid=0,umask=0077,shortname=winnt,x-systemd.automount 0 2
fs-1.efs.example.invalid:/ APPS/ nfs4 nfsvers=4.1 0 0
fs-2.efs.example.invalid:/\tDATA\tnfs4 nfsvers=4.1 0 0
fs-3.efs.example.invalid:/ APPS-archive nfs4 nfsvers=4.1 0 0
"""


@pytest.mark.parametrize(
    'template',
    [
        'dcv-host-ami-builder/image_scrub.sh.jinja2',
        'compute-node-ami-builder/image_scrub.sh.jinja2',
    ],
)
def test_scrub_removes_only_shared_storage_mounts_from_fstab(tmp_path, template):
    """
    shared-storage also carries plain settings; their empty mount_dir rendered a pattern
    that deleted the root entry and every line with two spaces, and AL2023 images booted
    with a read-only root (cloud-init, SSM and the bootstrap never ran)
    """
    gnu_sed()
    config = Config()
    storage = config.get_config('shared-storage')
    storage['deployment_id'] = 'sample'
    storage['module_id'] = 'shared-storage'
    scrub = render(template, 'amazonlinux2023', config=config)
    block = scrub[scrub.index('# Host setup recreates') : scrub.index('(crontab -l')]
    fstab = tmp_path / 'fstab'
    table = AL2023_FSTAB.replace('APPS', storage['apps']['mount_dir'])
    table = table.replace('DATA', storage['data']['mount_dir'])
    fstab.write_text(table)
    result = subprocess.run(
        ['bash', '-ec', block.replace('/etc/fstab', str(fstab))],
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    kept = fstab.read_text().splitlines()
    assert kept == [table.splitlines()[i] for i in (0, 1, 2, 5)]


def test_scrub_refuses_an_fstab_without_a_root_entry(tmp_path):
    gnu_sed()
    scrub = render('dcv-host-ami-builder/image_scrub.sh.jinja2', 'amazonlinux2023')
    block = scrub[scrub.index('# Host setup recreates') : scrub.index('(crontab -l')]
    fstab = tmp_path / 'fstab'
    fstab.write_text('#\nfs-1.efs.example.invalid:/ /apps nfs4 defaults 0 0\n')
    result = subprocess.run(
        ['bash', '-ec', block.replace('/etc/fstab', str(fstab))],
        capture_output=True,
        text=True,
    )
    assert result.returncode != 0


def test_windows_bootstrap_log_is_written_as_utf8():
    """
    Out-File writes UTF-16 on PowerShell 5.1: the bootstrap stream showed NUL-separated
    characters and the IDEA_BOOTSTRAP_COMPLETE filter could never match the line
    """
    install = (
        Path(IDEA_BOOTSTRAP_DIR) / 'virtual-desktop-host-windows/Install.ps1'
    ).read_text()
    body = install[
        install.index('function Write-ToLog') : install.index(
            'function Wait-ForService'
        )
    ]
    assert 'Out-File' not in body and 'Add-Content' not in body
    assert '[System.IO.File]::AppendAllText($LogFile' in body


@pytest.mark.parametrize(
    'marker,refreshed', [(None, True), ('old', True), ('current', False)]
)
def test_ubuntu_host_refreshes_apt_only_without_a_current_baked_release(
    tmp_path, marker, refreshed
):
    """the live failure: a baked Ubuntu host ran apt-get update on first boot past the gate"""
    host = render('virtual-desktop-host-linux/setup.sh.jinja2', 'ubuntu2404')
    start = host.index('TARGET_KERNEL_ABI=$(uname -r)')
    block = host[start : host.index('TARGET_KERNEL_VERSION=', start)]
    block = block.replace('/var/lib/idea', str(tmp_path))
    if marker is not None:
        (tmp_path / 'baked-release').write_text(marker)
    stubs = (
        'apt-get() { echo REFRESHED; }; wget() { :; }; gpg() { :; }\n'
        'apt-cache() { echo found; }; fail_kernel_bootstrap() { exit 9; }\n'
        f'mkdir -p {tmp_path}/etc; . () {{ :; }}\n'
    )
    block = block.replace('/etc/apt/sources.list.d/', f'{tmp_path}/').replace(
        '/usr/share/keyrings/', f'{tmp_path}/'
    )
    result = subprocess.run(
        [
            'bash',
            '-c',
            f'source "{IDEA_BOOTSTRAP_DIR}/common/bootstrap_common.sh"\n'
            + stubs
            + block,
        ],
        env={**os.environ, 'IDEA_MODULE_VERSION': 'current'},
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    assert ('REFRESHED' in result.stdout) == refreshed


def test_desktop_host_keeps_the_baked_usb_module_and_cronie():
    """a baked host must not rebuild the DCV USB module through DKMS or reinstall cronie"""
    for name in (
        'virtual-desktop-host-linux/configure_dcv_host.sh.jinja2',
        'dcv-host-ami-builder/dcv_host_ami_builder_post_reboot.sh.jinja2',
    ):
        text = render(name)
        assert 'modinfo eveusb' in text and 'lsmod | grep eveusb' not in text
    setup = render('virtual-desktop-host-linux/setup.sh.jinja2', 'amazonlinux2023')
    assert (
        'rpm -q cronie >/dev/null 2>&1 || package_transaction dnf -y install cronie'
        in setup
    )


def test_windows_join_renames_first_so_the_preset_account_matches():
    """
    Add-Computer -NewName joins under the EC2AMAZ-* name, which has no preset account: the
    unsecured join then fails (NTLM disabled on 2025, PDC-only on 2019). Rename-Computer
    without a restart sets the pending name that JoinWithNewName joins under.
    """
    join = (
        Path(IDEA_BOOTSTRAP_DIR) / '_templates/windows/join_activedirectory.jinja2'
    ).read_text()
    assert '-NewName $($authorizationEntry.hostname) "' not in join
    rename = join.index('Rename-Computer -NewName $($authorizationEntry.hostname)')
    assert rename < join.index('$joinResult = Add-Computer @joinArgs')
    assert "$joinOptions += ', JoinWithNewName'" in join
    # a failed join retries on a short bounded poll, not a fixed 30 s sleep
    assert 'Get-Random -Minimum $AD_JOIN_MIN_SLEEP' not in join
    assert '((Get-Date) -lt $joinDeadline)' in join


def test_windows_installers_download_in_process_and_name_the_failure():
    """
    a Start-Job download whose job died left no file and no error; msiexec then exited
    1619 and the bake only said 'Installer exited before checks finished'
    """
    install = (
        Path(IDEA_BOOTSTRAP_DIR) / 'virtual-desktop-host-windows/Install.ps1'
    ).read_text()
    assert 'Start-Job' not in install
    assert install.count('Save-Installer -Uri https://') == 2
    setup = render('dcv-host-ami-builder-windows/Setup.ps1.jinja2', 'windows2022')
    finally_block = setup[setup.rindex('} finally {') :]
    assert 'Select-String -Path $LogFile' in finally_block


@pytest.mark.parametrize('base_os', ['ubuntu2204', 'ubuntu2404'])
def test_ubuntu_desktop_boots_do_not_wait_for_networkd(base_os):
    # 22.04 hands the interface to NetworkManager; systemd-networkd-wait-online then times
    # out after 120 s on every later boot, including the bootstrap's own reboot
    host = render('virtual-desktop-host-linux/configure_dcv_host.sh.jinja2', base_os)
    disable = host.index('systemctl disable systemd-networkd-wait-online.service')
    assert disable < host.index('set_reboot_required "Reboot after DCV host')


@pytest.mark.parametrize('cat_rc,expected', [(5, 0), (0, 1)])
def test_amd_driver_install_stops_pbs_only_when_it_is_installed(
    tmp_path, cat_rc, expected
):
    """
    the desktop builder installs OpenPBS after the GPU drivers: stopping a unit that does
    not exist tripped the ERR trap and marked an otherwise good AMD bake failed. A unit
    that exists and refuses to stop still fails.
    """
    host = render(
        'dcv-host-ami-builder/dcv_host_ami_builder_post_reboot.sh.jinja2',
        'rocky9',
        instance_type='g4ad.xlarge',
        drivers=('amd',),
    )
    line = next(x for x in host.splitlines() if 'systemctl stop pbs' in x)
    stub = tmp_path / 'systemctl'
    stub.write_text(f'#!/bin/bash\n[ "$1" = cat ] && exit {cat_rc}\nexit 1\n')
    stub.chmod(0o755)
    result = subprocess.run(
        ['bash', '-eEc', f'trap "exit 9" ERR; {line.strip()}'],
        env={'PATH': f'{tmp_path}:/usr/bin:/bin'},
        capture_output=True,
        text=True,
    )
    assert (result.returncode == 0) == (expected == 0), result


@pytest.mark.parametrize('base_os', WINDOWS)
def test_windows_scrub_leaves_the_session_manager_agent_its_log_directory(base_os):
    # the agent service exits at start when its log directory is missing, so a scrub
    # that removes the agent's data directory must recreate the log directory, or every
    # desktop from the image stays CREATING with no agent registered at the broker
    setup = render('dcv-host-ami-builder-windows/Setup.ps1.jinja2', base_os)
    agent_data = "'C:\\ProgramData\\NICE\\DCVSessionManagerAgent',"
    recreate = (
        'New-Item -ItemType Directory '
        "'C:\\ProgramData\\NICE\\DCVSessionManagerAgent\\log' -Force"
    )
    assert agent_data in setup
    assert recreate in setup
    assert setup.index(agent_data) < setup.index(recreate)
    assert setup.index(recreate) < setup.index("Add-ImageCheck 'bootstrap'")


@pytest.mark.parametrize('base_os', ['rocky8', 'rocky9'])
def test_the_compute_bake_drops_slow_rocky_mirrors_before_its_first_install(base_os):
    # the compute builder installs ~930 MB from the public mirrorlist; on one ~130 kB/s
    # mirror it missed its hour. it gets the same mirror settings as the hosts
    setup = render('compute-node-ami-builder/setup.sh.jinja2', base_os, config=Config())
    assert 'minrate=64k' in setup
    assert setup.index('minrate=64k') < setup.index('epel')


@pytest.mark.parametrize('base_os', WINDOWS)
def test_windows_user_data_that_runs_again_after_the_final_restart_is_a_no_op(base_os):
    """
    EC2Launch v2 records a finished user data run after its postReady stage; the restart at
    the end of configuration can take it down first, and 2019 then ran all of the user data
    again after IDEA_BOOTSTRAP_COMPLETE (a second join, a second restart after READY)
    """
    configure = render('virtual-desktop-host-windows/Configure.ps1.jinja2', base_os)
    body = configure[configure.index('function Configure-WindowsEC2Instance') :]
    guard = body.index('if (Test-Path $ConfiguredMarker) {')
    assert body.index('/meta-data/instance-id') < guard
    # nothing that renames, joins or restarts runs before the guard
    for step in ('Get-IdeaHostname', 'Rename-Computer', 'Restart-Computer'):
        assert guard < body.index(step), step
    assert 'exit 0' in body[guard : guard + 300]
    # the marker is per instance, so an image made from this desktop still configures
    assert 'configured-$InstanceId' in body
    written = body.index('[IO.File]::WriteAllText($ConfiguredMarker')
    assert body.index('IDEA_BOOTSTRAP_COMPLETE') < written
    assert written < body.rindex('Restart-Computer -Force')


# the Windows drive paths are checked by executing Mount-SharedStorage in
# test_windows_bootstrap_settings.py (one separator, per-user share, refusals)


@pytest.mark.parametrize('base_os', WINDOWS)
def test_windows_repeat_run_marker_waits_for_a_successful_domain_join(
    tmp_path, monkeypatch, base_os
):
    """
    the marker makes the next boot skip user data; a join that failed must run again, so
    the marker is written only once the instance is in the domain
    """
    import test_bootstrap_shell_syntax as shell

    class ActiveDirectory(shell.Config):
        def __init__(self):
            super().__init__()
            self.put('directoryservice.provider', 'aws_managed_activedirectory')
            for key, value in {
                'ad_short_name': 'EXAMPLE',
                'name': 'example.invalid',
                'ad_automation.sqs_queue_url': 'https://sqs.example.invalid/ad',
                'ad_automation.ad_join_max_sleep': 10,
                'ad_automation.ad_join_retry_count': 3,
                'ad_automation.hostname_prefix': 'IDEA-',
            }.items():
                self.put(f'directoryservice.{key}', value)

    monkeypatch.setattr(shell, 'Config', ActiveDirectory)
    _, component, variables = shell.packages(base_os)[0]
    scripts = shell.render(tmp_path, base_os, 'm7i.large', component, variables)
    configure = next(f for f in scripts if f.endswith('Configure.ps1'))
    text = Path(configure).read_text()
    # a desktop not in the domain exits before the ready event and the marker (executed in
    # test_windows_bootstrap_panel.py for the join itself)
    write = text.index('[IO.File]::WriteAllText($ConfiguredMarker')
    guard = text.index('if (-not ($ServerInAD -or $global:IdeaDomainJoined)) {')
    assert guard < text.index('Write-ToLog -Message "IDEA_BOOTSTRAP_COMPLETE') < write
    assert '$global:IdeaDomainJoined = $joined' in text


USERDATA_HOOKS = (
    'dcv-host-ami-builder/dcv_host_ami_builder_post_reboot.sh.jinja2',
    'compute-node-ami-builder/compute_node_ami_builder_post_reboot.sh.jinja2',
    'virtual-desktop-host-linux/configure_dcv_host.sh.jinja2',
    'compute-node/compute_node_post_reboot.sh.jinja2',
)


def _hook_variables(name):
    if name.startswith('compute-node/'):
        from test_bootstrap_shell_syntax import job

        return {'job': job()}
    return None


def test_optional_userdata_hooks_are_guarded():
    for name in USERDATA_HOOKS:
        text = render(name, 'rocky9', variables=_hook_variables(name))
        # the shared check logs the absent case ("no userdata customizations")
        assert 'prepare_site_hook ' in text, name
        assert ('|| exit' in _hook_block(text)) == ('ami-builder/' in name), name


def _hook_block(text):
    common = Path(IDEA_BOOTSTRAP_DIR, 'common/bootstrap_common.sh').read_text()
    functions = ''
    for name in ('prepare_site_hook', 'finish_site_hook'):
        at = common.index(f'function {name} () {{')
        functions += common[at : common.index('\n}\n', at) + 3]
    if 'if prepare_site_hook ' not in text:
        # the desktop checks before DCV starts and runs the checked copy at the end
        check_at = text.index('SITE_HOOK_RUN=""\nprepare_site_hook')
        hook_at = text.index('if [[ -n "${SITE_HOOK_RUN}" ]]; then', check_at)
        return (
            functions
            + text[check_at : text.index('|| true\n', check_at) + 8]
            + text[hook_at : text.index('\nfi\n', hook_at) + 4]
        )
    start = text.index('if prepare_site_hook ')
    # The block's own closing fi, not the first 'fi' inside a word such as sshd_config.
    indent = start - text.rindex('\n', 0, start) - 1
    end = text.index('\n' + ' ' * indent + 'fi', start) + 1
    return functions + text[start : text.index('\n', end)]


@pytest.mark.parametrize('case', ['absent', 'fail', 'pass'])
def test_userdata_customization_hook(tmp_path, case):
    """a missing hook is skipped; one that exists and fails stops the bake; one that passes runs"""
    text = render(
        'dcv-host-ami-builder/dcv_host_ami_builder_post_reboot.sh.jinja2', 'rocky9'
    )
    home = tmp_path / 'cluster'
    logs = tmp_path / 'logs'
    logs.mkdir()
    hook = home / 'vdc' / 'ami_builder' / 'userdata_customizations.sh'
    if case != 'absent':
        hook.parent.mkdir(parents=True)
        body = 'echo ran-hook\n' if case == 'pass' else 'echo hook-failed >&2\nexit 1\n'
        hook.write_text('#!/bin/bash\n' + body)
        hook.chmod(0o755)
    script = 'log_info() { echo "$*"; }\n' + _hook_block(text) + '\necho continued\n'
    result = subprocess.run(
        ['bash', '-c', script],
        capture_output=True,
        text=True,
        env={
            'IDEA_CLUSTER_HOME': str(home),
            'IDEA_MODULE_ID': 'vdc',
            'IDEA_DCV_HOST_AMI_BUILDER_LOGS_DIR': str(logs),
            'PATH': os.environ['PATH'],
        },
    )
    if case == 'absent':
        assert result.returncode == 0, result.stderr
        assert 'no userdata customizations' in result.stdout
        assert 'continued' in result.stdout
    elif case == 'fail':
        assert result.returncode != 0
        assert 'continued' not in result.stdout
    else:
        assert result.returncode == 0, result.stderr
        assert 'ran-hook' in (logs / 'userdata_customizations.log').read_text()
        assert 'continued' in result.stdout


def _environment_loader(text):
    source_at = text.index('source /etc/environment')
    line_start = text.rfind('\n', 0, source_at) + 1
    previous = text.rfind('\n', 0, line_start - 1) + 1
    if text.startswith('set -a', previous):
        line_start = previous
    line_end = text.find('\n', source_at)
    line_end = len(text) if line_end == -1 else line_end + 1
    if text.startswith('set +a', line_end):
        next_end = text.find('\n', line_end)
        line_end = len(text) if next_end == -1 else next_end + 1
    return text[line_start:line_end]


@pytest.mark.parametrize(
    'name,hook_rel',
    [
        (
            'dcv-host-ami-builder/dcv_host_ami_builder_post_reboot.sh.jinja2',
            'vdc/ami_builder/userdata_customizations.sh',
        ),
        (
            'compute-node-ami-builder/compute_node_ami_builder_post_reboot.sh.jinja2',
            'vdc/ami_builder/userdata_customizations.sh',
        ),
        (
            'virtual-desktop-host-linux/configure_dcv_host.sh.jinja2',
            'dcv_host/userdata_customizations.sh',
        ),
        (
            'compute-node/compute_node_post_reboot.sh.jinja2',
            'vdc/compute_node/userdata_customizations.sh',
        ),
    ],
)
@pytest.mark.parametrize('preexported', [False, True])
def test_site_hook_sees_cluster_home(tmp_path, name, hook_rel, preexported):
    """
    preexported is the reboot path (cron pam_env already exported /etc/environment).
    the other path is cloud-init, which only sources the file.
    """
    text = render(name, 'amazonlinux2023', variables=_hook_variables(name))
    home = tmp_path / 'cluster'
    logs = tmp_path / 'logs'
    logs.mkdir()
    hook = home / hook_rel
    hook.parent.mkdir(parents=True)
    hook.write_text('#!/bin/bash\nprintf "%s\\n" "$IDEA_CLUSTER_HOME"\n')
    envfile = tmp_path / 'environment'
    envfile.write_text(
        f'IDEA_CLUSTER_HOME={home}\n'
        'IDEA_MODULE_ID=vdc\n'
        f'IDEA_DCV_HOST_AMI_BUILDER_LOGS_DIR={logs}\n'
        f'IDEA_COMPUTE_NODE_AMI_BUILDER_LOGS_DIR={logs}\n'
        f'IDEA_COMPUTE_NODE_LOGS_DIR={logs}\n'
        f'BOOTSTRAP_DIR={tmp_path}\n'
    )
    loader = _environment_loader(text).replace(
        'source /etc/environment', f'source "{envfile}"'
    )
    script = 'log_info() { echo "$*"; }\n' + loader + '\n' + _hook_block(text) + '\n'
    parent = {'PATH': os.environ['PATH']}
    if preexported:
        parent.update(
            {
                'IDEA_CLUSTER_HOME': str(home),
                'IDEA_MODULE_ID': 'vdc',
                'IDEA_DCV_HOST_AMI_BUILDER_LOGS_DIR': str(logs),
                'IDEA_COMPUTE_NODE_AMI_BUILDER_LOGS_DIR': str(logs),
                'IDEA_COMPUTE_NODE_LOGS_DIR': str(logs),
                'BOOTSTRAP_DIR': str(tmp_path),
            }
        )
    result = subprocess.run(
        ['bash', '-c', script], capture_output=True, text=True, env=parent
    )
    assert result.returncode == 0, result.stderr
    assert (logs / 'userdata_customizations.log').read_text().strip() == str(home)


@pytest.mark.parametrize(
    'name,hook_rel',
    [
        (USERDATA_HOOKS[0], 'vdc/ami_builder/userdata_customizations.sh'),
        (USERDATA_HOOKS[1], 'vdc/ami_builder/userdata_customizations.sh'),
        (USERDATA_HOOKS[2], 'dcv_host/userdata_customizations.sh'),
        (USERDATA_HOOKS[3], 'vdc/compute_node/userdata_customizations.sh'),
    ],
)
def test_failed_site_hook_only_stops_bakes(tmp_path, name, hook_rel):
    text = render(name, 'rocky9', variables=_hook_variables(name))
    hook = tmp_path / hook_rel
    hook.parent.mkdir(parents=True)
    hook.write_text('exit 1\n')
    logs = tmp_path / 'logs'
    logs.mkdir()
    script = (
        'log_warning() { echo "warning: $*"; }\n'
        + _hook_block(text)
        + '\necho continued\n'
    )
    result = subprocess.run(
        ['bash', '-c', script],
        capture_output=True,
        text=True,
        env={
            **os.environ,
            'IDEA_CLUSTER_HOME': str(tmp_path),
            'IDEA_MODULE_ID': 'vdc',
            'BOOTSTRAP_DIR': str(tmp_path),
            'IDEA_COMPUTE_NODE_LOGS_DIR': str(logs),
            'IDEA_COMPUTE_NODE_AMI_BUILDER_LOGS_DIR': str(logs),
            'IDEA_DCV_HOST_AMI_BUILDER_LOGS_DIR': str(logs),
        },
    )
    bake = 'ami-builder/' in name
    assert (result.returncode != 0) == bake, result.stderr
    assert ('continued' in result.stdout) != bake
    if not bake:
        assert 'warning:' in result.stdout


@pytest.mark.parametrize('marker,ok', [('c', True), ('d', True), ('', False)])
def test_dcv_missing_config_and_docs_are_optional(tmp_path, monkeypatch, marker, ok):
    monkeypatch.setitem(
        os.environ, 'RPM_MISSING', f'missing   {marker} /usr/share/dcv/file'
    )
    result, report, _ = run_checks(tmp_path)
    dcv = next(check for check in report['checks'] if check['name'] == 'dcv')
    assert dcv['ok'] is ok, dcv['detail']
    assert result.returncode == (0 if ok else 1)


@pytest.mark.parametrize(
    'base_os,unit',
    [('rocky10', 'firewalld'), ('rhel10', 'firewalld'), ('ubuntu2604', 'ufw')],
)
def test_host_firewall_is_masked_before_it_is_installed(base_os, unit):
    # fail2ban-firewalld installs and enables firewalld after this step runs on EL10, which
    # blocked DCV on 8443; masking a unit that is not installed yet still keeps it from starting
    script = render('_templates/linux/disable_firewall.jinja2', base_os=base_os)
    assert f'systemctl mask {unit}' in script
    assert 'LoadState' not in script


def bake_cleanup_segment(text, roots, other_mounts=()):
    """The compute bake's temp cleanup, with its roots moved into the sandbox."""
    start = text.index('  function bake_cleanup_root () {')
    end = (
        text.index(
            '\n  fi\n', text.index('if bake_cleanup_root /var/crash; then', start)
        )
        + 6
    )
    segment = text[start:end]
    segment = segment.replace(
        'for cleanup_root in /var/tmp /tmp; do',
        f"for cleanup_root in '{roots['/var/tmp']}' '{roots['/tmp']}'; do",
    )
    segment = segment.replace(
        'bake_cleanup_root /var/crash', f"bake_cleanup_root '{roots['/var/crash']}'"
    )
    segment = segment.replace('/var/crash/*', f"'{roots['/var/crash']}'/*")
    assert (
        '/var/tmp' not in segment.replace(roots['/var/tmp'], '')
        and ' /tmp' not in segment
    )
    # macOS rm has no --one-file-system; hosts run GNU rm
    if (
        subprocess.run(
            ['rm', '--one-file-system', '-rf', '/nonexistent-idea'], capture_output=True
        ).returncode
        != 0
    ):
        segment = segment.replace('rm -rf --one-file-system', 'rm -rf')
    mounted = ' '.join(f"'{m}'" for m in other_mounts)
    stubs = f"""
log_warning() {{ echo "warning $*"; }}
findmnt() {{
  local target="${{@: -1}}" m
  for m in {mounted}; do [[ "$target" == "$m" ]] && {{ [[ "$*" == *FSTYPE* ]] && echo nfs4 || echo "$m"; return 0; }}; done
  [[ "$*" == *FSTYPE* ]] && echo xfs || echo /
}}
"""
    return stubs + segment


def test_bake_cleanup_skips_a_root_that_is_another_mount(tmp_path):
    post = render(
        'compute-node-ami-builder/compute_node_ami_builder_post_reboot.sh.jinja2',
        'rocky9',
    )
    roots = {
        name: str(tmp_path / name.strip('/').replace('/', '-'))
        for name in ('/tmp', '/var/tmp', '/var/crash')
    }
    for path in roots.values():
        Path(path).mkdir()
        (Path(path) / 'entry').write_text('x')
    # a share configured at /var/tmp: its contents are not the bake's to delete
    result = subprocess.run(
        [
            'bash',
            '-c',
            bake_cleanup_segment(post, roots, other_mounts=[roots['/var/tmp']]),
        ],
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    assert (Path(roots['/var/tmp']) / 'entry').exists()
    assert (
        not (Path(roots['/tmp']) / 'entry').exists()
        and not (Path(roots['/var/crash']) / 'entry').exists()
    )
    assert f'not cleaning {roots["/var/tmp"]}' in result.stdout


def _continuation_shares(tmp_path, mounted):
    """the compute node continuation's share check as rendered, with /apps/ in scope and
    /opt-share/ scoped to another queue profile; returns the run result and the tags written"""
    from test_bootstrap_shell_syntax import job

    config = Config()
    config.put(
        'shared-storage',
        {
            'apps': {
                'provider': 'efs',
                'mount_dir': '/apps/',
                'scope': ['cluster'],
                'efs': {'dns': 'fs-1.efs.example.invalid'},
            },
            'other': {
                'provider': 'efs',
                'mount_dir': '/opt-share/',
                'scope': ['scheduler:queue-profile'],
                'queue_profiles': ['gpu'],
                'efs': {'dns': 'fs-2.efs.example.invalid'},
            },
        },
    )
    text = render(
        'compute-node/compute_node_post_reboot.sh.jinja2',
        'rocky9',
        lustre=False,
        config=config,
        variables={'job': job(), 'queue_profile': 'normal'},
    )
    start = text.index('IDEA_SHARED_MOUNT_DIRS=(')
    end = text.index('\n', text.index('fail_bootstrap shared-storage-unavailable'))
    bin_dir, source = _mount_stubs(tmp_path, mounted)
    stubs = (
        'sleep() { :; }\n'
        f'curl() {{ echo i-0; }}\naws() {{ echo "aws $*" >> {tmp_path}/tags; }}\n'
        'timeout() { shift; "$@"; }\n'
    )
    result = subprocess.run(
        [
            'bash',
            '-c',
            source.replace('/var/lib/idea', str(tmp_path))
            + f'\nBOOTSTRAP_DIR={tmp_path}\n'
            + stubs
            + text[start:end]
            + '\necho scheduler-start\n',
        ],
        capture_output=True,
        text=True,
        env={**os.environ, 'PATH': f'{bin_dir}:{os.environ["PATH"]}'},
    )
    tags = tmp_path / 'tags'
    return text, result, tags.read_text() if tags.exists() else ''


def test_a_compute_node_whose_share_did_not_come_back_does_not_start_the_scheduler(
    tmp_path,
):
    text, result, tags = _continuation_shares(tmp_path, ['/data/'])  # /apps/ lost
    # checked before the scheduler daemon is started, with the first pass's five attempts
    assert text.index('fail_bootstrap shared-storage-unavailable') < text.index(
        '# Begin: Scheduler Start'
    )
    assert result.returncode == 1, result.stdout + result.stderr
    assert 'scheduler-start' not in result.stdout
    assert (tmp_path / 'mounts').read_text().count('mount') == 5
    assert (
        'Shared storage did not mount after the bootstrap reboot (5 attempts): /apps/'
        in result.stdout
    )
    assert 'Key=idea:BootstrapStatus,Value=shared-storage-unavailable' in tags
    assert 'Key=idea:BootstrapDetail,Value=/apps/' in tags


def test_an_optional_share_that_did_not_come_back_does_not_stop_the_node(tmp_path):
    # /opt-share/ belongs to another queue profile: this node never needed it
    _, result, tags = _continuation_shares(tmp_path, ['/apps/', '/data/'])
    assert result.returncode == 0, result.stdout + result.stderr
    assert 'scheduler-start' in result.stdout and tags == ''


@pytest.mark.parametrize(
    'detail, tagged',
    [
        ('/apps/ /data/', '/apps/ /data/'),
        ('/a,b/ /c/', '/a b/ /c/'),
        ('/' + 'd' * 300, '/' + 'd' * 251 + ' ...'),
    ],
)
def test_the_stop_detail_fits_a_tag(tmp_path, detail, tagged):
    common = Path(IDEA_BOOTSTRAP_DIR, 'common/bootstrap_common.sh').read_text()
    stubs = (
        f'curl() {{ echo i-0; }}\naws() {{ printf "%s\\n" "$@" >> {tmp_path}/tags; }}\n'
        'timeout() { shift; "$@"; }\n'
    )
    subprocess.run(
        [
            'bash',
            '-c',
            common.replace('/var/lib/idea', str(tmp_path))
            + f'\nBOOTSTRAP_DIR={tmp_path}\n'
            + stubs
            + f"BOOTSTRAP_DETAIL='{detail}' fail_bootstrap shared-storage-unavailable reason\n",
        ],
        capture_output=True,
        text=True,
    )
    lines = (tmp_path / 'tags').read_text().splitlines()
    value = next(x for x in lines if x.startswith('Key=idea:BootstrapDetail,Value='))
    assert value == f'Key=idea:BootstrapDetail,Value={tagged}'
    assert len(value) - len('Key=idea:BootstrapDetail,Value=') <= 256
    assert 'Key=idea:BootstrapStatus,Value=shared-storage-unavailable' in lines
