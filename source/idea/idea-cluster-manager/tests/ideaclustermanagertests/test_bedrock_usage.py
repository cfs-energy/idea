"""
Test Cases for bedrock usage tracking

The invocation logging manager and the usage aggregator run against recording
bedrock, logs, ec2 and dynamodb fakes. The real DAOs are used so key encoding and
range queries are exercised; nothing touches DynamoDB or AWS.
"""

from ideaclustermanager.app.projects.bedrock_invocation_logging import (
    BedrockInvocationLogging,
    STATE_ADOPTED,
    STATE_ADOPTED_ALREADY,
    STATE_DISABLED,
    STATE_NOT_CONFIGURED,
    STATE_STOOD_DOWN,
    STATE_UNAVAILABLE,
)
from ideaclustermanager.app.projects.bedrock_usage_service import (
    BedrockUsageService,
    INVOCATION_QUERY,
    USAGE_WINDOW,
    USAGE_WINDOW_DAYS,
    get_project_window_usage,
    parse_caller_arn,
    usage_window_dates,
)
from ideaclustermanager.app.projects.db.bedrock_usage_dao import (
    BedrockInstanceOwnerDAO,
    BedrockUsageDAO,
    SCAN_STATE_ID,
    UNATTRIBUTED_USER,
    build_day_key,
    build_project_key,
)
from ideaclustermanager.app.api.projects_api import ProjectsAPI
from ideaclustermanager.app.projects.db.projects_dao import ProjectsDAO
from ideaclustermanager.app.projects.projects_service import ProjectsService

from ideadatamodel import (
    constants,
    exceptions,
    locale,
    ListBedrockUsageRequest,
    ListProjectsResult,
    Project,
    ProjectBedrockConfig,
    ProjectBedrockUsage,
    SocaPaginator,
)

import arrow
import botocore.exceptions
import pytest


@pytest.fixture(autouse=True)
def initialized_locale():
    # SocaAmount reads the currency code the app context normally initializes.
    try:
        locale.get_currency_code()
    except Exception:
        locale.init('C')


CLUSTER_NAME = 'idea-test'
MODULE_ID = 'cluster-manager'
REGION = 'us-east-2'
ACCOUNT_ID = '123456789012'

LOG_GROUP = f'/{CLUSTER_NAME}/{MODULE_ID}/bedrock-invocations'
LOG_ROLE_ARN = (
    f'arn:aws:iam::{ACCOUNT_ID}:role/{CLUSTER_NAME}-bedrock-invocation-logging-{REGION}'
)

PROJECT_ID = 'a1b2c3d4-0000-4000-8000-000000000001'
PROJECT_ID_2 = 'a1b2c3d4-0000-4000-8000-000000000002'
ROLE_NAME = f'{CLUSTER_NAME}-{PROJECT_ID}-project'
ROLE_ARN = f'arn:aws:iam::{ACCOUNT_ID}:role/idea/{CLUSTER_NAME}/projects/{ROLE_NAME}'

MODEL_A = 'us.vendor-a.model-1'
MODEL_B = 'vendor-b.model-9'
PROFILE_A = (
    f'arn:aws:bedrock:{REGION}:{ACCOUNT_ID}:application-inference-profile/abc123'
)

INSTANCE_ONE = 'i-0aaaaaaaaaaaaaaa1'
INSTANCE_TWO = 'i-0aaaaaaaaaaaaaaa2'

TODAY = arrow.utcnow().format('YYYY-MM-DD')
PERIOD = TODAY[:7]

CONFIG_VALUES = {
    'cluster.cluster_name': CLUSTER_NAME,
    'cluster.aws.region': REGION,
    'cluster.aws.account_id': ACCOUNT_ID,
    'cluster.aws.partition': 'aws',
    f'{MODULE_ID}.bedrock.enabled': True,
    f'{MODULE_ID}.bedrock.usage.enabled': True,
    f'{MODULE_ID}.bedrock.usage.lookback_days': 2,
    # an overlap longer than the window settles nothing, so every run recomputes the whole
    # window from what the query returns. the incremental tests below set their own.
    f'{MODULE_ID}.bedrock.usage.overlap_minutes': 10**6,
    f'{MODULE_ID}.bedrock.invocation_log_group_name': LOG_GROUP,
    f'{MODULE_ID}.bedrock.invocation_log_role_arn': LOG_ROLE_ARN,
}


class FakeConfig:
    def __init__(self, values):
        self.values = dict(values)

    def _get(self, key, default, required):
        value = self.values.get(key, default)
        if required and value is None:
            raise KeyError(key)
        return value

    def get_string(self, key, default=None, required=False, module_id=None):
        return self._get(key, default, required)

    def get_bool(self, key, default=None, required=False, module_id=None):
        return self._get(key, default, required)

    def get_int(self, key, default=None, required=False, module_id=None):
        return self._get(key, default, required)

    def get_list(self, key, default=None, required=False, module_id=None):
        return self._get(key, default, required)

    def get_module_id(self, module_name):
        return module_name


class FakeLogger:
    def __init__(self):
        self.messages = []

    def info(self, message, *args, **kwargs):
        self.messages.append(('info', str(message)))

    def debug(self, message, *args, **kwargs):
        self.messages.append(('debug', str(message)))

    def warning(self, message, *args, **kwargs):
        self.messages.append(('warning', str(message)))

    def error(self, message, *args, **kwargs):
        self.messages.append(('error', str(message)))

    def exception(self, message, *args, **kwargs):
        self.messages.append(('exception', str(message)))


class FakeBedrock:
    def __init__(self, logging_config=None):
        self.calls = []
        self.logging_config = logging_config

    def get_model_invocation_logging_configuration(self):
        self.calls.append(('get', {}))
        if self.logging_config is None:
            return {}
        return {'loggingConfig': self.logging_config}

    def put_model_invocation_logging_configuration(self, loggingConfig):
        self.calls.append(('put', loggingConfig))
        self.logging_config = loggingConfig
        return {}


class FakeLogs:
    def __init__(self, results=None, status='Complete', start_query_error=None):
        self.calls = []
        self.results = results if results is not None else []
        self.status = status
        # an error code start_query raises, e.g. the ResourceNotFoundException a log
        # group that does not exist yet answers with.
        self.start_query_error = start_query_error

    def start_query(self, logGroupName, startTime, endTime, queryString):
        self.calls.append(
            (
                'start_query',
                {
                    'logGroupName': logGroupName,
                    'startTime': startTime,
                    'endTime': endTime,
                    'queryString': queryString,
                },
            )
        )
        if self.start_query_error is not None:
            raise botocore.exceptions.ClientError(
                {'Error': {'Code': self.start_query_error, 'Message': 'not found'}},
                'StartQuery',
            )
        return {'queryId': 'q-1'}

    def get_query_results(self, queryId):
        self.calls.append(('get_query_results', {'queryId': queryId}))
        return {'status': self.status, 'results': self.results}

    def stop_query(self, queryId):
        self.calls.append(('stop_query', {'queryId': queryId}))
        return {}


class FakeEc2:
    def __init__(self, owners=None, jobs=None):
        self.jobs = jobs if jobs is not None else {}
        self.calls = []
        self.owners = owners if owners is not None else {}

    def describe_instances(self, **kwargs):
        self.calls.append(('describe_instances', kwargs))
        requested = kwargs['Filters'][0]['Values']
        instances = []
        for instance_id in requested:
            username = self.owners.get(instance_id)
            if username is None:
                continue
            instances.append(
                {
                    'InstanceId': instance_id,
                    'Tags': [
                        {'Key': 'idea:ClusterName', 'Value': CLUSTER_NAME},
                        {'Key': 'idea:JobOwner', 'Value': username},
                    ]
                    + (
                        [{'Key': 'idea:JobId', 'Value': self.jobs[instance_id]}]
                        if instance_id in self.jobs
                        else []
                    ),
                }
            )
        return {'Reservations': [{'Instances': instances}]}


def _evaluate(condition, item):
    expression = condition.get_expression()
    operator = expression['operator']
    values = expression['values']
    if operator == 'AND':
        return _evaluate(values[0], item) and _evaluate(values[1], item)
    actual = item.get(values[0].name)
    if operator == '=':
        return actual == values[1]
    if operator == 'BETWEEN':
        return values[1] <= actual <= values[2]
    if operator == 'begins_with':
        return isinstance(actual, str) and actual.startswith(values[1])
    raise AssertionError(f'unsupported operator in test: {operator}')


class _BatchWriter:
    def __init__(self, table):
        self.table = table

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def put_item(self, Item):
        self.table.put_item(Item=Item)

    def delete_item(self, Key):
        self.table.delete_item(Key=Key)


class FakeTable:
    def __init__(self, key_attributes):
        self.key_attributes = key_attributes
        self.items = {}
        self.calls = []

    def _key(self, item):
        return tuple(item[attribute] for attribute in self.key_attributes)

    def put_item(self, Item):
        self.calls.append(('put_item', Item))
        self.items[self._key(Item)] = dict(Item)

    def delete_item(self, Key):
        self.calls.append(('delete_item', Key))
        self.items.pop(self._key(Key), None)

    def get_item(self, Key):
        self.calls.append(('get_item', Key))
        item = self.items.get(self._key(Key))
        if item is None:
            return {}
        return {'Item': dict(item)}

    def query(self, KeyConditionExpression, **kwargs):
        self.calls.append(('query', KeyConditionExpression))
        return {
            'Items': [
                dict(item)
                for item in self.items.values()
                if _evaluate(KeyConditionExpression, item)
            ]
        }

    def batch_writer(self):
        return _BatchWriter(self)


class FakeAws:
    def __init__(self, bedrock=None, logs=None, ec2=None):
        self._bedrock = bedrock
        self._logs = logs
        self._ec2 = ec2

    def bedrock(self):
        return self._bedrock

    def logs(self):
        return self._logs

    def ec2(self):
        return self._ec2


class FakeServiceRegistry:
    def register(self, service):
        pass


class FakeDistributedLock:
    def __init__(self):
        self.calls = []

    def acquire(self, key):
        self.calls.append(('acquire', key))

    def release(self, key):
        self.calls.append(('release', key))


class FakeAwsUtil:
    """stands in for the Cost Explorer read. spend is set per test."""

    def __init__(self):
        self.spend = None
        self.raises = False
        self.calls = []

    def cost_explorer_get_tagged_service_spend(self, tag_key, tag_value, days=None):
        self.calls.append((tag_key, tag_value, days))
        if self.raises:
            raise RuntimeError('cost explorer is not reachable')
        return self.spend


class FakeContext:
    def __init__(self, config, aws):
        self._config = config
        self._aws = aws
        self._aws_util = FakeAwsUtil()
        self._logger = FakeLogger()
        self._registry = FakeServiceRegistry()
        self._lock = FakeDistributedLock()

    def config(self):
        return self._config

    def aws(self):
        return self._aws

    def aws_util(self):
        return self._aws_util

    def logger(self, name=None):
        return self._logger

    def cluster_name(self):
        return CLUSTER_NAME

    def module_id(self):
        return MODULE_ID

    def service_registry(self):
        return self._registry

    def distributed_lock(self):
        return self._lock


class FakeProjectsDAO:
    def __init__(self, projects):
        self.projects = projects

    def list_projects(self, request):
        return ListProjectsResult(
            listing=list(self.projects), paginator=SocaPaginator(cursor=None)
        )


class FakeProjectsService:
    def __init__(self, context, projects, usage_dao):
        self.context = context
        self.projects_dao = FakeProjectsDAO(projects)
        self.bedrock_usage_dao = usage_dao


def build_project(
    project_id=PROJECT_ID, role_arn=ROLE_ARN, profiles=None, name='research'
):
    if profiles is None:
        profiles = {MODEL_A: PROFILE_A}
    return Project(
        project_id=project_id,
        name=name,
        enabled=True,
        bedrock=ProjectBedrockConfig(
            enabled=True,
            model_ids=[MODEL_A, MODEL_B],
            role_arn=role_arn,
            inference_profile_arns=profiles,
        ),
    )


def insights_row(
    caller_arn,
    model_id,
    usage_day,
    input_tokens,
    output_tokens,
    invocations,
    extra=None,
):
    row = [
        {'field': 'caller_arn', 'value': caller_arn},
        {'field': 'model_id', 'value': model_id},
        {'field': 'usage_day', 'value': f'{usage_day} 00:00:00.000'},
        {'field': 'input_tokens', 'value': str(input_tokens)},
        {'field': 'output_tokens', 'value': str(output_tokens)},
        {'field': 'invocations', 'value': str(invocations)},
    ]
    if extra is not None:
        for field, value in extra.items():
            row.append({'field': field, 'value': value})
    return row


def caller_arn(role_name=ROLE_NAME, session=INSTANCE_ONE):
    return f'arn:aws:sts::{ACCOUNT_ID}:assumed-role/{role_name}/{session}'


def build_service(
    config_values=None,
    results=None,
    owners=None,
    jobs=None,
    projects=None,
    status='Complete',
):
    config = FakeConfig({**CONFIG_VALUES, **(config_values or {})})
    logs = FakeLogs(results=results, status=status)
    ec2 = FakeEc2(
        owners=owners if owners is not None else {INSTANCE_ONE: 'alice'}, jobs=jobs
    )
    context = FakeContext(config, FakeAws(bedrock=FakeBedrock(), logs=logs, ec2=ec2))

    usage_dao = BedrockUsageDAO(context)
    usage_dao.table = FakeTable(['project_id', 'usage_id'])

    projects_service = FakeProjectsService(
        context, projects if projects is not None else [build_project()], usage_dao
    )
    service = BedrockUsageService(context=context, projects_service=projects_service)
    instance_dao = BedrockInstanceOwnerDAO(context)
    instance_dao.table = FakeTable(['instance_id'])
    service.instance_owner_dao = instance_dao
    return service, context, logs, ec2, usage_dao


def rows_by_usage_id(usage_dao):
    # the scan state is bookkeeping, not usage; the tests below read it on its own.
    return {
        usage_id: item
        for (_, usage_id), item in usage_dao.table.items.items()
        if usage_id != SCAN_STATE_ID
    }


def usage_items(usage_dao):
    return {
        key: item
        for key, item in usage_dao.table.items.items()
        if key[1] != SCAN_STATE_ID
    }


# ------------------------------------------------------------ invocation logging


def build_invocation_logging(config_values=None, logging_config=None):
    config = FakeConfig({**CONFIG_VALUES, **(config_values or {})})
    bedrock = FakeBedrock(logging_config=logging_config)
    context = FakeContext(config, FakeAws(bedrock=bedrock))
    return BedrockInvocationLogging(context), bedrock, context


def test_invocation_logging_feature_off_makes_no_calls():
    manager, bedrock, _ = build_invocation_logging(
        config_values={f'{MODULE_ID}.bedrock.enabled': False}
    )
    assert manager.reconcile() == STATE_DISABLED
    assert bedrock.calls == []


def test_invocation_logging_adopts_when_absent():
    manager, bedrock, _ = build_invocation_logging()
    assert manager.reconcile() == STATE_ADOPTED
    assert [name for name, _ in bedrock.calls] == ['get', 'put']
    logging_config = bedrock.calls[1][1]
    assert logging_config['cloudWatchConfig'] == {
        'logGroupName': LOG_GROUP,
        'roleArn': LOG_ROLE_ARN,
    }


def test_adopted_configuration_excludes_prompt_and_completion_data():
    manager, bedrock, _ = build_invocation_logging()
    manager.reconcile()
    logging_config = bedrock.calls[1][1]
    for key in (
        'textDataDeliveryEnabled',
        'imageDataDeliveryEnabled',
        'embeddingDataDeliveryEnabled',
        'videoDataDeliveryEnabled',
        'audioDataDeliveryEnabled',
    ):
        assert logging_config[key] is False


def test_request_response_data_can_be_opted_in():
    manager, bedrock, _ = build_invocation_logging(
        config_values={
            f'{MODULE_ID}.bedrock.invocation_logging.include_request_response_data': True
        }
    )
    manager.reconcile()
    assert bedrock.calls[1][1]['textDataDeliveryEnabled'] is True


DELIVERY_FLAGS = (
    'textDataDeliveryEnabled',
    'imageDataDeliveryEnabled',
    'embeddingDataDeliveryEnabled',
    'videoDataDeliveryEnabled',
    'audioDataDeliveryEnabled',
)


def own_logging_config(include_data):
    return {
        'cloudWatchConfig': {'logGroupName': LOG_GROUP, 'roleArn': LOG_ROLE_ARN},
        **{key: include_data for key in DELIVERY_FLAGS},
    }


def test_invocation_logging_is_idempotent_when_already_ours():
    manager, bedrock, _ = build_invocation_logging(
        logging_config=own_logging_config(False)
    )
    assert manager.reconcile() == STATE_ADOPTED_ALREADY
    assert [name for name, _ in bedrock.calls] == ['get']


def test_turning_request_response_data_off_updates_our_configuration():
    manager, bedrock, _ = build_invocation_logging(
        logging_config=own_logging_config(True)
    )
    assert manager.reconcile() == STATE_ADOPTED_ALREADY
    assert [name for name, _ in bedrock.calls] == ['get', 'put']
    put = bedrock.calls[1][1]
    assert put['cloudWatchConfig'] == {
        'logGroupName': LOG_GROUP,
        'roleArn': LOG_ROLE_ARN,
    }
    for key in DELIVERY_FLAGS:
        assert put[key] is False


def test_invocation_logging_stands_down_for_another_owner():
    manager, bedrock, context = build_invocation_logging(
        logging_config={
            'cloudWatchConfig': {
                'logGroupName': '/somebody-else/bedrock',
                'roleArn': 'arn:aws:iam::123456789012:role/other',
            }
        }
    )
    assert manager.reconcile() == STATE_STOOD_DOWN
    assert [name for name, _ in bedrock.calls] == ['get']
    assert any(
        '/somebody-else/bedrock' in message
        for level, message in context.logger().messages
        if level == 'warning'
    )


def test_invocation_logging_stands_down_for_an_s3_only_configuration():
    manager, bedrock, _ = build_invocation_logging(
        logging_config={'s3Config': {'bucketName': 'someone-elses-bucket'}}
    )
    assert manager.reconcile() == STATE_STOOD_DOWN
    assert [name for name, _ in bedrock.calls] == ['get']


def test_manage_configuration_false_never_writes():
    manager, bedrock, _ = build_invocation_logging(
        config_values={
            f'{MODULE_ID}.bedrock.invocation_logging.manage_configuration': False
        }
    )
    assert manager.reconcile() == STATE_NOT_CONFIGURED
    assert [name for name, _ in bedrock.calls] == ['get']


def test_invocation_logging_without_a_destination_is_unavailable():
    manager, bedrock, _ = build_invocation_logging(
        config_values={f'{MODULE_ID}.bedrock.invocation_log_group_name': None}
    )
    assert manager.reconcile() == STATE_UNAVAILABLE
    assert bedrock.calls == []


# ----------------------------------------------------------------- attribution


def test_query_never_reads_caller_supplied_metadata():
    assert 'requestMetadata' not in INVOCATION_QUERY
    assert 'identity.arn' in INVOCATION_QUERY


def test_parse_caller_arn():
    assert parse_caller_arn(caller_arn()) == (ROLE_NAME, INSTANCE_ONE)
    assert parse_caller_arn(f'arn:aws:iam::{ACCOUNT_ID}:user/someone') is None
    assert parse_caller_arn('') is None
    assert parse_caller_arn(None) is None


def test_attribution_uses_the_role_and_the_instance_owner():
    service, _, _, ec2, usage_dao = build_service(
        results=[insights_row(caller_arn(), MODEL_B, TODAY, 100, 20, 4)]
    )
    service.aggregate()

    rows = rows_by_usage_id(usage_dao)
    day_key = f'day#{TODAY}#alice#{MODEL_B}'
    assert day_key in rows
    assert rows[day_key]['input_tokens'] == 100
    assert rows[day_key]['output_tokens'] == 20
    assert rows[day_key]['total_tokens'] == 120
    assert rows[day_key]['invocations'] == 4
    assert rows[f'user#{PERIOD}#alice']['total_tokens'] == 120
    assert rows[f'project#{PERIOD}']['total_tokens'] == 120
    assert ec2.calls[0][1]['Filters'] == [
        {'Name': 'instance-id', 'Values': [INSTANCE_ONE]}
    ]


def test_caller_supplied_username_is_ignored():
    service, _, _, _, usage_dao = build_service(
        results=[
            insights_row(
                caller_arn(),
                MODEL_B,
                TODAY,
                10,
                1,
                1,
                extra={'requestMetadata.username': 'mallory'},
            )
        ]
    )
    service.aggregate()
    rows = rows_by_usage_id(usage_dao)
    assert f'day#{TODAY}#alice#{MODEL_B}' in rows
    assert not any('mallory' in usage_id for usage_id in rows)


def test_inference_profile_arn_maps_back_to_the_catalog_model_id():
    service, _, _, _, usage_dao = build_service(
        results=[insights_row(caller_arn(), PROFILE_A, TODAY, 5, 5, 1)]
    )
    service.aggregate()
    assert f'day#{TODAY}#alice#{MODEL_A}' in rows_by_usage_id(usage_dao)


def test_unknown_role_and_unknown_profile_are_not_attributed():
    service, context, _, _, usage_dao = build_service(
        results=[
            insights_row(
                caller_arn(role_name='some-other-role'), MODEL_B, TODAY, 999, 999, 9
            )
        ]
    )
    service.aggregate()
    assert rows_by_usage_id(usage_dao) == {}
    assert any(
        'were not attributed' in message
        for level, message in context.logger().messages
        if level == 'info'
    )


def test_non_instance_session_lands_in_the_unattributed_bucket():
    service, _, _, _, usage_dao = build_service(
        results=[
            insights_row(caller_arn(session='someone-cli'), MODEL_B, TODAY, 7, 3, 1)
        ]
    )
    service.aggregate()
    rows = rows_by_usage_id(usage_dao)
    assert f'day#{TODAY}#{UNATTRIBUTED_USER}#{MODEL_B}' in rows
    assert rows[f'project#{PERIOD}']['total_tokens'] == 10


def test_untagged_instance_lands_in_the_unattributed_bucket():
    service, _, _, _, usage_dao = build_service(
        results=[insights_row(caller_arn(), MODEL_B, TODAY, 7, 3, 1)], owners={}
    )
    service.aggregate()
    assert f'day#{TODAY}#{UNATTRIBUTED_USER}#{MODEL_B}' in rows_by_usage_id(usage_dao)


def test_usage_of_two_users_rolls_up_per_user_and_per_project():
    service, _, _, _, usage_dao = build_service(
        results=[
            insights_row(caller_arn(session=INSTANCE_ONE), MODEL_A, TODAY, 10, 5, 1),
            insights_row(caller_arn(session=INSTANCE_TWO), MODEL_A, TODAY, 20, 5, 2),
            insights_row(caller_arn(session=INSTANCE_TWO), MODEL_B, TODAY, 1, 1, 1),
        ],
        owners={INSTANCE_ONE: 'alice', INSTANCE_TWO: 'bob'},
    )
    service.aggregate()
    rows = rows_by_usage_id(usage_dao)
    assert rows[f'user#{PERIOD}#alice']['total_tokens'] == 15
    assert rows[f'user#{PERIOD}#bob']['total_tokens'] == 27
    assert rows[f'project#{PERIOD}']['total_tokens'] == 42
    assert rows[f'project#{PERIOD}']['invocations'] == 4


def test_a_project_only_receives_its_own_usage():
    project_two = build_project(
        project_id=PROJECT_ID_2,
        role_arn=f'arn:aws:iam::{ACCOUNT_ID}:role/idea/{CLUSTER_NAME}/projects/{CLUSTER_NAME}-{PROJECT_ID_2}-project',
        profiles={},
        name='other',
    )
    service, _, _, _, usage_dao = build_service(
        results=[insights_row(caller_arn(), MODEL_B, TODAY, 10, 10, 1)],
        projects=[build_project(), project_two],
    )
    service.aggregate()
    assert all(
        project_id == PROJECT_ID for project_id, _ in usage_items(usage_dao).keys()
    )


# ------------------------------------------------------------------ idempotency


def test_repeating_a_run_produces_identical_rows():
    results = [insights_row(caller_arn(), MODEL_B, TODAY, 100, 20, 4)]
    service, _, _, _, usage_dao = build_service(results=results)
    service.aggregate()
    first = {
        key: {k: v for k, v in item.items() if k != 'updated_on'}
        for key, item in usage_items(usage_dao).items()
    }
    service.aggregate()
    second = {
        key: {k: v for k, v in item.items() if k != 'updated_on'}
        for key, item in usage_items(usage_dao).items()
    }
    assert first == second


def test_recompute_removes_rows_that_left_the_window():
    logs_results = [
        insights_row(caller_arn(session=INSTANCE_ONE), MODEL_A, TODAY, 10, 5, 1),
        insights_row(caller_arn(session=INSTANCE_TWO), MODEL_A, TODAY, 20, 5, 2),
    ]
    service, _, logs, _, usage_dao = build_service(
        results=logs_results, owners={INSTANCE_ONE: 'alice', INSTANCE_TWO: 'bob'}
    )
    service.aggregate()
    assert f'user#{PERIOD}#bob' in rows_by_usage_id(usage_dao)

    logs.results = [logs_results[0]]
    service.aggregate()
    rows = rows_by_usage_id(usage_dao)
    assert f'day#{TODAY}#bob#{MODEL_A}' not in rows
    assert f'user#{PERIOD}#bob' not in rows
    assert rows[f'project#{PERIOD}']['total_tokens'] == 15


@pytest.mark.parametrize(
    'keep_role,keep_profile', [(False, False), (True, False), (False, True)]
)
@pytest.mark.parametrize('unchanged_invocation', [False, True])
@pytest.mark.parametrize('profile_attributed', [False, True])
def test_only_indexed_projects_reconcile_empty_usage(
    keep_role, keep_profile, unchanged_invocation, profile_attributed
):
    project = build_project()
    project_two = build_project(
        project_id=PROJECT_ID_2, role_arn=f'{ROLE_ARN}-other', profiles={}
    )
    invocation = insights_row(
        caller_arn(role_name='unmapped-role') if profile_attributed else caller_arn(),
        PROFILE_A if profile_attributed else MODEL_A,
        TODAY,
        10,
        5,
        1,
    )
    service, _, logs, _, usage_dao = build_service(
        projects=[project, project_two],
        results=[invocation],
        owners={INSTANCE_ONE: 'user-one'},
        jobs={INSTANCE_ONE: '4242'},
    )
    service.aggregate()
    stored_keys = set(usage_items(usage_dao))
    assert len(stored_keys) == 5

    if not keep_role:
        project.bedrock.role_arn = None
    if not keep_profile:
        project.bedrock.inference_profile_arns = {}
    logs.results = [
        insights_row(
            caller_arn(role_name=f'{ROLE_NAME}-other'), MODEL_A, TODAY, 20, 5, 2
        )
    ]
    if unchanged_invocation:
        logs.results.append(invocation)
    service.aggregate()

    remaining_keys = {key for key in usage_items(usage_dao) if key[0] == PROJECT_ID}
    mapping_present = keep_profile if profile_attributed else keep_role
    preserved = unchanged_invocation or not mapping_present
    assert remaining_keys == (stored_keys if preserved else set())
    if preserved:
        assert all(
            usage_dao.table.items[key]['total_tokens'] == 15 for key in stored_keys
        )
    assert (
        usage_dao.table.items[(PROJECT_ID_2, build_project_key(PERIOD))]['total_tokens']
        == 25
    )


@pytest.mark.parametrize('legacy', [False, True])
def test_partial_mapping_loss_preserves_mixed_attribution_counters(legacy):
    project = build_project()
    invocations = [
        insights_row(caller_arn(), MODEL_A, TODAY, 10, 5, 1),
        insights_row(caller_arn(role_name='unmapped-role'), PROFILE_A, TODAY, 20, 5, 2),
    ]
    service, _, _, _, usage_dao = build_service(
        projects=[project],
        results=invocations,
        owners={INSTANCE_ONE: 'user-one'},
        jobs={INSTANCE_ONE: '4242'},
    )
    service.aggregate()
    stored_keys = set(usage_items(usage_dao))
    if legacy:
        for row in usage_items(usage_dao).values():
            row.pop('attribution_mappings', None)
    project.bedrock.role_arn = None
    service.aggregate()
    assert set(usage_items(usage_dao)) == stored_keys
    assert all(row['total_tokens'] == 40 for row in usage_items(usage_dao).values())
    assert all(row['invocations'] == 3 for row in usage_items(usage_dao).values())


def test_legacy_rows_without_mapping_provenance_are_preserved():
    service, _, logs, _, usage_dao = build_service(
        results=[insights_row(caller_arn(), MODEL_A, TODAY, 10, 5, 1)],
        owners={INSTANCE_ONE: 'user-one'},
        jobs={INSTANCE_ONE: '4242'},
    )
    service.aggregate()
    stored_keys = set(usage_items(usage_dao))
    for row in usage_items(usage_dao).values():
        row.pop('attribution_mappings', None)
    logs.results = [insights_row(caller_arn(), MODEL_B, TODAY, 20, 5, 2)]
    service.aggregate()
    assert stored_keys <= set(usage_items(usage_dao))
    assert (
        usage_dao.table.items[(PROJECT_ID, build_project_key(PERIOD))]['total_tokens']
        == 40
    )


def test_an_empty_query_leaves_stored_usage_alone():
    """
    an empty answer cannot be told apart from a missing log group, or from logging
    enabled after the fact, so the rows stay and expire on their own ttl rather than
    being deleted on no evidence.
    """
    service, context, logs, _, usage_dao = build_service(
        results=[insights_row(caller_arn(), MODEL_B, TODAY, 10, 10, 1)]
    )
    service.aggregate()
    assert f'project#{PERIOD}' in rows_by_usage_id(usage_dao)

    logs.results = []
    service.aggregate()
    rows = rows_by_usage_id(usage_dao)

    assert rows[f'day#{TODAY}#alice#{MODEL_B}']['total_tokens'] == 20
    assert rows[f'user#{PERIOD}#alice']['total_tokens'] == 20
    assert rows[f'project#{PERIOD}']['total_tokens'] == 20
    assert any(
        'empty answer is not evidence' in message
        for level, message in context.logger().messages
        if level == 'info'
    )


def test_instance_owner_is_resolved_once_and_cached_in_dynamodb():
    service, _, _, ec2, _ = build_service(
        results=[insights_row(caller_arn(), MODEL_B, TODAY, 10, 10, 1)]
    )
    service.aggregate()
    assert len(ec2.calls) == 1
    assert (INSTANCE_ONE,) in service.instance_owner_dao.table.items

    # a fresh process keeps the mapping through the dynamodb cache
    service._instance_cache.clear()
    service.aggregate()
    assert len(ec2.calls) == 1


def test_terminated_instance_still_resolves_from_the_cache():
    service, _, _, ec2, usage_dao = build_service(
        results=[insights_row(caller_arn(), MODEL_B, TODAY, 10, 10, 1)]
    )
    service.aggregate()
    service._instance_cache.clear()
    ec2.owners = {}
    service.aggregate()
    assert f'day#{TODAY}#alice#{MODEL_B}' in rows_by_usage_id(usage_dao)


# ------------------------------------------------------------------- query path


def test_query_window_covers_the_lookback_days():
    service, _, logs, _, _ = build_service(results=[])
    service.aggregate()
    start_query = [call for call in logs.calls if call[0] == 'start_query'][0][1]
    assert start_query['logGroupName'] == LOG_GROUP
    expected_start = arrow.get(
        arrow.utcnow().shift(days=-1).format('YYYY-MM-DD')
    ).int_timestamp
    assert start_query['startTime'] == expected_start


def test_query_failure_is_raised():
    service, _, _, _, _ = build_service(results=[], status='Failed')
    with pytest.raises(exceptions.SocaException):
        service.aggregate()


def test_result_truncation_is_reported():
    service, context, _, _, _ = build_service(
        results=[insights_row(caller_arn(), MODEL_B, TODAY, 1, 1, 1)],
        config_values={f'{MODULE_ID}.bedrock.usage.max_query_results': 1},
    )
    service.aggregate()
    assert any(
        'maximum of 1 rows' in message
        for level, message in context.logger().messages
        if level == 'warning'
    )


def test_disabled_usage_service_does_not_start():
    service, _, logs, _, _ = build_service(
        config_values={f'{MODULE_ID}.bedrock.usage.enabled': False}
    )
    assert service.is_enabled() is False
    service.start()
    assert service._thread.is_alive() is False
    assert logs.calls == []


def test_feature_off_disables_the_usage_service():
    service, _, _, _, _ = build_service(
        config_values={f'{MODULE_ID}.bedrock.enabled': False}
    )
    assert service.is_enabled() is False


def test_run_once_takes_the_distributed_lock():
    service, context, _, _, _ = build_service(results=[])
    service.run_once()
    assert context.distributed_lock().calls == [
        ('acquire', f'{MODULE_ID}-bedrock-usage'),
        ('release', f'{MODULE_ID}-bedrock-usage'),
    ]


# --------------------------------------------------------------------- read api


class StubProjectsService:
    def __init__(self, context, usage_dao, enabled=True, projects=None):
        self.context = context
        self.logger = context.logger()
        self.bedrock_usage_dao = usage_dao
        self.projects_dao = FakeProjectsDAO(projects if projects is not None else [])
        self.bedrock_provisioner = type('P', (), {'is_enabled': lambda self: enabled})()

    get_project_bedrock_usage = ProjectsService.get_project_bedrock_usage
    apply_bedrock_spend = ProjectsService.apply_bedrock_spend
    list_bedrock_usage = ProjectsService.list_bedrock_usage


def test_get_project_bedrock_usage_returns_totals_and_users():
    service, context, _, _, usage_dao = build_service(
        results=[
            insights_row(caller_arn(session=INSTANCE_ONE), MODEL_A, TODAY, 10, 5, 1),
            insights_row(caller_arn(session=INSTANCE_TWO), MODEL_A, TODAY, 20, 5, 2),
        ],
        owners={INSTANCE_ONE: 'alice', INSTANCE_TWO: 'bob'},
    )
    service.aggregate()

    stub = StubProjectsService(context, usage_dao)
    usage = ProjectsService.get_project_bedrock_usage(stub, project_id=PROJECT_ID)
    assert usage.window == USAGE_WINDOW
    assert usage.period is None
    assert usage.username is None
    assert usage.total_tokens == 40
    assert [entry.username for entry in usage.by_user] == ['bob', 'alice']
    assert usage.by_user[0].total_tokens == 25
    assert [entry.model_id for entry in usage.by_model] == [MODEL_A]


def test_get_project_bedrock_usage_scoped_to_one_user():
    service, context, _, _, usage_dao = build_service(
        results=[
            insights_row(caller_arn(session=INSTANCE_ONE), MODEL_A, TODAY, 10, 5, 1),
            insights_row(caller_arn(session=INSTANCE_TWO), MODEL_A, TODAY, 20, 5, 2),
        ],
        owners={INSTANCE_ONE: 'alice', INSTANCE_TWO: 'bob'},
    )
    service.aggregate()

    stub = StubProjectsService(context, usage_dao)
    usage = ProjectsService.get_project_bedrock_usage(
        stub, project_id=PROJECT_ID, username='alice'
    )
    assert usage.username == 'alice'
    assert usage.total_tokens == 15
    assert usage.by_user is None


def test_get_project_bedrock_usage_is_none_when_the_feature_is_off():
    service, context, _, _, usage_dao = build_service(results=[])
    stub = StubProjectsService(context, usage_dao, enabled=False)
    assert (
        ProjectsService.get_project_bedrock_usage(stub, project_id=PROJECT_ID) is None
    )


def test_get_project_bedrock_usage_is_none_without_rows():
    service, context, _, _, usage_dao = build_service(results=[])
    stub = StubProjectsService(context, usage_dao)
    assert (
        ProjectsService.get_project_bedrock_usage(stub, project_id=PROJECT_ID) is None
    )


def test_project_usage_by_model_sums_across_users():
    service, _, _, _, usage_dao = build_service(
        results=[
            insights_row(caller_arn(session=INSTANCE_ONE), MODEL_A, TODAY, 10, 5, 1),
            insights_row(caller_arn(session=INSTANCE_TWO), MODEL_A, TODAY, 20, 5, 2),
            insights_row(caller_arn(session=INSTANCE_ONE), MODEL_B, TODAY, 1, 1, 1),
        ],
        owners={INSTANCE_ONE: 'alice', INSTANCE_TWO: 'bob'},
    )
    service.aggregate()

    start_date, end_date = usage_window_dates()
    by_model = get_project_window_usage(
        usage_dao, PROJECT_ID, start_date, end_date
    ).by_model

    assert [entry.model_id for entry in by_model] == [MODEL_A, MODEL_B]
    assert by_model[0].total_tokens == 40
    assert by_model[0].invocations == 3
    assert by_model[1].total_tokens == 2


# ------------------------------------------------------------------ usage window

# on the first of a month a project used 11 days earlier read as unused, because the
# column asked for the calendar month rollup.
FROZEN_NOW = arrow.get('2026-09-01T12:00:00+00:00')
IN_WINDOW_DAY = '2026-08-21'
OUT_OF_WINDOW_DAY = '2026-08-02'
WINDOW_MONTH = '2026-08'


def freeze_today(monkeypatch):
    monkeypatch.setattr(arrow, 'utcnow', lambda: FROZEN_NOW)


def seed_day_row(
    usage_dao,
    usage_date,
    username,
    model_id,
    tokens,
    invocations=1,
    project_id=PROJECT_ID,
):
    usage_dao.table.put_item(
        Item={
            'project_id': project_id,
            'usage_id': build_day_key(usage_date, username, model_id),
            'usage_date': usage_date,
            'period': usage_date[:7],
            'username': username,
            'model_id': model_id,
            'invocations': invocations,
            'input_tokens': tokens,
            'output_tokens': 0,
            'total_tokens': tokens,
            'updated_on': 0,
        }
    )


# ------------------------------------------------- ai usage page read (list + detail)


def build_two_project_usage(monkeypatch, spend=None):
    """two bedrock projects, two users and two models inside the window"""
    projects = [
        build_project(),
        build_project(project_id=PROJECT_ID_2, name='physics', profiles={}),
    ]
    service, context, _, _, usage_dao = build_service(results=[], projects=projects)
    seed_day_row(usage_dao, IN_WINDOW_DAY, 'alice', MODEL_A, 1000, invocations=4)
    seed_day_row(usage_dao, IN_WINDOW_DAY, 'bob', MODEL_B, 500, invocations=1)
    seed_day_row(usage_dao, OUT_OF_WINDOW_DAY, 'alice', MODEL_A, 9999)
    seed_day_row(
        usage_dao, IN_WINDOW_DAY, 'alice', MODEL_A, 200, project_id=PROJECT_ID_2
    )
    context.aws_util().spend = spend
    freeze_today(monkeypatch)
    stub = StubProjectsService(context, usage_dao, projects=projects)
    return ProjectsService.list_bedrock_usage(stub, ListBedrockUsageRequest()), context


def test_list_bedrock_usage_reports_every_bedrock_project_in_one_call(monkeypatch):
    result, _ = build_two_project_usage(monkeypatch)

    assert result.window == USAGE_WINDOW
    assert [project.project_id for project in result.listing] == [
        PROJECT_ID,
        PROJECT_ID_2,
    ]
    first = result.listing[0].bedrock_usage
    # the out of window day is excluded from the project as it is from the column
    assert first.total_tokens == 1500
    assert first.invocations == 5
    assert result.listing[1].bedrock_usage.total_tokens == 200


def test_list_bedrock_usage_breaks_a_project_down_per_model_and_per_user(monkeypatch):
    result, _ = build_two_project_usage(monkeypatch)
    usage = result.listing[0].bedrock_usage

    assert [(entry.model_id, entry.total_tokens) for entry in usage.by_model] == [
        (MODEL_A, 1000),
        (MODEL_B, 500),
    ]
    assert [(entry.username, entry.total_tokens) for entry in usage.by_user] == [
        ('alice', 1000),
        ('bob', 500),
    ]
    assert [entry.top_model_id for entry in usage.by_user] == [MODEL_A, MODEL_B]
    assert usage.by_model[0].input_tokens == 1000
    assert usage.by_model[0].output_tokens == 0
    assert usage.by_model[0].invocations == 4


def test_model_and_user_cost_is_apportioned_by_token_share_and_marked_estimated(
    monkeypatch,
):
    result, _ = build_two_project_usage(monkeypatch, spend={'Amazon Bedrock': 3.0})
    usage = result.listing[0].bedrock_usage

    assert usage.spend.amount == 3.0
    # 1000 and 500 of 1500 tokens
    assert [entry.spend.amount for entry in usage.by_model] == [2.0, 1.0]
    assert [entry.spend.amount for entry in usage.by_user] == [2.0, 1.0]
    assert all(entry.spend_is_estimated for entry in usage.by_model)
    assert all(entry.spend_is_estimated for entry in usage.by_user)
    # the project figure is priced by cost explorer, not apportioned, so it carries no
    # estimated flag at all: the field only exists on the breakdown entries
    assert usage.spend_is_unavailable is None


def test_an_unpriced_project_gets_no_estimated_breakdown(monkeypatch):
    """no answer from cost explorer must not become an estimate of zero"""
    result, _ = build_two_project_usage(monkeypatch, spend=None)
    usage = result.listing[0].bedrock_usage

    assert usage.spend_is_unavailable is True
    assert all(entry.spend is None for entry in usage.by_model)
    assert all(entry.spend_is_estimated is None for entry in usage.by_user)


def test_the_usage_window_is_thirty_days_inclusive_of_today(monkeypatch):
    freeze_today(monkeypatch)
    assert usage_window_dates() == ('2026-08-03', '2026-09-01')
    assert USAGE_WINDOW_DAYS == 30


def test_usage_reports_the_trailing_window_not_the_calendar_month(monkeypatch):
    service, context, _, _, usage_dao = build_service(results=[])
    seed_day_row(usage_dao, IN_WINDOW_DAY, 'clusteradmin', MODEL_A, 1359)
    seed_day_row(usage_dao, OUT_OF_WINDOW_DAY, 'clusteradmin', MODEL_B, 794)
    usage_dao.table.put_item(
        Item={
            'project_id': PROJECT_ID,
            'usage_id': build_project_key(WINDOW_MONTH),
            'period': WINDOW_MONTH,
            'invocations': 2,
            'input_tokens': 2153,
            'output_tokens': 0,
            'total_tokens': 2153,
        }
    )
    freeze_today(monkeypatch)

    stub = StubProjectsService(context, usage_dao)
    usage = ProjectsService.get_project_bedrock_usage(stub, project_id=PROJECT_ID)

    assert usage.window == USAGE_WINDOW
    assert usage.total_tokens == 1359
    assert usage.invocations == 1
    assert [entry.model_id for entry in usage.by_model] == [MODEL_A]
    assert [entry.username for entry in usage.by_user] == ['clusteradmin']
    assert usage.by_user[0].total_tokens == 1359


def test_the_month_rollup_is_untouched_by_the_window_read(monkeypatch):
    """budgets and anything else keyed on project#YYYY-MM keep reading what they read"""
    service, context, _, _, usage_dao = build_service(results=[])
    seed_day_row(usage_dao, IN_WINDOW_DAY, 'clusteradmin', MODEL_A, 1359)
    seed_day_row(usage_dao, OUT_OF_WINDOW_DAY, 'clusteradmin', MODEL_B, 794)
    usage_dao.table.put_item(
        Item={
            'project_id': PROJECT_ID,
            'usage_id': build_project_key(WINDOW_MONTH),
            'period': WINDOW_MONTH,
            'total_tokens': 2153,
        }
    )
    freeze_today(monkeypatch)

    stub = StubProjectsService(context, usage_dao)
    ProjectsService.get_project_bedrock_usage(stub, project_id=PROJECT_ID)

    rollup = usage_dao.get_project_rollup(PROJECT_ID, WINDOW_MONTH)
    assert rollup['total_tokens'] == 2153
    assert (
        rows_by_usage_id(usage_dao)[
            build_day_key(OUT_OF_WINDOW_DAY, 'clusteradmin', MODEL_B)
        ]['total_tokens']
        == 794
    )


# ------------------------------------------------------------------ spend


def usage_with_spend(spend=None, raises=False, project_name='research'):
    service, context, _, _, usage_dao = build_service(
        results=[insights_row(caller_arn(), MODEL_A, TODAY, 10, 5, 1)]
    )
    service.aggregate()
    context.aws_util().spend = spend
    context.aws_util().raises = raises
    stub = StubProjectsService(context, usage_dao)
    usage = ProjectsService.get_project_bedrock_usage(
        stub, project_id=PROJECT_ID, project_name=project_name
    )
    return usage, context


def test_bedrock_spend_is_unavailable_when_cost_explorer_has_no_answer():
    usage, context = usage_with_spend(spend=None)

    assert usage.spend_is_unavailable is True
    assert usage.spend is None
    # priced over the same window the tokens cover, not the calendar month to date
    assert context.aws_util().calls == [
        (constants.IDEA_TAG_PROJECT, 'research', USAGE_WINDOW_DAYS)
    ]


def test_bedrock_spend_is_zero_when_nothing_is_priced_yet():
    usage, _ = usage_with_spend(spend={})

    assert usage.spend.amount == 0.0
    assert usage.spend_is_unavailable is None


def test_bedrock_spend_counts_only_bedrock_services():
    usage, _ = usage_with_spend(
        spend={
            'Claude Opus 5 (Amazon Bedrock Edition)': 1.2,
            'Amazon Bedrock': 0.1,
            'Amazon EC2': 9.0,
        }
    )

    assert usage.spend.amount == 1.30


def test_bedrock_spend_failure_reads_as_unavailable_not_zero():
    usage, _ = usage_with_spend(raises=True)

    assert usage.spend_is_unavailable is True
    assert usage.spend is None


# ------------------------------------------------------------ api hydration


class StubApiContext:
    def __init__(self, projects_service, logger):
        self.projects = projects_service
        self._logger = logger

    def logger(self, name=None):
        return self._logger


class StubApi:
    def __init__(self, context):
        self.context = context

    apply_bedrock_usage = ProjectsAPI.apply_bedrock_usage


def test_api_does_not_read_usage_for_a_project_without_bedrock():
    service, context, _, _, usage_dao = build_service(results=[])
    stub_projects = StubProjectsService(context, usage_dao)
    api = StubApi(StubApiContext(stub_projects, context.logger()))
    project = Project(project_id=PROJECT_ID, name='plain', enabled=True)
    api.apply_bedrock_usage(project)
    assert project.bedrock_usage is None
    assert usage_dao.table.calls == []


def test_api_hydration_survives_a_usage_read_failure():
    service, context, _, _, usage_dao = build_service(results=[])

    class Exploding:
        table = usage_dao.table

        def query_day_rows(self, *args, **kwargs):
            raise RuntimeError('table unavailable')

    stub_projects = StubProjectsService(context, Exploding())
    api = StubApi(StubApiContext(stub_projects, context.logger()))
    project = build_project()
    api.apply_bedrock_usage(project)
    # a read failure must be distinguishable from a project nobody used.
    assert project.bedrock_usage is not None
    assert project.bedrock_usage.is_unavailable is True
    assert project.bedrock_usage.total_tokens is None
    assert any(
        'failed to read bedrock usage' in message
        for level, message in context.logger().messages
        if level == 'warning'
    )


def test_usage_is_never_written_back_to_the_projects_table():
    project = build_project()
    project.bedrock_usage = ProjectBedrockUsage(period=PERIOD, total_tokens=42)
    db_project = ProjectsDAO.convert_to_db(project)
    assert 'bedrock_usage' not in db_project
    assert 'bedrock' in db_project


def test_a_compute_node_attributes_tokens_to_its_job_as_well_as_its_owner():
    """a job host carries idea:JobId next to idea:JobOwner, so both dimensions come from one describe"""
    service, _, _, _, usage_dao = build_service(
        results=[
            insights_row(caller_arn(session=INSTANCE_ONE), MODEL_A, TODAY, 10, 5, 1),
            insights_row(caller_arn(session=INSTANCE_ONE), MODEL_A, TODAY, 20, 5, 2),
        ],
        owners={INSTANCE_ONE: 'alice'},
        jobs={INSTANCE_ONE: '4242'},
    )

    service.aggregate()
    rows = rows_by_usage_id(usage_dao)

    assert rows[f'dayjob#{TODAY}#4242#{MODEL_A}']['total_tokens'] == 40
    assert rows[f'job#{PERIOD}#4242']['total_tokens'] == 40
    assert rows[f'job#{PERIOD}#4242']['invocations'] == 3
    # the user dimension is unchanged by the job rows existing
    assert rows[f'user#{PERIOD}#alice']['total_tokens'] == 40


def test_a_desktop_produces_no_job_rows():
    """a desktop is not a job, and an empty job id must not create a job#<period># row"""
    service, _, _, _, usage_dao = build_service(
        results=[
            insights_row(caller_arn(session=INSTANCE_ONE), MODEL_A, TODAY, 10, 5, 1)
        ],
        owners={INSTANCE_ONE: 'alice'},
        jobs={},
    )

    service.aggregate()
    rows = rows_by_usage_id(usage_dao)

    assert not any(key.startswith('job#') for key in rows)
    assert not any(key.startswith('dayjob#') for key in rows)
    assert rows[f'user#{PERIOD}#alice']['total_tokens'] == 15


# a second day in the same month as today, so both land in one period
OTHER_DAY = (
    arrow.get(TODAY).shift(days=-1 if TODAY[8:] != '01' else 1).format('YYYY-MM-DD')
)


def test_a_job_spanning_days_keeps_every_day_in_its_month_rollup():
    """with a one day window only today is recomputed; the rollup still covers the month"""
    service, _, logs, _, usage_dao = build_service(
        results=[
            insights_row(caller_arn(), MODEL_A, OTHER_DAY, 10, 5, 1),
            insights_row(caller_arn(), MODEL_A, TODAY, 20, 5, 2),
        ],
        jobs={INSTANCE_ONE: '4242'},
    )
    service.aggregate()
    assert rows_by_usage_id(usage_dao)[f'job#{PERIOD}#4242']['total_tokens'] == 40

    service.context.config().values[f'{MODULE_ID}.bedrock.usage.lookback_days'] = 1
    logs.results = [insights_row(caller_arn(), MODEL_A, TODAY, 20, 5, 2)]
    service.aggregate()
    rows = rows_by_usage_id(usage_dao)

    assert f'dayjob#{OTHER_DAY}#4242#{MODEL_A}' in rows
    assert rows[f'job#{PERIOD}#4242']['total_tokens'] == 40
    assert rows[f'job#{PERIOD}#4242']['invocations'] == 3


def test_a_missing_log_group_leaves_stored_usage_alone():
    """the same path start_query takes when the log group does not exist yet"""
    service, _, logs, _, usage_dao = build_service(
        results=[insights_row(caller_arn(), MODEL_A, TODAY, 10, 5, 1)],
        owners={INSTANCE_ONE: 'alice'},
    )
    service.aggregate()

    logs.start_query_error = 'ResourceNotFoundException'
    service.aggregate()

    assert (
        rows_by_usage_id(usage_dao)[f'day#{TODAY}#alice#{MODEL_A}']['total_tokens']
        == 15
    )


def test_a_truncated_query_upserts_without_deleting():
    """
    a truncated answer is a partial view of every day it covers, so it can say what is
    new but never that a stored row is stale.
    """
    service, context, logs, _, usage_dao = build_service(
        results=[
            insights_row(caller_arn(), MODEL_A, TODAY, 10, 5, 1),
            insights_row(caller_arn(), MODEL_B, TODAY, 20, 5, 2),
        ],
        owners={INSTANCE_ONE: 'alice'},
    )
    service.aggregate()

    # the next run only sees one of the two models, and hits the row limit doing it
    logs.results = [insights_row(caller_arn(), MODEL_A, TODAY, 30, 5, 3)]
    service.context.config().values[f'{MODULE_ID}.bedrock.usage.max_query_results'] = 1
    service.aggregate()
    rows = rows_by_usage_id(usage_dao)

    # upserted
    assert rows[f'day#{TODAY}#alice#{MODEL_A}']['total_tokens'] == 35
    # not deleted, even though the truncated answer never mentioned it
    assert rows[f'day#{TODAY}#alice#{MODEL_B}']['total_tokens'] == 25
    assert any(
        'cannot establish that a stored row is stale' in message
        for level, message in context.logger().messages
        if level == 'info'
    )


def test_a_reattributed_job_loses_its_stale_day_rows_and_rollup():
    service, _, _, ec2, usage_dao = build_service(
        results=[insights_row(caller_arn(), MODEL_A, TODAY, 10, 5, 1)],
        jobs={INSTANCE_ONE: '4242'},
    )
    service.aggregate()
    assert f'dayjob#{TODAY}#4242#{MODEL_A}' in rows_by_usage_id(usage_dao)

    ec2.jobs = {INSTANCE_ONE: '4343'}
    service._instance_cache.clear()
    service.instance_owner_dao.table.items.clear()
    service.aggregate()
    rows = rows_by_usage_id(usage_dao)

    assert f'dayjob#{TODAY}#4242#{MODEL_A}' not in rows
    assert f'job#{PERIOD}#4242' not in rows
    assert rows[f'dayjob#{TODAY}#4343#{MODEL_A}']['total_tokens'] == 15
    assert rows[f'job#{PERIOD}#4343']['total_tokens'] == 15


def test_job_rollups_are_read_for_one_project_only():
    service, _, _, _, usage_dao = build_service(results=[])
    for project_id in (PROJECT_ID, PROJECT_ID_2):
        usage_dao.table.put_item(
            Item={
                'project_id': project_id,
                'usage_id': f'job#{PERIOD}#4242',
                'total_tokens': 1,
            }
        )

    rows = usage_dao.query_job_rollups(PROJECT_ID, PERIOD)

    assert [row['project_id'] for row in rows] == [PROJECT_ID]
    condition = usage_dao.table.calls[-1][1].get_expression()
    assert condition['operator'] == 'AND'
    assert condition['values'][0].get_expression()['values'][0].name == 'project_id'


# ------------------------------------------------------------ incremental scan

HOUR = 3600
SIM_START = arrow.get('2026-11-05 14:20:00', 'YYYY-MM-DD HH:mm:ss').int_timestamp


class SimClock:
    def __init__(self, now):
        self.now = now


class TimedLogs(FakeLogs):
    """
    a log group that answers like logs insights: only events inside the time range, and
    only the ones that have reached cloudwatch (visible_at) by the time of the query.
    """

    def __init__(self, events, clock):
        super().__init__()
        self.events = events
        self.clock = clock
        self.spans = []
        self.started = []

    def start_query(self, logGroupName, startTime, endTime, queryString):
        self.started.append((startTime, endTime))
        self.spans.append(endTime - startTime)
        hourly = 'bin(1h)' in queryString
        groups = {}
        for event in self.events:
            if event['visible_at'] > self.clock.now:
                continue
            if not startTime <= event['ts'] <= endTime:
                continue
            stamp = arrow.get(event['ts'])
            day = stamp.format('YYYY-MM-DD') + (
                stamp.format(' HH') + ':00:00.000' if hourly else ' 00:00:00.000'
            )
            counters = groups.setdefault(
                (event['caller'], event['model'], day), [0, 0, 0]
            )
            counters[0] += event['in']
            counters[1] += event['out']
            counters[2] += 1
        self.results = [
            [
                {'field': 'caller_arn', 'value': caller},
                {'field': 'model_id', 'value': model},
                {'field': 'usage_day', 'value': day},
                {'field': 'input_tokens', 'value': str(values[0])},
                {'field': 'output_tokens', 'value': str(values[1])},
                {'field': 'invocations', 'value': str(values[2])},
            ]
            for (caller, model, day), values in sorted(groups.items())
        ]
        return {'queryId': 'q-1'}


def sim_events(late_by_seconds=None):
    events = []
    first = arrow.get('2026-11-04 06:00:00', 'YYYY-MM-DD HH:mm:ss').int_timestamp
    for index in range(0, 62 * 60 // 7):
        ts = first + index * 7 * 60 + (index % 5) * 13
        late = 20 * 60 if index % 5 == 0 else 0
        events.append(
            {
                'ts': ts,
                'visible_at': ts + 30 + late,
                'caller': caller_arn(session=[INSTANCE_ONE, INSTANCE_TWO][index % 2]),
                'model': [MODEL_A, MODEL_B][index % 3 == 0],
                'in': 10 + index,
                'out': 3 + index % 7,
            }
        )
    if late_by_seconds is not None:
        # one event that reaches cloudwatch long after the time it was logged at
        ts = SIM_START + 2 * HOUR
        events.append(
            {
                'ts': ts,
                'visible_at': ts + late_by_seconds,
                'caller': caller_arn(),
                'model': MODEL_B,
                'in': 1000,
                'out': 1000,
            }
        )
    return events


def sim_service(monkeypatch, clock, events, extra_config=None):
    monkeypatch.setattr(arrow, 'utcnow', lambda: arrow.get(clock.now))
    service, context, _, _, usage_dao = build_service(
        owners={INSTANCE_ONE: 'alice', INSTANCE_TWO: 'bob'},
        jobs={INSTANCE_TWO: '77'},
        config_values=extra_config,
    )
    logs = TimedLogs(events, clock)
    context.aws()._logs = logs
    return service, logs, usage_dao


def stored_usage(usage_dao):
    return {
        key: {k: v for k, v in item.items() if k not in ('updated_on', 'ttl')}
        for key, item in usage_items(usage_dao).items()
    }


def simulate(monkeypatch, steps, events, extra_config=None, fail_state_at=None):
    clock = SimClock(SIM_START)
    reference, ref_logs, ref_dao = sim_service(
        monkeypatch,
        clock,
        events,
        # an overlap longer than the window settles nothing: a full scan every run
        {f'{MODULE_ID}.bedrock.usage.overlap_minutes': 10**6},
    )
    incremental, inc_logs, inc_dao = sim_service(
        monkeypatch,
        clock,
        events,
        {f'{MODULE_ID}.bedrock.usage.overlap_minutes': 60, **(extra_config or {})},
    )
    history = []
    for step in range(steps):
        reference.aggregate()
        if fail_state_at == step:
            real_put_rows = inc_dao.put_rows

            def failing(rows, real=real_put_rows):
                if any(row['usage_id'] == SCAN_STATE_ID for row in rows):
                    raise RuntimeError('died before the state was saved')
                real(rows)

            inc_dao.put_rows = failing
            with pytest.raises(RuntimeError):
                incremental.aggregate()
            inc_dao.put_rows = real_put_rows
        else:
            incremental.aggregate()
        history.append((stored_usage(ref_dao), stored_usage(inc_dao)))
        clock.now += 15 * 60
    return history, ref_logs, inc_logs, inc_dao


def test_incremental_scan_stores_the_same_usage_as_scanning_the_whole_window(
    monkeypatch,
):
    # 30 hours of runs every 15 minutes, across midnight and a window day change
    history, _, _, _ = simulate(monkeypatch, 120, sim_events())
    assert any(inc for _, inc in history)
    for step, (reference, incremental) in enumerate(history):
        assert incremental == reference, f'step {step}'


def test_a_run_that_dies_before_saving_its_state_loses_and_doubles_nothing(
    monkeypatch,
):
    history, _, _, _ = simulate(monkeypatch, 60, sim_events(), fail_state_at=23)
    for step, (reference, incremental) in enumerate(history):
        assert incremental == reference, f'step {step}'


def test_a_steady_state_run_scans_only_the_new_hours(monkeypatch):
    far = {f'{MODULE_ID}.bedrock.usage.full_rescan_hours': 10**4}
    _, ref_logs, inc_logs, _ = simulate(monkeypatch, 60, sim_events(), far)
    # the first run reads the whole window, as the full scan does
    assert inc_logs.spans[0] == ref_logs.spans[0]
    # then the overlap, the hours since, and up to an hour of alignment
    assert max(inc_logs.spans[1:]) <= 3 * HOUR
    assert sum(inc_logs.spans) < sum(ref_logs.spans) / 5


def test_a_full_rescan_is_made_daily_and_picks_up_a_very_late_record(monkeypatch):
    # three hours late, past the one hour overlap
    events = sim_events(late_by_seconds=3 * HOUR + 10 * 60)
    history, ref_logs, inc_logs, _ = simulate(monkeypatch, 130, events)
    step_late = (2 * HOUR + 3 * HOUR + 10 * 60) // (15 * 60) + 1
    assert history[step_late + 8][1] != history[step_late + 8][0]
    assert history[-1][1] == history[-1][0]
    # the first run, and the rescan a day later
    full = [span for span in inc_logs.spans if span > 6 * HOUR]
    assert len(full) == 2


def test_a_long_catch_up_that_would_truncate_still_saves_its_state(monkeypatch):
    # more groups across the window than one query can answer, few enough for each day of it
    day = 24 * HOUR
    events = [
        {
            'ts': SIM_START - offset * day + HOUR * minute,
            'visible_at': SIM_START - offset * day + HOUR * minute,
            'caller': caller_arn(),
            'model': MODEL_A,
            'in': 1,
            'out': 1,
        }
        for offset in range(1, 9)
        for minute in range(3)
    ]
    clock = SimClock(SIM_START)
    service, logs, usage = sim_service(
        monkeypatch,
        clock,
        events,
        {
            f'{MODULE_ID}.bedrock.usage.overlap_minutes': 60,
            f'{MODULE_ID}.bedrock.usage.max_query_results': 10,
            f'{MODULE_ID}.bedrock.usage.lookback_days': 30,
            f'{MODULE_ID}.bedrock.usage.full_rescan_hours': 10**4,
        },
    )
    service.aggregate()
    # the whole window would not fit, so it was read again a day at a time
    assert len(logs.spans) > 2 and all(span <= day for span in logs.spans[1:])
    assert sum(
        item.get('invocations', 0) for item in stored_usage(usage).values()
    ) >= len(events)
    # the state was kept, so the next run reads only what is new
    clock.now += 15 * 60
    logs.spans.clear()
    service.aggregate()
    assert max(logs.spans) <= 3 * HOUR


def test_each_day_of_a_catch_up_counts_only_its_own_time():
    from ideaclustermanager.app.projects import bedrock_usage_service

    query = bedrock_usage_service.window_query(1000, 2000)
    assert '@timestamp >= 1000000 and @timestamp < 2000000' in query
    assert query.index('@timestamp') < query.index('| stats')
    assert 'bin(1h)' in query


def test_a_changed_project_mapping_scans_the_whole_window_again(monkeypatch):
    clock = SimClock(SIM_START)
    service, logs, _ = sim_service(
        monkeypatch,
        clock,
        sim_events(),
        {f'{MODULE_ID}.bedrock.usage.overlap_minutes': 60},
    )
    service.aggregate()
    clock.now += 15 * 60
    service.aggregate()
    assert logs.started[1][0] > logs.started[0][0]

    clock.now += 15 * 60
    project = service.projects_service.projects_dao.projects[0]
    project.bedrock.inference_profile_arns = {}
    service.aggregate()
    assert logs.started[2][0] == logs.started[0][0]


def test_an_unchanged_rollup_is_not_written_again(monkeypatch):
    clock = SimClock(SIM_START)
    service, _, usage_dao = sim_service(monkeypatch, clock, sim_events())
    service.aggregate()
    usage_dao.table.calls.clear()
    clock.now += 60
    service.aggregate()
    written = [
        call[1]['usage_id']
        for call in usage_dao.table.calls
        if call[0] == 'put_item'
        and call[1]['usage_id'].split('#')[0] in ('user', 'job', 'project')
    ]
    assert written == []


def test_a_changed_rollup_is_written(monkeypatch):
    clock = SimClock(SIM_START)
    events = sim_events()
    service, _, usage_dao = sim_service(monkeypatch, clock, events)
    service.aggregate()
    usage_dao.table.calls.clear()
    clock.now += 15 * 60
    events.append(
        {
            'ts': clock.now - 60,
            'visible_at': clock.now - 60,
            'caller': caller_arn(),
            'model': MODEL_B,
            'in': 5,
            'out': 5,
        }
    )
    service.aggregate()
    written = {
        call[1]['usage_id'] for call in usage_dao.table.calls if call[0] == 'put_item'
    }
    # the simulation's month, not today's: the rollup is keyed by when the usage happened
    period = arrow.get(SIM_START).format('YYYY-MM')
    assert f'user#{period}#alice' in written
    assert f'project#{period}' in written
