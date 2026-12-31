/**
 * The metrics stack, synthesized through `app.ts` on the committed sample cluster.
 */

import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

import { App } from 'aws-cdk-lib';

import { buildApp } from '../../src/cdk/app.ts';
import { makeContext } from '../../src/cdk/constructs/base.ts';
import { replaySynthReads } from '../../src/cdk/synth-reads.ts';
import { MetricsStack, buildStack } from '../../src/cdk/stacks/metrics.ts';
import { ClusterConfig } from '../../src/config/cluster-config.ts';
import { ideaVersion } from '../../src/version.ts';
import {
  CLUSTER,
  CONFIG_FILE,
  CONTEXT_FILE,
  DEPLOYMENT_ID,
  PKG,
  REGION,
  SYNTH_READS,
  readJson,
  type Json,
} from '../support/construct-harness.ts';

const workdirs: string[] = [];

after(() => {
  for (const workdir of workdirs) rmSync(workdir, { recursive: true, force: true });
});

/** Copies the sample cluster's settings scan, setting the `S` value of each named key (adding it if absent). */
function configWith(overrides: Record<string, string>): string {
  const scan = readJson(CONFIG_FILE);
  const remaining = new Set(Object.keys(overrides));
  for (const item of scan.Items as Json[]) {
    const key = item.key?.S as string | undefined;
    if (key !== undefined && remaining.delete(key)) item.value = { S: overrides[key] };
  }
  for (const key of remaining) {
    (scan.Items as Json[]).push({ key: { S: key }, value: { S: overrides[key] }, version: { N: '1' } });
  }
  const workdir = mkdtempSync(join(tmpdir(), 'ideactl-metrics-config-'));
  workdirs.push(workdir);
  const file = join(workdir, 'cluster-settings.json');
  writeFileSync(file, JSON.stringify(scan));
  return file;
}

async function synthMetrics(configFile: string = CONFIG_FILE): Promise<Json> {
  const workdir = mkdtempSync(join(tmpdir(), 'ideactl-metrics-'));
  workdirs.push(workdir);
  cpSync(CONTEXT_FILE, join(workdir, 'cdk.context.json'));
  cpSync(join(PKG, 'cdk.json'), join(workdir, 'cdk.json'));
  const outdir = join(workdir, 'cdk.out.metrics');

  const previousCwd = process.cwd();
  const previousOutdir = process.env.CDK_OUTDIR;
  process.chdir(workdir);
  process.env.CDK_OUTDIR = outdir;
  try {
    const app = await buildApp(
      {
        clusterName: CLUSTER,
        awsRegion: REGION,
        moduleId: 'metrics',
        moduleName: 'metrics',
        deploymentId: DEPLOYMENT_ID,
        terminationProtection: true,
        configFile,
        synthReadsFile: SYNTH_READS,
      },
      { metrics: async () => buildStack },
    );
    app.synth();
    return readJson(join(outdir, `${CLUSTER}-metrics.template.json`));
  } finally {
    process.chdir(previousCwd);
    if (previousOutdir === undefined) delete process.env.CDK_OUTDIR;
    else process.env.CDK_OUTDIR = previousOutdir;
  }
}

/**
 * Constructs the stack without synthesizing, for the branches that throw before any template is
 * written. Going through `buildApp` here would leave an un-synthesized `App` behind whose
 * exit-time autosynth fires after the temp directories are gone.
 */
function construct(configFile: string): MetricsStack {
  const config = ClusterConfig.fromFile(readFileSync(configFile, 'utf8'));
  const ctx = makeContext({
    config,
    awsRegion: REGION,
    moduleId: 'metrics',
    releaseVersion: ideaVersion(),
    synthReads: replaySynthReads(SYNTH_READS),
  });
  return new MetricsStack({
    app: new App({ context: readJson(CONTEXT_FILE) }),
    ctx,
    moduleName: 'metrics',
    deploymentId: DEPLOYMENT_ID,
    terminationProtection: true,
    env: { account: '123456789012', region: REGION },
  });
}

/** Everything but `AWS::CDK::Metadata`, whose Analytics blob changes with the CDK version. */
function deployedResources(template: Json): Json {
  return Object.fromEntries(
    Object.entries(template.Resources as Json).filter(([, r]) => (r as Json).Type !== 'AWS::CDK::Metadata'),
  );
}

describe('metrics stack, cloudwatch provider', () => {
  test('the dashboard body is empty and the settings carry its arn', async () => {
    const resources = deployedResources(await synthMetrics());
    const dashboard = resources.cloudwatchdashboard84BE33F2;
    assert.equal(dashboard.Type, 'AWS::CloudWatch::Dashboard');
    assert.equal(dashboard.Properties.DashboardBody, '{"widgets":[]}');
    assert.equal(dashboard.Properties.DashboardName, 'sample-one_us-east-2');

    const settings = resources.sampleonemetricssettings;
    assert.equal(settings.Type, 'Custom::ClusterSettings');
    assert.equal(settings.Properties.module_id, 'metrics');
    assert.equal(settings.Properties.settings.deployment_id, DEPLOYMENT_ID);
    assert.deepEqual(Object.keys(settings.Properties.settings), ['deployment_id', 'cloudwatch.dashboard_arn']);
    const arn = settings.Properties.settings['cloudwatch.dashboard_arn']['Fn::Join'];
    assert.equal(arn[0], '');
    assert.equal(arn[1][0], 'arn:');
    assert.deepEqual(arn[1][1], { Ref: 'AWS::Partition' });
    assert.equal(arn[1][2], ':cloudwatch::123456789012:dashboard/sample-one_us-east-2');
  });
});

describe('metrics stack, other providers', () => {
  for (const provider of ['prometheus', 'dogstatsd']) {
    test(`${provider} builds only the cluster settings`, async () => {
      const config = configWith({
        'metrics.provider': provider,
        'metrics.prometheus.remote_write.url': 'https://example.invalid/api/v1/remote_write',
        'metrics.prometheus.query.url': 'https://example.invalid/api/v1/query',
      });
      const resources = deployedResources(await synthMetrics(config));
      assert.deepEqual(Object.keys(resources), ['sampleonemetricssettings']);
      assert.deepEqual(resources.sampleonemetricssettings.Properties.settings, {
        deployment_id: DEPLOYMENT_ID,
      });
    });
  }

  test('amazon_managed_prometheus builds a workspace and four settings keys', async () => {
    const config = configWith({
      'metrics.provider': 'amazon_managed_prometheus',
      'metrics.amazon_managed_prometheus.workspace_name': 'sample-workspace',
    });
    const resources = deployedResources(await synthMetrics(config));
    const workspace = resources.prometheusworkspace;
    assert.equal(workspace.Type, 'AWS::APS::Workspace');
    assert.equal(workspace.Properties.Alias, 'sample-workspace');
    assert.equal(workspace.Metadata['aws:cdk:path'], 'sample-one-metrics/prometheus-workspace');
    const settings = resources.sampleonemetricssettings.Properties.settings;
    assert.deepEqual(Object.keys(settings), [
      'deployment_id',
      'amazon_managed_prometheus.workspace_id',
      'amazon_managed_prometheus.workspace_arn',
      'prometheus.remote_write.url',
      'prometheus.remote_read.url',
    ]);
    assert.deepEqual(settings['amazon_managed_prometheus.workspace_id'], {
      'Fn::GetAtt': ['prometheusworkspace', 'WorkspaceId'],
    });
    assert.deepEqual(settings['amazon_managed_prometheus.workspace_arn'], {
      'Fn::GetAtt': ['prometheusworkspace', 'Arn'],
    });
    assert.deepEqual(settings['prometheus.remote_write.url'], {
      'Fn::Join': ['', [{ 'Fn::GetAtt': ['prometheusworkspace', 'PrometheusEndpoint'] }, 'api/v1/remote_write']],
    });
    assert.deepEqual(settings['prometheus.remote_read.url'], {
      'Fn::Join': ['', [{ 'Fn::GetAtt': ['prometheusworkspace', 'PrometheusEndpoint'] }, 'api/v1/query']],
    });
  });

  test('prometheus without its urls fails at synth', () => {
    const missingBoth = configWith({ 'metrics.provider': 'prometheus' });
    assert.throws(() => construct(missingBoth), /metrics\.prometheus\.remote_write\.url/);

    const missingQuery = configWith({
      'metrics.provider': 'prometheus',
      'metrics.prometheus.remote_write.url': 'https://example.invalid/api/v1/remote_write',
    });
    assert.throws(() => construct(missingQuery), /metrics\.prometheus\.query\.url/);
  });

  test('an unknown provider fails at synth', () => {
    const config = configWith({ 'metrics.provider': 'graphite' });
    assert.throws(() => construct(config), /metrics provider: graphite not supported/);
  });
});
