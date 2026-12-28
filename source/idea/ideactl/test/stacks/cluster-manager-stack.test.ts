/**
 * The cluster-manager stack, synthesized through `app.ts` on the committed sample cluster.
 *
 * Covers the manifest the CDK CLI deploys from (stack name, tags, termination protection,
 * synthesizer roles and asset bucket), the removal policies, which decide whether an upgrade
 * keeps or destroys a stateful resource, and the config branches.
 */

import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

import { buildApp } from '../../src/cdk/app.ts';
import { buildStack } from '../../src/cdk/stacks/cluster-manager.ts';
import { ECS_SHARED_CAPACITY_VALUES, TARGET_GROUP_HASH } from '../support/ecs-harness.ts';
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
import { cacheSetup } from '../support/setup-cache.ts';

const MODULE = 'cluster-manager';
const STACK = `${CLUSTER}-${MODULE}`;

/** `[rule id, reason]` per suppression, for every resource that carries one. */
function nagSuppressions(template: Json): Record<string, [string, string][]> {
  const carried = Object.entries(template.Resources as Json).flatMap(([id, resource]) => {
    const rules = (resource as Json).Metadata?.cdk_nag?.rules_to_suppress as Json[] | undefined;
    return rules === undefined ? [] : [[id, rules.map((rule) => [rule.id, rule.reason])] as const];
  });
  return Object.fromEntries(carried) as Record<string, [string, string][]>;
}

const workdirs: string[] = [];

after(() => {
  for (const workdir of workdirs) rmSync(workdir, { recursive: true, force: true });
});

/**
 * Copies the sample settings scan, setting each named value (adding it if absent). Bedrock is on
 * unless a test turns it off: the sample cluster leaves it off, and most of these tests cover it.
 */
function configWith(overrides: Record<string, string | number | boolean | string[]>): string {
  const attribute = (value: string | number | boolean | string[]): Json => {
    if (Array.isArray(value)) return { L: value.map((entry) => ({ S: entry })) };
    if (typeof value === "number") return { N: String(value) };
    if (typeof value === "boolean") return { BOOL: value };
    return { S: value };
  };
  overrides = { ...ECS_SHARED_CAPACITY_VALUES, 'cluster-manager.bedrock.enabled': true, ...overrides };
  const scan = readJson(CONFIG_FILE);
  const remaining = new Set(Object.keys(overrides));
  for (const item of scan.Items as Json[]) {
    const key = item.key?.S as string | undefined;
    const value = key === undefined ? undefined : overrides[key];
    if (key !== undefined && value !== undefined && remaining.delete(key)) item.value = attribute(value);
  }
  for (const key of remaining) {
    const value = overrides[key];
    if (value === undefined) throw new Error(`Missing override for ${key}`);
    (scan.Items as Json[]).push({ key: { S: key }, value: attribute(value), version: { N: '1' } });
  }
  const workdir = mkdtempSync(join(tmpdir(), 'ideactl-cm-config-'));
  workdirs.push(workdir);
  const file = join(workdir, 'cluster-settings.json');
  writeFileSync(file, JSON.stringify(scan));
  return file;
}

interface Synthesized {
  template: Json;
  manifest: Json;
  assets: Json;
}

/**
 * `nag: true` leaves the cdk-nag aspect on. Deploys run with it off (idea-admin.sh defaults
 * `IDEA_ADMIN_ENABLE_CDK_NAG_SCAN` to false), which is what makes the unsuppressed
 * `AwsSolutions-SMG4` finding on the JWT signing secret survivable.
 */
async function synthClusterManagerUncached(
  configFile: string = CONFIG_FILE,
  options: { nag?: boolean } = {},
): Promise<Synthesized> {
  const workdir = mkdtempSync(join(tmpdir(), 'ideactl-cm-'));
  workdirs.push(workdir);
  cpSync(CONTEXT_FILE, join(workdir, 'cdk.context.json'));
  cpSync(join(PKG, 'cdk.json'), join(workdir, 'cdk.json'));
  const outdir = join(workdir, `cdk.out.${MODULE}`);

  const previousCwd = process.cwd();
  const previousOutdir = process.env.CDK_OUTDIR;
  const previousNag = process.env.IDEA_ADMIN_ENABLE_CDK_NAG_SCAN;
  process.chdir(workdir);
  process.env.CDK_OUTDIR = outdir;
  if (options.nag !== true) process.env.IDEA_ADMIN_ENABLE_CDK_NAG_SCAN = 'false';
  try {
    const app = await buildApp(
      {
        clusterName: CLUSTER,
        awsRegion: REGION,
        moduleId: MODULE,
        moduleName: MODULE,
        deploymentId: DEPLOYMENT_ID,
        terminationProtection: true,
        configFile: configFile === CONFIG_FILE ? configWith({}) : configFile,
        synthReadsFile: SYNTH_READS,
      },
      { [MODULE]: async () => buildStack },
    );
    app.synth();
    return {
      template: readJson(join(outdir, `${STACK}.template.json`)),
      manifest: readJson(join(outdir, 'manifest.json')),
      assets: readJson(join(outdir, `${STACK}.assets.json`)),
    };
  } finally {
    process.chdir(previousCwd);
    if (previousOutdir === undefined) delete process.env.CDK_OUTDIR;
    else process.env.CDK_OUTDIR = previousOutdir;
    if (previousNag === undefined) delete process.env.IDEA_ADMIN_ENABLE_CDK_NAG_SCAN;
    else process.env.IDEA_ADMIN_ENABLE_CDK_NAG_SCAN = previousNag;
  }
}

const synthDefaultClusterManager = cacheSetup(async () => synthClusterManagerUncached());

/**
 * Reuses the immutable default-fixture synthesis and clones its plain JSON
 * result. Configuration branches and security scans always synthesize fresh.
 */
async function synthClusterManager(
  configFile: string = CONFIG_FILE,
  options: { nag?: boolean } = {},
): Promise<Synthesized> {
  if (configFile === CONFIG_FILE && options.nag !== true) {
    return synthDefaultClusterManager();
  }
  return synthClusterManagerUncached(configFile, options);
}

/** The `DeletionPolicy` / `UpdateReplacePolicy` pair, `null` where the attribute is absent. */
function removalPolicies(template: Json): Record<string, [unknown, unknown]> {
  const out: Record<string, [unknown, unknown]> = {};
  for (const [id, resource] of Object.entries(template.Resources as Json)) {
    if ((resource as Json).Type === 'AWS::CDK::Metadata') continue;
    out[id] = [(resource as Json).DeletionPolicy ?? null, (resource as Json).UpdateReplacePolicy ?? null];
  }
  return out;
}

describe('cluster-manager stack manifest', () => {
  test('carries the stack name, tags and termination protection the deploy reads', async () => {
    const { manifest } = await synthClusterManager();
    const artifact = manifest.artifacts[STACK];

    assert.equal(artifact.type, 'aws:cloudformation:stack');
    assert.equal(artifact.displayName, STACK);
    assert.equal(artifact.properties.templateFile, `${STACK}.template.json`);
    // on by default: a port that drops it makes production stacks deletable
    assert.equal(artifact.properties.terminationProtection, true);
    assert.deepEqual(artifact.properties.tags, {
      'idea:ClusterName': CLUSTER,
      'idea:ModuleId': MODULE,
      'idea:ModuleName': MODULE,
      'idea:ModuleVersion': artifact.properties.tags['idea:ModuleVersion'],
    });
    assert.match(artifact.properties.tags['idea:ModuleVersion'], /^\d+\.\d+\.\d+/);
    assert.equal(artifact.dependencies?.[0], `${STACK}.assets`);
  });

  test('synthesizes against the cluster qualifier, bucket and cdk/ prefix', async () => {
    const { manifest, assets, template } = await synthClusterManager();
    const artifact = manifest.artifacts[STACK];

    // shake_256('sample-one').hexdigest(5): the qualifier every bootstrap role name embeds
    const qualifier = 'dab4a722a1';
    assert.equal(artifact.properties.bootstrapStackVersionSsmParameter, `/cdk-bootstrap/${qualifier}/version`);
    assert.equal(artifact.properties.requiresBootstrapStackVersion, 6);
    assert.match(artifact.properties.assumeRoleArn, new RegExp(`role/cdk-${qualifier}-deploy-role-`));
    assert.match(
      artifact.properties.cloudFormationExecutionRoleArn,
      new RegExp(`role/cdk-${qualifier}-cfn-exec-role-`),
    );
    assert.match(artifact.properties.lookupRole.arn, new RegExp(`role/cdk-${qualifier}-lookup-role-`));
    assert.equal(template.Parameters.BootstrapVersion.Default, `/cdk-bootstrap/${qualifier}/version`);
    assert.ok(template.Rules.CheckBootstrapVersion !== undefined);

    // assets go to the cluster bucket under cdk/, not the bootstrap staging bucket
    const bucket = `${CLUSTER}-cluster-${REGION}-`;
    assert.ok(artifact.properties.stackTemplateAssetObjectUrl.startsWith(`s3://${bucket}`));
    assert.ok(artifact.properties.stackTemplateAssetObjectUrl.includes('/cdk/'));
    const destinations = Object.values(assets.files as Json).flatMap((file: Json) =>
      Object.values(file.destinations as Json),
    );
    assert.ok(destinations.length >= 3, 'template plus the two lambda packages');
    for (const destination of destinations as Json[]) {
      assert.ok(destination.bucketName.startsWith(bucket));
      assert.ok(destination.objectKey.startsWith('cdk/'));
    }
  });

  test('exports nothing and imports nothing', async () => {
    const { template } = await synthClusterManager();
    assert.equal(template.Outputs, undefined);
    assert.ok(!JSON.stringify(template).includes('Fn::ImportValue'));
  });
});

describe('cluster-manager removal policies', () => {

  test('the stateful resources have the policies the upgrade path depends on', async () => {
    const { template } = await synthClusterManager();
    const policies = removalPolicies(template);

    // explicit applyRemovalPolicy(DESTROY) on the OAuth pair, CDK's default on the queues and
    // every custom resource
    // Custom resources hold nothing of their own and still delete in both directions.
    for (const id of [
      'projectroleboundaries',
      'bedrockinvocationloggroup',
      'webportalendpoint',
      'externalendpoint',
      'internalendpoint',
      'sampleoneclustermanagersettings',
    ]) {
      assert.deepEqual(policies[id], ['Delete', 'Delete'], id);
    }

    // The secrets and the queues keep the teardown behaviour the upgrade path depends on and are
    // never lost to a replacement. A replaced secret gets a new name, so the retained one does not
    // hold the name the replacement needs.
    for (const id of [
      'clustermanagerclientid',
      'clustermanagerclientsecret',
      'clustertaskssqsqueue319A7909',
      'clustertaskssqsqueuedlq6F21DEB2',
      'notificationssqsqueue60B47557',
      'notificationssqsqueuedlqDE01C0A5',
    ]) {
      assert.deepEqual(policies[id], ['Delete', 'Retain'], id);
    }

    // no removal policy at all: adding Retain here changes the template and can strand the
    // resource on the next delete. The JWT secret is the trap - its name is reserved for the
    // recovery window, so a Retain then recreate cycle cannot redeploy.
    for (const id of [
      'clustermanagertaskrole5581B7DF',
      'clustermanagertaskexecutionrole4BAA7283',
      'projectroleboundaryD13C6967',
      'bedrockinvocationlogging054720CC',
      'clustermanagersecuritygroupDD4A1A52',
    ]) {
      assert.deepEqual(policies[id], [null, null], id);
    }

    // Stateful, and still no DeletionPolicy: the JWT secret's name is reserved for the recovery
    // window, so a Retain then recreate cycle could not redeploy. Only the update-replace side
    // moves, and a replacement of a secret is forced by its name changing, so the retained one
    // never holds the name the replacement wants.
    for (const id of [
      'clustermanagerjwtsigningsecret',
      'sampleoneuserpoolresourceserver618884B4',
      'sampleoneuserpoolclustermanagerclient58102CC9',
      'clustermanageradministratorsgroup',
      'clustermanagerusersgroup',
      'clustertaskssqsqueuePolicy751D36E7',
      'notificationssqsqueuePolicy42CF8D41',
    ]) {
      assert.deepEqual(policies[id], [null, 'Retain'], id);
    }
  });
});

describe('cluster-manager branches', () => {

  test('the bedrock delivery role carries the confused-deputy condition on statement 0', async () => {
    const { template } = await synthClusterManager();
    const statements =
      template.Resources.bedrockinvocationlogging054720CC.Properties.AssumeRolePolicyDocument.Statement;
    assert.equal(statements.length, 1);
    assert.deepEqual(statements[0].Condition, {
      StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } },
    });
  });

  test('RetentionInDays is a string, and is omitted when the value is not a valid retention', async () => {
    const { template } = await synthClusterManager();
    assert.equal(template.Resources.bedrockinvocationloggroup.Properties.RetentionInDays, '30');

    const invalid = await synthClusterManager(
      configWith({ 'cluster-manager.bedrock.invocation_logging.log_retention_in_days': '45' }),
    );
    const properties = invalid.template.Resources.bedrockinvocationloggroup.Properties;
    assert.deepEqual(Object.keys(properties).sort(), ['LogGroupName', 'ServiceToken']);
  });

  test('bedrock disabled drops its nine resources and its three settings', async () => {
    const { template } = await synthClusterManager(
      configWith({ 'cluster-manager.bedrock.enabled': false }),
    );
    for (const id of [
      'projectroleboundaryD13C6967',
      'detachprojectboundarieslambdapolicy941B0FC6',
      'detachprojectboundariesrole7673BE61',
      'detachprojectboundarieslambdaBF006DAF',
      'projectroleboundaries',
      'ensurebedrockloggrouplambdapolicy4449C6A0',
      'ensurebedrockloggrouprole894DBCE5',
      'ensurebedrockloggrouplambda051BC7B4',
      'bedrockinvocationloggroup',
      'bedrockinvocationlogging054720CC',
      'bedrockinvocationloggingpolicyD7BA525E',
    ]) {
      assert.equal(template.Resources[id], undefined, id);
    }
    const settings = template.Resources.sampleoneclustermanagersettings.Properties.settings;
    assert.equal(settings['bedrock.invocation_log_group_name'], undefined);
    assert.equal(settings['bedrock.invocation_log_role_arn'], undefined);
    assert.ok(settings['jwt_signing_secret_arn'] !== undefined);
  });

  test('the cdk-nag suppressions are these, resource for resource', async () => {
    // Every suppression is part of the template, so a lost one and an invented one are both a
    // `cdk diff` on a stack that must not diff.
    const { template } = await synthClusterManager(CONFIG_FILE, { nag: true });
    const scoped = 'Wild-card policies are scoped with conditions and/or applicable prefixes.';
    const node: [string, string] = ['AwsSolutions-L1', 'Node 22 is the runtime the deploy tool is built and tested with.'];
    const oauth: [string, string] = ['AwsSolutions-SMG4', 'Secret rotation not applicable for OAuth 2.0 ClientId/Secret'];
    assert.deepEqual(nagSuppressions(template), {
      clustermanagerclientid: [oauth],
      clustermanagerclientsecret: [oauth],
      clustertaskssqsqueuedlq6F21DEB2: [['AwsSolutions-SQS3', 'Dead letter queue']],
      notificationssqsqueuedlqDE01C0A5: [['AwsSolutions-SQS3', 'Dead letter queue']],
      projectroleboundaryD13C6967: [
        [
          'AwsSolutions-IAM5',
          'AWS Managed Policies are expected to be customized and scoped down.AWS Managed policies are copied over to enable these customizations.',
        ],
      ],
      detachprojectboundarieslambdapolicy941B0FC6: [['AwsSolutions-IAM5', scoped]],
      detachprojectboundarieslambdaBF006DAF: [node],
      ensurebedrockloggrouplambdapolicy4449C6A0: [['AwsSolutions-IAM5', scoped]],
      ensurebedrockloggrouplambda051BC7B4: [node],
      bedrockinvocationloggingpolicyD7BA525E: [['AwsSolutions-IAM5', scoped]],
      clustermanagersecuritygroupDD4A1A52: [['AwsSolutions-EC23', 'suppress warning: parameter referencing intrinsic function']],
      clustermanagertaskrole5581B7DF: [['AwsSolutions-IAM5', 'CDK grants use per-resource wildcards.']],
      clustermanagertaskapplicationpolicyF32F7B67: [['AwsSolutions-IAM5', scoped]],
      clustermanagertasktablespolicy67DF7E2B: [['AwsSolutions-IAM5', scoped]],
      clustermanagertaskprojectspolicyCF6CB991: [['AwsSolutions-IAM5', scoped]],
      clustermanagertaskexecutionrole4BAA7283: [
        ['AwsSolutions-IAM4', 'AmazonECSTaskExecutionRolePolicy is the documented role for pulling the image and writing task logs.'],
        ['AwsSolutions-IAM5', "The default policy holds the CDK grants for the task's secrets and log streams, which are per-resource wildcards."],
      ],
      clustermanagertaskdefinitionF3EC0AA3: [
        [
          'AwsSolutions-ECS2',
          'Environment variables carry non-secret cluster configuration; secrets reach the task through Secrets Manager references.',
        ],
      ],
    });

    // cdk-nag raises AwsSolutions-SMG4 on the JWT signing secret (a CfnSecret with no rotation
    // schedule) and it stays unsuppressed: deploys run with IDEA_ADMIN_ENABLE_CDK_NAG_SCAN off, and
    // a suppression would add a Metadata block to a stack that must not diff.
    assert.equal(template.Resources.clustermanagerjwtsigningsecret.Metadata?.cdk_nag, undefined);
  });

  /** The name of the target group an endpoint's forward action points at. */
  function forwardedTargetGroupName(resources: Json, endpointId: string): unknown {
    const actions = (resources[endpointId] as Json).Properties.actions as Json[];
    const arn = actions[0]?.TargetGroupArn as Json;
    const referenced = arn?.Ref as string | undefined;
    if (referenced === undefined) return arn;
    return (resources[referenced] as Json | undefined)?.Properties?.Name;
  }

  test("ecs.enabled removes the host shape and repoints the retained endpoints", async () => {
    const { template } = await synthClusterManager(configWith({ ...ECS_SHARED_CAPACITY_VALUES }));
    const resources = template.Resources as Json;

    for (const id of [
      "clustermanagerltProfileFDAFAF8F",
      "clustermanagerlt5189880B",
      "clustermanagerasgASGBD35240A",
      "clustermanagerasgScalingPolicycpuutilizationscalingpolicyF99F846C",
      "webportaltargetgroup",
      "clustermanagerexternaltargetgroup",
      "clustermanagerinternaltargetgroup",
      // the host role and its policy: the task runs as an identity this stack creates
      "clustermanagerrole4D8ECACE",
      "clustermanagerpolicyEF9BA73D",
    ]) {
      assert.equal(resources[id], undefined, id);
    }
    // nor the host's SSH ingress from the bastion
    assert.deepEqual(Object.keys(resources).filter((id) => id.includes("bastionhostsecuritygroup")), []);

    assert.equal(forwardedTargetGroupName(resources, "webportalendpoint"), `${CLUSTER}-cm-ecs-w-${TARGET_GROUP_HASH["cluster-manager"]}`);
    assert.equal(forwardedTargetGroupName(resources, "externalendpoint"), `${CLUSTER}-cm-ecs-e-${TARGET_GROUP_HASH["cluster-manager"]}`);
    assert.equal(forwardedTargetGroupName(resources, "internalendpoint"), `${CLUSTER}-cm-ecs-i-${TARGET_GROUP_HASH["cluster-manager"]}`);
    assert.match(
      JSON.stringify(resources.clustermanagertaskrole5581B7DF.Properties.AssumeRolePolicyDocument),
      /ecs-tasks\./,
    );

    // The published identity is the service name spelled out, not a reference to the service: the
    // service has to start after this resource, because the application reads its rows at boot.
    const settings = resources.sampleoneclustermanagersettings.Properties.settings;
    assert.equal(settings.asg_name, `${CLUSTER}-cluster-manager`);
    assert.match(
      JSON.stringify(settings.asg_arn),
      new RegExp(`service/${CLUSTER}-ecs/${CLUSTER}-cluster-manager`),
    );

    for (const id of [
      "sampleoneuserpoolclustermanagerclient58102CC9",
      "clustermanagerjwtsigningsecret",
      "clustertaskssqsqueue319A7909",
      "notificationssqsqueue60B47557",
      "clustermanagersecuritygroupDD4A1A52",
      "clustermanagersecuritygroupfromsampleoneclustermanagerexternalloadbalancersecuritygroupC28CBA8C844384D529EE",
      "bedrockinvocationloggroup",
      "sampleoneclustermanagersettings",
    ]) {
      assert.ok(resources[id] !== undefined, id);
    }

    // The task itself: one definition, one service, and the three target groups its endpoints
    // forward to.
    const ofType = (type: string): string[] =>
      Object.entries(resources).filter(([, resource]) => (resource as Json).Type === type).map(([id]) => id);
    assert.equal(ofType("AWS::ECS::TaskDefinition").length, 1, "one task definition");
    assert.equal(ofType("AWS::ECS::Service").length, 1, "one service");
    assert.equal(ofType("AWS::ElasticLoadBalancingV2::TargetGroup").length, 3, "three target groups");

    const taskDef = Object.values(resources).find((resource) => (resource as Json).Type === "AWS::ECS::TaskDefinition") as Json;
    const container = (taskDef.Properties.ContainerDefinitions as Json[]).find(
      (entry) => entry.Name === "cluster-manager-container",
    ) as Json;
    assert.equal(container.ReadonlyRootFilesystem, true);
    assert.deepEqual(
      (container.LinuxParameters.Tmpfs as Json[]).map((entry) => [entry.ContainerPath, entry.Size]),
      [["/tmp", 128], ["/run", 32], ["/root", 16], ["/var/lib/amazon", 16], ["/var/log/amazon", 16]],
    );
    assert.equal(container.Memory, container.MemoryReservation + 208);
    assert.ok(
      (container.Environment as Json[]).some(
        (entry) => entry.Name === "PYTHONDONTWRITEBYTECODE" && entry.Value === "1",
      ),
    );
    const service = Object.values(resources).find((resource) => (resource as Json).Type === "AWS::ECS::Service") as Json;
    assert.equal(service.Properties.EnableExecuteCommand, true);
  });
});
