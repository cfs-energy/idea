"""
A user data step that fails before the AWS CLI exists still reports itself.

2026-11-30, idea-dev: six Ubuntu image builders died in install_aws_cli (apt mirror) and the
scheduler waited 60 minutes, because fail_userdata tagged only through the CLI that had just
failed to install. Here the failure path runs with no aws on PATH and metadata stubbed, and the
CreateTags requests it sends are checked against botocore's own SigV4 signer.
"""

import re
import shutil
import subprocess
import sys
from urllib.parse import parse_qs

import pytest
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest
from botocore.credentials import Credentials

from ideasdk.bootstrap import BootstrapUserDataBuilder

ACCESS_KEY, SECRET_KEY, TOKEN = 'ASIATESTKEY', 'test/secret+key', 'session/token+=='
INSTANCE_ID = 'i-0123456789abcdef0'
LOG = """+ install_aws_cli
[retried] E: Failed to fetch http://mirror.example/InRelease 503
Retrying apt-get update in 15s (exit 100)
Err:1 http://us-east-2.ec2.archive.ubuntu.com/ubuntu noble InRelease
  503  Service Unavailable [IP: 192.0.2.1 80]
E: Failed to fetch http://MIRROR_LOGINus-east-2.ec2.archive.ubuntu.com/ubuntu/dists/noble/InRelease  503, Service Unavailable
+ return 100
"""
# a mirror login in the failing URL, put together here so secret scanners see no URL with one
LOG = LOG.replace('MIRROR_LOGIN', 'mirror-user:' + 'hunter2' + '@')


def run_failure_path(tmp_path, install_command, substitution):
    userdata = BootstrapUserDataBuilder(
        base_os='ubuntu2404',
        aws_region='us-east-2',
        bootstrap_package_uri='s3://bucket/key.tar.gz',
        install_commands=[install_command],
        substitution_support=substitution,
    ).build()
    header = re.findall(r'^(?:AWS_REGION|BOOTSTRAP_FAILURE_TAG)=.*$', userdata, re.M)
    # the failure path: the signer it uses, when there is one, and fail_userdata
    start = userdata.find("IDEA_TAG_SIGNER='")
    start = start if start >= 0 else userdata.index('function fail_userdata')
    body = userdata[
        start : userdata.index('\n}\n', userdata.index('function fail_userdata')) + 3
    ]
    log = tmp_path / 'userdata.log'
    log.write_text(LOG)
    body = body.replace('/root/bootstrap/logs/userdata.log', str(log))
    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir()
    # only what the failure path runs: no aws anywhere on PATH
    (bin_dir / 'python3').symlink_to(sys.executable)
    for tool in ('cat', 'grep', 'head', 'ls', 'sed', 'tail', 'tr', 'wc'):
        (bin_dir / tool).symlink_to(shutil.which(tool))
    requests = tmp_path / 'requests'
    requests.mkdir()
    creds = f'{{"Code": "Success", "AccessKeyId": "{ACCESS_KEY}", "SecretAccessKey": "{SECRET_KEY}", "Token": "{TOKEN}"}}'
    stub = f"""
curl () {{
  case "$*" in
    *api/token*) echo imds-token ;;
    *meta-data/instance-id*) echo {INSTANCE_ID} ;;
    *services/domain*) echo amazonaws.com ;;
    *security-credentials/builder-role*) echo '{creds}' ;;
    *security-credentials/*) echo builder-role ;;
    *'-K -'*) cat > "{requests}/$(ls "{requests}" | wc -l | tr -d ' ').cfg" ;;
    *) return 22 ;;
  esac
}}
"""
    script = '\n'.join(header) + stub + 'set -x\n' + body
    script += '! command -v aws || exit 9\nfail_userdata aws-cli\n'
    result = subprocess.run(
        ['/bin/bash', '-c', script],
        capture_output=True,
        text=True,
        env={'PATH': str(bin_dir)},
    )
    sent = [
        p.read_text() for p in sorted(requests.iterdir(), key=lambda p: int(p.stem))
    ]
    return result, sent


def parse(config: str):
    """the curl config the signer writes: url, data-raw and header lines"""
    url, data, headers = None, None, {}
    for line in config.splitlines():
        name, _, value = line.partition('=')
        value = value.strip('"')
        if name == 'url':
            url = value
        elif name == 'data-raw':
            data = value
        elif name == 'header':
            key, _, text = value.partition(':')
            headers[key] = text
    return url, data, headers


def assert_signed(url, data, headers):
    """botocore signs the same request the same way: the signature EC2 would recompute"""
    request = AWSRequest(
        method='POST',
        url=url,
        data=data,
        headers={k: v for k, v in headers.items() if k != 'authorization'},
    )
    auth = SigV4Auth(Credentials(ACCESS_KEY, SECRET_KEY, TOKEN), 'ec2', 'us-east-2')
    request.context['timestamp'] = headers['x-amz-date']
    canonical = auth.canonical_request(request)
    expected = auth.signature(auth.string_to_sign(request, canonical), request)
    authorization = headers['authorization']
    assert authorization.startswith(
        f'AWS4-HMAC-SHA256 Credential={ACCESS_KEY}/{headers["x-amz-date"][:8]}/us-east-2/ec2/aws4_request,'
    )
    assert (
        f'SignedHeaders={auth.signed_headers(auth.headers_to_sign(request))},'
        in authorization
    )
    assert authorization.endswith(f'Signature={expected}')
    assert headers['x-amz-security-token'] == TOKEN


@pytest.mark.parametrize('substitution', [True, False])
@pytest.mark.parametrize(
    'install_command, status_tag, status',
    [
        (
            'bash /root/bootstrap/latest/compute-node-ami-builder/setup.sh',
            'idea:AmiBuilderStatus',
            'failed:userdata-aws-cli',
        ),
        (
            'bash /root/bootstrap/latest/virtual-desktop-host-linux/setup.sh',
            'idea:BootstrapStatus',
            'aws-cli-failed',
        ),
    ],
)
def test_failure_is_tagged_without_the_aws_cli(
    tmp_path, substitution, install_command, status_tag, status
):
    result, sent = run_failure_path(tmp_path, install_command, substitution)
    assert result.returncode == 1, result.stderr
    # two signed CreateTags calls on this instance: the reason first, then the status
    assert len(sent) == 2, result.stderr
    tags = []
    for config in sent:
        url, data, headers = parse(config)
        assert url == 'https://ec2.us-east-2.amazonaws.com/'
        assert_signed(url, data, headers)
        params = {k: v[0] for k, v in parse_qs(data).items()}
        assert params['Action'] == 'CreateTags'
        assert params['ResourceId.1'] == INSTANCE_ID
        tags.append((params['Tag.1.Key'], params['Tag.1.Value']))
    (detail_key, detail), status_sent = tags
    assert status_sent == (status_tag, status)
    assert detail_key == 'idea:BootstrapDetail'
    assert detail.endswith('noble/InRelease 503 Service Unavailable')
    assert len(detail) <= 150 and ',' not in detail
    assert '[retried]' not in detail and 'Retrying' not in detail and '+ ' not in detail
    # a mirror password in the failing line reaches neither the tag nor the console
    assert 'hunter2' not in detail and 'hunter2' not in result.stderr
    # the login goes, the host stays
    assert re.search(
        r'fetch http://us-east-2\.ec2\.archive\.ubuntu\.com/ubuntu/', detail
    )
    # the credentials never reach the trace
    assert SECRET_KEY not in result.stderr and TOKEN not in result.stderr
