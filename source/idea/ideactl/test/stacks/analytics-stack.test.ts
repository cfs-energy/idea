/**
 * The analytics stack, synthesized on the committed sample cluster.
 *
 * Asserted here: the stack-level manifest entry, the deletion policies on every resource, the
 * three IAM documents CDK writes from L2 grants, the two values that are regenerated on every
 * synth, and the use-existing, service-linked role and GovCloud branches.
 */

import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

import { App } from 'aws-cdk-lib';

import { buildApp } from '../../src/cdk/app.ts';
import { makeContext } from '../../src/cdk/constructs/base.ts';
import { describeDomainKey, listRolesKey, replaySynthReads } from '../../src/cdk/synth-reads.ts';
import { AnalyticsStack, buildStack, serviceLinkedRolePathPrefixes } from '../../src/cdk/stacks/analytics.ts';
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
  fixtureAccount,
  readJson,
  type Json,
} from '../support/construct-harness.ts';
import { cacheSetup } from '../support/setup-cache.ts';

const STACK = `${CLUSTER}-analytics`;
const DNS_SUFFIX = 'amazonaws.com';
const ACCOUNT = '123456789012';
const QUALIFIER = 'dab4a722a1'; // shake_256('sample-one')[:5]

const workdirs: string[] = [];

after(() => {
  for (const workdir of workdirs) rmSync(workdir, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const workdir = mkdtempSync(join(tmpdir(), `ideactl-w10-${prefix}-`));
  workdirs.push(workdir);
  return workdir;
}

/**
 * The dashboard route on the external load balancer is opt-in; every synthesis here opts in so
 * the dashboard target group is built. analytics-dashboard-route.test.ts covers the default.
 */
const PUBLISHED_DASHBOARD: Record<string, Json> = { 'analytics.opensearch.endpoints.external.enabled': { BOOL: true } };

/** Copies the sample cluster's settings scan, replacing the value of each named key (adding it if absent). */
function configWith(requested: Record<string, Json>): string {
  const overrides = { ...PUBLISHED_DASHBOARD, ...requested };
  const scan = readJson(CONFIG_FILE);
  const remaining = new Set(Object.keys(overrides));
  for (const item of scan.Items as Json[]) {
    const key = item.key?.S as string | undefined;
    if (key !== undefined && remaining.delete(key)) item.value = overrides[key];
  }
  for (const key of remaining) {
    (scan.Items as Json[]).push({ key: { S: key }, value: overrides[key], version: { N: '1' } });
  }
  const file = join(scratch('config'), 'cluster-settings.json');
  writeFileSync(file, JSON.stringify(scan));
  return file;
}

/** A copy of the replay fixture with the two service-linked-role probes answered differently. */
function synthReadsWithRoles(roles: Json[]): string {
  const reads = readJson(SYNTH_READS);
  for (const pathPrefix of serviceLinkedRolePathPrefixes(DNS_SUFFIX)) {
    reads[listRolesKey(pathPrefix)] = roles;
  }
  const file = join(scratch('reads'), 'synth-reads.json');
  writeFileSync(file, JSON.stringify(reads));
  return file;
}

interface AnalyticsSynthOptions {
  configFile?: string;
  synthReadsFile?: string;
  /** Bypasses setup reuse when an assertion depends on a regenerated value. */
  fresh?: boolean;
}

/** Synthesizes through `app.ts`, the way the CLI does. */
async function synthAnalyticsUncached(
  options: AnalyticsSynthOptions = {},
): Promise<{ template: Json; manifest: Json }> {
  const configFile = options.configFile ?? configWith({});
  const synthReadsFile = options.synthReadsFile ?? SYNTH_READS;
  const workdir = scratch('app');
  cpSync(CONTEXT_FILE, join(workdir, 'cdk.context.json'));
  cpSync(join(PKG, 'cdk.json'), join(workdir, 'cdk.json'));
  const outdir = join(workdir, 'cdk.out.analytics');

  const previousCwd = process.cwd();
  const previousOutdir = process.env.CDK_OUTDIR;
  process.chdir(workdir);
  process.env.CDK_OUTDIR = outdir;
  try {
    const app = await buildApp(
      {
        clusterName: CLUSTER,
        awsRegion: REGION,
        moduleId: 'analytics',
        moduleName: 'analytics',
        deploymentId: DEPLOYMENT_ID,
        terminationProtection: true,
        configFile,
        synthReadsFile,
      },
      { analytics: async () => buildStack },
    );
    app.synth();
    return {
      template: readJson(join(outdir, `${STACK}.template.json`)),
      manifest: readJson(join(outdir, 'manifest.json')),
    };
  } finally {
    process.chdir(previousCwd);
    if (previousOutdir === undefined) delete process.env.CDK_OUTDIR;
    else process.env.CDK_OUTDIR = previousOutdir;
  }
}

const synthDefaultAnalytics = cacheSetup(async () => synthAnalyticsUncached());

/**
 * Reuses the immutable default-fixture synthesis and clones its plain JSON
 * result. Branch inputs and freshness checks always synthesize fresh.
 */
async function synthAnalytics(
  options: AnalyticsSynthOptions = {},
): Promise<{ template: Json; manifest: Json }> {
  if (
    options.configFile === undefined &&
    options.synthReadsFile === undefined &&
    options.fresh !== true
  ) {
    return synthDefaultAnalytics();
  }
  return synthAnalyticsUncached(options);
}

/**
 * Builds the stack directly, for the branches driven by something other than the cluster settings.
 * `awsRegion` is the stack's region (the GovCloud switch); the environment stays in the sample
 * cluster's region so the VPC lookup still resolves from `cdk.context.json`.
 */
function synthDirect(
  options: { configFile?: string; awsRegion?: string; serviceLinkedRoleExists?: boolean } = {},
): Json {
  const configFile = options.configFile ?? configWith({});
  const outdir = join(scratch('direct'), 'out');
  const app = new App({
    context: { 'aws:cdk:enable-path-metadata': true, ...readJson(CONTEXT_FILE) },
    outdir,
  });
  const ctx = makeContext({
    config: ClusterConfig.fromFile(readFileSync(configFile, 'utf8')),
    awsRegion: options.awsRegion ?? REGION,
    moduleId: 'analytics',
    releaseVersion: ideaVersion(),
    synthReads: replaySynthReads(SYNTH_READS),
  });
  new AnalyticsStack(
    {
      app,
      ctx,
      moduleName: 'analytics',
      deploymentId: DEPLOYMENT_ID,
      terminationProtection: true,
      env: { account: fixtureAccount(), region: REGION },
    },
    options.serviceLinkedRoleExists ?? true,
  );
  return readJson(join(app.synth().directory, `${STACK}.template.json`));
}

const resourcesOf = (template: Json): Json =>
  Object.fromEntries(
    Object.entries(template.Resources as Json).filter(([, r]) => (r as Json).Type !== 'AWS::CDK::Metadata'),
  );

const pathOf = (resource: Json): string => resource.Metadata?.['aws:cdk:path'] as string;

describe('analytics stack, sample cluster shape', () => {
  test('every resource carries exactly the deletion policies the stateful rule gives it', async () => {
    const synth = resourcesOf((await synthAnalytics()).template);
    const policies = Object.fromEntries(
      Object.entries(synth)
        .filter(([, r]) => (r as Json).DeletionPolicy !== undefined || (r as Json).UpdateReplacePolicy !== undefined)
        .map(([id, r]) => [id, [(r as Json).DeletionPolicy, (r as Json).UpdateReplacePolicy]]),
    );
    // Stateful resources delete on teardown (removal_policy DESTROY) and are retained on
    // replacement; custom resources are Delete/Delete; nothing else carries either attribute.
    assert.deepEqual(policies, {
      analyticssearchloggroupF6E87433: ['Delete', 'Retain'],
      analyticsapploggroup7CE00917: ['Delete', 'Retain'],
      analyticsslowindexloggroup2F17F009: ['Delete', 'Retain'],
      analyticsESLogGroupPolicyc8826513393023157b57fe5c4523165543eb241f3aC21FCC81: ['Delete', 'Delete'],
      analytics367A4110: ['Delete', 'Retain'],
      analyticsAccessPolicy13397FB5: ['Delete', 'Delete'],
      opensearchprivateips: ['Delete', 'Delete'],
      dashboardendpoint: ['Delete', 'Delete'],
      analyticskinesisstreamEF4F5950: ['Delete', 'Retain'],
      sampleoneanalyticssettings: ['Delete', 'Delete'],
    });
  });

  test('the stateful resources delete on teardown from config, and never on update-replace', async () => {
    // DeletionPolicy is `removal_policy` driven: the sample configures DESTROY, and a cluster
    // configured RETAIN must get Retain on the same resources. UpdateReplacePolicy is not
    // configurable and is Retain either way, because an update is never the place to lose data.
    const stateful = [
      'analytics367A4110',
      'analyticskinesisstreamEF4F5950',
      'analyticssearchloggroupF6E87433',
      'analyticsapploggroup7CE00917',
      'analyticsslowindexloggroup2F17F009',
    ];
    const sample = resourcesOf((await synthAnalytics()).template);
    for (const id of stateful) {
      assert.deepEqual(
        { id, deletion: sample[id].DeletionPolicy, update: sample[id].UpdateReplacePolicy },
        { id, deletion: 'Delete', update: 'Retain' },
      );
    }

    const retained = resourcesOf(
      (
        await synthAnalytics({
          configFile: configWith({
            'analytics.opensearch.removal_policy': { S: 'RETAIN' },
            'analytics.kinesis.removal_policy': { S: 'RETAIN' },
            'analytics.opensearch.logging.search_log_removal_policy': { S: 'RETAIN' },
            'analytics.opensearch.logging.app_log_removal_policy': { S: 'RETAIN' },
            'analytics.opensearch.logging.slow_index_log_removal_policy': { S: 'RETAIN' },
          }),
        })
      ).template,
    );
    for (const id of stateful) {
      assert.deepEqual(
        { id, deletion: retained[id].DeletionPolicy, update: retained[id].UpdateReplacePolicy },
        { id, deletion: 'Retain', update: 'Retain' },
      );
    }
  });

  test('the two IAM roles have no deletion policy and the custom resources are Delete/Delete', async () => {
    const resources = resourcesOf((await synthAnalytics()).template);
    for (const id of ['opensearchprivateipsrole8D8E26D8', 'analyticssinklambdarole33D41AE0']) {
      assert.equal(resources[id].DeletionPolicy, undefined, id);
      assert.equal(resources[id].UpdateReplacePolicy, undefined, id);
    }
    for (const id of ['opensearchprivateips', 'dashboardendpoint', 'sampleoneanalyticssettings']) {
      assert.equal(resources[id].DeletionPolicy, 'Delete', id);
      assert.equal(resources[id].UpdateReplacePolicy, 'Delete', id);
    }
  });

  test('the AwsCustomResource provider is the shared singleton at the stack root', async () => {
    const resources = resourcesOf((await synthAnalytics()).template);
    const singleton = resources.AWS679f53fac002430cb0da5b7982bd22872D164C4C;
    assert.equal(singleton.Type, 'AWS::Lambda::Function');
    assert.equal(pathOf(singleton), `${STACK}/AWS679f53fac002430cb0da5b7982bd2287/Resource`);
    assert.equal(singleton.Properties.Handler, 'index.handler');
    assert.equal(singleton.Properties.Timeout, 120);
    // One provider serves both the log-group resource policy and the domain access policy.
    const consumers = Object.values(resources).filter(
      (r) =>
        (r as Json).Properties?.ServiceToken?.['Fn::GetAtt']?.[0] ===
        'AWS679f53fac002430cb0da5b7982bd22872D164C4C',
    );
    assert.equal(consumers.length, 2);
    assert.equal(
      pathOf(resources.AWS679f53fac002430cb0da5b7982bd2287ServiceRoleC1EA0FF2),
      `${STACK}/AWS679f53fac002430cb0da5b7982bd2287/ServiceRole/Resource`,
    );
  });
});

describe('analytics stack, manifest entry', () => {
  test('carries the tags, termination protection and synthesizer settings', async () => {
    const { manifest } = await synthAnalytics();
    const actual = manifest.artifacts[STACK].properties as Json;
    const role = (name: string) => `arn:\${AWS::Partition}:iam::${ACCOUNT}:role/cdk-${QUALIFIER}-${name}-${ACCOUNT}-${REGION}`;

    // Stack tags never reach the template body; a dropped tag is invisible to a template diff.
    assert.deepEqual(actual.tags, {
      'idea:ClusterName': CLUSTER,
      'idea:ModuleId': 'analytics',
      'idea:ModuleName': 'analytics',
      'idea:ModuleVersion': ideaVersion(),
    });
    assert.equal(actual.terminationProtection, true);
    assert.equal(actual.templateFile, `${STACK}.template.json`);
    assert.equal(actual.requiresBootstrapStackVersion, 6);
    assert.equal(actual.bootstrapStackVersionSsmParameter, `/cdk-bootstrap/${QUALIFIER}/version`);
    assert.equal(actual.assumeRoleArn, role('deploy-role'));
    assert.equal(actual.cloudFormationExecutionRoleArn, role('cfn-exec-role'));
    assert.deepEqual(actual.lookupRole, {
      arn: role('lookup-role'),
      requiresBootstrapStackVersion: 8,
      bootstrapStackVersionSsmParameter: `/cdk-bootstrap/${QUALIFIER}/version`,
    });
    assert.equal(manifest.artifacts[STACK].environment, `aws://${ACCOUNT}/${REGION}`);
  });

  test('custom tags merge under the idea tags', async () => {
    const configFile = configWith({
      'global-settings.custom_tags': { L: [{ S: 'Key=Env,Value=sample' }, { S: 'Key=idea:ModuleId,Value=nope' }] },
    });
    const { manifest } = await synthAnalytics({ configFile });
    const tags = manifest.artifacts[STACK].properties.tags as Json;
    assert.equal(tags.Env, 'sample');
    assert.equal(tags['idea:ModuleId'], 'analytics');
  });
});

describe('analytics stack, L2-generated IAM documents', () => {
  // The ESLogGroupPolicy hash is over the construct path, so it embeds the stack name.
  const generated: Record<string, [string, string]> = {
    'ESLogGroupPolicy CustomResourcePolicy': [
      'analyticsESLogGroupPolicyc8826513393023157b57fe5c4523165543eb241f3aCustomResourcePolicyE8B6C3BC',
      `${STACK}/analytics/ESLogGroupPolicyc8826513393023157b57fe5c4523165543eb241f3a/CustomResourcePolicy/Resource`,
    ],
    'AccessPolicy CustomResourcePolicy': [
      'analyticsAccessPolicyCustomResourcePolicy9ECE5CA0',
      `${STACK}/analytics/AccessPolicy/CustomResourcePolicy/Resource`,
    ],
    'sink lambda role DefaultPolicy': [
      'analyticssinklambdaroleDefaultPolicy74409E1C',
      `${STACK}/analytics-sink-lambda-role/DefaultPolicy/Resource`,
    ],
  };

  test('the logical ids and construct paths are the documented ones', async () => {
    const synth = resourcesOf((await synthAnalytics()).template);
    for (const [label, [id, path]] of Object.entries(generated)) {
      assert.ok(synth[id] !== undefined, `${label}: ${id} not synthesized`);
      assert.equal(synth[id].Type, 'AWS::IAM::Policy', label);
      assert.equal(pathOf(synth[id]), path, label);
      // CDK names the policy after its own logical id and attaches it to exactly one role.
      assert.equal(synth[id].Properties.PolicyName, id, label);
      assert.equal(synth[id].Properties.Roles.length, 1, label);
    }
  });

  test('the kinesis grant keeps CDK action order', async () => {
    const synth = resourcesOf((await synthAnalytics()).template);
    const statements = synth.analyticssinklambdaroleDefaultPolicy74409E1C.Properties.PolicyDocument.Statement;
    assert.equal(statements.length, 1);
    assert.deepEqual(statements[0].Action, [
      'kinesis:DescribeStreamSummary',
      'kinesis:GetRecords',
      'kinesis:GetShardIterator',
      'kinesis:ListShards',
      'kinesis:SubscribeToShard',
      'kinesis:DescribeStream',
      'kinesis:ListStreams',
      'kinesis:DescribeStreamConsumer',
    ]);
    assert.deepEqual(statements[0].Resource, { 'Fn::GetAtt': ['analyticskinesisstreamEF4F5950', 'Arn'] });
  });
});

describe('analytics stack, values regenerated every synth', () => {
  test('the dashboard target group name gets a fresh uuid tail on each synth', async () => {
    const first = resourcesOf((await synthAnalytics({ fresh: true })).template).sampleonedashboardtargetgroup.Properties.Name;
    const second = resourcesOf((await synthAnalytics({ fresh: true })).template).sampleonedashboardtargetgroup.Properties.Name;
    // Reproduced, not fixed: a stable name would leave the deployed target group behind on the
    // first upgrade, and the endpoints lambda expects to be re-pointed.
    assert.notEqual(first, second);
    for (const name of [first, second]) {
      assert.equal(name.length, 32);
      assert.match(name, /^sample-one-dashboard-[0-9a-f]{8}-[0-9a-f]{2}$/);
    }
    assert.equal(first.slice(0, 29), second.slice(0, 29));
  });

  test('the private-ip custom resource gets a fresh update token on each synth', async () => {
    const token = async () =>
      resourcesOf((await synthAnalytics({ fresh: true })).template).opensearchprivateips.Properties.UpdateToken as string;
    const [first, second] = [await token(), await token()];
    assert.match(first, /^[0-9a-f-]{36}$/);
    assert.notEqual(first, second);
  });
});

describe('analytics stack, service-linked role branch', () => {
  test('an account that has one gets no ServiceLinkedRole', async () => {
    const synthReadsFile = synthReadsWithRoles([{ RoleName: 'AWSServiceRoleForAmazonOpenSearchService' }]);
    const resources = resourcesOf((await synthAnalytics({ synthReadsFile })).template);
    assert.equal(
      Object.values(resources).filter((r) => (r as Json).Type === 'AWS::IAM::ServiceLinkedRole').length,
      0,
    );
  });

  test('an account with none gets one inside the domain construct, and the domain depends on it', async () => {
    const synthReadsFile = synthReadsWithRoles([]);
    const resources = resourcesOf((await synthAnalytics({ synthReadsFile })).template);
    // The sample replay answers both probes with no role, so its default synthesis creates one.
    assert.ok(resources.analyticssampleoneesservicelinkedrole79D9BA4F !== undefined);
    const entries = Object.entries(resources).filter(
      ([, r]) => (r as Json).Type === 'AWS::IAM::ServiceLinkedRole',
    );
    assert.equal(entries.length, 1);
    const [id, role] = entries[0] as [string, Json];
    assert.equal(pathOf(role), `${STACK}/analytics/${CLUSTER}-es-service-linked-role`);
    assert.equal(role.Properties.AWSServiceName, `es.${DNS_SUFFIX}`);
    // DO NOT CHANGE: AWS matches an existing service-linked role on this description.
    assert.equal(role.Properties.Description, 'Role for ES to access resources in the VPC');
    assert.ok((resources.analytics367A4110.DependsOn as string[]).includes(id));
  });

  test('the probe reads both path prefixes and a role under either one counts', async () => {
    assert.deepEqual(serviceLinkedRolePathPrefixes(DNS_SUFFIX), [
      `/aws-service-role/es.${DNS_SUFFIX}`,
      `/aws-service-role/opensearchservice.${DNS_SUFFIX}`,
    ]);
    for (const [index, pathPrefix] of serviceLinkedRolePathPrefixes(DNS_SUFFIX).entries()) {
      const reads = readJson(SYNTH_READS);
      for (const prefix of serviceLinkedRolePathPrefixes(DNS_SUFFIX)) {
        reads[listRolesKey(prefix)] = prefix === pathPrefix ? [{ RoleName: `role-${index}` }] : [];
      }
      const file = join(scratch('reads'), 'synth-reads.json');
      writeFileSync(file, JSON.stringify(reads));
      const resources = resourcesOf((await synthAnalytics({ synthReadsFile: file })).template);
      const created = Object.values(resources).filter((r) => (r as Json).Type === 'AWS::IAM::ServiceLinkedRole');
      assert.equal(created.length, 0, pathPrefix);
    }
  });
});

describe('analytics stack, GovCloud branches', () => {
  test('the kinesis stream loses StreamModeDetails and the event source becomes an L1', () => {
    const resources = resourcesOf(synthDirect({ awsRegion: 'us-gov-west-1' }));
    assert.equal(resources.analyticskinesisstreamEF4F5950.Properties.StreamModeDetails, undefined);
    assert.equal(resources.analyticskinesisstreamEF4F5950.Properties.ShardCount, 2);

    const mapping = resources.analyticssinklambdaeventsource;
    assert.equal(mapping.Type, 'AWS::Lambda::EventSourceMapping');
    assert.equal(pathOf(mapping), `${STACK}/analytics-sink-lambda-event-source`);
    assert.equal(mapping.DeletionPolicy, 'Delete');
    assert.equal(mapping.UpdateReplacePolicy, 'Delete');
    assert.equal(mapping.Properties.BatchSize, 100);
    assert.equal(mapping.Properties.StartingPosition, 'LATEST');
    // `tags=[]` is passed on both sides and CDK drops an empty list, so `Tags` is absent.
    assert.equal(mapping.Properties.Tags, undefined);
    assert.deepEqual(mapping.DependsOn, ['analyticssinklambdaADB37882']);

    // The L2 event source is skipped, so the grant that writes the role's DefaultPolicy never runs.
    assert.equal(resources.analyticssinklambdaroleDefaultPolicy74409E1C, undefined);
    assert.equal(
      resources.analyticssinklambdaKinesisEventSourcesampleoneanalyticsanalyticskinesisstreamBDF91102CBFBD79A,
      undefined,
    );
  });

  test('a commercial region keeps the L2 mapping and its generated policy', () => {
    const resources = resourcesOf(synthDirect());
    assert.equal(resources.analyticssinklambdaeventsource, undefined);
    assert.ok(
      resources.analyticssinklambdaKinesisEventSourcesampleoneanalyticsanalyticskinesisstreamBDF91102CBFBD79A !== undefined,
    );
    assert.ok(resources.analyticssinklambdaroleDefaultPolicy74409E1C !== undefined);
    assert.equal(resources.analyticskinesisstreamEF4F5950.Properties.StreamModeDetails.StreamMode, 'PROVISIONED');
  });

  test('ON_DEMAND drops ShardCount, and anything else is rejected', () => {
    const onDemand = resourcesOf(
      synthDirect({ configFile: configWith({ 'analytics.kinesis.stream_mode': { S: 'ON_DEMAND' } }) }),
    );
    assert.equal(onDemand.analyticskinesisstreamEF4F5950.Properties.ShardCount, undefined);
    assert.equal(onDemand.analyticskinesisstreamEF4F5950.Properties.StreamModeDetails.StreamMode, 'ON_DEMAND');

    const bad = configWith({ 'analytics.kinesis.stream_mode': { S: 'BURST' } });
    assert.throws(() => synthDirect({ configFile: bad }), /PROVISIONED or ON_DEMAND/);
  });
});

describe('analytics stack, use-existing branch', () => {
  test('imports the domain and drops the eight resources the L2 owns', async () => {
    // A VPC endpoint ends in the domain's 26-character id; the name is everything before it.
    const configFile = configWith({
      'analytics.opensearch.use_existing': { BOOL: true },
      'analytics.opensearch.domain_vpc_endpoint_url': {
        S: 'vpc-sample-one-analytics-abcdefghijklmnopqrstuvwxyz.us-east-2.es.amazonaws.com',
      },
    });
    // The existing domain runs three data nodes; the settings still say two.
    const reads = readJson(SYNTH_READS);
    reads[describeDomainKey('sample-one-analytics')] = { DomainName: 'sample-one-analytics', ClusterConfig: { InstanceCount: 3 } };
    const synthReadsFile = join(scratch('reads'), 'synth-reads.json');
    writeFileSync(synthReadsFile, JSON.stringify(reads));
    const resources = resourcesOf((await synthAnalytics({ configFile, synthReadsFile })).template);

    for (const id of [
      'analytics367A4110',
      'analyticssearchloggroupF6E87433',
      'analyticsapploggroup7CE00917',
      'analyticsslowindexloggroup2F17F009',
      'analyticsAccessPolicy13397FB5',
      'analyticsAccessPolicyCustomResourcePolicy9ECE5CA0',
      'AWS679f53fac002430cb0da5b7982bd22872D164C4C',
      'AWS679f53fac002430cb0da5b7982bd2287ServiceRoleC1EA0FF2',
    ]) {
      assert.equal(resources[id], undefined, id);
    }

    // The node count comes from the existing domain, not from analytics.opensearch.data_nodes.
    assert.equal(resources.sampleonedashboardtargetgroup.Properties.Targets.length, 3);
    assert.equal(resources.opensearchprivateips.Properties.DomainName, 'sample-one-analytics');
    // The security group and the kinesis half of the stack are unchanged.
    assert.ok(resources.analyticsopensearchsecuritygroupC59C8839 !== undefined);
    assert.ok(resources.analyticskinesisstreamEF4F5950 !== undefined);
  });
});

describe('analytics stack, OpenSearch domain access policy and sink scope', () => {
  function accessPolicyStatements(resources: Record<string, Json>): Json[] {
    const create = resources.analyticsAccessPolicy13397FB5.Properties.Create as unknown;
    const raw = typeof create === 'string'
      ? create
      : ((create as { 'Fn::Join': [string, unknown[]] })['Fn::Join'][1])
          .map((part) => (typeof part === 'string' ? part : 'sample-one-analytics'))
          .join('');
    const parsed = JSON.parse(raw) as { parameters: { AccessPolicies: string } };
    const doc = JSON.parse(parsed.parameters.AccessPolicies) as { Statement: Json[] };
    return doc.Statement;
  }

  test('absent or cognito token_issuer keeps AnyPrincipal on the domain access policy', () => {
    for (const overrides of [undefined, { 'identity-provider.token_issuer': { S: 'cognito' } }]) {
      const resources = resourcesOf(synthDirect(overrides ? { configFile: configWith(overrides) } : {}));
      const statements = accessPolicyStatements(resources);
      assert.equal(statements.length, 1);
      assert.deepEqual(statements[0]?.Principal, { AWS: '*' });
      assert.equal(statements[0]?.Action, 'es:ESHttp*');
    }
  });

  test('idea token_issuer names the account, so each role needs its own grant and no role has to exist yet', () => {
    const resources = resourcesOf(
      synthDirect({ configFile: configWith({ 'identity-provider.token_issuer': { S: 'idea' } }) }),
    );
    const statements = accessPolicyStatements(resources);
    assert.equal(statements.length, 1);
    assert.match(String((statements[0]!.Principal as { AWS: string }).AWS), /^arn:aws:iam::\d{12}:root$/);
  });

  test('idea token_issuer drops the browser route, which cannot sign requests', () => {
    const published = { 'analytics.opensearch.endpoints.external.enabled': { BOOL: true } };
    const route = (overrides: Record<string, Json>): boolean =>
      JSON.stringify(resourcesOf(synthDirect({ configFile: configWith(overrides) }))).includes('_dashboards*');
    assert.equal(route(published), true);
    assert.equal(route({ ...published, 'identity-provider.token_issuer': { S: 'idea' } }), false);
  });

  test('sink lambda inline policy grants only es:ESHttpPost scoped to the domain ARN', () => {
    const resources = resourcesOf(synthDirect());
    const policies = Object.entries(resources)
      .filter(
        ([id, resource]) =>
          resource.Type === 'AWS::IAM::Policy' &&
          !id.includes('DefaultPolicy') &&
          JSON.stringify(resource.Properties.Roles).includes('analyticssinklambdarole'),
      )
      .map(([, resource]) => resource);
    assert.equal(policies.length, 1);
    const esStatements = (policies[0]!.Properties.PolicyDocument.Statement as Json[]).filter((statement) =>
      [statement.Action].flat().some((action) => String(action).startsWith('es:')),
    );
    assert.equal(esStatements.length, 1);
    assert.deepEqual([esStatements[0]?.Action].flat(), ['es:ESHttpPost']);
    assert.deepEqual(esStatements[0]?.Resource, {
      'Fn::Join': ['', [{ 'Fn::GetAtt': ['analytics367A4110', 'Arn'] }, '/*']],
    });
  });
});
