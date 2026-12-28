/**
 * The cluster stack, synthesized through `app.ts` on the committed sample cluster.
 *
 * What is asserted here is what a template diff cannot see:
 *
 * - the manifest properties (stack name, termination protection, stack tags, the synthesizer's
 *   bootstrap parameter and asset bucket), none of which appear in the template but all of which
 *   change what CloudFormation does with it;
 * - `DeletionPolicy` / `UpdateReplacePolicy` on every resource that carries one, and their absence
 *   on every resource that does not;
 * - the listeners' default actions, which come from a synth-time `elbv2:DescribeListeners`:
 *   synthesizing the fixed-response instead would reset the web portal's target group on the
 *   next deploy.
 */

import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

import { buildApp } from '../../src/cdk/app.ts';
import { buildStack } from '../../src/cdk/stacks/cluster.ts';
import { isStatefulType } from '../../src/cdk/stateful.ts';
import { listenerKey } from '../../src/cdk/synth-reads.ts';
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
  settingsLookup,
  type Json,
} from '../support/construct-harness.ts';

const STACK = `${CLUSTER}-cluster`;
const ACCOUNT = '123456789012';
const QUALIFIER = 'dab4a722a1'; // shake_256('sample-one')[:5]

/** The target group each listener forwards to when it is read back at synth. */
const TARGET_GROUPS: Record<string, string> = {
  'cluster.load_balancers.external_alb.https_listener_arn': 'web-portal',
  'cluster.load_balancers.internal_alb.dcv_broker_client_listener_arn': 'dcv-broker-client',
  'cluster.load_balancers.internal_alb.dcv_broker_agent_listener_arn': 'dcv-broker-agent',
  'cluster.load_balancers.internal_alb.dcv_broker_gateway_listener_arn': 'dcv-broker-gateway',
};
const targetGroupArn = (name: string): string =>
  `arn:aws:elasticloadbalancing:${REGION}:${ACCOUNT}:targetgroup/${CLUSTER}-${name}/0123456789abcdef`;

const workdirs: string[] = [];

after(() => {
  for (const workdir of workdirs) rmSync(workdir, { recursive: true, force: true });
});

/**
 * The sample replay plus a `DescribeListeners` answer for each listener ARN in the settings,
 * each forwarding to its target group: the deployed state the read-back must carry forward.
 */
function readsWithListeners(): Json {
  const setting = settingsLookup(CONFIG_FILE);
  const reads = readJson(SYNTH_READS);
  for (const [key, name] of Object.entries(TARGET_GROUPS)) {
    reads[listenerKey(setting(key) as string)] = {
      ListenerArn: setting(key),
      DefaultActions: [{ Type: 'forward', TargetGroupArn: targetGroupArn(name) }],
    };
  }
  return reads;
}

function writeReads(reads: Json): string {
  const workdir = mkdtempSync(join(tmpdir(), 'ideactl-cluster-reads-'));
  workdirs.push(workdir);
  const file = join(workdir, 'synth-reads.json');
  writeFileSync(file, JSON.stringify(reads));
  return file;
}

/** Synthesizes the cluster stack and returns the whole cloud assembly directory's contents. */
async function synthCluster(options: {
  awsRegion?: string;
  configFile?: string;
  context?: Json;
} = {}): Promise<{ template: Json; manifest: Json; assets: Json }> {
  const workdir = mkdtempSync(join(tmpdir(), 'ideactl-cluster-'));
  workdirs.push(workdir);
  const contextPath = join(workdir, 'cdk.context.json');
  cpSync(CONTEXT_FILE, contextPath);
  if (options.context !== undefined) {
    const existing = readJson(contextPath);
    writeFileSync(contextPath, JSON.stringify({ ...existing, ...options.context }));
  }
  cpSync(join(PKG, 'cdk.json'), join(workdir, 'cdk.json'));
  const outdir = join(workdir, 'cdk.out.cluster');

  const previousCwd = process.cwd();
  const previousOutdir = process.env.CDK_OUTDIR;
  process.chdir(workdir);
  process.env.CDK_OUTDIR = outdir;
  try {
    const app = await buildApp(
      {
        clusterName: CLUSTER,
        awsRegion: options.awsRegion ?? REGION,
        moduleId: 'cluster',
        moduleName: 'cluster',
        deploymentId: DEPLOYMENT_ID,
        terminationProtection: true,
        configFile: options.configFile ?? CONFIG_FILE,
        synthReadsFile: writeReads(readsWithListeners()),
      },
      { cluster: async () => buildStack },
    );
    app.synth();
    const assetsFile = readdirSync(outdir).find((name) => name.endsWith('.assets.json')) as string;
    return {
      template: readJson(join(outdir, `${STACK}.template.json`)),
      manifest: readJson(join(outdir, 'manifest.json')),
      assets: readJson(join(outdir, assetsFile)),
    };
  } finally {
    process.chdir(previousCwd);
    if (previousOutdir === undefined) delete process.env.CDK_OUTDIR;
    else process.env.CDK_OUTDIR = previousOutdir;
  }
}

function configWith(overrides: Record<string, Json>): string {
  const scan = readJson(CONFIG_FILE);
  const items = [...((scan.Items as Json[]) ?? [])];
  for (const [key, value] of Object.entries(overrides)) {
    const index = items.findIndex((item) => (item.key as Json | undefined)?.S === key);
    const row = { key: { S: key }, value };
    if (index >= 0) items[index] = { ...items[index], ...row };
    else items.push(row);
  }
  const workdir = mkdtempSync(join(tmpdir(), 'ideactl-cluster-config-'));
  workdirs.push(workdir);
  const path = join(workdir, 'cluster-settings.json');
  writeFileSync(path, JSON.stringify({ Items: items }));
  return path;
}

describe('cluster stack', () => {
  let synthesized: { template: Json; manifest: Json; assets: Json };

  before(async () => {
    synthesized = await synthCluster();
  });

  test('the manifest carries the stack name, tags and synthesizer settings', () => {
    const properties = synthesized.manifest.artifacts[STACK].properties as Json;

    assert.equal(synthesized.manifest.artifacts[STACK].environment, `aws://${ACCOUNT}/${REGION}`);
    assert.equal(properties.templateFile, `${STACK}.template.json`);
    assert.equal(properties.terminationProtection, true);
    assert.deepEqual(properties.tags, {
      'idea:ClusterName': CLUSTER,
      'idea:ModuleId': 'cluster',
      'idea:ModuleName': 'cluster',
      'idea:ModuleVersion': ideaVersion(),
    });
    // the synthesizer: qualifier shake_256(cluster_name)[:5], deploy roles, bootstrap version
    const role = (name: string) => `arn:\${AWS::Partition}:iam::${ACCOUNT}:role/cdk-${QUALIFIER}-${name}-${ACCOUNT}-${REGION}`;
    assert.equal(properties.bootstrapStackVersionSsmParameter, `/cdk-bootstrap/${QUALIFIER}/version`);
    assert.equal(properties.requiresBootstrapStackVersion, 6);
    assert.equal(properties.assumeRoleArn, role('deploy-role'));
    assert.equal(properties.cloudFormationExecutionRoleArn, role('cfn-exec-role'));
    assert.deepEqual(properties.lookupRole, {
      arn: role('lookup-role'),
      requiresBootstrapStackVersion: 8,
      bootstrapStackVersionSsmParameter: `/cdk-bootstrap/${QUALIFIER}/version`,
    });
    assert.equal(properties.validateOnSynth, false);
  });

  test('lambda assets go to the cluster bucket under cdk/', () => {
    const destinations = Object.values(synthesized.assets.files as Json).flatMap((file: Json) =>
      Object.values(file.destinations as Json),
    ) as Json[];
    assert.ok(destinations.length >= 5, `expected the four lambda assets and the template, got ${destinations.length}`);
    for (const destination of destinations) {
      assert.equal(destination.bucketName, `${CLUSTER}-cluster-${REGION}-${ACCOUNT}`);
      assert.match(destination.objectKey as string, /^cdk\//);
    }
  });

  test('deletion policies follow the stateful rule, with named exceptions', () => {
    const synthResources = synthesized.template.Resources as Json;
    // Everything stateful survives a replacement and keeps its teardown behaviour; the
    // exceptions below are the only resources that set a DeletionPolicy.
    const exceptions: Json = {
      sampleoneclustersettings: { DeletionPolicy: 'Delete', UpdateReplacePolicy: 'Delete' },
      sampleoneclusterexternalcert: { DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' },
      sampleoneclusterinternalcert: { DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' },
      vpcflowlogsgroup4676BF4E: { DeletionPolicy: 'Delete', UpdateReplacePolicy: 'Retain' },
      sampleoneexternalalbwafloggroupDC5EFA58: { DeletionPolicy: 'Delete', UpdateReplacePolicy: 'Retain' },
    };
    for (const [id, resource] of Object.entries(synthResources)) {
      const type = (resource as Json).Type as string;
      if (type === 'AWS::CDK::Metadata') continue;
      const expected = exceptions[id] ?? {
        DeletionPolicy: null,
        UpdateReplacePolicy: isStatefulType(type) ? 'Retain' : null,
      };
      assert.deepEqual(
        {
          DeletionPolicy: (resource as Json).DeletionPolicy ?? null,
          UpdateReplacePolicy: (resource as Json).UpdateReplacePolicy ?? null,
        },
        expected,
        `${id} (${type})`,
      );
    }

    // and by name, so the loop above cannot pass on an empty set. The settings resource holds
    // no state of its own and still deletes in both directions; the two certificate resources name
    // secrets a load balancer is serving, so both directions retain.
    for (const id of Object.keys(exceptions)) assert.ok(synthResources[id] !== undefined, id);
    // The private hosted zone holds every record in it, so it is retained on a replacement while
    // its teardown behaviour is unchanged.
    assert.equal(synthResources.sampleoneprivatehostedzoneD0482FFE.DeletionPolicy, undefined);
    assert.equal(synthResources.sampleoneprivatehostedzoneD0482FFE.UpdateReplacePolicy, 'Retain');
    // Network resources survive replacement, while the prefix list stays unchanged.
    assert.equal(synthResources.vpcA2121C38.UpdateReplacePolicy, 'Retain');
    assert.equal(synthResources.vpcpublicSubnet1EIP909BE2D3.UpdateReplacePolicy, 'Retain');
    assert.equal(synthResources.clusterprefixlist.UpdateReplacePolicy, undefined);
  });

  test('the external https listener keeps the default action read back at synth', () => {
    const listener = (synthesized.template.Resources as Json).sampleoneexternalalbhttpslistener1DA6440F;
    const action = listener.Properties.DefaultActions[0] as Json;
    assert.equal(action.Type, 'forward', 'a fixed-response here takes the web portal offline');
    assert.deepEqual(action.ForwardConfig.TargetGroups, [{ TargetGroupArn: targetGroupArn('web-portal') }]);
  });

  test('the dcv broker listeners keep the default action read back at synth', () => {
    // The desktop controller stack points them at its target groups out of band. A fixed
    // response here is applied by CloudFormation whenever anything else on the listener changes
    // (26.12.1-rc.12's TLS policy did), which takes the DCV broker offline.
    for (const [id, name] of [
      ['sampleoneinternalalbdcvbrokerclientlistenerC7E3B7C7', 'dcv-broker-client'],
      ['sampleoneinternalalbdcvbrokeragentlistener246583E4', 'dcv-broker-agent'],
      ['sampleoneinternalalbdcvbrokergatewaylistener96910F4F', 'dcv-broker-gateway'],
    ]) {
      const action = (synthesized.template.Resources as Json)[id].Properties.DefaultActions[0] as Json;
      assert.equal(action.Type, 'forward', id);
      assert.deepEqual(action.ForwardConfig.TargetGroups, [{ TargetGroupArn: targetGroupArn(name) }], id);
    }
  });

  test('the listener read goes through the app SynthReads, not argv or the environment', async () => {
    // The read must come from the app's SynthReads, so a file named on the command line is a
    // decoy and must not change the template.
    const previousArgv = process.argv;
    const previousReads = process.env.IDEA_SYNTH_READS;
    process.argv = [...previousArgv, '--synth-reads', '/nonexistent-synth-reads.json'];
    process.env.IDEA_SYNTH_READS = '/nonexistent-synth-reads.json';
    try {
      const again = await synthCluster();
      const listener = (again.template.Resources as Json).sampleoneexternalalbhttpslistener1DA6440F;
      assert.equal(listener.Properties.DefaultActions[0].Type, 'forward');
    } finally {
      process.argv = previousArgv;
      if (previousReads === undefined) delete process.env.IDEA_SYNTH_READS;
      else process.env.IDEA_SYNTH_READS = previousReads;
    }
  });

  test('a replay that does not carry the listener fails the build', async () => {
    const reads = readsWithListeners();
    for (const key of Object.keys(reads)) if (key.startsWith('elbv2:DescribeListeners:')) delete reads[key];
    const file = writeReads(reads);
    // No CDK_OUTDIR: the app must not auto-synth at exit into a deleted directory.
    await assert.rejects(
      () =>
        buildApp(
          {
            clusterName: CLUSTER,
            awsRegion: REGION,
            moduleId: 'cluster',
            moduleName: 'cluster',
            deploymentId: DEPLOYMENT_ID,
            terminationProtection: true,
            configFile: CONFIG_FILE,
            synthReadsFile: file,
          },
          { cluster: async () => buildStack },
        ),
      /SynthReadMiss: elbv2:DescribeListeners:/,
    );
  });

  test('the settings map is written in a fixed order', () => {
    const settings = (synthesized.template.Resources as Json).sampleoneclustersettings.Properties.settings as Json;
    assert.deepEqual(Object.keys(settings), [
      'deployment_id',
      'network.vpc_id',
      'network.cluster_prefix_list_id',
      'network.public_subnets',
      'network.private_subnets',
      'network.nat_gateway_ips',
      'network.security_groups.cluster',
      'network.security_groups.bastion-host',
      'network.security_groups.external-load-balancer',
      'network.security_groups.internal-load-balancer',
      'iam.roles.log-retention',
      'iam.policies.amazon_ssm_managed_instance_core_arn',
      'iam.policies.cloud_watch_agent_server_arn',
      'solution.solution_metrics_lambda_arn',
      'cluster_settings_lambda_arn',
      'self_signed_certificate_lambda_arn',
      'route53.private_hosted_zone_id',
      'route53.private_hosted_zone_arn',
      'load_balancers.external_alb.certificates.certificate_secret_arn',
      'load_balancers.external_alb.certificates.private_key_secret_arn',
      'load_balancers.external_alb.certificates.acm_certificate_arn',
      'load_balancers.internal_alb.certificates.certificate_secret_arn',
      'load_balancers.internal_alb.certificates.private_key_secret_arn',
      'load_balancers.internal_alb.certificates.acm_certificate_arn',
      'load_balancers.internal_alb.certificates.custom_dns_name',
      'cluster_endpoints_lambda_arn',
      'load_balancers.external_alb.load_balancer_arn',
      'load_balancers.external_alb.load_balancer_dns_name',
      'load_balancers.external_alb.https_listener_arn',
      'load_balancers.internal_alb.load_balancer_arn',
      'load_balancers.internal_alb.load_balancer_dns_name',
      'load_balancers.internal_alb.https_listener_arn',
      'ec2.state_change_notifications_sns_topic_arn',
      'ec2.state_change_notifications_sns_topic_name',
      'load_balancers.internal_alb.dcv_broker_client_listener_arn',
      'load_balancers.internal_alb.dcv_broker_agent_listener_arn',
      'load_balancers.internal_alb.dcv_broker_gateway_listener_arn',
    ]);
    assert.equal(settings.deployment_id, DEPLOYMENT_ID);
  });
});

test('use_existing_vpc imports the named VPC and does not emit AWS::EC2::VPC', async () => {
  const account = fixtureAccount();
  const configFile = configWith({
    'cluster.network.use_existing_vpc': { BOOL: true },
    'cluster.network.vpc_id': { S: 'vpc-0123456789abcdef0' },
    'cluster.network.public_subnets': { L: [{ S: 'subnet-aaaaaaaaaaaaaaaaa' }] },
    'cluster.network.private_subnets': { L: [{ S: 'subnet-bbbbbbbbbbbbbbbbb' }] },
  });
  const { template } = await synthCluster({
    configFile,
    context: {
      [`vpc-provider:account=${account}:filter.vpc-id=vpc-0123456789abcdef0:region=${REGION}:returnAsymmetricSubnets=true`]: {
        vpcId: 'vpc-0123456789abcdef0',
        vpcCidrBlock: '192.0.2.0/24',
        ownerAccountId: account,
        availabilityZones: [],
        subnetGroups: [
          {
            name: 'Public',
            type: 'Public',
            subnets: [{ subnetId: 'subnet-aaaaaaaaaaaaaaaaa', cidr: '192.0.2.0/24', availabilityZone: 'us-east-2a', routeTableId: 'rtb-aaaaaaaaaaaaaaaaa' }],
          },
          {
            name: 'Private',
            type: 'Private',
            subnets: [{ subnetId: 'subnet-bbbbbbbbbbbbbbbbb', cidr: '198.51.100.0/24', availabilityZone: 'us-east-2b', routeTableId: 'rtb-bbbbbbbbbbbbbbbbb' }],
          },
        ],
      },
    },
  });
  const types = Object.values(template.Resources as Json).map((resource) => (resource as Json).Type);
  assert.ok(!types.includes('AWS::EC2::VPC'));
});

test('us-gov-west-1 writes a CNAME for the internal ALB instead of a cross-zone alias', async () => {
  const { template } = await synthCluster({ awsRegion: 'us-gov-west-1' });
  const record = Object.values(template.Resources as Json).find(
    (resource) => (resource as Json).Type === 'AWS::Route53::RecordSet'
      && String((resource as Json).Properties?.Name ?? '').startsWith('internal-alb.'),
  ) as Json | undefined;
  assert.ok(record !== undefined);
  assert.equal((record.Properties as Json).Type, 'CNAME');
});

test('backup vault denies manual recovery point deletion and vault modification by default, and lifts when allow_manual_delete is true', async () => {
  const { template: protectedTemplate } = await synthCluster({
    configFile: configWith({ 'cluster.backups.enabled': { BOOL: true } }),
  });
  const protectedVault = Object.values(protectedTemplate.Resources as Json).find(
    (resource) => (resource as Json).Type === 'AWS::Backup::BackupVault',
  ) as Json | undefined;
  assert.ok(protectedVault !== undefined);
  const policy = (protectedVault.Properties as Json).AccessPolicy as { Statement: Json[] } | undefined;
  assert.ok(policy !== undefined);
  const denyDelete = policy.Statement.find((s) => s.Sid === 'DenyManualRecoveryPointDeletion');
  assert.ok(denyDelete !== undefined);
  assert.equal(denyDelete.Effect, 'Deny');
  assert.deepEqual(denyDelete.Principal, { AWS: '*' });
  assert.deepEqual([denyDelete.Action].flat().sort(), [
    'backup:DeleteRecoveryPoint',
    'backup:DisassociateRecoveryPoint',
    'backup:UpdateRecoveryPointLifecycle',
  ]);
  const denyModify = policy.Statement.find((s) => s.Sid === 'DenyVaultModification');
  assert.ok(denyModify !== undefined);
  assert.equal(denyModify.Effect, 'Deny');
  assert.ok([denyModify.Action].flat().includes('backup:DeleteBackupVault'));
  assert.ok([denyModify.Action].flat().includes('backup:PutBackupVaultAccessPolicy'));
  assert.ok([denyModify.Action].flat().includes('backup:DeleteBackupVaultAccessPolicy'));
  assert.ok((denyModify.Condition as Json)?.ArnNotEquals?.['aws:PrincipalArn']?.['Fn::Sub'] !== undefined);

  const { template: liftedTemplate } = await synthCluster({
    configFile: configWith({
      'cluster.backups.enabled': { BOOL: true },
      'cluster.backups.backup_vault.allow_manual_delete': { BOOL: true },
    }),
  });
  const liftedVault = Object.values(liftedTemplate.Resources as Json).find(
    (resource) => (resource as Json).Type === 'AWS::Backup::BackupVault',
  ) as Json | undefined;
  assert.ok(liftedVault !== undefined);
  assert.equal((liftedVault.Properties as Json).AccessPolicy, undefined);
});
