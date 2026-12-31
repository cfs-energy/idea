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

CONFIG_LEVEL_INFO = 0
CONFIG_LEVEL_WARNING = 1
CONFIG_LEVEL_CRITICAL = 2

DIRECTORYSERVICE_OPENLDAP = 'openldap'
DIRECTORYSERVICE_ACTIVE_DIRECTORY = 'activedirectory'
DIRECTORYSERVICE_AWS_MANAGED_ACTIVE_DIRECTORY = 'aws_managed_activedirectory'
DEFAULT_AUTH_PROVIDER = DIRECTORYSERVICE_OPENLDAP

IDENTITY_PROVIDER_COGNITO_IDP = 'cognito-idp'
IDENTITY_PROVIDER_KEYCLOAK = 'keycloak'

STORAGE_PROVIDER_EFS = 'efs'
STORAGE_PROVIDER_FSX_CACHE = 'fsx_cache'
STORAGE_PROVIDER_FSX_LUSTRE = 'fsx_lustre'
STORAGE_PROVIDER_FSX_NETAPP_ONTAP = 'fsx_netapp_ontap'
STORAGE_PROVIDER_FSX_OPENZFS = 'fsx_openzfs'
STORAGE_PROVIDER_FSX_WINDOWS_FILE_SERVER = 'fsx_windows_file_server'
DEFAULT_STORAGE_PROVIDER = STORAGE_PROVIDER_EFS
SUPPORTED_STORAGE_PROVIDERS = [
    STORAGE_PROVIDER_EFS,
    STORAGE_PROVIDER_FSX_CACHE,
    STORAGE_PROVIDER_FSX_LUSTRE,
    STORAGE_PROVIDER_FSX_NETAPP_ONTAP,
    STORAGE_PROVIDER_FSX_OPENZFS,
    STORAGE_PROVIDER_FSX_WINDOWS_FILE_SERVER,
]

# Volume Type strings
VOLUME_TYPE_GP2 = 'gp2'
VOLUME_TYPE_GP3 = 'gp3'
VOLUME_TYPE_IO1 = 'io1'
VOLUME_TYPE_IO2 = 'io2'
#
#
# EBS volume type defaults
#
DEFAULT_VOLUME_TYPE_SCRATCH = VOLUME_TYPE_IO1
DEFAULT_VOLUME_TYPE_COMPUTE = VOLUME_TYPE_GP3
DEFAULT_VOLUME_TYPE_VDI = VOLUME_TYPE_GP3
#
# EBS volume encryption behavior
#
DEFAULT_VOLUME_ENCRYPTION_VDI = True
DEFAULT_VOLUME_ENCRYPTION_COMPUTE = True


# VDI networking options
DEFAULT_VDI_RANDOMIZE_SUBNETS = False
DEFAULT_VDI_SUBNET_AUTORETRY = True


SCHEDULER_OPENPBS = 'openpbs'

QUEUE_MODE_FIFO = 'fifo'
QUEUE_MODE_FAIRSHARE = 'fairshare'
QUEUE_MODES = [QUEUE_MODE_FIFO, QUEUE_MODE_FAIRSHARE]
DEFAULT_QUEUE_MODE = QUEUE_MODE_FIFO

SCALING_MODE_SINGLE_JOB = 'single-job'
SCALING_MODE_MULTIPLE_JOBS = 'batch'
DEFAULT_SCALING_MODE = SCALING_MODE_SINGLE_JOB

ALLOWED_BASEOS = [
    'amazonlinux2023',
    'rhel8',
    'rhel9',
    'rhel10',
    'rocky8',
    'rocky9',
    'rocky10',
    'ubuntu2204',
    'ubuntu2404',
]

# job features with no working bootstrap support on a base_os.
# consulted at job submission; add an entry when a base_os cannot run a feature.
JOB_FEATURE_EFA = 'efa'
# the pinned EFA installer 1.44.0 only detects EL8/EL9, Amazon Linux, SUSE, Debian and Ubuntu
# 22.04/24.04, and exits 1 elsewhere - an EL10 node would get an EFA ENI and fall back to TCP.
UNSUPPORTED_BASE_OS_JOB_FEATURES = {
    'rhel10': (JOB_FEATURE_EFA,),
    'rocky10': (JOB_FEATURE_EFA,),
}

TOPIC_BROADCAST = 'idea.app.broadcast'
MESSAGE_RELOAD = 'app.reload'

TOPIC_EC2_INSTANCE_MONITOR_EVENTS = 'idea.aws.ec2.instance-monitor'
EC2_INSTANCE_MONITOR_EVENT_CACHE_REFRESH = 'instance-cache-refreshed'
EC2_INSTANCE_MONITOR_EVENT_INSTANCE_STATE_RUNNING = 'instance-state.running'

TOPIC_NODE_MONITOR_EVENTS = 'idea.scheduler.node-monitor'
TOPIC_JOB_MONITOR_EVENTS = 'idea.scheduler.job-monitor'

LOGGER_TEMPLATE_APP = 'app'
LOGGER_TEMPLATE_ROOT = 'root'
DEFAULT_LOGGER_NAME = 'idea'

AWS_TAG_CFN_LOGICAL_ID = 'aws:cloudformation:logical-id'
AWS_TAG_CFN_STACK_NAME = 'aws:cloudformation:stack-name'
AWS_TAG_CFN_STACK_ID = 'aws:cloudformation:stack-id'
AWS_TAG_EC2SPOT_FLEET_REQUEST_ID = 'aws:ec2spot:fleet-request-id'
AWS_TAG_AUTOSCALING_GROUP_NAME = 'aws:autoscaling:groupName'

IDEA_TAG_PREFIX = 'idea:'

IDEA_TAG_NODE_TYPE = IDEA_TAG_PREFIX + 'NodeType'

IDEA_TAG_CLUSTER_NAME = IDEA_TAG_PREFIX + 'ClusterName'
IDEA_TAG_MODULE_ID = IDEA_TAG_PREFIX + 'ModuleId'
IDEA_TAG_MODULE_NAME = IDEA_TAG_PREFIX + 'ModuleName'
IDEA_TAG_MODULE_VERSION = IDEA_TAG_PREFIX + 'ModuleVersion'
IDEA_TAG_PROJECT = IDEA_TAG_PREFIX + 'Project'
IDEA_TAG_AMI_BUILDER = IDEA_TAG_PREFIX + 'AmiBuilder'

IDEA_TAG_NAME = 'Name'

IDEA_TAG_JOB_ID = IDEA_TAG_PREFIX + 'JobId'
IDEA_TAG_JOB_GROUP = IDEA_TAG_PREFIX + 'JobGroup'
IDEA_TAG_CAPACITY_SIGNATURE = IDEA_TAG_PREFIX + 'CapacitySignature'
# the instance profile a persistent (keep forever) pool's nodes run under
IDEA_TAG_INSTANCE_PROFILE = IDEA_TAG_PREFIX + 'InstanceProfile'
IDEA_TAG_JOB_NAME = IDEA_TAG_PREFIX + 'JobName'
IDEA_TAG_JOB_OWNER = IDEA_TAG_PREFIX + 'JobOwner'
IDEA_TAG_JOB_OWNER_EMAIL = IDEA_TAG_PREFIX + 'JobOwnerEmail'
IDEA_TAG_JOB_QUEUE = IDEA_TAG_PREFIX + 'JobQueue'
IDEA_TAG_KEEP_FOREVER = IDEA_TAG_PREFIX + 'KeepForever'
IDEA_TAG_TERMINATE_WHEN_IDLE = IDEA_TAG_PREFIX + 'TerminateWhenIdle'
IDEA_TAG_QUEUE_TYPE = IDEA_TAG_PREFIX + 'QueueType'
IDEA_TAG_SCALING_MODE = IDEA_TAG_PREFIX + 'ScalingMode'
IDEA_TAG_CAPACITY_TYPE = IDEA_TAG_PREFIX + 'CapacityType'
IDEA_TAG_FSX = IDEA_TAG_PREFIX + 'FSx'
IDEA_TAG_COMPUTE_STACK = IDEA_TAG_PREFIX + 'StackId'
IDEA_TAG_CREATED_FROM = IDEA_TAG_PREFIX + 'CreatedFrom'
IDEA_TAG_CREATED_ON = IDEA_TAG_PREFIX + 'CreatedOn'
IDEA_TAG_BACKUP_PLAN = IDEA_TAG_PREFIX + 'BackupPlan'
IDEA_TAG_STACK_TYPE = IDEA_TAG_PREFIX + 'StackType'
IDEA_TAG_IDEA_SESSION_ID = IDEA_TAG_PREFIX + 'IDEASessionUUID'
IDEA_TAG_DCV_SESSION_ID = IDEA_TAG_PREFIX + 'DCVSessionUUID'

NODE_TYPE_COMPUTE = 'compute-node'
NODE_TYPE_DCV_HOST = 'virtual-desktop-dcv-host'
NODE_TYPE_APP = 'app'
NODE_TYPE_INFRA = 'infra'
NODE_TYPE_AMI_BUILDER = 'ami-builder'
NODE_TYPE_UNKNOWN = 'unknown'

STACK_TYPE_BOOTSTRAP = 'bootstrap'
STACK_TYPE_CLUSTER = 'cluster'
STACK_TYPE_ANALYTICS = 'analytics'
STACK_TYPE_APP = 'app'
STACK_TYPE_ALB = 'alb'
STACK_TYPE_JOB = 'job'
STACK_TYPE_DEBUG = 'debug'

SPOT_PRICE_AUTO = 'auto'

EC2_SERVICE_QUOTA_ONDEMAND = 1
EC2_SERVICE_QUOTA_SPOT = 2
EC2_SERVICE_QUOTA_DEDICATED = 3
# matched with str.startswith(); 'hpc' covers the whole HPC family (hpc6a, hpc6id, hpc7a, ...),
# which ships with SMT disabled and vCPUs == cores, so there's no CpuOptions value to request.
EC2_SERVICE_CPU_OPTIONS_UNSUPPORTED_FAMILY = ('t2', 'hpc', 'a1')

JOB_PARAM_NODES = 'nodes'
JOB_PARAM_CPUS = 'cpus'
JOB_PARAM_MEMORY = 'memory'
JOB_PARAM_GPUS = 'gpus'
JOB_PARAM_MPIPROCS = 'mpiprocs'
JOB_PARAM_BASE_OS = 'base_os'
JOB_PARAM_INSTANCE_AMI = 'instance_ami'
JOB_PARAM_INSTANCE_TYPES = 'instance_types'
JOB_PARAM_FORCE_RESERVED_INSTANCES = 'force_reserved_instances'
JOB_PARAM_SPOT = 'spot'
JOB_PARAM_SPOT_PRICE = 'spot_price'
JOB_PARAM_SPOT_ALLOCATION_COUNT = 'spot_allocation_count'
JOB_PARAM_SPOT_ALLOCATION_STRATEGY = 'spot_allocation_strategy'
JOB_PARAM_SUBNET_IDS = 'subnet_ids'
JOB_PARAM_SECURITY_GROUPS = 'security_groups'
JOB_PARAM_INSTANCE_PROFILE = 'instance_profile'
JOB_PARAM_KEEP_EBS_VOLUMES = 'keep_ebs_volumes'
JOB_PARAM_ENABLE_SCRATCH = 'enable_scratch'
JOB_PARAM_ROOT_STORAGE_SIZE = 'root_storage_size'
JOB_PARAM_SCRATCH_STORAGE_SIZE = 'scratch_storage_size'
JOB_PARAM_SCRATCH_IOPS = 'scratch_storage_iops'
JOB_PARAM_FSX_LUSTRE = 'fsx_lustre'
JOB_PARAM_FSX_LUSTRE_S3_BACKEND = 'fsx_lustre_s3_backend'
JOB_PARAM_FSX_LUSTRE_EXISTING_FSX = 'fsx_lustre_existing_fsx'
JOB_PARAM_FSX_LUSTRE_IMPORT_PATH = 'fsx_lustre_import_path'
JOB_PARAM_FSX_LUSTRE_EXPORT_PATH = 'fsx_lustre_export_path'
JOB_PARAM_FSX_LUSTRE_DEPLOYMENT_TYPE = 'fsx_lustre_deployment_type'
JOB_PARAM_FSX_LUSTRE_PER_UNIT_THROUGHPUT = 'fsx_lustre_per_unit_throughput'
JOB_PARAM_FSX_LUSTRE_SIZE = 'fsx_lustre_size'
JOB_PARAM_ENABLE_INSTANCE_STORE = 'enable_instance_store'
JOB_PARAM_ENABLE_EFA_SUPPORT = 'enable_efa_support'
JOB_PARAM_ENABLE_HT_SUPPORT = 'enable_ht_support'
JOB_PARAM_ENABLE_PLACEMENT_GROUP = 'enable_placement_group'
JOB_PARAM_ENABLE_SYSTEM_METRICS = 'enable_system_metrics'
JOB_PARAM_LICENSES = 'licenses'
JOB_PARAM_WALLTIME = 'walltime'
JOB_PARAM_COMPUTE_STACK = 'compute_stack'
JOB_PARAM_STACK_ID = 'stack_id'
JOB_PARAM_JOB_GROUP = 'job_group'
JOB_PARAM_JOB_STARTED_EMAIL_TEMPLATE = 'job_started_email_template'
JOB_PARAM_JOB_COMPLETED_EMAIL_TEMPLATE = 'job_completed_email_template'
JOB_PARAM_CUSTOM_PARAMS = 'custom_params'
JOB_OPTION_TERMINATE_WHEN_IDLE = 'terminate_when_idle'
JOB_OPTION_KEEP_FOREVER = 'keep_forever'
JOB_OPTION_TAGS = 'tags'

MAX_SECURITY_GROUPS = 4

DEFAULT_NODES = 1
DEFAULT_MAX_NODES_PER_JOB = 100
DEFAULT_CPUS = 1
DEFAULT_FORCE_RESERVED_INSTANCES = False
DEFAULT_KEEP_EBS_VOLUMES = False
DEFAULT_ROOT_STORAGE_SIZE = 10
DEFAULT_SCRATCH_STORAGE_SIZE = 0
DEFAULT_SCRATCH_IOPS = 0

DEFAULT_FSX_LUSTRE_PER_UNIT_THROUGHPUT = 200
DEFAULT_FSX_LUSTRE_SIZE_GB = 1200

FSX_LUSTRE_DEPLOYMENT_TYPE_PERSISTENT_1 = 'persistent_1'
FSX_LUSTRE_DEPLOYMENT_TYPE_PERSISTENT_2 = 'persistent_2'
FSX_LUSTRE_DEPLOYMENT_TYPE_SCRATCH_1 = 'scratch_1'
FSX_LUSTRE_DEPLOYMENT_TYPE_SCRATCH_2 = 'scratch_2'
DEFAULT_FSX_LUSTRE_DEPLOYMENT_TYPE = FSX_LUSTRE_DEPLOYMENT_TYPE_SCRATCH_2
FSX_LUSTRE_PER_UNIT_THROUGHPUT_TYPES = (
    FSX_LUSTRE_DEPLOYMENT_TYPE_PERSISTENT_1,
    FSX_LUSTRE_DEPLOYMENT_TYPE_PERSISTENT_2,
)

DEFAULT_ENABLE_EFA_SUPPORT = False
DEFAULT_ENABLE_HT_SUPPORT = False
DEFAULT_ENABLE_PLACEMENT_GROUP = False
DEFAULT_SPOT_ALLOCATION_STRATEGY = 'capacity-optimized'
DEFAULT_ENABLE_SYSTEM_METRICS = False
DEFAULT_ENABLE_SPOT = False
DEFAULT_ENABLE_SCRATCH = False
DEFAULT_TERMINATE_WHEN_IDLE = 0
DEFAULT_KEEP_FOREVER = False

EC2_PLACEMENT_GROUP_STRATEGY_CLUSTER = 'cluster'
EC2_PLACEMENT_GROUP_STRATEGY_PARTITION = 'partition'
EC2_PLACEMENT_GROUP_STRATEGY_SPREAD = 'spread'
EC2_PLACEMENT_GROUP_STRATEGIES = (
    EC2_PLACEMENT_GROUP_STRATEGY_CLUSTER,
    EC2_PLACEMENT_GROUP_STRATEGY_PARTITION,
    EC2_PLACEMENT_GROUP_STRATEGY_SPREAD,
)

SECONDS_IN_MINUTE = 60
SECONDS_IN_HOUR = 60 * SECONDS_IN_MINUTE

SELECT_CHOICE_OTHER = 'other'

# Supported OS
# OS_AMAZONLINUX2 is kept only for read-compatibility: base_os is the software-stacks partition
# key, so old AL2 records must still deserialize; excluded from the os allowlists (EOL 2026-06-30).
OS_AMAZONLINUX2 = 'amazonlinux2'
OS_AMAZONLINUX2023 = 'amazonlinux2023'
OS_RHEL8 = 'rhel8'
OS_RHEL9 = 'rhel9'
OS_RHEL10 = 'rhel10'
OS_ROCKY8 = 'rocky8'
OS_ROCKY9 = 'rocky9'
OS_ROCKY10 = 'rocky10'
OS_UBUNTU2204 = 'ubuntu2204'
OS_UBUNTU2404 = 'ubuntu2404'
# OS_UBUNTU2604 is a desktop OS only: it stays out of ALLOWED_BASEOS (compute) because the
# pinned EFA installer publishes nothing for it and no compute AMIs are shipped.
OS_UBUNTU2604 = 'ubuntu2604'
OS_WINDOWS = 'windows'
OS_WINDOWS2019 = 'windows2019'
OS_WINDOWS2022 = 'windows2022'
OS_WINDOWS2025 = 'windows2025'
SUPPORTED_OS = (
    OS_AMAZONLINUX2023,
    OS_RHEL8,
    OS_RHEL9,
    OS_RHEL10,
    OS_WINDOWS,
    OS_WINDOWS2019,
    OS_WINDOWS2022,
    OS_WINDOWS2025,
    OS_ROCKY8,
    OS_ROCKY9,
    OS_ROCKY10,
    OS_UBUNTU2204,
    OS_UBUNTU2404,
    OS_UBUNTU2604,
)
SUPPORTED_LINUX_OS = (
    OS_AMAZONLINUX2023,
    OS_RHEL8,
    OS_RHEL9,
    OS_RHEL10,
    OS_ROCKY8,
    OS_ROCKY9,
    OS_ROCKY10,
    OS_UBUNTU2204,
    OS_UBUNTU2404,
    OS_UBUNTU2604,
)

# EOL base_os values mapped to their replacement. existing clusters may still reference these;
# validation must fail loudly and name the replacement rather than silently accept or ignore it.
EOL_BASEOS = {
    OS_AMAZONLINUX2: OS_AMAZONLINUX2023,
}

# Soft-sunset base_os values mapped to their replacement. existing desktops and queue profiles
# keep working; new desktops, new stacks, and new or switched queue profiles require an
# administrator override (allow_sunset_os).
SUNSET_BASEOS = {
    OS_RHEL8: OS_RHEL10,
    OS_ROCKY8: OS_ROCKY10,
    OS_UBUNTU2204: OS_UBUNTU2404,
    OS_WINDOWS2019: OS_WINDOWS2025,
    OS_WINDOWS2022: OS_WINDOWS2025,
}

# desktop OSes whose DCV server runs on Wayland: virtual sessions only (no console sessions,
# no Xdcv, no DCV GL). DCV 2026.0 introduced them.
WAYLAND_DESKTOP_BASEOS = (
    OS_RHEL10,
    OS_ROCKY10,
    OS_UBUNTU2604,
)

# Processor architectures. these are the EC2 spellings, as reported by
# DescribeImages.Architecture and DescribeInstanceTypes.ProcessorInfo.SupportedArchitectures.
ARCHITECTURE_X86_64 = 'x86_64'
ARCHITECTURE_ARM64 = 'arm64'
SUPPORTED_ARCHITECTURES = (
    ARCHITECTURE_X86_64,
    ARCHITECTURE_ARM64,
)

# Platforms
PLATFORM_LINUX = 'linux'
PLATFORM_WINDOWS = 'windows'

CLICK_SETTINGS = dict(help_option_names=['-h', '--help'], max_content_width=1200)

DEFAULT_ENCODING = 'utf-8'
DEFAULT_LOCALE = 'en_US'
DEFAULT_TIMEZONE = 'America/New_York'

# modules
MODULE_BOOTSTRAP = 'bootstrap'
MODULE_GLOBAL_SETTINGS = 'global-settings'
MODULE_CLUSTER = 'cluster'
MODULE_IDENTITY_PROVIDER = 'identity-provider'
MODULE_DIRECTORYSERVICE = 'directoryservice'
MODULE_SHARED_STORAGE = 'shared-storage'
MODULE_ANALYTICS = 'analytics'
MODULE_SCHEDULER = 'scheduler'
MODULE_CLUSTER_MANAGER = 'cluster-manager'
MODULE_VIRTUAL_DESKTOP_CONTROLLER = 'virtual-desktop-controller'
MODULE_BASTION_HOST = 'bastion-host'
MODULE_ECS = 'ecs'
MODULE_METRICS = 'metrics'
ALL_MODULES = [
    MODULE_BOOTSTRAP,
    MODULE_GLOBAL_SETTINGS,
    MODULE_CLUSTER,
    MODULE_IDENTITY_PROVIDER,
    MODULE_DIRECTORYSERVICE,
    MODULE_SHARED_STORAGE,
    MODULE_ANALYTICS,
    MODULE_SCHEDULER,
    MODULE_CLUSTER_MANAGER,
    MODULE_VIRTUAL_DESKTOP_CONTROLLER,
    MODULE_BASTION_HOST,
    MODULE_METRICS,
]

# module types
MODULE_TYPE_APP = 'app'
MODULE_TYPE_CONFIG = 'config'
MODULE_TYPE_STACK = 'stack'

# group types
GROUP_TYPE_USER = 'user'
GROUP_TYPE_PROJECT = 'project'
GROUP_TYPE_MODULE = 'module'
GROUP_TYPE_CLUSTER = 'cluster'
ALL_GROUP_TYPES = [
    GROUP_TYPE_USER,
    GROUP_TYPE_PROJECT,
    GROUP_TYPE_MODULE,
    GROUP_TYPE_CLUSTER,
]

# project defaults
DEFAULT_PROJECT = 'default'

DEFAULT_COPYRIGHT_TEXT = (
    'Copyright {year} Commonwealth Fusion Systems. '
    'Portions copyright Amazon.com, Inc. or its affiliates.'
)
# defaults that earlier releases wrote into cluster settings, read as unset
FORMER_DEFAULT_COPYRIGHT_TEXTS = (
    'Copyright {year} Amazon Inc. or its affiliates. All Rights Reserved.',
    'Copyright {year} Amazon.com, Inc. or its affiliates. All Rights Reserved.',
)

# metrics
METRICS_PROVIDER_CLOUDWATCH = 'cloudwatch'
METRICS_PROVIDER_PROMETHEUS = 'prometheus'
METRICS_PROVIDER_AMAZON_MANAGED_PROMETHEUS = 'amazon_managed_prometheus'
METRICS_PROVIDER_DOGSTATSD = 'dogstatsd'

# services
SERVICE_ID_LEADER_ELECTION = 'leader-election'
SERVICE_ID_DISTRIBUTED_LOCK = 'distributed-lock'
SERVICE_ID_METRICS = 'metrics-service'
SERVICE_ID_ANALYTICS = 'analytics-service'

# idea service account
IDEA_SERVICE_ACCOUNT = 'ideaserviceaccount'

# open api spec version
OPEN_API_SPEC_VERSION = '3.1.0'


#
# SQS settings
#
SQS_MAX_RECEIVE_COUNT_DEFAULT = 16
SQS_MAX_RECEIVE_COUNT_AD_AUTOMATION = SQS_MAX_RECEIVE_COUNT_DEFAULT
SQS_MAX_RECEIVE_COUNT_CLUSTER_TASKS = SQS_MAX_RECEIVE_COUNT_DEFAULT
SQS_MAX_RECEIVE_COUNT_VDC_CONTROLLER = SQS_MAX_RECEIVE_COUNT_DEFAULT
SQS_MAX_RECEIVE_COUNT_VDC_EVENTS = SQS_MAX_RECEIVE_COUNT_DEFAULT
SQS_MAX_RECEIVE_COUNT_NOTIFICATIONS = 3
SQS_MAX_RECEIVE_COUNT_SCHEDULER_JOB_STATUS = 10

#
# SQS visibility timeout defaults
#
SQS_VISIBILITY_TIMEOUT_DEFAULT = 30
SQS_VISIBILITY_TIMEOUT_AD_AUTOMATION = SQS_VISIBILITY_TIMEOUT_DEFAULT
SQS_VISIBILITY_TASKS = SQS_VISIBILITY_TIMEOUT_DEFAULT
SQS_VISIBILITY_NOTIFICATIONS = SQS_VISIBILITY_TIMEOUT_DEFAULT
SQS_VISIBILITY_VDC_CONTROLLER = SQS_VISIBILITY_TIMEOUT_DEFAULT
SQS_VISIBILITY_VDC_EVENTS = SQS_VISIBILITY_TIMEOUT_DEFAULT
SQS_VISIBILITY_SCHEDULER_JOB_STATUS = SQS_VISIBILITY_TIMEOUT_DEFAULT
#
# Caveat definitions
#
CAVEATS = dict()
#
# SSM service discovery namespace is not available
#
CAVEATS['SSM_DISCOVERY_RESTRICTED_REGION_LIST'] = [
    'af-south-1',
    'ap-northeast-3',
    'eu-south-1',
    'me-central-1',
    'me-south-1',
    'us-gov-east-1',
    'us-gov-west-1',
]
CAVEATS['SSM_DISCOVERY_FALLBACK_REGION'] = 'us-east-1'


#
# Kinesis streams does not support StreamData in CloudFormation
#
CAVEATS['KINESIS_STREAMS_CLOUDFORMATION_UNSUPPORTED_STREAMMODEDETAILS_REGION_LIST'] = [
    'us-gov-east-1',
    'us-gov-west-1',
]

#
# Route53 cross-zone Alias records are not permitted
# (creates CNAME records instead)
#
CAVEATS['ROUTE53_CROSS_ZONE_ALIAS_RESTRICTED_REGION_LIST'] = [
    'us-gov-east-1',
    'us-gov-west-1',
]

#
# FIPS endpoint is default
#
CAVEATS['COGNITO_REQUIRE_FIPS_ENDPOINT_REGION_LIST'] = [
    'us-gov-east-1',
    'us-gov-west-1',
]

#
# Cognito Advanced Security is not available
#
CAVEATS['COGNITO_ADVANCED_SECURITY_UNAVAIL_REGION_LIST'] = [
    'us-gov-east-1',
    'us-gov-west-1',
]

#
# No SQS FIFO queues
#
CAVEATS['SQS_NO_FIFO_SUPPORT_REGION_LIST'] = ['us-gov-east-1', 'us-gov-west-1']

#
# No SNS FIFO queues
#
CAVEATS['SNS_NO_FIFO_SUPPORT_REGION_LIST'] = ['us-gov-east-1', 'us-gov-west-1']

# module set
DEFAULT_MODULE_SET = 'default'

# api invocation source
API_INVOCATION_SOURCE_UNIX_SOCKET = 'unix-socket'
API_INVOCATION_SOURCE_HTTP = 'http'

# SSO
SSO_IDP_PROVIDER_OIDC = 'OIDC'
SSO_IDP_PROVIDER_SAML = 'SAML'
