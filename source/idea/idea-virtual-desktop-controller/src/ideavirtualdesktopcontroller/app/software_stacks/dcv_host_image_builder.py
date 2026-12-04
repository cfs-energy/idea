"""
DCV host image builder. Builds an eVDI desktop image: launches a temporary instance from a
stock base AMI, runs the instance-agnostic half of the virtual desktop host bootstrap
(packages, system upgrade, DCV server and session manager agent, GPU drivers when
applicable), then snapshots it. Desktops launched from the built image skip those steps on
first boot, guarded by the markers the bootstrap writes.

Lives under app/ because the controller runs it for VirtualDesktopAdmin.BuildDesktopImage;
ideactl build-desktop-image wraps it with the confirmation table and the stack repoint.
Nothing here may import cli modules or cli-only packages (prettytable, click): the
controller host does not ship them.
"""

from ideasdk.utils import EnvironmentUtils, Utils
from ideadatamodel import exceptions, constants, EC2Instance, SocaAnyPayload
from ideasdk.context import BootstrapContext
from ideasdk.bootstrap import (
    BootstrapUserDataBuilder,
    BootstrapPackageBuilder,
    BootstrapUtils,
)
from ideasdk.metrics import CloudWatchAgentLogFileOptions
from ideasdk.aws.image_builds import (
    BOOTSTRAP_DETAIL_TAG,
    BUILDER_READY_TIMEOUT_SECONDS,
    IMAGE_BUILD_TAG,
    BuildReporter,
    builder_root_ebs,
    builder_root_gb,
    check_builder_type_architecture,
    default_builder_instance_type,
    is_throttle,
    launch_builder,
    root_ebs_mapping,
    SNAPSHOT_STOP_TIMEOUT_SECONDS,
    SilentBuilderCheck,
    stop_builder,
    unique_build_version,
    USERDATA_FAILED_PREFIX,
    wait_until_stopped,
    with_userdata_detail,
)
from ideasdk.aws.stock_amis import trusted_owners
from ideavirtualdesktopcontroller.app.software_stacks.constants import (
    BASE_STACK_MIN_STORAGE_GB,
)
from typing import Callable, List, Optional, Dict
import shutil
import time
import os.path
from pathlib import Path
import os

DEFAULT_INSTANCE_TYPE = 'm7i.large'
# the builder disk is the request or the base AMI root, whichever is larger.
# no request uses the base-stack floor, which leaves room for the GUI group.

# the eVDI base OS set
BUILD_SUPPORTED_BASE_OS = (
    'amazonlinux2023',
    'rhel8',
    'rhel9',
    'rhel10',
    'rocky8',
    'rocky9',
    'rocky10',
    'ubuntu2204',
    'ubuntu2404',
    'ubuntu2604',
    'windows2019',
    'windows2022',
    'windows2025',
)

# builder <-> backend handshake (bake contract): the bootstrap tags the builder with this
# once its in-bake checks ran; only 'complete' may be snapshotted, 'failed:<check>' fails
AMI_BUILDER_STATUS_TAG = 'idea:AmiBuilderStatus'
AMI_BUILDER_STATUS_COMPLETE = 'complete'

# the Windows builder component and its two entry points (bootstrap contract): Setup.ps1
# bakes and tags; Setup.ps1 -Finalize, run over SSM once the checks were read, verifies
# them and runs sysprep generalize + shutdown last. the component enables Windows bakes
WINDOWS_BUILDER_COMPONENT = 'dcv-host-ami-builder-windows'
WINDOWS_BUILDER_COMMANDS = [f'& .\\{WINDOWS_BUILDER_COMPONENT}\\Setup.ps1']
WINDOWS_FINALIZE_COMMAND = f'& C:\\Users\\Administrator\\IDEA\\bootstrap\\{WINDOWS_BUILDER_COMPONENT}\\Setup.ps1 -Finalize'

# sysprep shuts a Windows builder down after it tagged complete; the snapshot waits for it
WINDOWS_SYSPREP_STOP_TIMEOUT_SECONDS = 1800


def is_windows(base_os: Optional[str]) -> bool:
    return 'windows' in (base_os or '').lower()


ARCHITECTURE_TO_STACK_KEY = {
    'x86_64': 'x86-64',
    'arm64': 'arm64',
}


class DcvHostImageBuilder:
    """
    Launches a temporary instance from a stock base AMI, runs the instance-agnostic half
    of the virtual desktop host bootstrap, then snapshots it. See the module docstring.
    """

    def __init__(
        self,
        context,
        base_ami: str,
        base_os: str,
        ami_name: str = None,
        ami_version: str = None,
        instance_type: str = None,
        instance_profile_arn: str = None,
        security_group_ids: List[str] = None,
        subnet_id: str = None,
        ssh_key_pair: str = None,
        block_device_name: str = None,
        ebs_volume_size: int = None,
        stop: bool = True,
        terminate: bool = True,
        force: bool = False,
        no_reboot: bool = False,
        overwrite: bool = False,
        update_stack: bool = False,
        progress=None,
        before_snapshot: Optional[Callable[[str, str], None]] = None,
        image_tags: Optional[Dict[str, str]] = None,
        fallback_instance_type: Optional[str] = None,
    ):
        self.context = context
        # called with {"instance_id": ...} once the builder instance exists
        self.progress = progress
        # called with (instance_id, status tag) once the builder reported, before any
        # snapshot: the pipeline reads the in-bake check results here
        self.before_snapshot = before_snapshot
        # extra tags for the image and its snapshots (the pipeline marks its own)
        self.image_tags = dict(image_tags or {})
        # tried once when RunInstances refuses instance_type for capacity or quota
        self.fallback_instance_type = fallback_instance_type
        self.builder_fallback: Optional[str] = None

        if Utils.is_empty(base_ami) or Utils.is_empty(base_os):
            raise exceptions.invalid_params('base_ami and base_os are required')
        if base_os not in BUILD_SUPPORTED_BASE_OS:
            raise exceptions.invalid_params(
                f'base_os: {base_os} is not supported for desktop image building. '
                f'must be one of: {", ".join(BUILD_SUPPORTED_BASE_OS)}'
            )

        if Utils.is_empty(ami_name):
            # not associated with any specific cluster: the generated ami is cluster agnostic
            ami_name = f'idea-dcv-host-{base_os}'
        if Utils.is_empty(ami_version):
            # noinspection StrFormat
            ami_version = unique_build_version()

        if Utils.is_empty(instance_profile_arn):
            instance_profile_arn = context.config().get_string(
                'virtual-desktop-controller.dcv_host_instance_profile_arn',
                required=True,
            )
            if not instance_profile_arn.startswith('arn:'):
                instance_profile_info = context.aws_util().get_instance_profile_arn(
                    instance_profile_name=instance_profile_arn
                )
                instance_profile_arn = instance_profile_info['arn']

        dcv_host_security_group_ids = [
            context.config().get_string(
                'virtual-desktop-controller.dcv_host_security_group_id', required=True
            )
        ]
        for additional in context.config().get_list(
            'virtual-desktop-controller.dcv_session.additional_security_groups',
            default=[],
        ):
            if additional not in dcv_host_security_group_ids:
                dcv_host_security_group_ids.append(additional)
        if Utils.is_empty(security_group_ids):
            security_group_ids = dcv_host_security_group_ids
        else:
            for security_group_id in dcv_host_security_group_ids:
                if security_group_id in security_group_ids:
                    continue
                security_group_ids.append(security_group_id)

        if Utils.is_empty(subnet_id):
            vdi_subnets = context.config().get_list(
                'virtual-desktop-controller.dcv_session.network.private_subnets',
                default=[],
            )
            if Utils.is_not_empty(vdi_subnets):
                subnet_id = vdi_subnets[0]
            else:
                cluster_subnet_ids = context.config().get_list(
                    'cluster.network.private_subnets', required=True
                )
                subnet_id = cluster_subnet_ids[0]

        if Utils.is_empty(ssh_key_pair):
            ssh_key_pair = context.config().get_string(
                'cluster.network.ssh_key_pair', required=True
            )

        # the base image must be ours or the vendor's: a shared or public image from
        # anyone else is refused here
        image = self.get_image_by_id(
            image_id=base_ami,
            owners=trusted_owners(base_os, context.aws().ec2().meta.region_name),
        )
        if image is None:
            raise exceptions.invalid_params(
                f'base_ami {base_ami} is not an image owned by this account or by the {base_os} vendor'
            )
        self.architecture = image.get('Architecture', 'x86_64')
        # an arm64 image on the x86_64 default is refused by RunInstances, so the
        # default follows the image and an explicit type is checked here first
        if Utils.is_empty(instance_type):
            instance_type = default_builder_instance_type(
                self.architecture, DEFAULT_INSTANCE_TYPE
            )
        else:
            check_builder_type_architecture(instance_type, self.architecture)
        ami_block_device = root_ebs_mapping(image)
        ami_block_device_name = ami_block_device['DeviceName']
        ami_ebs_volume_size_gb = ami_block_device['Ebs']['VolumeSize']
        if Utils.is_empty(block_device_name):
            block_device_name = ami_block_device_name
        # no size uses the base-stack floor. a request or that floor still cannot
        # be smaller than the AMI snapshot
        if ebs_volume_size is None:
            ebs_volume_size = BASE_STACK_MIN_STORAGE_GB
        ebs_volume_size = builder_root_gb(ebs_volume_size, ami_ebs_volume_size_gb)

        if terminate:
            stop = False

        self.base_ami = base_ami
        self.base_os = base_os
        self.ami_name = ami_name
        self.ami_version = ami_version
        self.instance_type = instance_type
        self.instance_profile_arn = instance_profile_arn
        self.security_group_ids = security_group_ids
        self.subnet_id = subnet_id
        self.ssh_key_pair = ssh_key_pair
        self.block_device_name = block_device_name
        self.ebs_volume_size = ebs_volume_size
        # honored by the cli command (confirmation prompt); the app always builds unattended
        self.force = force
        self.stop = stop
        self.terminate = terminate
        self.no_reboot = no_reboot
        self.overwrite = overwrite
        self.update_stack = update_stack

    @property
    def report(self) -> BuildReporter:
        # prints under ideactl, logs inside the module app
        report = self.__dict__.get('_report')
        if report is None:
            report = self.__dict__['_report'] = BuildReporter(
                self.context, 'build-desktop-image'
            )
        return report

    def get_ami_full_name(self) -> str:
        return f'{self.ami_name}-v{self.ami_version}'

    def describe(self):
        """(name, value) rows describing the build, for the cli confirmation table"""
        rows = [
            ('AMI Name', self.get_ami_full_name()),
            ('Base AMI', self.base_ami),
            ('Base OS', self.base_os),
            ('Instance Type', self.instance_type),
            ('Instance Profile ARN', self.instance_profile_arn),
            ('Security Group Ids', Utils.to_yaml(self.security_group_ids).strip()),
            ('Subnet ID', self.subnet_id),
            ('SSH Key Pair', self.ssh_key_pair),
            ('Reboot during ec2:CreateImage?', not self.no_reboot),
            ('Terminate AMI Builder Instance?', self.terminate),
        ]
        if not self.terminate:
            rows.append(('Stop AMI Builder Instance?', self.stop))
        rows.extend(
            [
                ('Block Device Name', self.block_device_name),
                ('EBS Volume Size (GB)', self.ebs_volume_size),
                ('Update ss-base stack row?', self.update_stack),
            ]
        )
        return rows

    def get_module_dir(self) -> str:
        # this will be /apps/<cluster-name>/<module-id>
        cluster_home_dir = self.context.config().get_string(
            'cluster.home_dir', required=True
        )
        return os.path.join(cluster_home_dir, self.context.module_id())

    def get_ami_dir(self):
        # this will be /apps/<cluster-name>/<module-id>/ami_builder/<ami_name>/<ami_version>
        return os.path.join(
            self.get_module_dir(), 'ami_builder', self.ami_name, self.ami_version
        )

    def get_bootstrap_dir(self) -> str:
        if Utils.is_true(EnvironmentUtils.idea_dev_mode(), False):
            script_dir = Path(os.path.abspath(__file__))
            idea_source_dir = script_dir.parent.parent.parent.parent.parent.parent
            return os.path.join(idea_source_dir, 'idea-bootstrap')
        else:
            return os.path.join(
                EnvironmentUtils.idea_app_deploy_dir(required=True),
                'virtual-desktop-controller',
                'resources',
                'bootstrap',
            )

    def build_userdata(self) -> str:
        bootstrap_context = BootstrapContext(
            config=self.context.config(),
            module_name=self.context.module_name(),
            module_id=self.context.module_id(),
            module_set=self.context.module_set(),
            base_os=self.base_os,
            instance_type=self.instance_type,
        )
        ami_dir = self.get_ami_dir()
        bootstrap_tmp_dir = os.path.join(ami_dir, 'bootstrap')
        cluster_s3_bucket = self.context.config().get_string(
            'cluster.cluster_s3_bucket', required=True
        )
        bootstrap_context.vars.ami_dir = ami_dir
        bootstrap_context.vars.ami_name = self.get_ami_full_name()
        # dcv_server.jinja2 branches on the session type; build the console superset
        bootstrap_context.vars.session = SocaAnyPayload(type='console')

        cloudwatch_log_group_name = (
            f'/{self.context.cluster_name()}/{self.context.module_id()}/ami-builder'
        )
        windows = is_windows(self.base_os)
        if windows:
            log_files = [
                CloudWatchAgentLogFileOptions(
                    file_path='C:\\ProgramData\\Amazon\\EC2-Windows\\Launch\\Log\\UserdataExecutionIDEA.log',
                    log_group_name=cloudwatch_log_group_name,
                    log_stream_name='bootstrap_{instance_id}',
                ),
                CloudWatchAgentLogFileOptions(
                    file_path='C:\\Users\\Administrator\\IDEA\\bootstrap\\log\\*',
                    log_group_name=cloudwatch_log_group_name,
                    log_stream_name='bootstrap_{instance_id}',
                ),
            ]
        else:
            log_files = [
                CloudWatchAgentLogFileOptions(
                    file_path='/root/bootstrap/logs/**.log',
                    log_group_name=cloudwatch_log_group_name,
                    log_stream_name='bootstrap_{instance_id}',
                ),
                CloudWatchAgentLogFileOptions(
                    file_path=f'{ami_dir}/logs/**.log',
                    log_group_name=cloudwatch_log_group_name,
                    log_stream_name='bootstrap_{instance_id}',
                ),
            ]
        BootstrapUtils.check_and_attach_cloudwatch_logging_and_metrics(
            bootstrap_context=bootstrap_context,
            metrics_namespace=f'{self.context.cluster_name()}/{self.context.module_id()}/ami-builder',
            node_type=constants.NODE_TYPE_AMI_BUILDER,
            enable_logging=True,
            log_files=log_files,
            enable_metrics=False,
        )

        target_package_basename = f'dcv-host-ami-builder-{self.get_ami_full_name()}'
        target_dir = os.path.join(bootstrap_tmp_dir, target_package_basename)
        reused = os.path.isdir(target_dir) and not self.overwrite
        try:
            bootstrap_package_archive_file = BootstrapPackageBuilder(
                bootstrap_context=bootstrap_context,
                source_directory=self.get_bootstrap_dir(),
                target_package_basename=target_package_basename,
                components=(
                    [WINDOWS_BUILDER_COMPONENT] if windows else ['dcv-host-ami-builder']
                ),
                base_os=self.base_os,
                tmp_dir=bootstrap_tmp_dir,
                force_build=self.overwrite,
            ).build()
        except Exception:
            # a partial render would be reused as is by the next build without --overwrite;
            # a directory this build only reused is the operator's and stays
            if not reused:
                shutil.rmtree(target_dir, ignore_errors=True)
            raise
        self.report.info('built bootstrap package archive:')
        print(bootstrap_package_archive_file)

        bootstrap_package_key = f'idea/{self.context.module_id()}/bootstrap/{os.path.basename(bootstrap_package_archive_file)}'
        bootstrap_package_uri = f's3://{cluster_s3_bucket}/{bootstrap_package_key}'
        self.report.info(f'uploading bootstrap package: {bootstrap_package_uri}')
        # the rendered directory stays: without --overwrite a later build reuses it as is
        self.context.aws().s3().upload_file(
            Bucket=cluster_s3_bucket,
            Filename=bootstrap_package_archive_file,
            Key=bootstrap_package_key,
        )

        https_proxy = self.context.config().get_string(
            'cluster.network.https_proxy', required=False, default=''
        )
        no_proxy = self.context.config().get_string(
            'cluster.network.no_proxy', required=False, default=''
        )
        proxy_config = {}
        if Utils.is_not_empty(https_proxy):
            proxy_config = {
                'http_proxy': https_proxy,
                'https_proxy': https_proxy,
                'no_proxy': no_proxy,
            }

        return BootstrapUserDataBuilder(
            aws_region=self.context.aws().aws_region(),
            bootstrap_package_uri=bootstrap_package_uri,
            install_commands=(
                WINDOWS_BUILDER_COMMANDS
                if windows
                else ['/bin/bash dcv-host-ami-builder/setup.sh']
            ),
            proxy_config=proxy_config,
            base_os=self.base_os,
            substitution_support=False,
        ).build()

    def launch_ec2_instance(self) -> EC2Instance:
        custom_tags = self.context.config().get_list('global-settings.custom_tags', [])
        custom_tags.append(
            f'Key=Name,Value={self.context.cluster_name()}-{self.get_ami_full_name()}'
        )
        custom_tags.append(
            f'Key={constants.IDEA_TAG_CLUSTER_NAME},Value={self.context.cluster_name()}'
        )
        custom_tags.append(
            f'Key={constants.IDEA_TAG_MODULE_NAME},Value={self.context.module_name()}'
        )
        custom_tags.append(
            f'Key={constants.IDEA_TAG_MODULE_ID},Value={self.context.module_id()}'
        )
        custom_tags.append(
            f'Key={constants.IDEA_TAG_NODE_TYPE},Value={constants.NODE_TYPE_AMI_BUILDER}'
        )
        custom_tags.append(
            f'Key={IMAGE_BUILD_TAG},Value={self.base_os}/{self.architecture}'
        )
        tags = [
            {'Key': key, 'Value': value}
            for key, value in Utils.convert_custom_tags_to_key_value_pairs(
                custom_tags
            ).items()
        ]

        run_instance_request = dict(
            ImageId=self.base_ami,
            InstanceType=self.instance_type,
            BlockDeviceMappings=[
                {
                    'DeviceName': self.block_device_name,
                    # gp3 with provisioned IOPS, Windows too (its vendor image is gp2)
                    'Ebs': builder_root_ebs(self.ebs_volume_size),
                }
            ],
            IamInstanceProfile={'Arn': self.instance_profile_arn},
            # EC2 refuses an ED25519 key on a Windows AMI. The bake is SSM
            # only and never reads the instance password.
            **({} if is_windows(self.base_os) else {'KeyName': self.ssh_key_pair}),
            NetworkInterfaces=[
                {
                    'DeviceIndex': 0,
                    'Groups': self.security_group_ids,
                    'SubnetId': self.subnet_id,
                }
            ],
            MaxCount=1,
            MinCount=1,
            TagSpecifications=[{'ResourceType': 'instance', 'Tags': tags}],
            UserData=self.build_userdata(),
        )
        run_instances_result, self.builder_fallback = launch_builder(
            self.context.aws().ec2(),
            run_instance_request,
            getattr(self, 'fallback_instance_type', None),
            self.report.warning,
        )
        self.instance_type = run_instance_request['InstanceType']
        created_instances = Utils.get_value_as_list('Instances', run_instances_result)
        return EC2Instance(data=Utils.get_first(created_instances))

    def wait_for_software_packages(self, instance_id: str) -> str:
        """
        poll until the bootstrap tags the builder idea:AmiBuilderStatus and return the tag,
        or give up after BUILDER_READY_TIMEOUT_SECONDS: a bootstrap that died never sets the
        tag, and the raise routes through keep_for_inspection so the instance is stopped,
        not billed. the caller decides what the tag means (only 'complete' is success).
        """
        deadline = time.time() + BUILDER_READY_TIMEOUT_SECONDS
        silent = SilentBuilderCheck(self.context.aws().ec2(), instance_id, time.time())
        with self.report.spinner('installing software packages ...'):
            while True:
                try:
                    describe_instances_result = (
                        self.context.aws()
                        .ec2()
                        .describe_instances(InstanceIds=[instance_id])
                    )
                except Exception as e:
                    # a throttled poll is not a failed build; the deadline still applies
                    if not is_throttle(e):
                        raise
                    describe_instances_result = {}
                reservations = Utils.get_value_as_list(
                    'Reservations', describe_instances_result, []
                )
                instances = (
                    Utils.get_value_as_list('Instances', reservations[0], [])
                    if reservations
                    else []
                )
                builder = EC2Instance(data=instances[0]) if instances else None
                ami_builder_status = (
                    builder.get_tag(AMI_BUILDER_STATUS_TAG) if builder else None
                )
                if Utils.is_not_empty(ami_builder_status):
                    return with_userdata_detail(
                        ami_builder_status.strip(),
                        builder.get_tag(BOOTSTRAP_DETAIL_TAG),
                    )
                failed = silent.failure(
                    instances[0] if instances else None, time.time()
                )
                if failed:
                    return failed
                if time.time() > deadline:
                    raise exceptions.general_exception(
                        f'builder {instance_id} did not report ready within '
                        f'{BUILDER_READY_TIMEOUT_SECONDS // 60} minutes'
                    )
                time.sleep(10)

    def create_image(self, instance_id: str) -> str:
        block_device_name = Utils.get_ec2_block_device_name(self.base_os)
        custom_tags = self.context.config().get_list('global-settings.custom_tags', [])
        custom_tags.append(f'Key=Name,Value={self.get_ami_full_name()}')
        custom_tags.append(
            f'Key={constants.IDEA_TAG_MODULE_NAME},Value={self.context.module_name()}'
        )
        custom_tags.append(f'Key={constants.IDEA_TAG_AMI_BUILDER},Value=true')
        # cleanup only ever deregisters images this cluster's builder tagged as its own
        custom_tags.append(
            f'Key={constants.IDEA_TAG_CLUSTER_NAME},Value={self.context.cluster_name()}'
        )
        for key, value in self.image_tags.items():
            custom_tags.append(f'Key={key},Value={value}')
        tags = [
            {'Key': key, 'Value': value}
            for key, value in Utils.convert_custom_tags_to_key_value_pairs(
                custom_tags
            ).items()
        ]
        create_image_result = (
            self.context.aws()
            .ec2()
            .create_image(
                BlockDeviceMappings=[
                    {
                        'DeviceName': block_device_name,
                        'Ebs': {'VolumeSize': self.ebs_volume_size},
                    }
                ],
                Description=f'IDEA DCV Host AMI: {self.ami_name}, Version: {self.ami_version}',
                Name=self.get_ami_full_name(),
                InstanceId=instance_id,
                TagSpecifications=[
                    {'ResourceType': 'image', 'Tags': tags},
                    {'ResourceType': 'snapshot', 'Tags': tags},
                ],
                NoReboot=self.no_reboot,
            )
        )
        return Utils.get_value_as_string('ImageId', create_image_result)

    def get_image_by_id(
        self, image_id: str, owners: Optional[List[str]] = None
    ) -> Optional[Dict]:
        """the image, or None when it does not exist or is not owned by one of `owners`"""
        request: Dict = {'ImageIds': [image_id]}
        if owners:
            request['Owners'] = owners
        try:
            result = self.context.aws().ec2().describe_images(**request)
        except Exception:
            # an unknown id raises InvalidAMIID.NotFound; that is 'None' to every caller
            return None
        images = Utils.get_value_as_list('Images', result, [])
        if Utils.is_empty(images):
            return None
        return images[0]

    def get_image_by_name(self) -> Optional[Dict]:
        result = (
            self.context.aws()
            .ec2()
            .describe_images(
                Owners=['self'],
                Filters=[
                    {'Name': 'name', 'Values': [self.get_ami_full_name()]},
                    {'Name': 'state', 'Values': ['available']},
                ],
            )
        )
        images = Utils.get_value_as_list('Images', result, [])
        if Utils.is_empty(images):
            return None
        return images[0]

    def wait_for_image(self, image_id: str):
        """
        block until the image is available. only 'available' is success, so a failed or
        deregistered AMI is never promoted or repointed at. an image that never shows up
        hits the same deadline as the builder.
        """
        deadline = time.time() + BUILDER_READY_TIMEOUT_SECONDS
        while True:
            try:
                describe_image_result = (
                    self.context.aws().ec2().describe_images(ImageIds=[image_id])
                )
            except Exception as e:
                if not is_throttle(e):
                    raise
                describe_image_result = {}
            images = Utils.get_value_as_list('Images', describe_image_result, [])
            if images:
                state = Utils.get_value_as_string('State', Utils.get_first(images))
                if state == 'available':
                    return
                if state != 'pending':
                    raise exceptions.general_exception(
                        f'image {image_id} ended in state {state}'
                    )
            if time.time() > deadline:
                raise exceptions.general_exception(
                    f'image {image_id} was not available within {BUILDER_READY_TIMEOUT_SECONDS // 60} minutes'
                )
            time.sleep(10)

    def launch_update(self, instance_id: str) -> Dict:
        """the row fields a launch sets: the builder and the type it really runs"""
        return {
            'instance_id': instance_id,
            'builder_instance_type': self.instance_type,
            'builder_fallback': getattr(self, 'builder_fallback', None),
        }

    def build(self, progress=None) -> str:
        """build the image and return its id; the builder instance is stopped, not terminated, when a step fails"""
        progress = progress or self.progress
        existing_image = self.get_image_by_name()
        instance_id = None
        self.report.info(f'building dcv host AMI: {self.get_ami_full_name()} ...')
        if existing_image is None:
            ec2_instance = self.launch_ec2_instance()
            instance_id = ec2_instance.instance_id
            self.report.success(
                f'EC2 instance launched for building AMI. InstanceId: {instance_id}'
            )
            bootstrap_logs = os.path.join(
                self.get_ami_dir(),
                'logs',
                Utils.ipv4_to_ec2_hostname(ec2_instance.private_ip_address),
                'dcv_host_ami_builder_bootstrap.log',
            )
            self.report.info(
                'Bootstrap logs will be available at the below location shortly:'
            )
            self.report.print(bootstrap_logs)
            time.sleep(3)
            if progress is not None:
                progress(self.launch_update(instance_id))
            try:
                status = self.wait_for_software_packages(instance_id=instance_id)
                self.check_builder_status(instance_id, status)
                self.prepare_snapshot(instance_id)
                image_id = self.create_image(instance_id=instance_id)
            except BaseException as e:
                self.keep_for_inspection(instance_id, e)
                raise
            time.sleep(3)
        else:
            self.report.info(
                f'found an existing image for name: {self.get_ami_full_name()}'
            )
            image_id = existing_image['ImageId']

        try:
            with self.report.spinner(
                f'AMI creation initiated, ImageId: {image_id}. waiting for AMI to be ready ...'
            ):
                self.wait_for_image(image_id=image_id)
        except BaseException as e:
            if Utils.is_not_empty(instance_id):
                self.keep_for_inspection(instance_id, e)
            raise
        self.report.success('AMI created successfully:')
        self.report.success(f'- Name: {self.get_ami_full_name()}')
        self.report.success(f'- ImageId: {image_id}')

        if Utils.is_not_empty(instance_id):
            if self.stop:
                self.context.aws().ec2().stop_instances(InstanceIds=[instance_id])
                self.report.info(f'ec2 instance: {instance_id} stopped.')
            elif self.terminate:
                self.context.aws().ec2().terminate_instances(InstanceIds=[instance_id])
                self.report.info(f'ec2 instance: {instance_id} terminated.')
            else:
                self.report.warning(
                    f'AMI builder ec2 instance: {instance_id} needs to be manually terminated.'
                )
        return image_id

    def prepare_snapshot(self, instance_id: str) -> None:
        """
        Stop a Linux builder and snapshot it without booting it. The scrub has run
        cloud-init clean, so CreateImage's reboot would run user-data again. The image
        keeps that clean cloud-init, and a new desktop still runs it. Windows is already
        stopped by sysprep.
        """
        if not is_windows(self.base_os):
            self.context.aws().ec2().stop_instances(InstanceIds=[instance_id])
            wait_until_stopped(self.context, instance_id, SNAPSHOT_STOP_TIMEOUT_SECONDS)
        self.no_reboot = True

    def check_builder_status(self, instance_id: str, status: str):
        """
        the handshake: hand the reported status to before_snapshot (which reads the check
        results), then refuse anything but 'complete'. a Windows builder generalizes and
        shuts itself down after reporting, and is snapshotted only once stopped.
        """
        if status.startswith(USERDATA_FAILED_PREFIX):
            # nothing was snapshotted; the reason is last, as the row keeps 256 characters
            raise exceptions.general_exception(
                f'builder {instance_id} reported {status}'
            )
        if self.before_snapshot is not None:
            self.before_snapshot(instance_id, status)
        if status != AMI_BUILDER_STATUS_COMPLETE:
            check = status.split(':', 1)[1] if ':' in status else status
            raise exceptions.general_exception(
                f'the in-bake check {check} failed on builder {instance_id}; '
                f'nothing was snapshotted'
            )
        if is_windows(self.base_os):
            self.finalize_windows(instance_id)

    def finalize_windows(self, instance_id: str):
        """
        Setup.ps1 -Finalize over SSM, then wait for the generalized builder to stop. a
        later failed tag or no stop within the deadline fails the build. the SSM result
        is not awaited: sysprep shuts the instance down under it.
        """
        self.context.aws().ssm().send_command(
            InstanceIds=[instance_id],
            DocumentName='AWS-RunPowerShellScript',
            Parameters={'commands': [WINDOWS_FINALIZE_COMMAND]},
        )
        self.wait_for_stopped(instance_id)

    def wait_for_stopped(self, instance_id: str):
        deadline = time.time() + WINDOWS_SYSPREP_STOP_TIMEOUT_SECONDS
        with self.report.spinner('waiting for sysprep to stop the builder ...'):
            while True:
                try:
                    result = (
                        self.context.aws()
                        .ec2()
                        .describe_instances(InstanceIds=[instance_id])
                    )
                    instance = EC2Instance(
                        data=result['Reservations'][0]['Instances'][0]
                    )
                    state = instance.state
                    status = instance.get_tag(AMI_BUILDER_STATUS_TAG) or ''
                    if status and status != AMI_BUILDER_STATUS_COMPLETE:
                        raise exceptions.general_exception(
                            f'builder {instance_id} reported {status} while finalizing; '
                            f'nothing was snapshotted'
                        )
                except exceptions.SocaException:
                    raise
                except Exception as e:
                    if not is_throttle(e):
                        raise
                    state = None
                if state == 'stopped':
                    return
                if time.time() > deadline:
                    raise exceptions.general_exception(
                        f'builder {instance_id} did not stop after sysprep within '
                        f'{WINDOWS_SYSPREP_STOP_TIMEOUT_SECONDS // 60} minutes'
                    )
                time.sleep(10)

    def keep_for_inspection(self, instance_id: str, error: BaseException):
        """a failed build leaves its builder stopped so the bootstrap logs survive"""
        if Utils.is_empty(instance_id):
            return
        stop_builder(
            self.context, instance_id, self.context.logger('build-desktop-image')
        )
        self.report.warning(
            f'build failed ({error}); builder instance {instance_id} was stopped for inspection '
            f'and is terminated by the sweep after a day'
        )
