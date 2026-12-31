"""
Three bootstrap defects seen on rc.1 nodes: socket-activated sshd has no /run/sshd until its first
connection, so sshd -T and -t refused to run and the key exchange drop-in was always rejected;
the compute bake deleted /var/tmp under kdump's initrd build; and sssd tried a DNS update no zone
serves.
"""

import subprocess
from pathlib import Path

from test_bootstrap_shell_syntax import BASH, IDEA_BOOTSTRAP_DIR
from test_image_bake_bootstrap import render


def test_sshd_can_check_its_config_before_the_service_has_ever_started(tmp_path):
    block = render('_templates/linux/ssh_post_quantum_kex.jinja2', 'ubuntu2404')
    run_dir = tmp_path / 'run-sshd'
    dropin = tmp_path / 'sshd_config.d'
    block = block.replace('/run/sshd', str(run_dir)).replace(
        '/etc/ssh/sshd_config.d', str(dropin)
    )
    calls = tmp_path / 'calls'
    stubs = f"""
ssh() {{ echo sntrup761x25519-sha512@openssh.com; }}
sshd() {{
  [[ -d {run_dir} ]] || {{ echo 'Missing privilege separation directory' >&2; return 255; }}
  [[ "$1" == -t ]] || echo 'kexalgorithms curve25519-sha256,ecdh-sha2-nistp256,ecdh-sha2-nistp384'
}}
systemctl() {{ echo "systemctl $*" >> {calls}; }}
log_warning() {{ echo "warning $*" >> {calls}; }}
"""
    result = subprocess.run([BASH, '-c', stubs + block], text=True, capture_output=True)
    assert result.returncode == 0, result.stderr
    assert (dropin / '10-idea-kex.conf').read_text() == (
        # nistp256 is not offered: macOS's ssh would pick it ahead of the post-quantum kex
        'KexAlgorithms sntrup761x25519-sha512@openssh.com,curve25519-sha256,ecdh-sha2-nistp384\n'
    )
    assert 'warning' not in calls.read_text()


def test_ssh_post_quantum_kex_handles_ubuntu2204_and_el8(tmp_path):
    # Ubuntu 22.04 ships OpenSSH 8.9 with sntrup761x25519-sha512@openssh.com and no ML-KEM.
    ubuntu_run = tmp_path / 'run-ubuntu'
    ubuntu_dropin = tmp_path / 'dropin-ubuntu'
    ubuntu_block = (
        render('_templates/linux/ssh_post_quantum_kex.jinja2', 'ubuntu2204')
        .replace('/run/sshd', str(ubuntu_run))
        .replace('/etc/ssh/sshd_config.d', str(ubuntu_dropin))
    )
    ubuntu_stubs = """
ssh() { printf '%s\\n' curve25519-sha256 sntrup761x25519-sha512@openssh.com; }
sshd() { [[ "$1" == -t ]] || echo 'kexalgorithms curve25519-sha256,ecdh-sha2-nistp256'; }
systemctl() { :; }
log_warning() { echo "warning $*" >&2; }
"""
    ubuntu_result = subprocess.run(
        [BASH, '-c', ubuntu_stubs + ubuntu_block], text=True, capture_output=True
    )
    assert ubuntu_result.returncode == 0, ubuntu_result.stderr
    assert (ubuntu_dropin / '10-idea-kex.conf').read_text() == (
        'KexAlgorithms sntrup761x25519-sha512@openssh.com,curve25519-sha256\n'
    )

    # RHEL 8 / Rocky 8 ship OpenSSH 8.0 with only the removed tinyssh draft and no supported PQ KEX.
    for os_name in ('rhel8', 'rocky8'):
        el8_run = tmp_path / f'run-{os_name}'
        el8_dropin = tmp_path / f'dropin-{os_name}'
        el8_block = (
            render('_templates/linux/ssh_post_quantum_kex.jinja2', os_name)
            .replace('/run/sshd', str(el8_run))
            .replace('/etc/ssh/sshd_config.d', str(el8_dropin))
        )
        el8_stubs = """
ssh() { printf '%s\\n' curve25519-sha256 sntrup4591761x25519-sha512@tinyssh.org; }
sshd() { [[ "$1" == -t ]] || echo 'kexalgorithms curve25519-sha256,ecdh-sha2-nistp256'; }
systemctl() { :; }
log_warning() { echo "warning $*" >&2; }
"""
        el8_result = subprocess.run(
            [BASH, '-c', el8_stubs + el8_block], text=True, capture_output=True
        )
        assert el8_result.returncode == 0, el8_result.stderr
        assert not (el8_dropin / '10-idea-kex.conf').exists()


def test_the_compute_bake_lets_kdump_finish_before_clearing_var_tmp():
    script = render(
        'compute-node-ami-builder/compute_node_ami_builder_post_reboot.sh.jinja2',
        'rhel8',
        variables={'image_kind': 'compute'},
    )
    clear = script.index('for cleanup_root in /var/tmp /tmp')
    assert script.index('systemctl start kdump.service') < clear
    assert 'rm -rf /var/tmp/*' not in script


def test_sssd_does_not_attempt_dns_updates():
    template = Path(IDEA_BOOTSTRAP_DIR, '_templates/linux/join_activedirectory.jinja2')
    assert 'dyndns_update = false' in template.read_text()
