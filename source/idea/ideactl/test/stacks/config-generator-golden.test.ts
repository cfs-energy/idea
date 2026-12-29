/**
 * Golden checks for the config generator.
 *
 * Layer D: the runtime-read inventory, expanded to concrete keys and split into the branch that
 * produces each one. Every key of a selected branch has to exist in the generated output and no
 * key of an unselected branch may, so the list cannot be padded with keys the generator happens
 * to emit. It runs against the committed sample cluster and against every synthetic case with the
 * full module set.
 */

import * as yaml from 'js-yaml';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  flattenConfigDir,
  generateConfig,
  generateConfigFromTemplates,
  readConfigFromFiles,
} from '../../src/config/generator.ts';
import { buildContext, loadValuesFile, type UserValues } from '../../src/config/values.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const sampleValues = fileURLToPath(new URL('../fixtures/sample-cluster/values.yml', import.meta.url));
const syntheticDir = join(here, 'synthetic');
function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'ideactl-golden-'));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf-8'));
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/**
 * The runtime-read inventory, expanded to concrete keys: `all` is required of every
 * generated tree, the other groups only of the branch named by `selectedGroups`. A group that is
 * not selected must produce none of its keys, so the branch mapping is checked in both directions.
 */
type RuntimeKeys = Record<string, string[]>;

const RUNTIME_KEY_GROUPS = [
  'all',
  'newVpc',
  'existingVpc',
  'efsApps',
  'efsData',
  'metricsCloudwatch',
  'metricsDogstatsd',
  'metricsPrometheus',
  'metricsAmp',
  'dsActiveDirectory',
  'dsActiveDirectoryNew',
  'dsOpenldap',
  'opensearchManaged',
];

function readRuntimeKeys(file: string): RuntimeKeys {
  const value: unknown = readJson(file);
  assert.ok(isRecord(value), `${file} must contain an object`);
  assert.deepStrictEqual(
    Object.keys(value).sort(),
    [...RUNTIME_KEY_GROUPS].sort(),
    `${file} must hold exactly the known branch groups`,
  );
  const keys: RuntimeKeys = {};
  for (const group of RUNTIME_KEY_GROUPS) {
    const entry: unknown = value[group];
    assert.ok(isStringArray(entry), `${file}.${group} must be an array of strings`);
    keys[group] = entry;
  }
  return keys;
}

const METRICS_GROUPS: Record<string, string> = {
  cloudwatch: 'metricsCloudwatch',
  dogstatsd: 'metricsDogstatsd',
  prometheus: 'metricsPrometheus',
  amazon_managed_prometheus: 'metricsAmp',
};

/** Which branch groups the generated tree took, read back from the tree itself. */
function selectedGroups(flat: Record<string, unknown>): string[] {
  const groups = ['all'];
  groups.push(flat['cluster.network.use_existing_vpc'] === true ? 'existingVpc' : 'newVpc');
  for (const scope of ['apps', 'data'] as const) {
    const managedEfs =
      flat[`shared-storage.${scope}.provider`] === 'efs' &&
      flat[`shared-storage.${scope}.efs.use_existing_fs`] !== true;
    if (managedEfs) groups.push(scope === 'apps' ? 'efsApps' : 'efsData');
  }
  const provider = flat['metrics.provider'];
  if (typeof provider === 'string' && provider in METRICS_GROUPS) {
    groups.push(METRICS_GROUPS[provider] as string);
  }
  if (flat['directoryservice.provider'] === 'openldap') groups.push('dsOpenldap');
  else {
    groups.push('dsActiveDirectory');
    if (flat['directoryservice.root_credentials_provided'] !== true) {
      groups.push('dsActiveDirectoryNew');
    }
  }
  if (flat['analytics.opensearch.use_existing'] !== true) groups.push('opensearchManaged');
  return groups;
}

/**
 * Every runtime key of the selected branches exists, and no key of an unselected branch does.
 * Keys are scoped to the modules the tree actually contains, so a case with fewer modules is
 * still checked against every key its own modules must produce.
 */
function checkRuntimeKeys(label: string, flat: Record<string, unknown>, keys: RuntimeKeys): void {
  const selected = selectedGroups(flat);
  const required = selected.flatMap((group) => keys[group] as string[]);
  const requiredSet = new Set(required);
  const forbidden = RUNTIME_KEY_GROUPS.filter((group) => !selected.includes(group))
    .flatMap((group) => keys[group] as string[])
    .filter((key) => !requiredSet.has(key));
  const missing = required.filter((key) => !(key in flat));
  const unexpected = forbidden.filter((key) => key in flat);
  console.log(
    `${label}: ${required.length} runtime keys checked ` +
    `(${selected.slice(1).join('+') || 'base'}), ${missing.length} missing, ` +
    `${unexpected.length} from an unselected branch`,
  );
  assert.deepStrictEqual(missing, [], `${label}: runtime keys missing from the generated config`);
  assert.deepStrictEqual(unexpected, [], `${label}: keys produced by an unselected branch`);
}

function loadYamlFile(file: string): Record<string, unknown> {
  return (yaml.load(readFileSync(file, 'utf-8'), { schema: yaml.CORE_SCHEMA }) ?? {}) as Record<
    string,
    unknown
  >;
}

/** A synthetic case is its own file merged over base.yml, one branch at a time. */
function syntheticValues(caseFile: string): UserValues {
  return { ...loadYamlFile(join(syntheticDir, 'base.yml')), ...loadYamlFile(caseFile) };
}

function syntheticCases(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.yml') && name !== 'base.yml')
    .sort();
}

const runtimeKeys = readRuntimeKeys(join(here, 'runtime-keys.json'));

describe('layer D: every template-produced key the runtime reads is generated', () => {
  it('holds the runtime-read inventory, expanded to concrete keys', () => {
    // The inventory counts key patterns: `<app>.server.port` is one entry there and three keys here, as are
    // `<day>`, `<state>`, `<os>`, `<family>` and the `<module>.module_id` mappings.
    const distinct = new Set(RUNTIME_KEY_GROUPS.flatMap((group) => runtimeKeys[group] as string[]));
    assert.equal(distinct.size, 644);
    // Spot-check expanded key identities.
    for (const key of [
      'global-settings.module_sets.default.virtual-desktop-controller.module_id',
      'global-settings.gpu_settings.nvidia_public_driver_versions.production_version',
      'global-settings.package_config.linux_packages.system',
      'vdc.dcv_session.schedule.sunday.shut_down_time',
      'vdc.dcv_session.working_hours.start_up_time',
      'vdc.vdi_host_backup.backup_plan.rules.default.schedule_expression',
      'cluster.backups.backup_vault.allow_manual_delete',
      'cluster.logging.profiles.production.loggers.app.level',
      'cluster-manager.accounts.reconcile.reenable',
    ]) {
      assert.ok(runtimeKeys.all?.includes(key), `runtime-keys.json is missing ${key}`);
    }
  });
  it('the sample cluster', () => {
    const outDir = tempDir();
    generateConfig(sampleValues, outDir);
    const flat = flattenConfigDir(outDir);
    checkRuntimeKeys('sample cluster', flat, runtimeKeys);
    assert.equal(flat['cluster-manager.accounts.reconcile.reenable'], true);
  });
});

/** Every module in `values.yml`'s optional set enabled, plus the container module the generator always adds; the layer-D inventory assumes this shape. */
const FULL_MODULE_COUNT = 12;

interface SyntheticExpectation {
  modules: number;
  present: Record<string, unknown>;
  absent: string[];
}

const syntheticExpectations: Record<string, SyntheticExpectation> = {
  'activedirectory-existing.yml': {
    modules: 12,
    present: {
      'cluster.network.use_existing_vpc': true,
      'directoryservice.provider': 'activedirectory',
      'directoryservice.root_credentials_provided': true,
    },
    absent: ['directoryservice.ad_edition'],
  },
  'alb-acm-certificate.yml': {
    modules: 12,
    present: {
      'cluster.load_balancers.external_alb.certificates.provided': true,
      'cluster.load_balancers.external_alb.certificates.custom_dns_name': 'idea.example.invalid',
    },
    absent: [],
  },
  'alb-private.yml': {
    modules: 12,
    present: {
      'cluster.load_balancers.external_alb.public': false,
      'cluster.load_balancers.external_alb.waf.enabled': false,
      'bastion-host.public': false,
    },
    absent: [],
  },
  'base-os-rhel9.yml': {
    modules: 12,
    present: {
      'scheduler.compute_node_os': 'rhel9',
    },
    absent: [],
  },
  'base-os-rhel10.yml': {
    modules: 12,
    present: {
      'scheduler.compute_node_os': 'rhel10',
    },
    absent: [],
  },
  'base-os-rocky10.yml': {
    modules: 12,
    present: {
      'scheduler.compute_node_os': 'rocky10',
    },
    absent: [],
  },
  'existing-apps-fs.yml': {
    modules: 12,
    present: {
      'cluster.network.use_existing_vpc': true,
      'shared-storage.apps.efs.use_existing_fs': true,
    },
    absent: ['shared-storage.apps.efs.performance_mode'],
  },
  'existing-opensearch.yml': {
    modules: 12,
    present: {
      'analytics.opensearch.use_existing': true,
      'analytics.opensearch.domain_vpc_endpoint_url': 'vpc-idea-test1.us-east-2.es.amazonaws.com',
    },
    absent: ['analytics.opensearch.data_nodes'],
  },
  'fsx-lustre-apps.yml': {
    modules: 12,
    present: {
      'shared-storage.apps.provider': 'fsx_lustre',
      'shared-storage.apps.fsx_lustre.storage_type': 'SSD',
      'shared-storage.apps.fsx_lustre.storage_capacity': 1200,
    },
    absent: ['shared-storage.apps.efs.performance_mode'],
  },
  'gateway-certificate.yml': {
    modules: 12,
    present: {
      'vdc.dcv_connection_gateway.certificate.provided': true,
      'vdc.dcv_connection_gateway.certificate.custom_dns_name': 'gateway.example.invalid',
      'vdc.dcv_session.quic_support': true,
    },
    absent: [],
  },
  'kms-customer-managed.yml': {
    modules: 12,
    present: {
      'cluster.kms.key_type': 'customer-managed',
      'analytics.kinesis.kms_key_id': '00000000-1111-2222-3333-444444444444',
      'shared-storage.data.efs.kms_key_id': '00000000-1111-2222-3333-444444444444',
    },
    absent: [],
  },
  'metrics-amp.yml': {
    modules: 12,
    present: {
      'metrics.provider': 'amazon_managed_prometheus',
      'metrics.amazon_managed_prometheus.workspace_name': 'idea-test1-workspace',
      'metrics.prometheus.remote_write.url': null,
    },
    absent: ['metrics.cloudwatch.dashboard_name'],
  },
  'metrics-dogstatsd.yml': {
    modules: 12,
    present: {
      'metrics.provider': 'dogstatsd',
      'metrics.dogstatsd.url': 'unix:///var/run/datadog/dsd.socket',
    },
    absent: ['metrics.cloudwatch.dashboard_name'],
  },
  'metrics-prometheus.yml': {
    modules: 12,
    present: {
      'metrics.provider': 'prometheus',
      'metrics.prometheus.remote_write.url': 'https://prometheus.example.invalid/api/v1/write',
      'global-settings.package_config.prometheus.installer.linux.x86_64':
        'https://github.com/prometheus/prometheus/releases/download/v2.53.5/prometheus-2.53.5.linux-amd64.tar.gz',
    },
    absent: ['metrics.cloudwatch.dashboard_name'],
  },
  'no-optional-modules.yml': {
    modules: 8,
    present: { 'cluster.cluster_name': 'idea-test1' },
    absent: ['metrics.provider', 'scheduler.provider', 'vdc.dcv_session.idle_timeout'],
  },
  'openldap.yml': {
    modules: 12,
    present: {
      'directoryservice.provider': 'openldap',
      'directoryservice.hostname': 'openldap.idea-test1.us-east-2.local',
      'directoryservice.ec2.metadata_http_tokens': 'required',
    },
    absent: ['directoryservice.ad_edition'],
  },
  'vpc-endpoints-existing-vpc.yml': {
    modules: 12,
    present: {
      'cluster.network.use_existing_vpc': true,
      'cluster.network.use_vpc_endpoints': true,
      'cluster.network.vpc_gateway_endpoints': [],
      'cluster.network.vpc_interface_endpoints': null,
    },
    absent: ['cluster.network.vpc_cidr_block'],
  },
};

/** The unmodified base overlay, so a case's expectations can be proved branch-specific. */
function baselineFlat(): Record<string, unknown> {
  const outDir = tempDir();
  generateConfigFromTemplates(syntheticValues(join(syntheticDir, 'base.yml')), outDir);
  return flattenConfigDir(outDir);
}

describe('synthetic branches render', () => {
  const baseline = baselineFlat();
  for (const caseFile of syntheticCases(syntheticDir)) {
    it(caseFile, () => {
      const outDir = tempDir();
      if (caseFile === 'fsx-lustre-apps.yml') {
        // Lustre for apps or data is refused at generation; it remains for job scratch
        assert.throws(() => generateConfigFromTemplates(syntheticValues(join(syntheticDir, caseFile)), outDir), /not supported for the apps storage/);
        return;
      }
      const modules = generateConfigFromTemplates(
        syntheticValues(join(syntheticDir, caseFile)),
        outDir,
      );
      const flat = flattenConfigDir(outDir);
      console.log(`${caseFile}: ${modules.length} modules, ${Object.keys(flat).length} keys`);
      const expected = syntheticExpectations[caseFile];
      assert.ok(expected !== undefined, `no expectation for ${caseFile}`);
      assert.equal(modules.length, expected.modules);
      for (const [key, value] of Object.entries(expected.present)) {
        assert.deepStrictEqual(flat[key], value, `${caseFile}: ${key}`);
      }
      for (const key of expected.absent) {
        assert.ok(!(key in flat), `${caseFile}: ${key} must be absent`);
      }
      // A case that only asserts values the baseline already produces asserts nothing about its
      // own branch, so at least one assertion has to disagree with the baseline output.
      const distinguishing = [
        ...Object.entries(expected.present)
          .filter(([key, value]) => JSON.stringify(baseline[key]) !== JSON.stringify(value))
          .map(([key]) => key),
        ...expected.absent.filter((key) => key in baseline),
      ];
      assert.ok(
        distinguishing.length > 0,
        `${caseFile}: every assertion also holds for base.yml - assert a value ` +
        'only this branch produces',
      );
      // The layer-D inventory is scoped to a full module set; the reduced case is covered by its
      // own module count and absence assertions.
      if (expected.modules === FULL_MODULE_COUNT) checkRuntimeKeys(caseFile, flat, runtimeKeys);
    });
  }
});

const VALUES_SOURCE = fileURLToPath(new URL('../../src/config/values.ts', import.meta.url));
const BASE_YAML = readFileSync(join(syntheticDir, 'base.yml'), 'utf-8');

/**
 * Run a values.ts number parser from the product source. The functions are not exported, and
 * `new Function` does not strip types, so only the signature annotations are removed.
 */
function productNumberParser(name: string): (text: string) => number | undefined {
  const source = readFileSync(VALUES_SOURCE, 'utf-8');
  const header = `function ${name}(text: string): number | undefined {`;
  const start = source.indexOf(header);
  assert.notEqual(start, -1, `values.ts must define ${name}`);
  let depth = 0;
  let end = -1;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  assert.ok(end > start, `values.ts ${name} body must close`);
  const runnable = source.slice(start, end).replace(
    `function ${name}(text: string): number | undefined`,
    `function ${name}(text)`,
  );
  return new Function(`${runnable}; return ${name};`)() as (text: string) => number | undefined;
}

/**
 * base.yml with the overlay's top-level keys replaced, written out and read back through the real
 * loader - the scalar rules under test live there, so an overlay merged as JavaScript would not
 * exercise them. (js-yaml rejects a duplicated mapping key, so the base entry has to go.)
 */
function valuesFromYaml(overlay: string): UserValues {
  const replaced = new Set([...overlay.matchAll(/^([^\s#][^:]*):/gm)].map((match) => match[1]));
  const kept: string[] = [];
  let dropping = false;
  for (const line of BASE_YAML.split('\n')) {
    const key = /^([^\s#][^:]*):/.exec(line)?.[1];
    if (key !== undefined) dropping = replaced.has(key);
    else if (!/^\s/.test(line)) dropping = false;
    if (!dropping) kept.push(line);
  }
  const file = join(tempDir(), 'values.yml');
  writeFileSync(file, `${kept.join('\n')}\n${overlay}`);
  return loadValuesFile(file);
}

describe('values coercion matches Python', () => {
  it('uses the default for a non-integral boolean scalar', () => {
    const values = { ...syntheticValues(join(syntheticDir, 'base.yml')), use_existing_vpc: 0.5 };
    const context = buildContext(values);
    assert.equal(context.use_existing_vpc, false);
    assert.equal(context.vpc_cidr_block, '203.0.113.0/24');
  });

  it('treats an integral YAML float as a float, not an int', () => {
    // model_utils.get_as_bool: isinstance(1.0, int) is False, so the default wins.
    const context = buildContext(valuesFromYaml('use_existing_vpc: 1.0\n'));
    assert.equal(context.use_existing_vpc, false);
    assert.equal(context.vpc_cidr_block, '203.0.113.0/24');
  });

  it('resolves the YAML 1.1 boolean scalars PyYAML resolves', () => {
    const context = buildContext(
      valuesFromYaml('alb_public: off\ndcv_session_quic_support: on\n'),
    );
    assert.equal(context.alb_public, false);
    assert.equal(context.dcv_session_quic_support, true);
  });

  it('stringifies non-strings with Python str()', () => {
    const context = buildContext(
      valuesFromYaml('administrator_username:\n  - foo\n  - bar\n'),
    );
    assert.equal(context.administrator_username, "['foo', 'bar']");
  });

  it('keeps a boolean as a boolean where Python reads an int', () => {
    // bool is a subclass of int, so get_as_int returns it unchanged.
    const context = buildContext(valuesFromYaml('volume_size: true\n'));
    assert.equal(context.volume_size, true);
  });

  it('rejects a hexadecimal string where int() and float() both raise', () => {
    const context = buildContext(valuesFromYaml('volume_size: "0x10"\n'));
    assert.equal(context.volume_size, 200);
  });

  it('accepts the numeric strings int() and float() accept', () => {
    const pyIntFromString = productNumberParser('pyIntFromString');
    const pyFloatFromString = productNumberParser('pyFloatFromString');
    // int() accepts underscored decimals; float() also accepts "1_000", so the context
    // value alone cannot tell the two parsers apart. Call each parser on the product source.
    assert.equal(pyIntFromString(' 1_000 '), 1000);
    assert.equal(pyIntFromString('1_000.5'), undefined);
    assert.equal(pyFloatFromString(' 1_000 '), 1000);
    assert.equal(pyFloatFromString('1_000.5'), 1000.5);
    assert.equal(pyFloatFromString('12.9'), 12.9);

    const context = buildContext(
      valuesFromYaml(
        'volume_size: " 1_000 "\ndcv_broker_volume_size: "12.9"\ndcv_connection_gateway_volume_size: "1_000.5"\n',
      ),
    );
    assert.equal(context.volume_size, 1000);
    // "1_000.5" is not an int(); only the float() fallback can produce 1000 here.
    assert.equal(buildContext(valuesFromYaml('volume_size: "1_000.5"\n')).volume_size, 1000);
  });
});

describe('readConfigFromFiles rejects a settings file that is not a mapping', () => {
  function generateBase(): string {
    const outDir = tempDir();
    generateConfigFromTemplates(syntheticValues(join(syntheticDir, 'base.yml')), outDir);
    return outDir;
  }

  it('an emptied settings file stops the read', () => {
    const outDir = generateBase();
    writeFileSync(join(outDir, 'cluster', 'settings.yml'), '# nothing left\n');
    assert.throws(
      () => readConfigFromFiles(outDir),
      /expected a YAML mapping, got an empty document/,
    );
  });

  it('a settings file holding a list stops the read', () => {
    const outDir = generateBase();
    writeFileSync(join(outDir, 'cluster', 'settings.yml'), '- one\n- two\n');
    assert.throws(() => readConfigFromFiles(outDir), /expected a YAML mapping, got a list/);
  });

  it('an emptied idea.yml stops the read', () => {
    const outDir = generateBase();
    writeFileSync(join(outDir, 'idea.yml'), '\n');
    assert.throws(
      () => readConfigFromFiles(outDir),
      /expected a YAML mapping, got an empty document/,
    );
  });
});

describe('error paths reject the values file', () => {
  const errorsDir = join(syntheticDir, 'errors');
  const expected: Record<string, RegExp> = {
    'eol-base-os.yml': /end-of-life/,
    'arm64-flat-ami-file.yml': /architecture: arm64 was requested/,
    'prometheus-without-url.yml': /prometheus_remote_write_url is required/,
    'dogstatsd-ecs-without-secret.yml': /datadog_api_key_secret_arn is required/,
    'existing-apps-fs-new-vpc.yml': /use_existing_apps_fs cannot be True/,
  };
  for (const caseFile of syntheticCases(errorsDir)) {
    it(caseFile, () => {
      const pattern = expected[caseFile];
      assert.ok(pattern !== undefined, `no expectation for ${caseFile}`);
      const outDir = join(tempDir(), 'config');
      mkdirSync(outDir, { recursive: true });
      assert.throws(
        () => generateConfigFromTemplates(syntheticValues(join(errorsDir, caseFile)), outDir),
        pattern,
      );
      console.log(`${caseFile}: threw ${pattern}`);
    });
  }
});

describe('cost settings keep shipped defaults', () => {
  for (const region of ['us-east-2', 'us-west-2', 'us-gov-west-1', 'us-gov-east-1']) {
    it(region, () => {
      const outDir = tempDir();
      generateConfigFromTemplates({
        ...syntheticValues(join(syntheticDir, 'base.yml')),
        aws_region: region,
        aws_partition: region.startsWith('us-gov-') ? 'aws-us-gov' : 'aws',
        instance_ami: 'ami-example',
        dcv_broker_instance_ami: 'ami-example',
        dcv_connection_gateway_instance_ami: 'ami-example',
      }, outDir);
      const flat = flattenConfigDir(outDir);
      const expected = {
        'cluster-manager.metrics.cost.enabled': false,
        'cluster-manager.metrics.cost.lookback_days': 7,
        'cluster-manager.metrics.cost.interval_hours': 24,
        'cluster-manager.metrics.cost.by_account': false,
        'cluster-manager.metrics.storage.enabled': false,
        'cluster-manager.metrics.storage.interval_minutes': 60,
        'cluster-manager.metrics.storage.verify_tls': false,
        'cluster-manager.metrics.cost.module_tag': 'idea:ModuleId',
        'cluster-manager.metrics.cost.project_tag': 'idea:Project',
        'cluster-manager.metrics.cost.owner_tag': 'idea:JobOwner',
        'cluster-manager.web_portal.cost_ticker.enabled': false,
        'cluster-manager.web_portal.cost_ticker.period': 'mtd',
        'scheduler.cost_estimation.ebs_gp3_storage': 0.08,
        'scheduler.cost_estimation.ebs_io1_storage': 0.125,
        'scheduler.cost_estimation.provisioned_iops': 0.065,
        'scheduler.cost_estimation.fsx_lustre': 0.000194,
        'scheduler.cost_estimation.default_fsx_lustre_size': 1200,
        'scheduler.cost_estimation.ec2_boot_penalty_seconds': 300,
      };
      for (const [key, value] of Object.entries(expected)) assert.equal(flat[key], value, key);
      const file = join(outDir, 'scheduler', 'settings.yml');
      const manual = loadYamlFile(file);
      manual.cost_estimation = { ...manual.cost_estimation as Record<string, unknown>, provisioned_iops: 0.075 };
      writeFileSync(file, yaml.dump(manual));
      assert.equal(flattenConfigDir(outDir)['scheduler.cost_estimation.provisioned_iops'], 0.075);
    });
  }
});

it('T-20: fresh settings omit retired host package configuration', () => {
  const directory = tempDir();
  generateConfig(join(here, 'ecs-values.yml'), directory);
  const keys = Object.keys(flattenConfigDir(directory));
  assert.deepEqual(keys.filter(key => /^global-settings\.package_config\.(nodejs\.|python\.|putty\.|openmpi\.|linux_packages\.putty$)/.test(key)), []);
});

describe('new-cluster EFS defaults enable TLS without IAM', () => {
  it('sets apps and data mount_options to the EFS mount helper with tls and noresvport', () => {
    const outDir = tempDir();
    generateConfig(sampleValues, outDir);
    const flat = flattenConfigDir(outDir);
    assert.equal(flat['shared-storage.apps.mount_options'], 'efs _netdev,noresvport,tls 0 0');
    assert.equal(flat['shared-storage.data.mount_options'], 'efs _netdev,noresvport,tls 0 0');
  });

  it('offers EFS mount helper TLS without IAM as the first choice in shared_storage_params.yml', () => {
    const paramsPath = fileURLToPath(
      new URL('../../resources/input_params/shared_storage_params.yml', import.meta.url),
    );
    const doc = loadYamlFile(paramsPath) as {
      SocaInputParamSpec?: {
        params?: Array<{ name?: string; default?: string; choices?: Array<{ value?: string }> }>;
      };
    };
    const efsParam = (doc.SocaInputParamSpec?.params ?? []).find(
      (param) => param.name === 'efs.mount_options',
    );
    assert.ok(efsParam, 'efs.mount_options parameter exists');
    assert.equal(efsParam.default, '$first');
    assert.equal(efsParam.choices?.[0]?.value, 'efs _netdev,noresvport,tls 0 0');
  });
});
