/** The scheduler stack, synthesized through `app.ts` on the committed sample cluster. */

import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

import { buildApp } from '../../src/cdk/app.ts';
import { buildStack } from '../../src/cdk/stacks/scheduler.ts';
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

const MODULE_ID = 'scheduler';
/** `shake_256('sample-one').hexdigest(5)`, the bootstrap qualifier the synthesizer is built with. */
const QUALIFIER = 'dab4a722a1';

const workdirs: string[] = [];

after(() => {
  for (const workdir of workdirs) rmSync(workdir, { recursive: true, force: true });
});

/** Copies the sample settings scan, replacing the value of each named key (adding it if absent). */
function configWith(overrides: Record<string, string | number | boolean | string[]>): string {
  const attribute = (value: string | number | boolean | string[]): Json => {
    if (Array.isArray(value)) return { L: value.map((entry) => ({ S: entry })) };
    if (typeof value === 'number') return { N: String(value) };
    return typeof value === 'boolean' ? { BOOL: value } : { S: value };
  };
  overrides = { ...ECS_SHARED_CAPACITY_VALUES, ...overrides };
  const scan = readJson(CONFIG_FILE);
  const remaining = new Set(Object.keys(overrides));
  for (const item of scan.Items as Json[]) {
    const key = item.key?.S as string | undefined;
    if (key !== undefined && remaining.delete(key)) item.value = attribute(overrides[key]!);
  }
  for (const key of remaining) {
    (scan.Items as Json[]).push({ key: { S: key }, value: attribute(overrides[key]!), version: { N: '1' } });
  }
  const workdir = mkdtempSync(join(tmpdir(), 'ideactl-scheduler-config-'));
  workdirs.push(workdir);
  const file = join(workdir, 'cluster-settings.json');
  writeFileSync(file, JSON.stringify(scan));
  return file;
}

interface Synthesized {
  template: Json;
  /** The stack's entry in the cloud assembly manifest: none of this reaches the template. */
  artifact: Json;
}

async function synthSchedulerUncached(
  configFile: string = CONFIG_FILE,
  context: Record<string, string> = {},
): Promise<Synthesized> {
  const workdir = mkdtempSync(join(tmpdir(), 'ideactl-scheduler-'));
  const contextFile = join(workdir, 'cdk.context.json');
  cpSync(CONTEXT_FILE, contextFile);
  if (Object.keys(context).length > 0) {
    writeFileSync(contextFile, JSON.stringify({ ...readJson(CONTEXT_FILE), ...context }));
  }
  cpSync(join(PKG, 'cdk.json'), join(workdir, 'cdk.json'));
  const outdir = join(workdir, `cdk.out.${MODULE_ID}`);

  const previousCwd = process.cwd();
  const previousOutdir = process.env.CDK_OUTDIR;
  process.chdir(workdir);
  process.env.CDK_OUTDIR = outdir;
  try {
    const app = await buildApp(
      {
        clusterName: CLUSTER,
        awsRegion: REGION,
        moduleId: MODULE_ID,
        moduleName: MODULE_ID,
        deploymentId: DEPLOYMENT_ID,
        terminationProtection: true,
        configFile: configFile === CONFIG_FILE ? configWith({}) : configFile,
        synthReadsFile: SYNTH_READS,
      },
      { [MODULE_ID]: async () => buildStack },
    );
    app.synth();
    const manifest = readJson(join(outdir, 'manifest.json'));
    // Registered only once the synth is through: cdk-nag finishes writing its report after a
    // failed build returns, and deleting the directory under it turns the throw into an
    // unhandled ENOENT.
    workdirs.push(workdir);
    return {
      template: readJson(join(outdir, `${CLUSTER}-${MODULE_ID}.template.json`)),
      artifact: manifest.artifacts[`${CLUSTER}-${MODULE_ID}`] as Json,
    };
  } finally {
    process.chdir(previousCwd);
    if (previousOutdir === undefined) delete process.env.CDK_OUTDIR;
    else process.env.CDK_OUTDIR = previousOutdir;
  }
}

/** Everything but `AWS::CDK::Metadata`. */
function deployedResources(template: Json): Json {
  return Object.fromEntries(
    Object.entries(template.Resources as Json).filter(([, r]) => (r as Json).Type !== 'AWS::CDK::Metadata'),
  );
}

/** Logical id -> the two policies, present or absent, for every resource in a template. */
function retentionPolicies(template: Json): Record<string, Json> {
  return Object.fromEntries(
    Object.entries(deployedResources(template)).map(([id, resource]) => [
      id,
      {
        DeletionPolicy: (resource as Json).DeletionPolicy ?? null,
        UpdateReplacePolicy: (resource as Json).UpdateReplacePolicy ?? null,
      },
    ]),
  );
}

/** The sample settings with the shared container capacity rows, built once. */
let deployedConfigFile: string | undefined;
const deployedConfig = (): string => {
  deployedConfigFile ??= configWith({});
  return deployedConfigFile;
};

const synthCurrentScheduler = cacheSetup(async () => synthSchedulerUncached());
const synthDeployedScheduler = cacheSetup(async () => synthSchedulerUncached(deployedConfig()));

/**
 * Reuses each immutable fixture shape and clones its plain JSON result.
 * Configuration and context branches always synthesize fresh.
 */
async function synthScheduler(
  configFile: string = CONFIG_FILE,
  context: Record<string, string> = {},
): Promise<Synthesized> {
  if (Object.keys(context).length === 0) {
    if (configFile === CONFIG_FILE) return synthCurrentScheduler();
    if (configFile === deployedConfigFile) return synthDeployedScheduler();
  }
  return synthSchedulerUncached(configFile, context);
}

describe('scheduler stack', () => {

  test('every stateful resource carries the deletion policies the upgrade path depends on', async () => {
    const { template } = await synthScheduler(deployedConfig());
    const policies = retentionPolicies(template);

    // Nothing in this stack is retained on a deliberate teardown: a stack delete still takes the
    // queues, the secrets and the Cognito groups with it. Spelled out so a RemovalPolicy.RETAIN
    // cannot land unnoticed. The update-replace side is the one this branch moves.
    for (const id of [
      'schedulertaskrole97EFDFE5',
      'schedulercomputenoderoleB0A20C8B',
      'schedulerspotfleetrequestroleB0E009D7',
    ]) {
      assert.deepEqual(policies[id], { DeletionPolicy: null, UpdateReplacePolicy: null }, id);
    }
    // No teardown policy, and never lost to a replacement.
    for (const id of [
      'sampleoneuserpoolschedulerclient32ECCB58',
      'scheduleradministratorsgroup',
      'schedulerusersgroup',
    ]) {
      assert.deepEqual(policies[id], { DeletionPolicy: null, UpdateReplacePolicy: 'Retain' }, id);
    }
    // Custom resources hold nothing of their own and still delete in both directions.
    for (const id of ['externalendpoint', 'internalendpoint', 'sampleoneschedulersettings']) {
      assert.deepEqual(policies[id], { DeletionPolicy: 'Delete', UpdateReplacePolicy: 'Delete' }, id);
    }
    for (const id of ['schedulerclientid', 'schedulerclientsecret', 'jobstatusevents0A7392AC', 'jobstatuseventsdlqF3F9DBF4']) {
      assert.deepEqual(policies[id], { DeletionPolicy: 'Delete', UpdateReplacePolicy: 'Retain' }, id);
    }
  });

  test('the manifest carries the stack properties the template cannot', async () => {
    const { artifact, template } = await synthScheduler(deployedConfig());
    assert.equal(artifact.type, 'aws:cloudformation:stack');
    assert.equal(artifact.displayName, `${CLUSTER}-${MODULE_ID}`);
    assert.equal(artifact.properties.templateFile, `${CLUSTER}-${MODULE_ID}.template.json`);
    // Off by default in CDK, and a stack property rather than a template one: losing it would
    // silently allow the next deploy to delete the scheduler.
    assert.equal(artifact.properties.terminationProtection, true);
    assert.deepEqual(artifact.properties.tags, {
      'idea:ModuleId': MODULE_ID,
      'idea:ModuleName': MODULE_ID,
      'idea:ModuleVersion': template.Description.split('Version: ')[1],
      'idea:ClusterName': CLUSTER,
    });
    assert.equal(template.Description, `ModuleId: ${MODULE_ID}, Cluster: ${CLUSTER}, Version: ${artifact.properties.tags['idea:ModuleVersion']}`);

    // The synthesizer's qualifier decides which bootstrap stack the deploy reads its roles and
    // asset bucket from. It appears in the template only as the parameter default.
    assert.equal(
      template.Parameters.BootstrapVersion.Default,
      `/cdk-bootstrap/${QUALIFIER}/version`,
    );
    assert.equal(artifact.properties.bootstrapStackVersionSsmParameter, `/cdk-bootstrap/${QUALIFIER}/version`);
    assert.equal(artifact.properties.requiresBootstrapStackVersion, 6);
    for (const role of ['deploy-role', 'cfn-exec-role', 'lookup-role']) {
      const arn = JSON.stringify(artifact.properties);
      assert.ok(arn.includes(`cdk-${QUALIFIER}-${role}-`), role);
    }
    // The template asset goes to the cluster bucket under `cdk/`, not to a CDK-owned bucket.
    assert.match(
      artifact.properties.stackTemplateAssetObjectUrl as string,
      /^s3:\/\/sample-one-cluster-us-east-2-\d{12}\/cdk\//,
    );
  });

  test('the user pool client is ordered after the resource server', async () => {
    const { template } = await synthScheduler(deployedConfig());
    // The dependency is added by hand: CDK infers no edge between them, and without it the client
    // can be created before the scopes it references.
    assert.deepEqual(template.Resources.sampleoneuserpoolschedulerclient32ECCB58.DependsOn, [
      'sampleoneuserpoolresourceserver618884B4',
    ]);
  });
});

describe('scheduler stack branches', () => {
  test('the scheduler client may create the validation user and project', async () => {
    const { template } = await synthScheduler();
    const client = Object.values(template.Resources as Json).find(
      (resource) => resource.Type === 'AWS::Cognito::UserPoolClient',
    ) as Json;
    // compute image validation provisions its identity when no desktop controller does
    assert.deepEqual(client.Properties.AllowedOAuthScopes, [
      'scheduler/read',
      'scheduler/write',
      'cluster-manager/read',
      'cluster-manager/write',
    ]);
  });

  test('the configured hostname agrees across the task and published settings', async () => {
    const hostname = 'batch.sample-one.us-east-2.local';
    const { template } = await synthScheduler(configWith({
      ...ECS_SHARED_CAPACITY_VALUES,
      'scheduler.hostname': hostname,
    }));
    const task = Object.values(template.Resources as Json).find(
      (resource) => resource.Type === 'AWS::ECS::TaskDefinition',
    ) as Json;
    const containers = task.Properties.ContainerDefinitions as Json[];
    const scheduler = containers.find((container) =>
      container.Environment?.some((entry: Json) => entry.Name === 'IDEA_SCHEDULER_DNS_NAME'),
    );
    assert.equal(scheduler?.Environment.find((entry: Json) => entry.Name === 'IDEA_SCHEDULER_DNS_NAME').Value, hostname);
    assert.equal(template.Resources.sampleoneschedulersettings.Properties.settings.private_dns_name, hostname);

    const sidecar = containers.find((container) => container.Name === 'scheduler-openpbs-logs');
    assert.ok(sidecar);
    const script = sidecar.Command[0] as string;
    for (const directory of ['server_logs', 'sched_logs', 'server_priv/accounting']) {
      assert.ok(script.includes(`${directory}'/*`), directory);
    }
    assert.match(script, /tail -n "\$from_line" -F/);
    assert.match(script, /sleep 30/);
    assert.doesNotMatch(script, /\*\.log|exec tail/);

  });

  test('bedrock for jobs adds the queue grant, the pass-role grant and the setting', async () => {
    const { template } = await synthScheduler(
      configWith({
        'scheduler.use_stable_server_name': false,
        'scheduler.bedrock.enabled': true,
        'cluster-manager.bedrock.enabled': true,
      }),
    );
    const queuePolicy = template.Resources.jobstatuseventsPolicy9878DDAE.Properties.PolicyDocument
      .Statement as Json[];
    assert.deepEqual(
      queuePolicy.map((statement) => statement.Sid),
      ['AlwaysEncrypted', 'ProjectRoleJobStatusEvents'],
    );
    const projectRoleArn = queuePolicy[1]!.Condition.ArnLike['aws:PrincipalArn'] as string;
    assert.match(projectRoleArn, /:role\/idea\/sample-one\/projects\/\*$/);

    const settings = template.Resources.sampleoneschedulersettings.Properties.settings;
    assert.equal(settings['bedrock.project_pass_role_arn'], projectRoleArn);

    const statements = template.Resources.schedulertaskpolicy47589ABF.Properties.PolicyDocument
      .Statement as Json[];
    assert.ok(statements.some((statement) => statement.Sid === 'PassProjectRoles'));
  });

  test('the dlq is a dead letter queue with no queue of its own', async () => {
    const { template } = await synthScheduler(deployedConfig());
    const dlq = template.Resources.jobstatuseventsdlqF3F9DBF4;
    assert.equal(dlq.Properties.RedrivePolicy, undefined);
    assert.deepEqual(dlq.Metadata.cdk_nag.rules_to_suppress, [
      { reason: 'Dead letter queue', id: 'AwsSolutions-SQS3' },
    ]);
    assert.equal(
      template.Resources.jobstatusevents0A7392AC.Properties.RedrivePolicy.maxReceiveCount,
      10,
    );
  });

  test('ecs.enabled needs no prior write of use_stable_server_name', async () => {
    // The policy template grants route53:ChangeResourceRecordSets on the row or the flag, and the
    // stack writes the row itself, so a cluster whose row is still false gets the permission on this
    // deploy and the row after it. No operator step, no ordering between a write and a render.
    const { template } = await synthScheduler(
      configWith({ ...ECS_SHARED_CAPACITY_VALUES, 'scheduler.use_stable_server_name': false }),
    );
    const statements = template.Resources.schedulertaskpolicy47589ABF.Properties.PolicyDocument
      .Statement as Json[];
    assert.ok(
      statements.some((statement) => statement.Sid === 'SchedulerDnsRecord'),
      'the task can update its own record on the deploy that turns the flag on',
    );
    assert.equal(
      template.Resources.sampleoneschedulersettings.Properties.settings.use_stable_server_name,
      true,
    );
  });

  /** The name of the target group an endpoint's forward action points at. */
  function forwardedTargetGroupName(resources: Json, endpointId: string): unknown {
    const actions = (resources[endpointId] as Json).Properties.actions as Json[];
    const arn = actions[0]?.TargetGroupArn as Json;
    const referenced = arn?.Ref as string | undefined;
    if (referenced === undefined) return arn;
    return (resources[referenced] as Json | undefined)?.Properties?.Name;
  }

  test("ecs.enabled removes the scheduler host and keeps the service-facing resources", async () => {
    const { template } = await synthScheduler(
      configWith({ ...ECS_SHARED_CAPACITY_VALUES, "scheduler.use_stable_server_name": true }),
    );
    const resources = template.Resources as Json;

    // The record leaves the template here. It survives in the hosted zone because the retain-only
    // stage above recorded Retain against it, and the task upserts the same name.
    for (const id of [
      "schedulerltC82E59C0",
      "schedulerinstance",
      "schedulerschedulerinstanceprofile",
      "schedulerdnsrecord4F3D9346",
      "schedulerexternaltargetgroup",
      "schedulerinternaltargetgroup",
      // the host role and its policy: the task runs as an identity this stack creates
      "schedulerrole9B80A9F3",
      "schedulerpolicyFF65A604",
    ]) {
      assert.equal(resources[id], undefined, id);
    }
    // nor the host's SSH ingress from the bastion
    assert.deepEqual(Object.keys(resources).filter((id) => id.includes("bastionhostsecuritygroup")), []);

    assert.equal(forwardedTargetGroupName(resources, "externalendpoint"), `${CLUSTER}-sched-ecs-e-${TARGET_GROUP_HASH["scheduler"]}`);
    assert.equal(forwardedTargetGroupName(resources, "internalendpoint"), `${CLUSTER}-sched-ecs-i-${TARGET_GROUP_HASH["scheduler"]}`);
    // The endpoint handler also reads the singular property, which stays in step with the action.
    assert.deepEqual(
      resources.externalendpoint.Properties.target_group_arn,
      (resources.externalendpoint.Properties.actions as Json[])[0]?.TargetGroupArn,
    );
    assert.deepEqual(
      resources.internalendpoint.Properties.target_group_arn,
      (resources.internalendpoint.Properties.actions as Json[])[0]?.TargetGroupArn,
    );

    assert.match(
      JSON.stringify(resources.schedulertaskrole97EFDFE5.Properties.AssumeRolePolicyDocument),
      /ecs-tasks\./,
    );
    const settings = resources.sampleoneschedulersettings.Properties.settings as Json;
    assert.equal(settings.private_dns_name, "scheduler.sample-one.us-east-2.local");
    // Written, not inherited: the task reads this row to update the record, and the compute node
    // template reads it to resolve the scheduler through the private zone instead of an address pin.
    assert.equal(settings.use_stable_server_name, true);
    assert.equal(settings.private_ip, undefined);
    assert.equal(settings.instance_id, undefined);
    assert.equal(settings.public_ip, undefined);

    for (const id of [
      "sampleoneuserpoolschedulerclient32ECCB58",
      "scheduleradministratorsgroup",
      "schedulerusersgroup",
      "schedulertaskpolicy47589ABF",
      "schedulersecuritygroupFC4F1A4A",
      "schedulercomputenodesecuritygroup98545405",
      "schedulercomputenoderoleB0A20C8B",
      "schedulercomputenodeinstanceprofile",
      "schedulerspotfleetrequestroleB0E009D7",
      "jobstatusevents0A7392AC",
      "externalendpoint",
      "internalendpoint",
      "sampleoneschedulersettings",
    ]) {
      assert.ok(resources[id] !== undefined, id);
    }

    // The task itself, its two target groups, and the file system that carries PBS state across a
    // replacement. The instance is gone; the state is not.
    const ofType = (type: string): string[] =>
      Object.entries(resources).filter(([, resource]) => (resource as Json).Type === type).map(([id]) => id);
    assert.equal(ofType("AWS::ECS::TaskDefinition").length, 1, "one task definition");
    assert.equal(ofType("AWS::ECS::Service").length, 1, "one service");
    assert.equal(ofType("AWS::ElasticLoadBalancingV2::TargetGroup").length, 2, "two target groups");
    assert.equal(ofType("AWS::EFS::FileSystem").length, 1, "the PBS state file system");
    assert.equal(ofType("AWS::EFS::AccessPoint").length, 1, "the PBS access point");
  });
});

describe('scheduler service token client', () => {
  const added = [
    'schedulerserviceclient',
    'schedulerserviceclientid',
    'schedulerserviceclientsecret',
  ];

  test('with public access allowed, the template has no trace of it', async () => {
    const { template } = await synthScheduler(configWith({ 'identity-provider.cognito.block_public_access': false }));
    for (const id of added) assert.equal(template.Resources[id], undefined, id);
    assert.doesNotMatch(JSON.stringify(template), /ALLOW_CLIENT_TOKEN_AUTH|service_client|service_token_api/);
  });

  test('on, it adds a client and its secrets and leaves everything else alone', async () => {
    const { template: before } = await synthScheduler(deployedConfig());
    const { template: after } = await synthScheduler(configWith({ 'identity-provider.cognito.block_public_access': true }));
    const ids = (template: Json): string[] => Object.keys(deployedResources(template)).sort();
    assert.deepEqual(ids(after).filter((id) => !ids(before).includes(id)), added);

    // the old client and its secrets are what a rollback uses
    for (const id of ids(before)) {
      if (id === 'sampleoneschedulersettings') continue;
      assert.deepEqual(after.Resources[id], before.Resources[id], id);
    }
    const { service_token_api: tokenApi, service_client_id: clientId, service_client_secret: clientSecret, ...rest } =
      after.Resources.sampleoneschedulersettings.Properties.settings;
    assert.deepEqual(rest, before.Resources.sampleoneschedulersettings.Properties.settings);
    assert.deepEqual([tokenApi, clientId, clientSecret], [true, { Ref: added[1] }, { Ref: added[2] }]);

    const client = after.Resources[added[0]!];
    // Cognito refuses the token flow next to any other
    assert.deepEqual(client.Properties.ExplicitAuthFlows, ['ALLOW_CLIENT_TOKEN_AUTH']);
    assert.equal(client.Properties.GenerateSecret, true);
    assert.deepEqual(client.Properties.AllowedOAuthFlows, ['client_credentials']);
    assert.deepEqual(
      client.Properties.AllowedOAuthScopes,
      before.Resources.sampleoneuserpoolschedulerclient32ECCB58.Properties.AllowedOAuthScopes,
    );
    assert.deepEqual(client.DependsOn, before.Resources.sampleoneuserpoolschedulerclient32ECCB58.DependsOn);
    assert.equal(client.UpdateReplacePolicy, 'Retain');

    // the task role reads secrets by these tags
    for (const id of added.slice(1)) {
      const old = before.Resources[id.replace('service', '')];
      assert.deepEqual(after.Resources[id].Properties.Tags, old.Properties.Tags, id);
    }
  });

  test('off again after a deploy wrote its row, the client stays and the module is told not to use it', async () => {
    const { template: on } = await synthScheduler(configWith({ 'identity-provider.cognito.block_public_access': true }));
    const { template: off } = await synthScheduler(configWith({ 'identity-provider.cognito.block_public_access': false, 'scheduler.service_client_id': 'arn:client-id' }));
    on.Resources.sampleoneschedulersettings.Properties.settings.service_token_api = false;
    assert.deepEqual(off, on);
  });
});
