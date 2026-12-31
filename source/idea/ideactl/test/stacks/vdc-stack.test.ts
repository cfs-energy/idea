/**
 * The virtual desktop controller (`vdc`) stack, synthesized through `app.ts` on the committed
 * sample cluster.
 *
 * Covers the cloud-assembly manifest the CDK CLI deploys from (termination protection, stack tags,
 * environment, the bootstrap qualifier), the removal policy on every stateful resource, and the
 * config branches (QUIC, a provided gateway certificate, GovCloud).
 */

import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

import { buildApp } from '../../src/cdk/app.ts';
import { buildStack } from '../../src/cdk/stacks/vdc.ts';
import {
  ECS_CAPACITY_PROVIDER,
  ECS_CPU_ARCHITECTURE,
  ECS_GATEWAY_TASK_DESIRED,
  ECS_SHARED_CAPACITY,
  TARGET_GROUP_HASH,
} from '../support/ecs-harness.ts';
import {
  CLUSTER,
  CONFIG_FILE,
  CONTEXT_FILE,
  DEPLOYMENT_ID,
  PKG,
  REGION,
  SYNTH_READS,
  readJson,
  settingsLookup,
  type Json,
} from '../support/construct-harness.ts';
import { cacheSetup } from '../support/setup-cache.ts';

const MODULE_ID = 'vdc';
const MODULE_NAME = 'virtual-desktop-controller';
const STACK_NAME = `${CLUSTER}-${MODULE_ID}`;

const workdirs: string[] = [];

after(() => {
  for (const workdir of workdirs) rmSync(workdir, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const workdir = mkdtempSync(join(tmpdir(), prefix));
  workdirs.push(workdir);
  return workdir;
}

/** Copies the sample settings scan, replacing the typed value of each named key (adding it if absent). */
function configWith(overrides: Record<string, Json>): string {
  overrides = { ...ECS_SHARED_CAPACITY, ...overrides };
  const scan = readJson(CONFIG_FILE);
  const remaining = new Set(Object.keys(overrides));
  for (const item of scan.Items as Json[]) {
    const key = item.key?.S as string | undefined;
    if (key !== undefined && remaining.delete(key)) item.value = overrides[key];
  }
  for (const key of remaining) {
    (scan.Items as Json[]).push({ key: { S: key }, value: overrides[key], version: { N: '1' } });
  }
  const file = join(scratch('ideactl-vdc-config-'), 'cluster-settings.json');
  writeFileSync(file, JSON.stringify(scan));
  return file;
}

interface SynthOptions {
  configFile?: string;
  terminationProtection?: boolean;
  /** Extra CDK context, merged over the sample `cdk.context.json`. */
  context?: Record<string, unknown>;
  /**
   * Leaves the working directory behind. A build that throws leaves an un-synthesized `App`, whose
   * exit-time autosynth would otherwise write into a directory this suite has already removed.
   */
  keepWorkdir?: boolean;
}

/** Synthesizes the stack and returns both the template and the manifest artifact for it. */
async function synthVdcUncached(options: SynthOptions = {}): Promise<{ template: Json; artifact: Json }> {
  const workdir =
    options.keepWorkdir === true
      ? mkdtempSync(join(tmpdir(), 'ideactl-vdc-kept-'))
      : scratch('ideactl-vdc-');
  const context = { ...readJson(CONTEXT_FILE), ...(options.context ?? {}) };
  writeFileSync(join(workdir, 'cdk.context.json'), JSON.stringify(context));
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
        moduleName: MODULE_NAME,
        deploymentId: DEPLOYMENT_ID,
        terminationProtection: options.terminationProtection ?? true,
        configFile: options.configFile ?? configWith({}),
        synthReadsFile: SYNTH_READS,
      },
      { [MODULE_NAME]: async () => buildStack },
    );
    app.synth();
    return {
      template: readJson(join(outdir, `${STACK_NAME}.template.json`)),
      artifact: (readJson(join(outdir, 'manifest.json')).artifacts as Json)[STACK_NAME] as Json,
    };
  } finally {
    process.chdir(previousCwd);
    if (previousOutdir === undefined) delete process.env.CDK_OUTDIR;
    else process.env.CDK_OUTDIR = previousOutdir;
  }
}

const synthDefaultVdc = cacheSetup(async () => synthVdcUncached());

/**
 * Reuses the immutable default-fixture synthesis and clones its plain JSON
 * result. Every configuration or manifest branch still synthesizes fresh.
 */
async function synthVdc(options: SynthOptions = {}): Promise<{ template: Json; artifact: Json }> {
  if (Object.keys(options).length === 0) {
    return synthDefaultVdc();
  }
  return synthVdcUncached(options);
}

/** Everything but `AWS::CDK::Metadata`. */
function deployedResources(template: Json): Json {
  return Object.fromEntries(
    Object.entries(template.Resources as Json).filter(([, r]) => (r as Json).Type !== 'AWS::CDK::Metadata'),
  );
}

function resourcesOfType(template: Json, type: string): Json {
  return Object.fromEntries(
    Object.entries(template.Resources as Json).filter(([, r]) => (r as Json).Type === type),
  );
}

/**
 * The resources that delete with the stack. A logical-id change on any of these *deletes* the
 * resource, which for the Cognito client secret and the two Secrets Manager secrets means every
 * running vdc process loses its credentials.
 */
const DELETE_ON_REPLACE = [
  'controllerendpointext',
  'controllerendpointint',
  'dcvbrokeragentendpoint',
  'dcvbrokerclientendpoint',
  'dcvbrokergatewayendpoint',
  'sampleonevdcsettings',
  'vdcclientid',
  'vdcclientsecret',
  'virtualdesktopcontrollereventsqueue3DC7EB29',
  'virtualdesktopcontrollereventsqueuedlqB772F1E2',
  'virtualdesktopcontrollerqueue704023D5',
  'virtualdesktopcontrollerqueuedlq328258C4',
];

/** The defused certificate custom resource, the one thing in this stack retained on delete. */
const RETAINED_CERTIFICATE = 'sampleonevdcexternalcertgateway';

/** Stateful, but on the CloudFormation default: no policy is rendered at all. */
const NO_REMOVAL_POLICY = [
  'sampleoneuserpoolresourceserver618884B4',
  'sampleoneuserpooldcvsessionmanagerresourceserver2DB8A1B5',
  'sampleoneuserpoolvdcclient856332C3',
  'vdcadministratorsgroup',
  'vdcusersgroup',
];

describe('vdc stack, sample cluster', () => {

  test('the deploy-time manifest carries the stack name, tags and bootstrap qualifier', async () => {
    const { artifact } = await synthVdc();
    assert.equal(artifact.type, 'aws:cloudformation:stack');
    assert.equal(artifact.environment, `aws://123456789012/${REGION}`);
    assert.equal(artifact.displayName, STACK_NAME);

    // shake_256('sample-one').hexdigest(5): the qualifier every bootstrap role name embeds
    const qualifier = 'dab4a722a1';
    const role = (name: string): string =>
      `arn:\${AWS::Partition}:iam::123456789012:role/cdk-${qualifier}-${name}-role-123456789012-${REGION}`;
    const properties = artifact.properties as Json;
    // The template asset hash covers the template body; every other property drives how the CLI
    // deploys the stack.
    assert.match(
      properties.stackTemplateAssetObjectUrl as string,
      new RegExp(`^s3://${CLUSTER}-cluster-${REGION}-123456789012/cdk/[0-9a-f]{64}\\.json$`),
    );
    const { stackTemplateAssetObjectUrl: _url, ...rest } = properties;
    assert.deepEqual(rest, {
      templateFile: `${STACK_NAME}.template.json`,
      terminationProtection: true,
      tags: {
        'idea:ClusterName': CLUSTER,
        'idea:ModuleId': MODULE_ID,
        'idea:ModuleName': MODULE_NAME,
        'idea:ModuleVersion': properties.tags['idea:ModuleVersion'],
      },
      validateOnSynth: false,
      assumeRoleArn: role('deploy'),
      cloudFormationExecutionRoleArn: role('cfn-exec'),
      requiresBootstrapStackVersion: 6,
      bootstrapStackVersionSsmParameter: `/cdk-bootstrap/${qualifier}/version`,
      additionalDependencies: [`${STACK_NAME}.assets`],
      lookupRole: {
        arn: role('lookup'),
        requiresBootstrapStackVersion: 8,
        bootstrapStackVersionSsmParameter: `/cdk-bootstrap/${qualifier}/version`,
      },
    });
    assert.match(properties.tags['idea:ModuleVersion'], /^\d+\.\d+\.\d+/);
  });

  test('termination protection is a manifest property, invisible in the template', async () => {
    const protectedStack = await synthVdc();
    const unprotectedStack = await synthVdc({ terminationProtection: false });
    assert.equal((protectedStack.artifact.properties as Json).terminationProtection, true);
    assert.equal((unprotectedStack.artifact.properties as Json).terminationProtection, false);
    assert.deepEqual(
      deployedResources(protectedStack.template),
      deployedResources(unprotectedStack.template),
    );
  });

  test('every stateful resource keeps its removal policy', async () => {
    const { template } = await synthVdc();
    const resources = template.Resources as Json;
    // Nothing here may become Retain on delete. On update-replace the stateful resources retain and
    // the custom resources, which hold nothing of their own, delete.
    const deleteOnReplace = new Set([
      'controllerendpointext',
      'controllerendpointint',
      'dcvbrokeragentendpoint',
      'dcvbrokerclientendpoint',
      'dcvbrokergatewayendpoint',
      'sampleonevdcsettings',
    ]);

    // The gateway certificate resource is defused rather than deleted, so both policies retain:
    // the running gateway is serving the pair its secrets name.
    assert.equal((resources[RETAINED_CERTIFICATE] as Json).DeletionPolicy, 'Retain');
    assert.equal((resources[RETAINED_CERTIFICATE] as Json).UpdateReplacePolicy, 'Retain');

    for (const id of DELETE_ON_REPLACE) {
      const resource = resources[id] as Json | undefined;
      assert.ok(resource !== undefined, `${id} is missing from the synthesized template`);
      assert.equal(resource.DeletionPolicy, 'Delete', `${id}.DeletionPolicy`);
      assert.equal(resource.UpdateReplacePolicy, deleteOnReplace.has(id) ? 'Delete' : 'Retain', `${id}.UpdateReplacePolicy`);
    }

    for (const id of NO_REMOVAL_POLICY) {
      const resource = resources[id] as Json | undefined;
      assert.ok(resource !== undefined, `${id} is missing from the synthesized template`);
      assert.equal(resource.DeletionPolicy, undefined, `${id}.DeletionPolicy`);
      assert.equal(resource.UpdateReplacePolicy, 'Retain', `${id}.UpdateReplacePolicy`);
    }
  });

  test('the broker agent endpoint keeps the client endpoint name', async () => {
    const { template } = await synthVdc();
    const resources = template.Resources as Json;

    assert.equal(
      (resources.dcvbrokeragentendpoint as Json).Properties.endpoint_name,
      'broker-client-endpoint',
    );
    assert.equal(
      (resources.dcvbrokerclientendpoint as Json).Properties.endpoint_name,
      'broker-client-endpoint',
    );
    assert.equal(
      (resources.dcvbrokergatewayendpoint as Json).Properties.endpoint_name,
      'broker-gateway-endpoint',
    );

  });

  test('the controller task role default policy passes both roles, in call order', async () => {
    const { template } = await synthVdc();
    const policy = (template.Resources as Json).controllertaskroleDefaultPolicy322683B5 as Json;
    assert.equal(policy.Type, 'AWS::IAM::Policy');
    // an IAM policy with no explicit name is named after its own logical id
    assert.equal(policy.Properties.PolicyName, 'controllertaskroleDefaultPolicy322683B5');
    const passRole = (policy.Properties.PolicyDocument.Statement as Json[]).filter(
      (statement) => statement.Action === 'iam:PassRole',
    );
    assert.deepEqual(passRole, [
      {
        Action: 'iam:PassRole',
        Effect: 'Allow',
        Resource: { 'Fn::GetAtt': ['vdchostrole47D92D67', 'Arn'] },
      },
      {
        Action: 'iam:PassRole',
        Effect: 'Allow',
        Resource: { 'Fn::GetAtt': ['vdcssmcommandssnstopicrole8102386D', 'Arn'] },
      },
    ]);
  });

  test('the controller may write only its seeded-release, image pipeline and schedule rows', async () => {
    const { template } = await synthVdc();
    const writes = Object.values(template.Resources as Json)
      .filter((resource) => (resource as Json).Type === 'AWS::IAM::Policy')
      .flatMap((resource) => (resource as Json).Properties.PolicyDocument.Statement as Json[])
      .filter((statement) => [statement.Action].flat().includes('dynamodb:UpdateItem'))
      .filter((statement) => statement.Condition?.['ForAllValues:StringEquals']?.['dynamodb:LeadingKeys'] !== undefined);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].Condition, {
      'ForAllValues:StringEquals': {
        'dynamodb:LeadingKeys': [
          'base_stacks_seeded_release',
          'images_baked_release',
          'image_refresh_last_run_on',
          'expiry_last_digest_on',
          'image_refresh_schedule.enabled',
          'image_refresh_schedule.day',
          'image_refresh_schedule.hour',
        ].map((key) => `${MODULE_ID}.software_stacks.${key}`),
      },
    });
    assert.match(String(writes[0].Resource), new RegExp(`:table/${CLUSTER}\\.cluster-settings$`));
    assert.deepEqual([writes[0].Action].flat(), ['dynamodb:UpdateItem']);
  });

  test('the cluster settings publish the deployment and desktop host profile', async () => {
    const { template } = await synthVdc();
    const settings = (template.Resources as Json).sampleonevdcsettings as Json;
    assert.equal(settings.Properties.module_id, MODULE_ID);
    assert.equal(settings.Properties.settings.deployment_id, DEPLOYMENT_ID);
    // built by string concatenation, not GetAtt: the runtime parses this shape
    const instanceProfileArn = settings.Properties.settings.dcv_host_instance_profile_arn as Json;
    assert.equal(
      (instanceProfileArn['Fn::Join'] as Json[])[1][1].Ref,
      'vdchostinstanceprofile',
    );
  });
});

describe('vdc stack, config branches', () => {

  test('a provided gateway certificate drops the self-signed resource', async () => {
    const certificateSecretArn = 'arn:aws:secretsmanager:us-east-2:123456789012:secret:cert-AbCdEf';
    const privateKeySecretArn = 'arn:aws:secretsmanager:us-east-2:123456789012:secret:key-AbCdEf';
    const { template } = await synthVdc({
      configFile: configWith({
        'vdc.dcv_connection_gateway.certificate.provided': { BOOL: true },
        'vdc.dcv_connection_gateway.certificate.certificate_secret_arn': { S: certificateSecretArn },
        'vdc.dcv_connection_gateway.certificate.private_key_secret_arn': { S: privateKeySecretArn },
        'vdc.dcv_connection_gateway.certificate.custom_dns_name': { S: 'vdc.example.invalid' },
      }),
    });
    const resources = template.Resources as Json;

    assert.equal(
      Object.keys(resourcesOfType(template, 'Custom::SelfSignedCertificateConnectionGateway')).length,
      0,
    );

    const settings = (resources.sampleonevdcsettings as Json).Properties.settings as Json;
    // the boolean is published as lowercase text
    assert.equal(settings['dcv_connection_gateway.certificate.provided'], 'true');
    assert.equal(
      settings['dcv_connection_gateway.certificate.certificate_secret_arn'],
      certificateSecretArn,
    );
    assert.equal(
      settings['dcv_connection_gateway.certificate.private_key_secret_arn'],
      privateKeySecretArn,
    );
    assert.equal(
      settings['dcv_connection_gateway.certificate.custom_dns_name'],
      'vdc.example.invalid',
    );

    const taskDefinitions = Object.values(resources).filter((resource: Json) => resource.Type === 'AWS::ECS::TaskDefinition');
    const secrets = taskDefinitions.flatMap((resource: Json) => resource.Properties.ContainerDefinitions).flatMap((container: Json) => container.Secrets ?? []);
    assert.ok(secrets.some((entry: Json) => entry.ValueFrom === certificateSecretArn));
    assert.ok(secrets.some((entry: Json) => entry.ValueFrom === privateKeySecretArn));
  });

  test('GovCloud drops the tags CloudFormation will not accept on an events rule', async () => {
    const { template } = await synthVdc({
      configFile: configWith({ 'cluster.aws.partition': { S: 'aws-us-gov' } }),
    });
    const rule = (template.Resources as Json).sampleonevdcscheduleruleB35D9FB6 as Json;
    assert.equal(rule.Type, 'AWS::Events::Rule');
    assert.equal(rule.Properties.Tags, undefined);
    assert.equal(rule.Properties.Name, `${CLUSTER}-${MODULE_ID}-schedule-rule`);

    // and the commercial partition keeps them
    const commercial = await synthVdc();
    assert.deepEqual(
      ((commercial.template.Resources as Json).sampleonevdcscheduleruleB35D9FB6 as Json).Properties
        .Tags,
      [
        { Key: 'idea:ClusterName', Value: CLUSTER },
        { Key: 'Name', Value: `${CLUSTER}-${MODULE_ID}` },
      ],
    );
  });

  /**
   * The gateway task and the network resources it hangs off, under the container flag. They are
   * built here rather than on the container stack because a service may not name a target group
   * that has no load balancer, and the load balancer is this stack's.
   */
  const GATEWAY_TARGET_GROUP = "dcvconnectiongatewayecstargetgroupnlbB89E8640";
  const GATEWAY_SERVICE = "dcvconnectiongatewayserviceServiceF6172F36";
  const GATEWAY_TASK_DEFINITION = "dcvconnectiongatewaytaskdefinitionCA8DCE2B";
  const GATEWAY_TASK_ROLE = "dcvconnectiongatewaytaskrole083CEE07";
  const GATEWAY_TASK_EXECUTION_ROLE = "dcvconnectiongatewaytaskexecutionroleD6FA88E6";
  /** The host gateway group, which the task ENI joins so it holds the position the host holds. */
  const GATEWAY_SECURITY_GROUP = "vdcgatewaysecuritygroup4695D876";
  const GATEWAY_NLB_LISTENER = "sampleonevdcexternalnlbdcvconnectiongatewaynlblistener2A729ABB";
  // The two rows the deploy tool publishes, which the task reads instead of the resource's
  // attributes. Read from the sample settings so the test cannot pass on a value it invented.
  const GATEWAY_CERTIFICATE_SECRET_ARN = settingsLookup(CONFIG_FILE)(
    "vdc.dcv_connection_gateway.certificate.certificate_secret_arn",
  ) as string;
  const GATEWAY_PRIVATE_KEY_SECRET_ARN = settingsLookup(CONFIG_FILE)(
    "vdc.dcv_connection_gateway.certificate.private_key_secret_arn",
  ) as string;

  /** Settings that put this stack on the container flag: the shared capacity and nothing else. */
  const ECS_ENABLED: Record<string, Json> = { ...ECS_SHARED_CAPACITY };

  /** The name of the target group an endpoint's forward action points at. */
  function forwardedTargetGroupName(resources: Json, endpointId: string): unknown {
    const actions = (resources[endpointId] as Json).Properties.actions as Json[];
    const arn = actions[0]?.TargetGroupArn as Json;
    const referenced = arn?.Ref as string | undefined;
    if (referenced === undefined) return arn;
    return (resources[referenced] as Json | undefined)?.Properties?.Name;
  }

  /** The target group names this stack creates under the container flag. */
  const CONTAINER_TARGET_GROUPS = {
    controllerExternal: `${CLUSTER}-vdc-ecs-e-${TARGET_GROUP_HASH["vdc"]}`,
    controllerInternal: `${CLUSTER}-vdc-ecs-i-${TARGET_GROUP_HASH["vdc"]}`,
    brokerClient: `${CLUSTER}-brk-ecs-c-${TARGET_GROUP_HASH["vdc"]}`,
    brokerAgent: `${CLUSTER}-brk-ecs-a-${TARGET_GROUP_HASH["vdc"]}`,
    brokerGateway: `${CLUSTER}-brk-ecs-g-${TARGET_GROUP_HASH["vdc"]}`,
  } as const;

  test("ecs.enabled publishes the task roles as the identities the controller trusts", async () => {
    // The controller drops any queue message whose sender is not the role id it reads from these
    // rows, including its own session-validation events and the broker's. On the first migrated
    // cluster every desktop stayed INITIALIZING because the rows still named the host roles.
    const { template } = await synthVdc({ configFile: configWith(ECS_ENABLED) });
    const settings = (template.Resources as Json).sampleonevdcsettings.Properties.settings as Json;
    assert.deepEqual(settings.controller_iam_role_id, { "Fn::GetAtt": ["controllertaskroleF8EB1618", "RoleId"] });
    assert.deepEqual(settings.dcv_broker_role_id, { "Fn::GetAtt": ["dcvbrokertaskrole9460019F", "RoleId"] });
    // The DCV hosts stay instances, so their role does not move.
    assert.deepEqual(settings.dcv_host_role_id, { "Fn::GetAtt": ["vdchostrole47D92D67", "RoleId"] });
  });

  test("ecs.enabled removes control-plane hosts and preserves the VDI host shape", async () => {
    const { template } = await synthVdc({ configFile: configWith(ECS_ENABLED) });
    const resources = template.Resources as Json;

    for (const id of [
      "controllerltProfile36DB920D",
      "controllerltF1BF0FE6",
      "controllerasgASGDDF54A55",
      "controllerasgScalingPolicycpuutilizationscalingpolicy173438B3",
      "controllertargetgroupext63F85C5A",
      "controllertargetgroupintE01106BF",
      "brokerltProfile7E9C2A12",
      "brokerlt82670F31",
      "brokerasgASG24CAB1DF",
      "brokerasgScalingPolicycpuutilizationscalingpolicyBBAF87BD",
      "brokerclienttargetgroupE49CEB15",
      "brokeragenttargetgroup63081663",
      "brokergatewaytargetgroup26708C7F",
      "gatewayltProfile9C2C4E20",
      "gatewaylt3BC4A74E",
      "gatewayasgASG04E7FFF1",
      "gatewayasgScalingPolicycpuutilizationscalingpolicy5CE7AF58",
      "dcvconnectiongatewaytargetgroupnlbEAFF76CA",
      // the host roles: each task runs as an identity this stack creates
      "vdccontrollerroleB8A27FF1",
      "vdcbrokerrole21DFD357",
      "vdcgatewayroleDD58223F",
    ]) {
      assert.equal(resources[id], undefined, id);
    }
    // nor the control-plane hosts' SSH ingress from the bastion; the DCV hosts keep theirs
    assert.deepEqual(
      Object.keys(resources).filter(
        (id) => /^vdc(controller|broker|gateway)securitygroupfrom/.test(id) && id.includes("bastionhostsecuritygroup"),
      ),
      [],
    );

    assert.equal(forwardedTargetGroupName(resources, "controllerendpointext"), CONTAINER_TARGET_GROUPS.controllerExternal);
    assert.equal(forwardedTargetGroupName(resources, "controllerendpointint"), CONTAINER_TARGET_GROUPS.controllerInternal);
    assert.equal(forwardedTargetGroupName(resources, "dcvbrokerclientendpoint"), CONTAINER_TARGET_GROUPS.brokerClient);
    assert.equal(forwardedTargetGroupName(resources, "dcvbrokeragentendpoint"), CONTAINER_TARGET_GROUPS.brokerAgent);
    assert.equal(forwardedTargetGroupName(resources, "dcvbrokergatewayendpoint"), CONTAINER_TARGET_GROUPS.brokerGateway);
    assert.deepEqual(
      resources.sampleonevdcexternalnlbdcvconnectiongatewaynlblistener2A729ABB.Properties.DefaultActions,
      [{ TargetGroupArn: { Ref: GATEWAY_TARGET_GROUP }, Type: "forward" }],
    );

    // The three identities are the service names spelled out, not references to the services: each
    // service has to start after this resource, because its application reads these rows at boot.
    const settings = resources.sampleonevdcsettings.Properties.settings as Json;
    for (const [key, component] of [
      ["controller", "controller"],
      ["dcv_broker", "broker"],
      ["dcv_connection_gateway", "gateway"],
    ] as const) {
      assert.equal(settings[`${key}.asg_name`], `${CLUSTER}-${MODULE_ID}-${component}`);
      assert.match(
        JSON.stringify(settings[`${key}.asg_arn`]),
        new RegExp(`service/${CLUSTER}-ecs/${CLUSTER}-${MODULE_ID}-${component}`),
      );
    }
    assert.equal(JSON.stringify(settings).includes(GATEWAY_SERVICE), false, "the settings name no service resource");

    for (const id of [
      "vdcdcvhostsecuritygroup96258805",
      "vdcdcvhostsecuritygroupfromsampleonevdcbastionhostsecuritygroup53C31859225D4F563E",
      "vdchostrole47D92D67",
      "vdchostinstanceprofile",
      "sampleonevdcexternalcertgateway",
      "sampleonevdcexternalnlb98F8D191",
      "controllerendpointext",
      "controllerendpointint",
      "dcvbrokerclientendpoint",
      "dcvbrokeragentendpoint",
      "dcvbrokergatewayendpoint",
      "sampleonevdcsettings",
    ]) {
      assert.ok(resources[id] !== undefined, id);
    }

    // Three tasks, three services, and the five application target groups plus the gateway's.
    const ofType = (type: string): string[] =>
      Object.entries(resources).filter(([, resource]) => (resource as Json).Type === type).map(([id]) => id);
    assert.equal(ofType("AWS::ECS::TaskDefinition").length, 3, "controller, broker and gateway tasks");
    assert.equal(ofType("AWS::ECS::Service").length, 3, "controller, broker and gateway services");
    assert.equal(ofType("AWS::ElasticLoadBalancingV2::TargetGroup").length, 6, "five application groups and the gateway's");
  });

  test("ecs.enabled runs the gateway as a task in front of this stack's load balancer", async () => {
    const { template } = await synthVdc({ configFile: configWith(ECS_ENABLED) });
    const resources = template.Resources as Json;

    // One target group, created here so the listener can give it a load balancer. It takes IP
    // targets, which is why it cannot be the host group's, and the listener forwards to this
    // resource rather than to an arn a setting carried.
    const gatewayTargetGroups = Object.entries(resources).filter(
      ([, resource]) =>
        (resource as Json).Type === "AWS::ElasticLoadBalancingV2::TargetGroup" &&
        String((resource as Json).Properties.Name).includes("gw-ecs"),
    );
    assert.deepEqual(
      gatewayTargetGroups.map(([id]) => id),
      [GATEWAY_TARGET_GROUP],
      "one gateway target group",
    );
    const targetGroup = (resources[GATEWAY_TARGET_GROUP] as Json).Properties;
    assert.match(targetGroup.Name as string, new RegExp(`^${CLUSTER}-gw-ecs-TN-[0-9a-f]{8}$`));
    assert.equal(targetGroup.TargetType, "ip");
    assert.equal(targetGroup.Port, 8443);
    assert.equal(targetGroup.Protocol, "TCP");
    assert.equal(targetGroup.HealthCheckPort, "8989");
    const listener = (resources[GATEWAY_NLB_LISTENER] as Json).Properties;
    assert.deepEqual(listener.DefaultActions, [
      { TargetGroupArn: { Ref: GATEWAY_TARGET_GROUP }, Type: "forward" },
    ]);
    assert.equal(listener.Protocol, "TCP");

    // The listener is what gives the target group its load balancer, so the service has to wait
    // for it. Attaching to the target group is what carries that ordering today, and the stack
    // states it as well; either way the deployed template must show the wait.
    const service = resources[GATEWAY_SERVICE] as Json;
    const dependsOn = Array.isArray(service.DependsOn) ? (service.DependsOn as string[]) : [];
    assert.ok(dependsOn.includes(GATEWAY_NLB_LISTENER), "the service waits for the listener");
    const serviceProperties = service.Properties as Json;
    assert.equal(serviceProperties.EnableExecuteCommand, true);
    assert.equal(serviceProperties.HealthCheckGracePeriodSeconds, 270);
    assert.deepEqual(serviceProperties.DeploymentConfiguration.DeploymentCircuitBreaker, {
      Enable: true,
      Rollback: true,
    });
    assert.equal(serviceProperties.DesiredCount, ECS_GATEWAY_TASK_DESIRED);
    assert.equal(
      serviceProperties.CapacityProviderStrategy[0].CapacityProvider,
      ECS_CAPACITY_PROVIDER,
      "the task runs on the container stack's capacity",
    );
    assert.deepEqual(
      serviceProperties.NetworkConfiguration.AwsvpcConfiguration.SecurityGroups,
      [{ "Fn::GetAtt": [GATEWAY_SECURITY_GROUP, "GroupId"] }],
      "the task ENI holds the network position the gateway host holds",
    );
    assert.deepEqual(serviceProperties.LoadBalancers[0].TargetGroupArn, { Ref: GATEWAY_TARGET_GROUP });

    const taskDefinition = (resources[GATEWAY_TASK_DEFINITION] as Json).Properties;
    assert.deepEqual(taskDefinition.RuntimePlatform, {
      CpuArchitecture: ECS_CPU_ARCHITECTURE,
      OperatingSystemFamily: "LINUX",
    });
    assert.equal(taskDefinition.NetworkMode, "awsvpc");
    // The gateway is a proxy. It mounts no shared storage, so the only volume is the log scratch
    // the sidecar reads.
    assert.deepEqual(
      (taskDefinition.Volumes as Json[]).filter((volume) => volume.EFSVolumeConfiguration !== undefined),
      [],
      "no shared storage is mounted on the gateway task",
    );
    const containers = taskDefinition.ContainerDefinitions as Json[];
    const gateway = containers.find((container) => container.Name === "dcv-connection-gateway-container");
    assert.ok(gateway !== undefined, "the gateway container");
    assert.deepEqual(gateway.Secrets, [
      {
        Name: "DCV_GATEWAY_CERT_PEM",
        ValueFrom: GATEWAY_CERTIFICATE_SECRET_ARN,
      },
      // the internal load balancer's certificate, so the gateway's resolver can verify the broker
      {
        Name: "IDEA_INTERNAL_ALB_CERTIFICATE_PEM",
        ValueFrom: settingsLookup(CONFIG_FILE)("cluster.load_balancers.internal_alb.certificates.certificate_secret_arn"),
      },
      {
        Name: "DCV_GATEWAY_KEY_PEM",
        ValueFrom: GATEWAY_PRIVATE_KEY_SECRET_ARN,
      },
    ]);
    // The awslogs driver carries stdout only, so the agent-era file logs keep arriving through a
    // sidecar, in the group and stream family the hosts wrote to.
    const logGroup = `/${CLUSTER}/${MODULE_ID}/dcv-connection-gateway`;
    assert.deepEqual(
      containers.map((container) => [
        container.Name,
        container.LogConfiguration.Options["awslogs-group"],
        container.LogConfiguration.Options["awslogs-stream-prefix"],
      ]),
      [
        ["dcv-connection-gateway-container", logGroup, "dcv-connection-gateway"],
        ["dcv-connection-gateway-file-logs", logGroup, "dcv-connection-gateway"],
      ],
    );

    // The task trusts the task service, from this account only.
    for (const id of [GATEWAY_TASK_ROLE, GATEWAY_TASK_EXECUTION_ROLE]) {
      const statements = (resources[id] as Json).Properties.AssumeRolePolicyDocument
        .Statement as Json[];
      assert.equal(statements.length, 1, id);
      const statement = statements[0] as Json;
      assert.equal(statement.Action, "sts:AssumeRole", id);
      assert.equal(statement.Effect, "Allow", id);
      assert.deepEqual(statement.Principal, { Service: "ecs-tasks.amazonaws.com" }, id);
      // The account condition is the confused-deputy boundary: without it any account's task
      // service can ask for this role.
      assert.match(
        String(statement.Condition?.StringEquals?.["aws:SourceAccount"]),
        /^\d{12}$/,
        `${id} trusts the task service only from this account`,
      );
    }
  });

  test("ecs.enabled with QUIC names the gateway target group for both transports", async () => {
    const { template } = await synthVdc({
      configFile: configWith({ ...ECS_ENABLED, "vdc.dcv_session.quic_support": { BOOL: true } }),
    });
    const resources = template.Resources as Json;

    const targetGroup = (resources[GATEWAY_TARGET_GROUP] as Json).Properties;
    // TUN, not TN: the name changes, which replaces the target group.
    assert.match(targetGroup.Name as string, new RegExp(`^${CLUSTER}-gw-ecs-TUN-[0-9a-f]{8}$`));
    assert.equal(targetGroup.Protocol, "TCP_UDP");
    assert.equal(
      (resources[GATEWAY_NLB_LISTENER] as Json).Properties.Protocol,
      "TCP_UDP",
    );
  });
});

describe('vdc service token client', () => {
  const added = [
    'vdcserviceclient',
    'vdcserviceclientid',
    'vdcserviceclientsecret',
  ];

  test('with public access allowed, the template has no trace of it', async () => {
    const { template } = await synthVdc({ configFile: configWith({ 'identity-provider.cognito.block_public_access': { BOOL: false } }) });
    for (const id of added) assert.equal(template.Resources[id], undefined, id);
    assert.doesNotMatch(JSON.stringify(template), /ALLOW_CLIENT_TOKEN_AUTH|service_client|service_token_api/);
  });

  test('without a value it is on: it adds a client and its secrets and leaves everything else alone', async () => {
    const { template: before } = await synthVdc();
    const { template: after } = await synthVdc({ configFile: configWith({ 'identity-provider.cognito.block_public_access': { NULL: true } }) });
    const ids = (template: Json): string[] => Object.keys(deployedResources(template)).sort();
    assert.deepEqual(ids(after).filter((id) => !ids(before).includes(id)), added);

    // the old client and its secrets are what a rollback uses
    for (const id of ids(before)) {
      if (id === 'sampleonevdcsettings') continue;
      assert.deepEqual(after.Resources[id], before.Resources[id], id);
    }
    const { service_token_api: tokenApi, service_client_id: clientId, service_client_secret: clientSecret, ...rest } =
      after.Resources.sampleonevdcsettings.Properties.settings;
    assert.deepEqual(rest, before.Resources.sampleonevdcsettings.Properties.settings);
    assert.deepEqual([tokenApi, clientId, clientSecret], [true, { Ref: added[1] }, { Ref: added[2] }]);

    const client = after.Resources[added[0]!];
    // Cognito refuses the token flow next to any other
    assert.deepEqual(client.Properties.ExplicitAuthFlows, ['ALLOW_CLIENT_TOKEN_AUTH']);
    assert.equal(client.Properties.GenerateSecret, true);
    assert.deepEqual(client.Properties.AllowedOAuthFlows, ['client_credentials']);
    assert.deepEqual(
      client.Properties.AllowedOAuthScopes,
      before.Resources.sampleoneuserpoolvdcclient856332C3.Properties.AllowedOAuthScopes,
    );
    assert.deepEqual(client.DependsOn, before.Resources.sampleoneuserpoolvdcclient856332C3.DependsOn);
    assert.equal(client.UpdateReplacePolicy, 'Retain');

    // the task role reads secrets by these tags
    for (const id of added.slice(1)) {
      const old = before.Resources[id.replace('service', '')];
      assert.deepEqual(after.Resources[id].Properties.Tags, old.Properties.Tags, id);
    }
  });

  test('off again after a deploy wrote its row, the client stays and the module is told not to use it', async () => {
    const { template: on } = await synthVdc({ configFile: configWith({ 'identity-provider.cognito.block_public_access': { NULL: true } }) });
    const { template: off } = await synthVdc({ configFile: configWith({ 'identity-provider.cognito.block_public_access': { BOOL: false }, 'vdc.service_client_id': { S: 'arn:client-id' } }) });
    on.Resources.sampleonevdcsettings.Properties.settings.service_token_api = false;
    assert.deepEqual(off, on);
  });
});

describe('vdc stack, read-only root filesystems and OpenSearch grant', () => {
  test('controller, broker, and gateway containers use read-only root filesystems with sized scratch mounts', async () => {
    const { template } = await synthVdc();
    const resources = template.Resources as Record<string, Json>;
    const taskDefs = Object.values(resources).filter((resource) => resource.Type === 'AWS::ECS::TaskDefinition');
    const findContainer = (name: string): { taskDef: Json; container: Json } => {
      for (const taskDef of taskDefs) {
        const container = (taskDef.Properties.ContainerDefinitions as Json[]).find((entry) => entry.Name === name);
        if (container !== undefined) return { taskDef, container };
      }
      throw new Error(`container not found: ${name}`);
    };

    const controller = findContainer('controller-container');
    assert.equal(controller.container.ReadonlyRootFilesystem, true);
    assert.deepEqual(
      (controller.container.LinuxParameters.Tmpfs as Json[]).map((entry) => [entry.ContainerPath, entry.Size]),
      [['/tmp', 256], ['/run', 32], ['/root', 16], ['/var/lib/amazon', 16], ['/var/log/amazon', 16]],
    );
    assert.equal(controller.container.Memory, controller.container.MemoryReservation + 336);

    const broker = findContainer('dcv-broker-container');
    assert.equal(broker.container.ReadonlyRootFilesystem, true);
    assert.deepEqual(
      (broker.container.LinuxParameters.Tmpfs as Json[]).map((entry) => [entry.ContainerPath, entry.Size]),
      [['/tmp', 256], ['/run', 16], ['/var/lib/amazon', 16], ['/var/log/amazon', 16]],
    );
    assert.equal(broker.container.Memory, broker.container.MemoryReservation + 304);
    const brokerVolumes = (broker.taskDef.Properties.Volumes as Json[]).map((v) => v.Name).sort();
    assert.ok(brokerVolumes.includes('broker-config'));
    assert.ok(brokerVolumes.includes('broker-state'));
    assert.ok(brokerVolumes.includes('broker-logs'));

    const gateway = findContainer('dcv-connection-gateway-container');
    assert.equal(gateway.container.ReadonlyRootFilesystem, true);
    assert.deepEqual(
      (gateway.container.LinuxParameters.Tmpfs as Json[]).map((entry) => [entry.ContainerPath, entry.Size]),
      [
        ['/tmp', 64],
        ['/run', 16],
        ['/etc/dcv-connection-gateway', 16],
        ['/var/log/nginx', 64],
        ['/var/lib/nginx/tmp', 64],
        ['/var/lib/amazon', 16],
        ['/var/log/amazon', 16],
      ],
    );
    assert.equal(gateway.container.Memory, gateway.container.MemoryReservation + 256);

    for (const service of Object.values(resources).filter((r) => r.Type === 'AWS::ECS::Service')) {
      assert.equal(service.Properties.EnableExecuteCommand, true);
    }

    const controllerPolicies = Object.values(resources).filter(
      (r) => r.Type === 'AWS::IAM::Policy' && JSON.stringify(r.Properties.Roles).includes('controllertaskrole'),
    );
    const esStatements = controllerPolicies.flatMap((p) => p.Properties.PolicyDocument.Statement as Json[]).filter((s) =>
      [s.Action].flat().some((a) => String(a).startsWith('es:')),
    );
    assert.equal(esStatements.length, 1);
    assert.deepEqual([esStatements[0]?.Action].flat().sort(), [
      'es:ESHttpDelete',
      'es:ESHttpGet',
      'es:ESHttpPost',
      'es:ESHttpPut',
    ]);
  });
});
