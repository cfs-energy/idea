"""The discovery schema is also the write boundary, including native storage types."""

import hashlib
from collections import Counter
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from pyhocon import ConfigFactory

from ideadatamodel import exceptions
from ideadatamodel.cluster_settings import UpdateModuleSettingsRequest
from ideaclustermanager.app.settings_catalog import (
    _HIDDEN_PREFIXES,
    _LABELS,
    _READ_ONLY_KEYS,
    ADVANCED_SETTINGS_LABEL,
    CATALOG,
    DESTINATION_SECTIONS,
    MODEL_ID_LABEL,
    NOTIFICATION_LABELS,
    OPERATIONS_LEADS_GROUP_DEFAULT,
    SCHEDULE_LABELS,
    SETTINGS_GROUPS,
    coerce_settings,
    coerce_value,
    settings_catalog,
)
from ideaclustermanager.app.api.cluster_settings_api import ClusterSettingsAPI

BY_KEY = {item['key']: item for item in CATALOG}


def test_landing_choices_offer_home_and_keep_every_value():
    setting = BY_KEY['cluster-manager.web_portal.default_landing_page']
    assert setting['choices'][0] == 'home'
    assert 'my-costs' in setting['choices']
    for choice in setting['choices']:
        assert coerce_value(setting, choice) == choice
    with pytest.raises(exceptions.SocaException):
        coerce_value(setting, 'unknown')


def test_catalog_metadata_and_uniqueness():
    assert len(BY_KEY) == len(CATALOG)
    for item in CATALOG:
        assert item['value_type'] in {
            'string',
            'integer',
            'number',
            'boolean',
            'list',
            'enum',
            'secret',
        }
        assert item['effect'] in {'runtime', 'restart', 'deployment', 'bootstrap'}
        assert all(
            item[field] for field in ('group', 'label', 'section', 'module', 'path')
        )
        assert item['group'] in SETTINGS_GROUPS
        assert item['section'] in DESTINATION_SECTIONS
        assert isinstance(item['description'], str)
        assert all(
            isinstance(item[field], bool)
            for field in ('advanced', 'read_only', 'hidden')
        )
        assert not (item['read_only'] and item['hidden'])
        if item['value_type'] == 'boolean':
            assert item['label'] not in ('Enabled', 'Enable')
            assert not item['label'].startswith(('Enable ', 'Enabled '))
        assert isinstance(item['validation']['required'], bool)
        if item['value_type'] == 'enum':
            assert item['choices']
        assert not item['description'].endswith(
            f'in {item["module"].replace("-", " ")}.'
        )
        assert 'conservative classification' not in item['description']


@pytest.mark.parametrize(
    'key,label,section',
    [
        ('directoryservice.ad_edition', 'AD edition', 'Directory connection'),
        (
            'directoryservice.ad_short_name',
            'AD short name (NetBIOS)',
            'Directory connection',
        ),
        ('directoryservice.ldap_base', 'LDAP base DN', 'Directory connection'),
        (
            'directoryservice.root_password_secret_arn',
            'Service account password secret ARN',
            'Directory connection',
        ),
        (
            'virtual-desktop-controller.dcv_session.cpu_utilization_threshold',
            'Idle while CPU use is under (%)',
            'Desktop policy',
        ),
        (
            'scheduler.cost_estimation.ec2_boot_penalty_seconds',
            'Start-up time added to each job (seconds)',
            'Cost estimation',
        ),
        (
            'shared-storage.apps.efs.provisioned_throughput_in_mibps',
            'apps EFS provisioned throughput (MiB/s)',
            'File systems',
        ),
        (
            'cluster-manager.cloudwatch_logs.enabled',
            'Cluster manager CloudWatch logs',
            'Logs',
        ),
        (
            'virtual-desktop-controller.dcv_session.idle_autostop_delay_max',
            'Longest idle stop a person can choose (minutes)',
            'Desktop policy',
        ),
        (
            'virtual-desktop-controller.dcv_session.max_root_volume_memory',
            'Largest desktop disk (GB)',
            'Desktop policy',
        ),
        (
            'virtual-desktop-controller.dcv_session.default_profiles.admin',
            'Permission profile for administrators',
            'Desktop policy',
        ),
    ],
)
def test_curated_labels_units_and_sections(key, label, section):
    assert BY_KEY[key]['label'] == label
    assert BY_KEY[key]['section'] == section


def test_human_schedule_and_event_labels_are_centralized():
    assert ADVANCED_SETTINGS_LABEL == 'Advanced settings'
    assert MODEL_ID_LABEL == 'Model ID'
    assert SCHEDULE_LABELS == {
        'NO_SCHEDULE': 'No schedule',
        'WORKING_HOURS': 'Working hours',
        'STOP_ON_IDLE': 'Stop when idle',
        'START_ALL_DAY': 'Run all day',
        'CUSTOM_SCHEDULE': 'Custom hours',
    }
    assert len(NOTIFICATION_LABELS) == 16
    assert NOTIFICATION_LABELS['ready'] == 'Desktop ready'
    assert NOTIFICATION_LABELS['job_completed'] == 'Job completed'


@pytest.mark.parametrize(
    'key,value',
    [
        ('cluster-manager.accounts.reconcile.interval_minutes', 0),
        ('cluster-manager.accounts.reconcile.interval_minutes', 1441),
        ('virtual-desktop-controller.dcv_session.cpu_utilization_threshold', 101),
        ('cluster-manager.server.port', 65536),
        ('cluster-manager.server.port', True),
        ('cluster-manager.server.port', 1.5),
        ('cluster-manager.server.port', '1.5'),
        ('cluster-manager.maintenance.enabled', 1),
        ('cluster-manager.maintenance.enabled', 'maybe'),
        ('cluster-manager.bedrock.model_ids', [1]),
        ('cluster-manager.web_portal.title', []),
        ('cluster-manager.web_portal.title', ''),
        ('cluster-manager.bedrock.budgets.action', 'unexpected'),
        ('cluster-manager.accounts.reconcile.max_disable_fraction', float('inf')),
        (
            'cluster-manager.accounts.reconcile.okta.api_token_secret_arn',
            'secret contents',
        ),
        ('virtual-desktop-controller.dcv_session.working_hours.start_up_time', '24:01'),
    ],
)
def test_invalid_values(key, value):
    with pytest.raises(exceptions.SocaException):
        coerce_value(BY_KEY[key], value)


@pytest.mark.parametrize(
    'key,value,expected',
    [
        ('cluster-manager.server.port', '8443', 8443),
        ('cluster-manager.maintenance.enabled', 'true', True),
        ('cluster-manager.maintenance.enabled', 'off', False),
        ('cluster-manager.bedrock.model_ids', 'one, two,', ['one', 'two']),
        ('cluster-manager.bedrock.model_ids', ['one', 'two'], ['one', 'two']),
        ('cluster-manager.web_portal.title', 'Portal', 'Portal'),
        ('cluster-manager.accounts.reconcile.max_disable_fraction', '0.25', 0.25),
    ],
)
def test_coercion_matches_native_configuration_storage(key, value, expected):
    actual = coerce_value(BY_KEY[key], value)
    assert actual == expected
    assert type(actual) is type(expected)


def test_unknown_keys_and_generated_outputs_are_rejected():
    for module, settings in [
        ('cluster', {'aws': {'account_id': 'generated'}}),
        ('scheduler', {'unknown': True}),
        ('cluster-manager', {'module_id': 'generated'}),
        ('cluster-manager', {'server.port': 8443}),
        ('cluster-manager', {'unknown': {}}),
    ]:
        with pytest.raises(exceptions.SocaException):
            coerce_settings(module, settings)


def test_known_effects_cover_live_startup_and_deployment_readers():
    assert BY_KEY['cluster-manager.maintenance.enabled']['effect'] == 'runtime'
    assert BY_KEY['scheduler.job_provisioning.max_nodes_per_job']['effect'] == 'runtime'
    assert BY_KEY['cluster-manager.server.max_workers']['effect'] == 'restart'
    assert BY_KEY['cluster-manager.metrics.storage.enabled']['effect'] == 'restart'
    assert BY_KEY['scheduler.compute_node_ami']['effect'] == 'runtime'
    assert (
        BY_KEY['virtual-desktop-controller.dcv_session.additional_security_groups'][
            'effect'
        ]
        == 'runtime'
    )
    assert BY_KEY['cluster.backups.enabled']['effect'] == 'deployment'
    assert BY_KEY['cluster.network.client_ip']['effect'] == 'deployment'


def test_catalog_count_contract_and_explicit_dispositions():
    post_review_keys = {
        'bastion-host.site_hook_sha256',
        'scheduler.compute_node_site_hook_sha256',
        'scheduler.ami_builder_site_hook_sha256',
        'virtual-desktop-controller.dcv_host_site_hook_sha256',
        'virtual-desktop-controller.ami_builder_site_hook_sha256',
        'cluster-manager.web_terminal.enabled',
        'cluster-manager.web_terminal.idle_timeout_seconds',
        'cluster-manager.web_terminal.max_duration_seconds',
        'cluster-manager.web_terminal.max_sessions_per_user',
        'cluster.logging.default_log_level',
        'cluster-manager.logging.default_log_level',
        'scheduler.logging.default_log_level',
        'virtual-desktop-controller.logging.default_log_level',
        'ecs.datadog.logs_enabled',
        'global-settings.gpu_settings.nvidia_public_driver_versions.g7',
        'global-settings.gpu_settings.nvidia_public_driver_versions.g7e',
        'scheduler.job_provisioning.node_unavailable_timeout_seconds',
        'identity-provider.cognito.operations_leads_group_name',
        'cluster.costs.compute_rate_multiplier',
        'cluster.network.ssh_client_ip',
        'cluster.failure_capture.enabled',
        'virtual-desktop-controller.software_stacks.expiry.default_days',
        'virtual-desktop-controller.software_stacks.expiry.digest_enabled',
        'virtual-desktop-controller.software_stacks.expiry.enforce_from',
        'virtual-desktop-controller.software_stacks.expiry.exempt_amis',
        'virtual-desktop-controller.software_stacks.expiry.warn_days',
        'metrics.health.drift_checks.enabled',
        'metrics.health.stack_expiry.enabled',
        'scheduler.job_cache.backup_interval_seconds',
        'scheduler.job_cache.finished_job_retention_days',
        'scheduler.log_archive.s3_retention_days',
        'metrics.health.enabled',
        'metrics.health.ad_automation.enabled',
        'metrics.health.bastion.enabled',
        'metrics.health.certificates.enabled',
        'metrics.health.directory.enabled',
        'metrics.health.ecs.enabled',
        'metrics.health.gateway_certificate.enabled',
        'metrics.health.home_probe.enabled',
        'metrics.health.image_bakes.enabled',
        'metrics.health.pbs.enabled',
        'metrics.health.secrets.enabled',
        'metrics.health.storage_mounts.enabled',
        'scheduler.scratch_cleanup.dry_run',
        'scheduler.scratch_cleanup.enabled',
        'scheduler.scratch_cleanup.file_systems',
        'scheduler.scratch_cleanup.kill_switch',
        'scheduler.scratch_cleanup.success_retention_days',
        'scheduler.scratch_cleanup.failed_retention_days',
        'scheduler.scratch_cleanup.digest_weekday',
        'scheduler.scratch_cleanup.max_folders_per_run',
        'scheduler.scratch_cleanup.max_run_bytes_percent',
        'scheduler.scratch_cleanup.max_run_share_percent',
        'virtual-desktop-controller.software_stacks.image_pipeline.builder_instance_types.x86_64',
        'virtual-desktop-controller.software_stacks.image_pipeline.builder_instance_types.arm64',
        'scheduler.job_provisioning.held_job_expiry_days',
    }
    baseline = [item for item in CATALOG if item['key'] not in post_review_keys]
    assert len(DESTINATION_SECTIONS) == 39
    assert len(baseline) == 670
    assert post_review_keys <= set(BY_KEY)
    assert (
        hashlib.sha256('\n'.join(sorted(BY_KEY)).encode()).hexdigest()
        == '55a2fd1f2084a3fd23eb3a5a1d08339432973f67e154a2926be27476c8794429'
    )
    dispositions = Counter(
        'hidden' if item['hidden'] else 'read_only' if item['read_only'] else 'editable'
        for item in CATALOG
    )
    assert sum(dispositions.values()) == len(CATALOG)
    assert set(item['section'] for item in CATALOG) | {
        'Email templates',
        'History backfill',
    } == set(DESTINATION_SECTIONS)
    editors = [
        item['key'] for item in CATALOG if not item['hidden'] and not item['read_only']
    ]
    assert len(editors) == len(set(editors))
    print(
        dict(dispositions),
        len(SETTINGS_GROUPS),
        len(DESTINATION_SECTIONS),
        len(editors),
    )


def test_table_owned_fields_have_one_destination():
    schedule = [
        item
        for item in CATALOG
        if item['key'].startswith('virtual-desktop-controller.dcv_session.schedule.')
        or item['key'].startswith(
            'virtual-desktop-controller.dcv_session.working_hours.'
        )
    ]
    assert len(schedule) == 23
    assert len({item['key'].split('.')[-2] for item in schedule[:21]}) == 7
    assert {item['section'] for item in schedule} == {'Desktop schedule'}

    desktop_events = [
        item
        for item in CATALOG
        if item['key'].startswith(
            'virtual-desktop-controller.dcv_session.notifications.'
        )
    ]
    notification_leaves = desktop_events + [
        BY_KEY['cluster-manager.notifications.email.enabled'],
        BY_KEY['scheduler.notifications.enabled'],
        BY_KEY['scheduler.notifications.job_started.email_template'],
        BY_KEY['scheduler.notifications.job_completed.email_template'],
    ]
    assert len(desktop_events) == 28
    assert len(notification_leaves) == 32
    assert {item['section'] for item in notification_leaves} == {'Notifications'}
    assert (
        BY_KEY[
            'virtual-desktop-controller.dcv_session.stopped_session_cleanup.email_template'
        ]['section']
        == 'Stopped desktop cleanup'
    )


def test_read_only_hidden_and_service_write_metadata():
    for key in (
        'cluster.network.vpc_cidr_block',
        'cluster.network.max_azs',
        'cluster.load_balancers.external_alb.public',
        'directoryservice.provider',
        'directoryservice.name',
        'shared-storage.apps.efs.encrypted',
        'shared-storage.apps.efs.kms_key_id',
        'shared-storage.apps.efs.performance_mode',
        'shared-storage.apps.fsx_lustre.deployment_type',
        'shared-storage.apps.fsx_lustre.storage_type',
        'cluster.backups.backup_vault.kms_key_id',
    ):
        assert BY_KEY[key]['read_only'] is True
        assert BY_KEY[key]['hidden'] is False
        assert BY_KEY[key]['advanced'] is True

    assert not [
        item for item in CATALOG if item['key'].startswith('scheduler.fair_share.')
    ]
    live = [
        item
        for item in CATALOG
        if item['key'].startswith('scheduler.job_provisioning.queue_mode.fair_share.')
    ]
    assert len(live) == 5
    assert all(not item['hidden'] and not item['read_only'] for item in live)
    assert BY_KEY['cluster-manager.web_portal.copyright_text']['hidden'] is True
    assert BY_KEY['cluster-manager.web_portal.default_log_level']['hidden'] is True

    service_key = 'virtual-desktop-controller.controller.autoscaling.max_capacity'
    assert service_key not in BY_KEY
    with pytest.raises(exceptions.SocaException, match='not in the settings catalog'):
        coerce_settings(
            'virtual-desktop-controller',
            {'controller': {'autoscaling': {'max_capacity': '4'}}},
        )


def test_removed_service_autoscaling_blocks_are_absent_and_refused():
    prefixes = (
        'cluster-manager.ec2.autoscaling.',
        'virtual-desktop-controller.controller.autoscaling.',
        'virtual-desktop-controller.dcv_broker.autoscaling.',
        'virtual-desktop-controller.dcv_connection_gateway.autoscaling.',
    )
    blocks = [
        [item for item in CATALOG if item['key'].startswith(prefix)]
        for prefix in prefixes
    ]
    assert blocks == [[], [], [], []]
    with pytest.raises(exceptions.SocaException, match='not in the settings catalog'):
        coerce_settings(
            'cluster-manager',
            {'ec2': {'autoscaling': {'instance_ami': 'ami-0123456789abcdef0'}}},
        )
    broker_table = BY_KEY[
        'virtual-desktop-controller.dcv_broker.dynamodb_table.autoscaling.enabled'
    ]
    assert broker_table['hidden'] is True
    assert broker_table['read_only'] is False


def test_removed_host_settings_have_no_residual_catalog_metadata():
    prefixes = (
        'cluster-manager.ec2.',
        'virtual-desktop-controller.controller.autoscaling.',
        'virtual-desktop-controller.dcv_broker.autoscaling.',
        'virtual-desktop-controller.dcv_connection_gateway.autoscaling.',
        'scheduler.ec2.',
    )
    removed_keys = {
        f'scheduler.{leaf}'
        for leaf in (
            'base_os',
            'instance_ami',
            'instance_type',
            'volume_size',
            'volume_type',
            'public',
        )
    }
    for metadata in (_LABELS, _READ_ONLY_KEYS, _HIDDEN_PREFIXES):
        assert not removed_keys.intersection(metadata)
        assert not [key for key in metadata if (key + '.').startswith(prefixes)]
    for leaf in (
        'enable_detailed_monitoring',
        'enable_termination_protection',
        'metadata_http_tokens',
    ):
        assert BY_KEY[f'directoryservice.ec2.{leaf}']['read_only'] is True
    assert 'directoryservice.ec2.enable_detailed_monitoring' in _LABELS


def test_opensearch_indices_remain_distinct_and_shards_are_read_only():
    jobs = BY_KEY['scheduler.opensearch.jobs_index.suffix']
    nodes = BY_KEY['scheduler.opensearch.jobs.index_suffix']
    assert jobs['label'] == 'Job index suffix'
    assert nodes['label'] == 'Node index suffix'
    assert jobs['section'] == nodes['section'] == 'Analytics'
    assert jobs['hidden'] is nodes['hidden'] is False
    for key in (
        'scheduler.opensearch.jobs.number_of_shards',
        'scheduler.opensearch.nodes.number_of_shards',
        'analytics.opensearch.default_number_of_shards',
    ):
        assert BY_KEY[key]['read_only'] is True


def test_misfiled_policy_and_limit_fields_have_curated_destinations():
    for key in (
        'scheduler.job_provisioning.max_nodes_per_job',
        'scheduler.job_provisioning.max_provisioning_retries',
        'scheduler.job_provisioning.held_job_expiry_days',
    ):
        assert BY_KEY[key]['section'] == 'Job limits and placement'
        assert BY_KEY[key]['advanced'] is False
    assert (
        BY_KEY['virtual-desktop-controller.controller.enforce_project_budgets'][
            'section'
        ]
        == 'Desktop policy'
    )


def test_reporting_group_default_and_normalized_collisions():
    key = 'identity-provider.cognito.operations_leads_group_name'
    assert BY_KEY[key]['validation']['required'] is True
    assert (
        coerce_value(BY_KEY[key], OPERATIONS_LEADS_GROUP_DEFAULT)
        == 'operations-leads-cluster-group'
    )
    values, effects = coerce_settings(
        'identity-provider',
        {'cognito': {'operations_leads_group_name': 'report-readers'}},
    )
    assert values == {'cognito': {'operations_leads_group_name': 'report-readers'}}
    assert effects == {'cognito.operations_leads_group_name': 'runtime'}

    for settings in (
        {'cognito': {'operations_leads_group_name': 'administrators'}},
        {
            'cognito': {
                'administrators_group_name': 'privileged',
                'managers_group_name': 'privileged-cluster-group',
            }
        },
    ):
        with pytest.raises(exceptions.SocaException):
            coerce_settings('identity-provider', settings)


def test_storage_expands_only_reviewed_fields_for_known_attachments():
    # A list remains compatible with callers that do not yet supply providers.
    catalog = settings_catalog(['archive', 'invalid.path'])
    key = 'shared-storage.archive.fsx_netapp_ontap.metrics.password_secret_arn'
    assert any(
        item['key'] == key and item['value_type'] == 'secret' for item in catalog
    )
    assert not any('invalid.path' in item['key'] for item in catalog)
    assert not any(item['key'].endswith('.file_system_id') for item in catalog)
    values, effects = coerce_settings(
        'shared-storage', {'archive': {'mount_dir': '/archive'}}, catalog
    )
    assert values['archive']['mount_dir'] == '/archive'
    assert effects == {'archive.mount_dir': 'deployment'}


def test_storage_provider_mapping_filters_each_attachment():
    catalog = settings_catalog(
        {
            'apps': 'efs',
            'data': 'fsx_lustre',
            'archive': 'fsx_netapp_ontap',
            'invalid.path': 'efs',
        }
    )
    keys = {item['key'] for item in catalog}
    assert 'shared-storage.apps.efs.throughput_mode' in keys
    assert not any(key.startswith('shared-storage.apps.fsx_lustre.') for key in keys)
    assert not any(
        key.startswith('shared-storage.apps.fsx_netapp_ontap.') for key in keys
    )
    assert 'shared-storage.data.fsx_lustre.storage_capacity' in keys
    assert not any(key.startswith('shared-storage.data.efs.') for key in keys)
    assert 'shared-storage.archive.fsx_netapp_ontap.metrics.password_secret_arn' in keys
    assert not any(key.startswith('shared-storage.archive.efs.') for key in keys)
    assert not any(key.startswith('shared-storage.archive.fsx_lustre.') for key in keys)
    assert not any('invalid.path' in key for key in keys)
    assert {
        item['section'] for item in catalog if item['module'] == 'shared-storage'
    } == {'File systems', 'Storage measurement'}


def make_api(module_name='cluster-manager'):
    config = Mock()
    config.get_config.return_value = ConfigFactory.from_dict(
        {'archive': {'provider': 'efs'}}
    )
    config.get_module_id.side_effect = lambda module: module
    app = SimpleNamespace(
        config=lambda: config,
        module_id=lambda: 'cluster-manager',
        get_cluster_module_info=lambda module: {'name': module_name},
    )
    api = ClusterSettingsAPI(app)
    return api, config


def invocation(module, settings):
    context = Mock()
    context.get_request_payload_as.return_value = UpdateModuleSettingsRequest(
        module_id=module, settings=settings
    )
    return context


def test_update_coerces_all_values_and_returns_effects():
    api, config = make_api()
    context = invocation(
        'cluster-manager',
        {
            'web_portal': {'title': 'Portal'},
            'logging': {'profile': 'console'},
            'cloudwatch_logs': {'enabled': 'false'},
        },
    )
    api.update_module_settings(context)
    assert config.db.sync_cluster_settings_in_db.call_args.kwargs == dict(
        overwrite=True,
        source='api',
        config_entries=[
            {'key': 'cluster-manager.web_portal.title', 'value': 'Portal'},
            {'key': 'cluster-manager.logging.profile', 'value': 'console'},
            {'key': 'cluster-manager.cloudwatch_logs.enabled', 'value': False},
        ],
    )
    assert context.success.call_args.args[0].effects == {
        'web_portal.title': 'runtime',
        'logging.profile': 'restart',
        'cloudwatch_logs.enabled': 'deployment',
    }


# only ideactl bootstrap writes this bucket rule, and it refuses 1 to 29: the portal must say so and refuse them too
@pytest.mark.parametrize(
    'days, accepted', [(0, True), (30, True), (400, True), (1, False), (29, False)]
)
def test_update_scheduler_log_archive_retention_is_applied_by_bootstrap(days, accepted):
    api, config = make_api('scheduler')
    context = invocation('scheduler-b', {'log_archive': {'s3_retention_days': days}})
    if not accepted:
        with pytest.raises(
            exceptions.SocaException, match='0 \\(keep forever\\) or at least 30'
        ):
            api.update_module_settings(context)
        config.db.sync_cluster_settings_in_db.assert_not_called()
        return
    api.update_module_settings(context)
    assert context.success.call_args.args[0].effects == {
        'log_archive.s3_retention_days': 'bootstrap'
    }
    assert (
        'ideactl bootstrap'
        in BY_KEY['scheduler.log_archive.s3_retention_days']['description']
    )


def test_update_validates_the_whole_request_before_writing():
    api, config = make_api()
    context = invocation(
        'cluster-manager',
        {'web_portal': {'title': 'Portal'}, 'server': {'port': 'invalid'}},
    )
    with pytest.raises(exceptions.SocaException):
        api.update_module_settings(context)
    config.db.sync_cluster_settings_in_db.assert_not_called()


def test_module_alias_uses_catalog_name_and_stores_deployed_id():
    api, config = make_api('virtual-desktop-controller')
    context = invocation('desktop-service', {'dcv_session': {'idle_timeout': '60'}})
    api.update_module_settings(context)
    assert config.db.sync_cluster_settings_in_db.call_args.kwargs['config_entries'] == [
        {'key': 'desktop-service.dcv_session.idle_timeout', 'value': 60}
    ]


def test_discovery_and_write_require_elevated_authorization():
    api, config = make_api()
    context = invocation('cluster-manager', {'web_portal': {'title': 'Portal'}})
    context.is_authorized.return_value = False
    for operation in (api.describe_settings_catalog, api.update_module_settings):
        with pytest.raises(exceptions.SocaException):
            operation(context)
    config.db.sync_cluster_settings_in_db.assert_not_called()


def test_discovery_dispatch_and_storage_extensions():
    api, _ = make_api()
    context = Mock(namespace='ClusterSettings.DescribeSettingsCatalog')
    api.invoke(context)
    result = context.success.call_args.args[0]
    assert any(
        item.key == 'shared-storage.archive.mount_options' for item in result.settings
    )


def test_existing_named_backup_rules_use_the_reviewed_rule_schema():
    catalog = settings_catalog(
        backup_rules={'cluster.backups.backup_plan.rules': ['weekly', 'invalid.path']}
    )
    key = 'cluster.backups.backup_plan.rules.weekly.delete_after_days'
    assert any(
        item['key'] == key and item['effect'] == 'deployment' for item in catalog
    )
    weekly = [item for item in catalog if '.rules.weekly.' in item['key']]
    assert len(weekly) == 5
    assert {item['section'] for item in weekly} == {'Backup policy'}
    assert not any('invalid.path' in item['key'] for item in catalog)
    values, _ = coerce_settings(
        'cluster',
        {
            'backups': {
                'backup_plan': {'rules': {'weekly': {'delete_after_days': '30'}}}
            }
        },
        catalog,
    )
    assert (
        values['backups']['backup_plan']['rules']['weekly']['delete_after_days'] == 30
    )


def test_storage_discovery_does_not_expand_generated_module_outputs():
    api, config = make_api()
    config.get_config.side_effect = lambda key, **kwargs: (
        ConfigFactory.from_dict(
            {
                'archive': {'provider': 'efs'},
                'security_group_id': 'generated',
                'deployment_id': 'generated',
            }
        )
        if key == 'shared-storage'
        else None
    )
    catalog = api.settings_catalog()
    assert any(item['key'] == 'shared-storage.archive.mount_dir' for item in catalog)
    assert not any(
        item['key'].startswith('shared-storage.security_group_id.') for item in catalog
    )
    assert not any(
        item['key'].startswith('shared-storage.deployment_id.') for item in catalog
    )


def test_ldap_options_cannot_contain_executable_expressions():
    definition = BY_KEY['directoryservice.ldap_options']
    assert coerce_value(definition, ["{'code': 1, 'value': 0}"]) == [
        "{'code': 1, 'value': 0}"
    ]
    with pytest.raises(exceptions.SocaException):
        coerce_value(definition, ['dict(code=1, value=0)'])


def test_update_rejects_non_object_settings_before_writing():
    api, config = make_api()
    for settings in (None, [], 'invalid', {'accounts': None}):
        with pytest.raises(exceptions.SocaException):
            api.update_module_settings(invocation('cluster-manager', settings))
    config.db.sync_cluster_settings_in_db.assert_not_called()


@pytest.mark.parametrize(
    'key',
    [
        'virtual-desktop-controller.dcv_session.provisioning_timeout_seconds',
        'scheduler.job_provisioning.stack_provisioning_timeout_seconds',
    ],
)
def test_provisioning_timeouts_keep_advanced_editors_and_consequences(key):
    entry = BY_KEY[key]
    assert entry['advanced'] is True
    assert entry['hidden'] is False
    assert entry['read_only'] is False
    assert entry['effect'] == 'runtime'
    assert 'seconds' in entry['description']
    assert 'terminat' in entry['description'].lower()
    assert 'fail' in entry['description'].lower()
    assert coerce_value(entry, '2400') == 2400


def test_general_cost_cards_and_estimation_editors():
    for section, prefix in (
        ('Cost header', 'cluster-manager.web_portal.cost_ticker.'),
        ('Dashboard link', 'cluster-manager.web_portal.custom_dashboard.'),
    ):
        entries = [item for item in CATALOG if item['key'].startswith(prefix)]
        assert entries
        assert all(
            item['section'] == section and item['group'] == 'general'
            for item in entries
        )
    assert (
        BY_KEY['cluster-manager.web_portal.cost_ticker.enabled']['description']
        == 'Shows each person their own spend at the top of every page.'
    )
    assert (
        'frame'
        in BY_KEY['cluster-manager.web_portal.custom_dashboard.enabled']['description']
    )
    assert 'cluster.aws.pricing_region' not in BY_KEY
    estimates = [
        item for item in CATALOG if item['key'].startswith('scheduler.cost_estimation.')
    ]
    assert len(estimates) == 6
    assert all(
        not item['hidden'] and not item['read_only'] and not item['advanced']
        for item in estimates
    )
    assert (
        BY_KEY['scheduler.cost_estimation.provisioned_iops']['value_type'] == 'number'
    )
    assert BY_KEY['cluster.administrator_email']['section'] == 'Regional defaults'
    assert (
        'initial administrator' in BY_KEY['cluster.administrator_email']['description']
    )


def test_collection_readers_and_advanced_controls():
    prefix = 'cluster-manager.metrics.cost.'
    entries = [item for item in CATALOG if item['key'].startswith(prefix)]
    assert {item['section'] for item in entries} == {'Collection'}
    assert BY_KEY[prefix + 'enabled']['effect'] == 'restart'
    assert all(
        item['effect'] == 'runtime'
        for item in entries
        if not item['key'].endswith('.enabled')
    )
    assert BY_KEY[prefix + 'by_account']['advanced']
    assert not BY_KEY[prefix + 'interval_hours']['advanced']
    assert (
        BY_KEY[prefix + 'interval_hours']['description']
        == 'How often the AWS bill is read.'
    )
    assert 'dogstatsd' in BY_KEY[prefix + 'enabled']['description']
    assert 'commercial' in BY_KEY[prefix + 'enabled']['description']
    assert 'replaces' in BY_KEY[prefix + 'lookback_days']['description']
    assert BY_KEY['cluster-manager.metrics.storage.enabled']['effect'] == 'restart'
    assert BY_KEY['cluster-manager.metrics.storage.interval_minutes']['advanced']
    assert BY_KEY['cluster-manager.metrics.storage.verify_tls']['advanced']


def test_installation_debris_hidden_and_consumer_policies_preserved():
    for prefix in (
        'global-settings.package_config.',
        'global-settings.gpu_settings.nvidia',
        'global-settings.gpu_settings.amd',
        'cluster-manager.cache.',
        'cluster-manager.task_manager.',
        'scheduler.endpoints.',
    ):
        entries = [item for item in CATALOG if item['key'].startswith(prefix)]
        assert entries and all(
            item['hidden'] and not item['read_only'] for item in entries
        )
        assert all(item['description'] for item in entries)
    for key, section in (
        ('global-settings.gpu_settings.instance_families', 'GPU policy'),
        ('global-settings.gpu_settings.fail_on_missing_driver', 'GPU policy'),
        ('virtual-desktop-controller.server.usb_remotization', 'Desktop policy'),
    ):
        item = BY_KEY[key]
        assert not item['hidden'] and not item['read_only']
        assert item['section'] == section


def test_named_storage_credentials_and_rule_labels_are_distinct():
    entries = settings_catalog(
        {'archive': 'fsx_netapp_ontap', 'apps': 'efs', 'data': 'fsx_lustre'},
        {'cluster.backups.backup_plan.rules': ['weekly']},
    )
    credentials = [
        item
        for item in entries
        if '.metrics.' in item['key'] and item['module'] == 'shared-storage'
    ]
    assert credentials
    assert all(
        item['key'].startswith('shared-storage.archive.fsx_netapp_ontap.')
        for item in credentials
    )
    assert all(
        item['section'] == 'Storage measurement' and 'archive' in item['label']
        for item in credentials
    )
    weekly = [item for item in entries if '.rules.weekly.' in item['key']]
    assert all('weekly' in item['label'] for item in weekly)
    assert len({item['label'] for item in weekly}) == len(weekly)


@pytest.mark.parametrize(
    'key,label',
    [
        ('cluster-manager.accounts.reconcile.enabled', 'Account synchronization'),
        ('cluster-manager.bedrock.enabled', 'Amazon Bedrock'),
        ('scheduler.bedrock.enabled', 'Bedrock for jobs'),
        ('virtual-desktop-controller.bedrock.enabled', 'Bedrock for desktops'),
        ('cluster-manager.bedrock.budgets.enabled', 'Budget enforcement'),
        ('cluster-manager.bedrock.usage.enabled', 'Bedrock usage collection'),
        ('cluster-manager.metrics.cost.enabled', 'Cost collection'),
        ('cluster-manager.metrics.storage.enabled', 'Storage measurement'),
        ('cluster-manager.notifications.email.enabled', 'Email notifications'),
        ('scheduler.notifications.enabled', 'Job notifications'),
        ('cluster.ses.enabled', 'Send email (Amazon SES)'),
        ('cluster.backups.enabled', 'Cluster backups'),
        ('virtual-desktop-controller.vdi_host_backup.enabled', 'Desktop backups'),
        ('cluster.load_balancers.external_alb.waf.enabled', 'Web application firewall'),
        (
            'cluster.load_balancers.external_alb.waf.bot_control.enabled',
            'Bot protection',
        ),
        (
            'cluster.network.vpc_interface_endpoints.logs.enabled',
            'CloudWatch Logs endpoint',
        ),
        (
            'cluster.network.vpc_interface_endpoints.monitoring.enabled',
            'CloudWatch monitoring endpoint',
        ),
        ('scheduler.provisioning_lifecycle_events.enabled', 'Job provisioning events'),
        (
            'virtual-desktop-controller.dcv_session.stopped_session_cleanup.enabled',
            'Stopped desktop cleanup',
        ),
        (
            'virtual-desktop-controller.dcv_broker.dynamodb_table.autoscaling.enabled',
            'Broker table autoscaling',
        ),
        ('analytics.opensearch.logging.app_log_enabled', 'OpenSearch application logs'),
        ('analytics.opensearch.logging.slow_index_log_enabled', 'Slow indexing logs'),
        ('analytics.opensearch.logging.slow_search_log_enabled', 'Slow search logs'),
        ('scheduler.efa.multi_rail_enabled', 'EFA multi-rail'),
    ],
)
def test_feature_switch_labels(key, label):
    assert BY_KEY[key]['label'] == label


def test_all_desktop_event_and_module_log_labels_survive():
    for event, label in NOTIFICATION_LABELS.items():
        if event.startswith('job_'):
            continue
        assert (
            BY_KEY[
                f'virtual-desktop-controller.dcv_session.notifications.{event}.enabled'
            ]['label']
            == label
        )
    for module, label in (
        ('cluster', 'Cluster'),
        ('cluster-manager', 'Cluster manager'),
        ('directoryservice', 'Directory'),
        ('scheduler', 'Scheduler'),
        ('virtual-desktop-controller', 'Desktop'),
    ):
        assert (
            BY_KEY[f'{module}.cloudwatch_logs.enabled']['label']
            == f'{label} CloudWatch logs'
        )


def test_certificate_controls_keep_read_only_context_in_network():
    for module in ('cluster-manager', 'scheduler', 'virtual-desktop-controller'):
        for leaf in ('enable_tls', 'tls_certificate_file', 'tls_key_file'):
            item = BY_KEY[f'{module}.server.{leaf}']
            assert item['read_only'] and not item['hidden']
            assert item['group'] == 'network'
            assert item['section'] == 'Load balancers and certificates'


def test_gpu_policy_has_one_destination_without_desktops():
    entries = [
        item
        for item in CATALOG
        if item['key']
        in (
            'global-settings.gpu_settings.instance_families',
            'global-settings.gpu_settings.fail_on_missing_driver',
        )
    ]
    assert len(entries) == 2
    assert all(
        item['group'] == 'general' and item['section'] == 'GPU policy'
        for item in entries
    )


def test_read_only_and_hidden_rows_are_refused_by_the_server():
    for module, settings in (
        ('identity-provider', {'cognito': {'removal_policy': 'DESTROY'}}),
        (
            'global-settings',
            {'package_config': {'aws_ssm': {'x86_64': 'https://example.invalid/ssm'}}},
        ),
        ('cluster-manager', {'server': {'port': '8443'}}),
    ):
        with pytest.raises(exceptions.SocaException, match='not editable'):
            coerce_settings(module, settings)


def test_group_names_and_iam_rows_need_an_administrator():
    from ideadatamodel import errorcodes

    for module, settings in (
        ('identity-provider', {'cognito': {'administrators_group_name': 'mine'}}),
        ('cluster', {'iam': {'compute_node_iam_policy_arns': []}}),
        ('directoryservice', {'sudoers': {'group_name': 'hpc-admins'}}),
        ('directoryservice', {'ldap_connection_uri': 'ldap://example.invalid'}),
    ):
        api, config = make_api(module)
        context = invocation(module, settings)
        context.is_administrator.return_value = False
        with pytest.raises(exceptions.SocaException) as denied:
            api.update_module_settings(context)
        assert denied.value.error_code == errorcodes.UNAUTHORIZED_ACCESS
        config.db.sync_cluster_settings_in_db.assert_not_called()

    api, config = make_api('cluster')
    context = invocation('cluster', {'iam': {'compute_node_iam_policy_arns': []}})
    context.is_administrator.return_value = True
    api.update_module_settings(context)
    config.db.sync_cluster_settings_in_db.assert_called_once()


def test_sudo_group_name_takes_only_a_plain_group_name():
    # the value is pasted into the host join script, which quotes it and escapes its
    # spaces: a shell character, a doubled or edge space is refused
    for value in ('admins;id', '', ' admins', 'Domain  Users', 'admins "x"'):
        with pytest.raises(exceptions.SocaException):
            coerce_settings('directoryservice', {'sudoers': {'group_name': value}})
    for value in ('hpc-admins', 'AWS Delegated Administrators', 'Domain Users'):
        values, _ = coerce_settings(
            'directoryservice', {'sudoers': {'group_name': value}}
        )
        assert values['sudoers']['group_name'] == value


def test_blank_list_items_are_dropped():
    values, _ = coerce_settings(
        'cluster-manager', {'bedrock': {'model_ids': ['anthropic.a', '', '  ']}}
    )
    assert values['bedrock']['model_ids'] == ['anthropic.a']


def test_scheduler_iam_policy_rows_without_a_reader_are_hidden():
    for key in (
        'scheduler.compute_node_iam_policy_arns',
        'scheduler.scheduler_iam_policy_arns',
    ):
        assert BY_KEY[key]['hidden'] is True
    for key in (
        'cluster.iam.compute_node_iam_policy_arns',
        'cluster.iam.scheduler_iam_policy_arns',
    ):
        assert BY_KEY[key]['hidden'] is False


def test_application_logging_settings_are_restart_enums_and_datadog_is_deployment():
    keys = (
        'cluster.logging.default_log_level',
        'cluster-manager.logging.default_log_level',
        'scheduler.logging.default_log_level',
        'virtual-desktop-controller.logging.default_log_level',
    )
    for key in keys:
        setting = BY_KEY[key]
        assert setting['effect'] == 'restart'
        assert setting['section'] == 'Logs'
        assert setting['choices'] == ['DEBUG', 'INFO', 'WARNING', 'ERROR', 'CRITICAL']
        assert coerce_value(setting, 'DEBUG') == 'DEBUG'
    assert BY_KEY['cluster.logging.default_log_level']['module'] == 'cluster'
    assert BY_KEY['cluster.logging.default_log_level']['hidden'] is False
    assert 'logging.default_log_level' not in BY_KEY
    assert 'bastion-host.logging.default_log_level' not in BY_KEY
    setting = BY_KEY['ecs.datadog.logs_enabled']
    assert setting['effect'] == 'deployment'
    assert setting['section'] == 'Logs'
    assert coerce_value(setting, False) is False


@pytest.mark.parametrize('value', [0, '0', -0.1, 1.51, '2'])
def test_compute_rate_multiplier_refuses_values_the_runtime_would_ignore(value):
    setting = BY_KEY['cluster.costs.compute_rate_multiplier']
    with pytest.raises(exceptions.SocaException):
        coerce_value(setting, value)


@pytest.mark.parametrize('value,expected', [(0.72, 0.72), ('1.5', 1.5), (1, 1)])
def test_compute_rate_multiplier_accepts_valid_rates(value, expected):
    setting = BY_KEY['cluster.costs.compute_rate_multiplier']
    assert coerce_value(setting, value) == expected


def test_terminal_controls_are_discoverable_and_writable():
    values = {
        'enabled': False,
        'idle_timeout_seconds': 60,
        'max_duration_seconds': 600,
        'max_sessions_per_user': 10,
    }
    for name in values:
        setting = BY_KEY['cluster-manager.web_terminal.' + name]
        assert not setting['hidden'] and not setting['read_only']
        assert setting['effect'] == 'runtime'
        assert setting['section'] == 'Portal'
    result, _ = coerce_settings('cluster-manager', {'web_terminal': values})
    assert result == {'web_terminal': values}
    api = object.__new__(ClusterSettingsAPI)
    api.catalog_module_name = lambda module: module
    api.settings_catalog = lambda: CATALOG
    api.validate_settings_allowed('cluster-manager', result)
    with pytest.raises(exceptions.SocaException):
        api.validate_settings_allowed(
            'cluster-manager', {'web_terminal': {'ca_public_key': 'key'}}
        )
    with pytest.raises(exceptions.SocaException):
        coerce_settings('cluster-manager', {'web_terminal': {'ca_public_key': 'key'}})


@pytest.mark.parametrize(
    'name,value',
    [
        ('max_sessions_per_user', 0),
        ('max_sessions_per_user', 11),
        ('idle_timeout_seconds', 0),
        ('max_duration_seconds', -1),
    ],
)
def test_terminal_controls_reject_out_of_range_values(name, value):
    with pytest.raises(exceptions.SocaException):
        coerce_value(BY_KEY['cluster-manager.web_terminal.' + name], value)


def test_retired_host_package_settings_are_not_offered_or_writable():
    prefixes = tuple(
        'global-settings.package_config.' + name
        for name in ('nodejs.', 'python.', 'putty.', 'openmpi.', 'linux_packages.putty')
    )
    assert not [key for key in BY_KEY if key.startswith(prefixes)]
    for package in ('nodejs', 'python', 'putty', 'openmpi'):
        with pytest.raises(
            exceptions.SocaException, match='not in the settings catalog'
        ):
            coerce_settings(
                'global-settings', {'package_config': {package: {'version': '1'}}}
            )


def test_scratch_cleanup_settings_are_editable_at_runtime_and_bounded():
    keys = [key for key in BY_KEY if key.startswith('scheduler.scratch_cleanup.')]
    assert len(keys) == 10
    for key in keys:
        item = BY_KEY[key]
        assert item['section'] == 'Scratch cleanup'
        assert item['effect'] == 'runtime'
        assert not item['hidden'] and not item['read_only']
    for leaf in ('max_run_bytes_percent', 'max_run_share_percent'):
        rule = BY_KEY[f'scheduler.scratch_cleanup.{leaf}']['validation']
        assert (rule['minimum'], rule['maximum']) == (1, 100)
    for leaf in ('success_retention_days', 'failed_retention_days'):
        rule = BY_KEY[f'scheduler.scratch_cleanup.{leaf}']['validation']
        assert rule['minimum'] == 14
    rule = BY_KEY['scheduler.scratch_cleanup.digest_weekday']['validation']
    assert (rule['minimum'], rule['maximum']) == (0, 6)


# every host's root bootstrap renders these: only forms that stay plain words there
@pytest.mark.parametrize(
    'leaf, value',
    [
        ('mount_dir', '/data'),
        ('mount_dir', '/data/home'),
        ('mount_dir', '/scratch-lustre'),
        ('mount_dir', '/opt/software'),
        (
            'mount_options',
            'nfs4 nfsvers=4.1,rsize=1048576,wsize=1048576,hard,timeo=600,retrans=2,noresvport 0 0',
        ),
        ('mount_options', 'efs _netdev,noresvport,tls,iam 0 0'),
        ('mount_options', 'lustre defaults,noatime,flock,_netdev 0 0'),
        ('mount_options', ''),
        ('mount_drive', 'Z'),
    ],
)
def test_storage_mount_settings_keep_their_usual_forms(leaf, value):
    values, _ = coerce_settings(
        'shared-storage', {'archive': {leaf: value}}, settings_catalog(['archive'])
    )
    assert values['archive'][leaf] == value


@pytest.mark.parametrize(
    'leaf, value',
    [
        ('mount_dir', '/data"marker'),
        ('mount_dir', '/data marker'),
        ('mount_dir', '/data/$marker'),
        ('mount_dir', '/data/../marker'),
        ('mount_dir', 'data'),
        ('mount_dir', '/'),
        ('mount_dir', '/etc'),
        ('mount_dir', '/etc/marker'),
        ('mount_dir', '/usr/local/bin'),
        ('mount_dir', '/root'),
        ('mount_dir', '/opt'),
        # the first field is the file system type: options alone make no fstab entry
        ('mount_options', 'defaults'),
        ('mount_options', 'defaults"marker'),
        ('mount_options', 'defaults;marker'),
        ('mount_options', 'defaults,$marker'),
        ('mount_options', 'defaults\nmarker'),
        ('mount_options', 'nfs4  defaults 0 0'),
        ('mount_options', 'nfs4 defaults 0 0 marker'),
        ('mount_drive', 'Z:'),
        ('mount_drive', "Z'"),
    ],
)
def test_storage_mount_settings_refuse_other_forms(leaf, value):
    with pytest.raises(exceptions.SocaException):
        coerce_settings(
            'shared-storage', {'archive': {leaf: value}}, settings_catalog(['archive'])
        )


@pytest.mark.parametrize('value', ['/scratch', '/root/marker', '/scratch"marker'])
def test_scratch_mount_points_use_the_same_directory_rule(value):
    setting = BY_KEY['scheduler.scratch_storage.ebs.mount_point']
    if value == '/scratch':
        assert coerce_value(setting, value) == value
        return
    with pytest.raises(exceptions.SocaException):
        coerce_value(setting, value)


@pytest.mark.parametrize('leaf', ['administrators_group_name', 'managers_group_name'])
def test_the_administrators_and_managers_group_names_are_not_editable(leaf):
    with pytest.raises(exceptions.SocaException, match='is not editable'):
        coerce_settings('identity-provider', {'cognito': {leaf: 'renamed-marker'}})


def storage_config(**storage):
    config = Mock()
    config.get_config.side_effect = lambda key, default=None: (
        ConfigFactory.from_dict(storage) if key == 'shared-storage' else default
    )
    return config


@pytest.mark.parametrize('point', ['/apps', '/apps/scratch', '/data/home'])
def test_scratch_cannot_mount_on_or_under_shared_storage(point):
    config = storage_config(apps={'mount_dir': '/apps'}, data={'mount_dir': '/data'})
    with pytest.raises(exceptions.SocaException, match='shared storage mount'):
        coerce_settings(
            'scheduler',
            {'scratch_storage': {'ebs': {'mount_point': point}}},
            config=config,
        )
    values, _ = coerce_settings(
        'scheduler',
        {'scratch_storage': {'ebs': {'mount_point': '/scratch'}}},
        config=config,
    )
    assert values['scratch_storage']['ebs']['mount_point'] == '/scratch'


def test_stored_storage_values_the_rules_refuse_are_named():
    from ideaclustermanager.app.settings_catalog import stored_storage_refusals

    config = storage_config(
        tools={'mount_dir': '/usr/local', 'provider': 'efs'},
        data={'mount_dir': '/data', 'mount_options': 'nfs4 defaults 0 0'},
    )
    refused = stored_storage_refusals(config, settings_catalog(['tools', 'data']))
    assert [key for key, _ in refused] == ['shared-storage.tools.mount_dir']


@pytest.mark.parametrize('leaf', ['logs_directory', 'default_log_file_name'])
def test_cluster_manager_log_location_is_not_editable(leaf):
    with pytest.raises(exceptions.SocaException, match='is not editable'):
        coerce_settings('cluster-manager', {'logging': {leaf: '/marker'}})
    assert coerce_settings('cluster-manager', {'logging': {'profile': 'console'}})


@pytest.mark.parametrize(
    'leaf, good, bad',
    [
        ('https_proxy', 'http://proxy.example.invalid:3128', 'http://marker"x'),
        ('https_proxy', 'https://user@[fd00::1]:8080/', 'http://marker x'),
        ('no_proxy', '127.0.0.1,.example.invalid,10.0.0.0/16', 'localhost;marker'),
        ('no_proxy', 'localhost', 'localhost,$marker'),
    ],
)
def test_proxy_settings_take_plain_url_and_host_characters(leaf, good, bad):
    assert coerce_settings('cluster', {'network': {leaf: good}})[0] == {
        'network': {leaf: good}
    }
    assert coerce_settings('cluster', {'network': {leaf: ''}})
    with pytest.raises(exceptions.SocaException):
        coerce_settings('cluster', {'network': {leaf: bad}})


@pytest.mark.parametrize(
    'value, accepted',
    [
        ('', True),
        ('a' * 64, True),
        ('A' * 64, True),
        (' ' + 'a' * 64 + ' ', True),
        ('a' * 63, False),
        ('g' * 64, False),
    ],
)
def test_the_bastion_site_hook_checksum_is_empty_or_a_sha256(value, accepted):
    setting = BY_KEY['bastion-host.site_hook_sha256']
    assert not setting['read_only'] and not setting['hidden']
    # the bastion skips a mismatched hook, unlike the other hosts
    assert 'skips the hook' in setting['description']
    assert 'the hook is skipped' in setting['description']
    if accepted:
        assert coerce_value(setting, value) == value.strip().lower()
    else:
        with pytest.raises(exceptions.SocaException):
            coerce_value(setting, value)


@pytest.mark.parametrize(
    'key',
    [
        'scheduler.compute_node_site_hook_sha256',
        'scheduler.ami_builder_site_hook_sha256',
        'virtual-desktop-controller.dcv_host_site_hook_sha256',
        'virtual-desktop-controller.ami_builder_site_hook_sha256',
    ],
)
@pytest.mark.parametrize(
    'value, accepted',
    [
        ('', True),
        ('b' * 64, True),
        ('B' * 64, True),
        ('  ' + 'b' * 64 + '\n', True),
        ('b' * 65, False),
        ('x' * 64, False),
    ],
)
def test_host_site_hook_checksums_are_empty_or_a_sha256(key, value, accepted):
    setting = BY_KEY[key]
    assert not setting['read_only'] and not setting['hidden']
    description = setting['description']
    # empty runs the hook unchecked with a warning; a mismatch stops these hosts
    assert 'runs unchecked' in description and 'warning' in description
    assert 'stops' in description and 'every edit' in description
    assert 'runs none' not in description
    if accepted:
        assert coerce_value(setting, value) == value.strip().lower()
    else:
        with pytest.raises(exceptions.SocaException):
            coerce_value(setting, value)


@pytest.mark.parametrize('days, accepted', [(30, True), (365, True), (366, False)])
def test_the_desktop_cleanup_warning_window_stays_within_the_receipts_life(
    days, accepted
):
    setting = BY_KEY[
        'virtual-desktop-controller.dcv_session.stopped_session_cleanup.warn_days_before'
    ]
    if accepted:
        assert coerce_value(setting, days) == days
    else:
        with pytest.raises(exceptions.SocaException):
            coerce_value(setting, days)


def test_image_builder_types_are_saved_per_architecture():
    values, effects = coerce_settings(
        'virtual-desktop-controller',
        {
            'software_stacks': {
                'image_pipeline': {
                    'builder_instance_types': {
                        'x86_64': 'c7i.4xlarge',
                        'arm64': '',
                    }
                }
            }
        },
    )
    types = values['software_stacks']['image_pipeline']['builder_instance_types']
    assert types == {'x86_64': 'c7i.4xlarge', 'arm64': ''}
    assert set(effects.values()) == {'runtime'}


@pytest.mark.parametrize(
    'architecture, value, reason',
    [
        ('x86_64', 'c8g.4xlarge', 'c8g.4xlarge is arm64'),
        ('arm64', 'c7i.4xlarge', 'c7i.4xlarge is x86_64'),
        ('x86_64', 'c7i.16xlarge', 'must be one of'),
        ('x86_64', 'g4dn.xlarge', 'must be one of'),
    ],
)
def test_image_builder_types_refuse_the_other_architecture(architecture, value, reason):
    with pytest.raises(exceptions.SocaException) as raised:
        coerce_settings(
            'virtual-desktop-controller',
            {
                'software_stacks': {
                    'image_pipeline': {'builder_instance_types': {architecture: value}}
                }
            },
        )
    assert reason in raised.value.message
