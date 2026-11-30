#  Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
#
#  Licensed under the Apache License, Version 2.0 (the "License"). You may not use this file except in compliance
#  with the License. A copy of the License is located at
#
#      http://www.apache.org/licenses/LICENSE-2.0
#
#  or in the 'license' file accompanying this file. This file is distributed on an 'AS IS' BASIS, WITHOUT WARRANTIES
#  OR CONDITIONS OF ANY KIND, express or implied. See the License for the specific language governing permissions
#  and limitations under the License.

from ideadatamodel import exceptions
from ideasdk.utils import Utils

import os
from typing import List, Dict, Optional


# The AWS CLI installer comes from an unversioned URL, so no checksum can be pinned. Its
# detached signature is checked against the AWS CLI team key carried here (primary
# fingerprint FB5D B77F D5C1 18B8 0511 ADA8 A631 0ACC 4672 475C, published in the AWS CLI
# user guide; the copy expires 2027-07-01, and a signature by the pinned key still counts
# after that). Written without braces: the CloudFormation variant substitutes ${...}.
# gpg runs with --no-autostart: a minimal gpg (Amazon Linux 2023) has no agent, and a failed
# start fails the import. Comments stay out of the shipped script: the largest user data must
# leave 4 KB of the 16 KB limit free.
AWS_CLI_SIGNATURE_CHECK = """
AWS_CLI_KEY_FINGERPRINT=FB5DB77FD5C118B80511ADA8A6310ACC4672475C
function verify_aws_cli_signature () {
  local url gnupg status attempt
  case "$(uname -m)" in
    x86_64) url=$AWSCLI_X86_64_URL ;;
    aarch64) url=$AWSCLI_AARCH64_URL ;;
    *) return 1 ;;
  esac
  if ! command -v gpg > /dev/null 2>&1; then
    if [[ $BASE_OS =~ ^ubuntu ]]; then
      retry_bootstrap apt-get -o APT::Update::Error-Mode=any -o DPkg::Lock::Timeout=300 update || return $?
      retry_bootstrap apt-get -o DPkg::Lock::Timeout=300 install -y gpg || return $?
    else
      retry_bootstrap yum install -y gnupg2 || return $?
    fi
  fi
  gnupg=$(mktemp -d) || return $?
  cat > "$gnupg/aws-cli.asc" <<'AWS_CLI_KEY'
-----BEGIN PGP PUBLIC KEY BLOCK-----

mQINBF2Cr7UBEADJZHcgusOJl7ENSyumXh85z0TRV0xJorM2B/JL0kHOyigQluUG
ZMLhENaG0bYatdrKP+3H91lvK050pXwnO/R7fB/FSTouki4ciIx5OuLlnJZIxSzx
PqGl0mkxImLNbGWoi6Lto0LYxqHN2iQtzlwTVmq9733zd3XfcXrZ3+LblHAgEt5G
TfNxEKJ8soPLyWmwDH6HWCnjZ/aIQRBTIQ05uVeEoYxSh6wOai7ss/KveoSNBbYz
gbdzoqI2Y8cgH2nbfgp3DSasaLZEdCSsIsK1u05CinE7k2qZ7KgKAUIcT/cR/grk
C6VwsnDU0OUCideXcQ8WeHutqvgZH1JgKDbznoIzeQHJD238GEu+eKhRHcz8/jeG
94zkcgJOz3KbZGYMiTh277Fvj9zzvZsbMBCedV1BTg3TqgvdX4bdkhf5cH+7NtWO
lrFj6UwAsGukBTAOxC0l/dnSmZhJ7Z1KmEWilro/gOrjtOxqRQutlIqG22TaqoPG
fYVN+en3Zwbt97kcgZDwqbuykNt64oZWc4XKCa3mprEGC3IbJTBFqglXmZ7l9ywG
EEUJYOlb2XrSuPWml39beWdKM8kzr1OjnlOm6+lpTRCBfo0wa9F8YZRhHPAkwKkX
XDeOGpWRj4ohOx0d2GWkyV5xyN14p2tQOCdOODmz80yUTgRpPVQUtOEhXQARAQAB
tCFBV1MgQ0xJIFRlYW0gPGF3cy1jbGlAYW1hem9uLmNvbT6JAlQEEwEIAD4CGwMF
CwkIBwIGFQoJCAsCBBYCAwECHgECF4AWIQT7Xbd/1cEYuAURraimMQrMRnJHXAUC
akV0ygUJDqP4lQAKCRCmMQrMRnJHXFHjD/9eyZLYcKuQOlLvtqSDtUBiEZf6ZZjM
i3ygYH8rJNtuToUH+HvSpe819urJCquXhDrlK6N+aqW0hCLtNABJG/vsafIgvIYJ
hSGgpgtNnQyMV1jViRWqPjbouw8OkYKBThUfT1i2Y+wn58ifs6ODBCmTexWtXspA
Si+Gt49xDOW0APmbOPnI+a4HJW6tVEo6MWS0WjzpiBayR3d1A4pt4YrPfSdDgpLo
h2SLQqlRqvvVZJaWBjhkErNFpfsBA06sDcPEOb0G8LBUbR4WOcdvhe5LubJbZuxC
AG9kNPCVeQP1ixwjgjXKysaxeQ6rv0VzIQgRp6tLVLWhy6AKDNvLjFSsmXZ1Wl08
Y/RlOHXlzLuQMRE6sR1wOdRxc9TsrNWTGiBK65cvSWOy03JeBkQQ8pesqltiyxI9
U21kkgiXtTSKNGfKK8pO27D81YANhRqPK7iTp6kuFiY2WtOg90KTMNlIT+Ff85Y2
b1rHj6Z0SrCkJujhWk3IBPic/wJgz01LEc/OAdUPlby90RJZcIBhSlWhT7mXnXIO
c0HWlNQrns2s3CTyYwZSiSlYe9ApeLwhjDo8NhbFuCAy61l6O5UsR4AfZxx/rGKv
2wFb1/RN/P4gNe6vmxZAPjR0AQcwD3tc2McimOLr/22kmPz8IH3I0X7WoSFr0Biz
E91G7bb0hOb/cA==
=knv7
-----END PGP PUBLIC KEY BLOCK-----
AWS_CLI_KEY
  if ! gpg --batch --quiet --no-autostart --homedir "$gnupg" --import "$gnupg/aws-cli.asc"; then
    echo "The AWS CLI key could not be imported; not installing the AWS CLI" >&2
    rm -rf "$gnupg" awscliv2.zip
    return 1
  fi
  # the installer URL is unversioned: a release published between the two downloads fails
  # once, so the installer and its signature are fetched again before giving up
  for attempt in 1 2; do
    if [[ $attempt -eq 2 ]]; then
      echo "The AWS CLI download did not verify; fetching it and its signature again" >&2
      curl -fsSL --retry 3 --connect-timeout 10 --max-time 120 "$url" -o awscliv2.zip || break
    fi
    if ! curl -fsSL --retry 3 --connect-timeout 10 --max-time 60 "$url.sig" -o awscliv2.zip.sig; then
      echo "Could not download the AWS CLI signature $url.sig; not installing an unverified AWS CLI" >&2
      rm -rf "$gnupg" awscliv2.zip
      return 1
    fi
    status=$(gpg --batch --no-autostart --homedir "$gnupg" --status-fd 1 --verify awscliv2.zip.sig awscliv2.zip 2> /dev/null)
    if awk -v want="$AWS_CLI_KEY_FINGERPRINT" '$2 == "VALIDSIG" && $NF == want { found = 1 } END { exit !found }' <<< "$status"; then
      rm -rf "$gnupg" awscliv2.zip.sig
      return 0
    fi
  done
  rm -rf "$gnupg" awscliv2.zip.sig awscliv2.zip
  echo "The AWS CLI download is not signed by the AWS CLI key $AWS_CLI_KEY_FINGERPRINT; not installing it" >&2
  return 1
}
"""

# A step that fails before the AWS CLI is installed must still be reported, or the builder or
# host waits out its full limit with no log. The tags go in an EC2 CreateTags request signed
# (SigV4) with the instance role's metadata credentials by the host's Python (cloud-init's own
# interpreter on every supported OS; platform-python on RHEL 8) and sent with curl, so no CLI
# and no curl --aws-sigv4 (7.75+, not on RHEL 8) is needed. The last lines the failing step
# printed go first, as idea:BootstrapDetail, so the status the controllers wait on never
# arrives without its reason. The credentials stay off argv and the trace. Kept terse: the
# largest user data must leave 4 KB of the 16 KB limit free. Written without braces or
# backslashes: the CloudFormation variant substitutes ${...}, and ideactl carries the same
# text in a TypeScript template.
# retry_bootstrap prefixes a retried attempt's output with [retried] so recovered errors fail
# neither the in-bake log scan nor this detail; install_aws_cli returns at once on an image baked
# from this bootstrap, which already has the CLI.
FAIL_USERDATA = """
IDEA_TAG_SIGNER='
import datetime as D,hashlib as H,hmac,json,sys
from urllib.parse import quote
c=json.load(sys.stdin);r,h,i,k,v=sys.argv[1:];n=chr(10);S="sha256"
b="Action=CreateTags&Version=2016-11-15&ResourceId.1="+i+"&Tag.1.Key="+quote(k)+"&Tag.1.Value="+quote(v.strip())
t=D.datetime.now(D.timezone.utc).strftime("%Y%m%dT%H%M%SZ");s=t[:8]+"/"+r+"/ec2/aws4_request"
x=lambda m:H.sha256(m.encode()).hexdigest()
g="host;x-amz-date;x-amz-security-token";a=["x-amz-date:"+t,"x-amz-security-token:"+c["Token"]]
y=("AWS4"+c["SecretAccessKey"]).encode()
for p in t[:8],r,"ec2","aws4_request":y=hmac.new(y,p.encode(),S).digest()
z=hmac.new(y,n.join(["AWS4-HMAC-SHA256",t,s,x(n.join(["POST","/","","host:"+h]+a+["",g,x(b)]))]).encode(),S).hexdigest()
a+=["authorization:AWS4-HMAC-SHA256 Credential="+c["AccessKeyId"]+"/"+s+",SignedHeaders="+g+",Signature="+z]
print("url=https://"+h+"/"+n+"data-raw="+b+"".join(n+"header=%s" % json.dumps(e) for e in a))
'
function fail_userdata () {
  local d s t c k v
  set +x
  d=$(grep -v -e '^+' -e '^[[]retried]' -e '^Retrying' -e '^ *$' /root/bootstrap/logs/userdata.log | tail -n 3 | sed 's#//[^/ ]*@#//#g' | LC_ALL=C tr -s ',[:space:]' ' ' | LC_ALL=C tr -cd '[:print:]' | tail -c 150)
  echo "IDEA userdata failed: $1: $d" | tee /dev/console >&2
  s=$1-failed
  [[ $BOOTSTRAP_FAILURE_TAG != idea:AmiBuilderStatus ]] || s=failed:userdata-$1
  t=$(curl -fsS -m 5 -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 300')
  imds () { curl -fsS -m 5 -H "X-aws-ec2-metadata-token: $t" http://169.254.169.254/latest/meta-data/$1; }
  c=$(imds iam/security-credentials/$(imds iam/security-credentials/))
  for k in idea:BootstrapDetail $BOOTSTRAP_FAILURE_TAG; do
    v=$s
    [[ $k != idea:BootstrapDetail ]] || v=$d
    [[ -z $v ]] || echo "$c" | $(command -v python3 || echo /usr/libexec/platform-python) -c "$IDEA_TAG_SIGNER" $AWS_REGION ec2.$AWS_REGION.$(imds services/domain) $(imds instance-id) $k "$v" | curl -fsS -m 15 --retry 3 -o /dev/null -K - || echo "Unable to tag $k=$v" >&2
  done
  exit 1
}
"""


class BootstrapUserDataBuilder:
    """
    generic user data script builder for all ec2 instances launched by IDEA bootstrap framework
    todo: refactor implementation to use jinja2 based templates via SDK resources
    """

    def __init__(
        self,
        base_os: str,
        aws_region: str,
        bootstrap_package_uri: str,
        install_commands: List[str],
        infra_config: Optional[Dict] = None,
        proxy_config: Optional[Dict] = None,
        substitution_support: bool = True,
    ):
        self.base_os = base_os
        self.aws_region = aws_region
        self.bootstrap_package_uri = bootstrap_package_uri
        self.install_commands = install_commands
        self.infra_config = infra_config
        self.proxy_config = proxy_config
        self.substitution_support = substitution_support

    def _shell_quoted_uri(self) -> str:
        # the package location carries the job's uid or group: single-quoted data in the script
        return str(self.bootstrap_package_uri).replace("'", "'\\''")

    def build(self):
        if 'windows' in self.base_os.lower():
            if Utils.is_not_empty(self.infra_config):
                raise exceptions.general_exception(
                    'infra config is not supported for windows'
                )
            return self._build_windows_userdata()

        if self.substitution_support:
            return self._build_linux_userdata_substitution()
        return self._build_linux_userdata_non_substitution()

    def _build_windows_userdata(self) -> str:
        # the same failure tags the Linux user data sets, for a desktop and for an image builder
        if any('-ami-builder-windows' in cmd for cmd in self.install_commands):
            failure_tag = (
                'idea:AmiBuilderStatus',
                'failed:userdata-bootstrap-download',
            )
        else:
            failure_tag = ('idea:BootstrapStatus', 'bootstrap-download-failed')
        userdata = f"""
<powershell>
 $BootstrapDir = "C:\\Users\\Administrator\\IDEA\\bootstrap"
 function Write-IdeaUserdataLog {{
     # the bootstrap log Install.ps1 writes later, in the same line format, so it is shipped too
     Param([String] $Message, [String] $Level)
     Write-Output "$Level $Message"
     $Log = '{{0}}\\ProgramData\\Amazon\\EC2-Windows\\Launch\\Log' -f $env:SystemDrive
     # the line is on the console above; a log file that cannot be written never stops the bootstrap
     try {{
         New-Item -ItemType Directory -Path $Log -Force -ErrorAction Stop | Out-Null
         Add-Content -Path "$Log\\UserdataExecutionIDEA.log" -Value "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') ${{Level}}: $Message" -ErrorAction Stop
     }} catch {{ }}
 }}
 function Remove-InheritedPath {{
     # Remove-Item fails while another process holds a file open (the CloudWatch agent tails
     # log\\*): retried as the image builder's cleanup does
     Param([String] $Path)
     foreach ($Attempt in 1..5) {{
         if (-not (Test-Path -LiteralPath $Path)) {{ return $true }}
         try {{ Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop }} catch {{ Start-Sleep -Seconds 3 }}
     }}
     -not (Test-Path -LiteralPath $Path)
 }}
 function Protect-InheritedLog {{
     # a log another instance left that cannot be removed now is limited to SYSTEM and
     # Administrators and reported; it never stops the bootstrap
     Param([String] $Path)
     $Result = 'access is limited to SYSTEM and Administrators'
     try {{
         $Acl = New-Object System.Security.AccessControl.FileSecurity
         $Acl.SetAccessRuleProtection($true, $false)
         foreach ($Sid in 'S-1-5-18', 'S-1-5-32-544') {{
             $Acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier $Sid), 'FullControl', 'Allow')))
         }}
         Set-Acl -LiteralPath $Path -AclObject $Acl -ErrorAction Stop
     }} catch {{ $Result = "its access could not be limited: $($_.Exception.Message)" }}
     Write-IdeaUserdataLog "could not remove $Path, left by another instance; $Result" 'WARNING'
 }}
 function Clear-ForeignBootstrap {{
     # An image taken from another desktop carries that desktop's package, extracted scripts,
     # transcripts and bootstrap log, which can hold its settings and, from earlier releases, its
     # local passwords. The folder belongs to the instance named in instance-id; for any other
     # instance all of it is removed before this instance's package is downloaded and before the
     # owner's account is created.
     $InstanceId = Get-EC2InstanceMetadata -Category InstanceId
     if (-not $InstanceId) {{ throw 'the instance id is not available from instance metadata' }}
     $Owner = "$BootstrapDir\\instance-id"
     $Owned = "$(if (Test-Path -Path $Owner) {{ Get-Content -Path $Owner -Raw }})".Trim()
     if ($Owned -eq $InstanceId) {{ return }}
     # Logs first: the IDEA bootstrap log UserdataExecutionIDEA.log (before anything of this
     # instance is written to it), then every file under log\\ (ConfigureEVDI.log.<time> and
     # InstallEVDI.log.<time>, the transcripts this and earlier releases write). A log that
     # cannot be removed is protected, never fatal.
     $Logs = @('{{0}}\\ProgramData\\Amazon\\EC2-Windows\\Launch\\Log\\UserdataExecutionIDEA.log' -f $env:SystemDrive)
     $Logs += @(Get-ChildItem -Path "$BootstrapDir\\log" -File -Recurse -Force -ErrorAction SilentlyContinue | ForEach-Object {{ $_.FullName }})
     foreach ($Log in $Logs) {{
         try {{ if (-not (Remove-InheritedPath $Log)) {{ Protect-InheritedLog $Log }} }}
         catch {{ Write-Output "WARNING could not handle $Log, left by another instance: $($_.Exception.Message)" }}
     }}
     foreach ($Item in @(Get-ChildItem -Path $BootstrapDir -Force)) {{
         # the log folder may still hold a protected log; an old package would be used, so it must go
         if ($Item.Name -eq 'log') {{ try {{ Remove-InheritedPath $Item.FullName | Out-Null }} catch {{ }}; continue }}
         if (-not (Remove-InheritedPath $Item.FullName)) {{ throw "could not remove $($Item.FullName), left by another instance" }}
     }}
     Set-Content -Path $Owner -Value $InstanceId
 }}
 function Download-Idea-Package {{
     Param(
     [ValidateNotNullOrEmpty()]
     [Parameter(Mandatory=$true)]
     [String] $PackageDownloadURI
     )
     $ErrorActionPreference = 'Stop'
     if (!(Test-Path "$BootstrapDir")) {{
         New-Item -itemType Directory -Path "$BootstrapDir"
     }}
     cd "$BootstrapDir"
     Clear-ForeignBootstrap
     Write-Output $PackageDownloadURI
     $PackageArchive=Split-Path $PackageDownloadURI -Leaf
     $PackageName = [System.IO.Path]::GetFileNameWithoutExtension($PackageDownloadURI)
     if ($PackageDownloadURI -like "s3`://*") {{
        $urlParts = $PackageDownloadURI -Split "/", 4
        $bucketName = $urlParts[2]
        $key = $urlParts[3]
        Copy-S3Object -BucketName $bucketName -Key $key -LocalFile "$BootstrapDir\\$PackageArchive" -Force
     }} else {{
        Copy-Item -Path $PackageDownloadURI -Destination "$BootstrapDir\\$PackageArchive"
     }}
     Tar -xf "$BootstrapDir\\$PackageArchive"
     if ($LASTEXITCODE -ne 0) {{ throw "extracting $PackageArchive failed with exit code $LASTEXITCODE" }}
 }}
 # the install commands below run only from a package this instance downloaded and extracted
 try {{
     Download-Idea-Package {self.bootstrap_package_uri}
 }} catch {{
     Write-IdeaUserdataLog "IDEA bootstrap package download failed: $($_.Exception.Message)" 'ERROR'
     # the reason first, as Linux tags it, so the status never arrives without it
     $Detail = ("$($_.Exception.Message)" -replace '[,\\s]+', ' ').Trim()
     if ($Detail.Length -gt 160) {{ $Detail = $Detail.Substring($Detail.Length - 160) }}
     try {{
         New-EC2Tag -Resource (Get-EC2InstanceMetadata -Category InstanceId) -Tag @{{Key='idea:BootstrapDetail'; Value=$Detail}} -Region '{self.aws_region}'
     }} catch {{ }}
     try {{
         New-EC2Tag -Resource (Get-EC2InstanceMetadata -Category InstanceId) -Tag @{{Key='{failure_tag[0]}'; Value='{failure_tag[1]}'}} -Region '{self.aws_region}'
     }} catch {{ }}
     exit 1
 }}
"""
        for install_command in self.install_commands:
            userdata += f'{install_command}{os.linesep}'
        userdata += '</powershell>'
        return userdata

    def _build_linux_userdata_substitution(self) -> str:
        userdata = f"""#!/bin/bash

set -x
mkdir -p /root/bootstrap
AWS_REGION="{self.aws_region}"
BASE_OS="{self.base_os}"
BOOTSTRAP_FAILURE_TAG="{'idea:AmiBuilderStatus' if any('-ami-builder/setup.sh' in cmd for cmd in self.install_commands) else 'idea:BootstrapStatus'}"
DEFAULT_AWS_REGION="{self.aws_region}"
AWSCLI_X86_64_URL="https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip"
AWSCLI_AARCH64_URL="https://awscli.amazonaws.com/awscli-exe-linux-aarch64.zip"
"""

        infra_config_properties = ''
        if self.infra_config is not None:
            for key, value in self.infra_config.items():
                infra_config_properties += f'{key}={value}{os.linesep}'

        userdata += f"""
echo "
{infra_config_properties}
" > /root/bootstrap/infra.cfg
        """

        proxy_config_entries = ''
        if self.proxy_config is not None:
            for key, value in self.proxy_config.items():
                proxy_config_entries += f'export {key}={value}{os.linesep}'

        userdata += f'''
echo "{proxy_config_entries}
" > /root/bootstrap/proxy.cfg
source /root/bootstrap/proxy.cfg
        '''

        userdata += (
            """

timestamp=$(date +%s)
mkdir -p /root/bootstrap/logs
if [[ -f /root/bootstrap/logs/userdata.log ]]; then
  mv /root/bootstrap/logs/userdata.log /root/bootstrap/logs/userdata.log.${!timestamp}
fi
exec > /root/bootstrap/logs/userdata.log 2>&1

export PATH="${!PATH}:/usr/local/bin"

function retry_bootstrap () {
  local delay status output
  output=$(mktemp) || return $?
  for delay in 15 30 60 120 0; do
    if "$@" > "$output" 2>&1; then status=0; else status=$?; fi
    if [[ $status -eq 0 || $delay -eq 0 ]]; then
      cat "$output"
      rm -f "$output"
      return "$status"
    fi
    sed 's/^/[retried] /' "$output"
    echo "Retrying $* in ${!delay}s (exit $status)"
    sleep "$delay"
  done
}

"""
            + FAIL_USERDATA
            + AWS_CLI_SIGNATURE_CHECK
            + """
function install_aws_cli () {
  if [[ -x /usr/local/aws-cli/v2/current/bin/aws && -x /bin/aws ]]; then
    return 0
  fi
  cd /root/bootstrap || return $?
  local machine=$(uname -m)
  if [[ ${!machine} == "x86_64" ]]; then
    curl -fsSL --retry 3 --connect-timeout 10 --max-time 120 ${!AWSCLI_X86_64_URL} -o "awscliv2.zip" || return $?
    elif [[ ${!machine} == "aarch64" ]]; then
      curl -fsSL --retry 3 --connect-timeout 10 --max-time 120 ${!AWSCLI_AARCH64_URL} -o "awscliv2.zip" || return $?
  else
    echo "Unsupported AWS CLI architecture: $machine" >&2
    return 1
  fi
  verify_aws_cli_signature || return $?
  if [[ "${!BASE_OS}" == "amazonlinux2023" ]]; then
    retry_bootstrap yum remove -y awscli || return $?
  fi
  if ! command -v unzip > /dev/null 2>&1; then
    if [[ $BASE_OS =~ ^ubuntu ]]; then
      retry_bootstrap apt-get -o APT::Update::Error-Mode=any -o DPkg::Lock::Timeout=300 update || return $?
      retry_bootstrap apt-get -o DPkg::Lock::Timeout=300 install -y unzip || return $?
    else
      retry_bootstrap yum install -y unzip || return $?
    fi
  fi
  unzip -q awscliv2.zip || return $?
  ./aws/install --bin-dir /bin --update || return $?
  aws --version || return $?
  rm -rf aws awscliv2.zip
}

echo "#!/bin/bash
set -e
PACKAGE_DOWNLOAD_URI=\\${!1}
PACKAGE_ARCHIVE=\\$(basename \\${!PACKAGE_DOWNLOAD_URI})
PACKAGE_NAME=\\${!PACKAGE_ARCHIVE%.tar.gz*}
INSTANCE_REGION=\\$(TOKEN=\\$(curl --silent -X PUT 'http://169.254.169.254/latest/api/token' -H 'X-aws-ec2-metadata-token-ttl-seconds: 900') && curl --silent -H \\"X-aws-ec2-metadata-token: \\${!TOKEN}\\" 'http://169.254.169.254/latest/meta-data/placement/region')
if [[ \\${!PACKAGE_DOWNLOAD_URI} == s3://* ]]; then
  AWS=\\$(command -v aws)
  S3_BUCKET=\\$(echo \\${!PACKAGE_DOWNLOAD_URI} | cut -f3 -d/)
  if [[ \\${!INSTANCE_REGION} =~ ^us-gov-[a-z]+-[0-9]+$ ]]; then
    S3_BUCKET_REGION=\\$(curl -s --connect-timeout 5 --max-time 10 --head https://\\${!S3_BUCKET}.s3.us-gov-west-1.amazonaws.com | grep bucket-region | awk '{print \\$2}' | tr -d '\\r\\n')
    [[ -n \\"\\${!S3_BUCKET_REGION}\\" ]] || S3_BUCKET_REGION=\\"\\${!INSTANCE_REGION}\\"
    \\$AWS --region \\${!S3_BUCKET_REGION} s3 cp \\${!PACKAGE_DOWNLOAD_URI} /root/bootstrap/
  else
    \\$AWS --region \\${!INSTANCE_REGION} s3 cp \\${!PACKAGE_DOWNLOAD_URI} /root/bootstrap/
  fi
else
  cp \\${!PACKAGE_DOWNLOAD_URI} /root/bootstrap/
fi
PACKAGE_DIR=/root/bootstrap/\\${!PACKAGE_NAME}
if [[ -d \\${!PACKAGE_DIR} ]]; then
  rm -rf \\${!PACKAGE_DIR}
fi
mkdir -p \\${!PACKAGE_DIR}
tar -xvf /root/bootstrap/\\${!PACKAGE_ARCHIVE} -C \\${!PACKAGE_DIR}
rm -f /root/bootstrap/latest
ln -sf \\${!PACKAGE_DIR} /root/bootstrap/latest
" > /root/bootstrap/download_bootstrap.sh

chmod +x /root/bootstrap/download_bootstrap.sh
        """
        )

        userdata += f"""
install_aws_cli || fail_userdata aws-cli
bash /root/bootstrap/download_bootstrap.sh '{self._shell_quoted_uri()}' || fail_userdata bootstrap-download

cd /root/bootstrap/latest || fail_userdata bootstrap-download
"""
        for install_command in self.install_commands:
            userdata += f'{install_command}{os.linesep}'
        return userdata

    def _build_linux_userdata_non_substitution(self) -> str:
        userdata = f"""#!/bin/bash

set -x
mkdir -p /root/bootstrap
AWS_REGION="{self.aws_region}"
BASE_OS="{self.base_os}"
BOOTSTRAP_FAILURE_TAG="{'idea:AmiBuilderStatus' if any('-ami-builder/setup.sh' in cmd for cmd in self.install_commands) else 'idea:BootstrapStatus'}"
DEFAULT_AWS_REGION="{self.aws_region}"
AWSCLI_X86_64_URL="https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip"
AWSCLI_AARCH64_URL="https://awscli.amazonaws.com/awscli-exe-linux-aarch64.zip"
"""

        proxy_config_entries = ''
        if self.proxy_config is not None:
            for key, value in self.proxy_config.items():
                proxy_config_entries += f'export {key}={value}{os.linesep}'

        userdata += f'''
echo "{proxy_config_entries}
" > /root/bootstrap/proxy.cfg
source /root/bootstrap/proxy.cfg
        '''

        userdata += (
            """

timestamp=$(date +%s)
mkdir -p /root/bootstrap/logs
if [[ -f /root/bootstrap/logs/userdata.log ]]; then
  mv /root/bootstrap/logs/userdata.log /root/bootstrap/logs/userdata.log.${timestamp}
fi
exec > /root/bootstrap/logs/userdata.log 2>&1

export PATH="${PATH}:/usr/local/bin"

function retry_bootstrap () {
  local delay status output
  output=$(mktemp) || return $?
  for delay in 15 30 60 120 0; do
    if "$@" > "$output" 2>&1; then status=0; else status=$?; fi
    if [[ $status -eq 0 || $delay -eq 0 ]]; then
      cat "$output"
      rm -f "$output"
      return "$status"
    fi
    sed 's/^/[retried] /' "$output"
    echo "Retrying $* in ${delay}s (exit $status)"
    sleep "$delay"
  done
}

"""
            + FAIL_USERDATA
            + AWS_CLI_SIGNATURE_CHECK
            + """
function install_aws_cli () {
  if [[ -x /usr/local/aws-cli/v2/current/bin/aws && -x /bin/aws ]]; then
    return 0
  fi
  cd /root/bootstrap || return $?
  local machine=$(uname -m)
  if [[ ${machine} == "x86_64" ]]; then
    curl -fsSL --retry 3 --connect-timeout 10 --max-time 120 ${AWSCLI_X86_64_URL} -o "awscliv2.zip" || return $?
    elif [[ ${machine} == "aarch64" ]]; then
      curl -fsSL --retry 3 --connect-timeout 10 --max-time 120 ${AWSCLI_AARCH64_URL} -o "awscliv2.zip" || return $?
  else
    echo "Unsupported AWS CLI architecture: $machine" >&2
    return 1
  fi
  verify_aws_cli_signature || return $?
  if [[ "${BASE_OS}" == "amazonlinux2023" ]]; then
    retry_bootstrap yum remove -y awscli || return $?
  fi
  if ! command -v unzip > /dev/null 2>&1; then
    if [[ $BASE_OS =~ ^ubuntu ]]; then
      retry_bootstrap apt-get -o APT::Update::Error-Mode=any -o DPkg::Lock::Timeout=300 update || return $?
      retry_bootstrap apt-get -o DPkg::Lock::Timeout=300 install -y unzip || return $?
    else
      retry_bootstrap yum install -y unzip || return $?
    fi
  fi
  unzip -q awscliv2.zip || return $?
  ./aws/install --bin-dir /bin --update || return $?
  aws --version || return $?
  rm -rf aws awscliv2.zip
}

echo "#!/bin/bash
set -e
PACKAGE_DOWNLOAD_URI=\\${1}
PACKAGE_ARCHIVE=\\$(basename \\${PACKAGE_DOWNLOAD_URI})
PACKAGE_NAME=\\${PACKAGE_ARCHIVE%.tar.gz*}
INSTANCE_REGION=\\$(TOKEN=\\$(curl --silent -X PUT 'http://169.254.169.254/latest/api/token' -H 'X-aws-ec2-metadata-token-ttl-seconds: 900') && curl --silent -H \\"X-aws-ec2-metadata-token: \\${TOKEN}\\" 'http://169.254.169.254/latest/meta-data/placement/region')
if [[ \\${PACKAGE_DOWNLOAD_URI} == s3://* ]]; then
  AWS=\\$(command -v aws)
  S3_BUCKET=\\$(echo \\${PACKAGE_DOWNLOAD_URI} | cut -f3 -d/)
  if [[ \\${INSTANCE_REGION} =~ ^us-gov-[a-z]+-[0-9]+$ ]]; then
    S3_BUCKET_REGION=\\$(curl -s --connect-timeout 5 --max-time 10 --head https://\\${S3_BUCKET}.s3.us-gov-west-1.amazonaws.com | grep bucket-region | awk '{print \\$2}' | tr -d '\\r\\n')
    [[ -n \\"\\${S3_BUCKET_REGION}\\" ]] || S3_BUCKET_REGION=\\"\\${INSTANCE_REGION}\\"
    \\$AWS --region \\${S3_BUCKET_REGION} s3 cp \\${PACKAGE_DOWNLOAD_URI} /root/bootstrap/
  else
    \\$AWS --region \\${INSTANCE_REGION} s3 cp \\${PACKAGE_DOWNLOAD_URI} /root/bootstrap/
  fi
else
  cp \\${PACKAGE_DOWNLOAD_URI} /root/bootstrap/
fi
PACKAGE_DIR=/root/bootstrap/\\${PACKAGE_NAME}
if [[ -d \\${PACKAGE_DIR} ]]; then
  rm -rf \\${PACKAGE_DIR}
fi
mkdir -p \\${PACKAGE_DIR}
tar -xvf /root/bootstrap/\\${PACKAGE_ARCHIVE} -C \\${PACKAGE_DIR}
rm -f /root/bootstrap/latest
ln -sf \\${PACKAGE_DIR} /root/bootstrap/latest
" > /root/bootstrap/download_bootstrap.sh

chmod +x /root/bootstrap/download_bootstrap.sh
        """
        )

        userdata += f"""
install_aws_cli || fail_userdata aws-cli
bash /root/bootstrap/download_bootstrap.sh '{self._shell_quoted_uri()}' || fail_userdata bootstrap-download

cd /root/bootstrap/latest || fail_userdata bootstrap-download
"""
        for install_command in self.install_commands:
            userdata += f'{install_command}{os.linesep}'
        return userdata
