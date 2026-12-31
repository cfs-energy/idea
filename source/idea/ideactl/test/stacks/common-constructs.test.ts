/**
 * The `constructs/common.ts` classes the nine module stacks instantiate, each rebuilt exactly as
 * its stack call site builds it on the sample cluster.
 *
 * The base-stack suite covers the cluster-settings trio, `CustomResourceProvider` and `SQSQueue`; the classes
 * pinned here are the rest: `Role`, `Policy`,
 * `ManagedPolicy`, `InstanceProfile` and `SNSTopic`. Logical ids and names are pinned, so a
 * changed construct id shows up as a failure rather than as a replaced resource on the next deploy.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  InstanceProfile,
  ManagedPolicy,
  Policy,
  Role,
  SNSTopic,
} from '../../src/cdk/constructs/common.ts';
import { CLUSTER, harness } from '../support/construct-harness.ts';
import type { Json } from '../support/construct-harness.ts';

/** The resource under `logicalId`, failing with the ids synth did produce when it is absent. */
function resource(template: Json, logicalId: string): Json {
  const ours = template.Resources as Json;
  assert.ok(ours[logicalId] !== undefined, `synth produced no ${logicalId}; got ${Object.keys(ours).join(', ')}`);
  return ours[logicalId] as Json;
}

const COMMON_TAG = { Key: 'idea:ClusterName', Value: CLUSTER };

describe('Role, Policy and InstanceProfile: compatibility constructs', () => {
  const build = (): Json => {
    const h = harness({ moduleId: 'bastion-host', moduleName: 'bastion-host' });
    const role = new Role(h.ctx, 'bastion-host-role', h.base.stack, {
      description: 'IAM role assigned to the bastion-host',
      assumedBy: ['ssm', 'ec2'],
      managedPolicies: h.base.getEc2InstanceManagedPolicies(),
    });
    role.attachInlinePolicy(
      new Policy(h.ctx, 'bastion-host-policy', h.base.stack, { policyTemplateName: 'log-retention.yml' }),
    );
    const instanceProfile = new InstanceProfile(h.ctx, 'bastion-host-instance-profile', h.base.stack, [role]);
    instanceProfile.node.addDependency(role);
    return h.template();
  };

  test('role and instance profile keep their logical ids, names and tags', () => {
    const template = build();
    const role = resource(template, 'bastionhostrole430C4862');
    assert.equal(role.Properties.RoleName, `${CLUSTER}-bastion-host-role-us-east-2`);
    assert.equal(role.Properties.Description, 'IAM role assigned to the bastion-host');
    assert.deepEqual(role.Properties.Tags, [COMMON_TAG, { Key: 'Name', Value: `${CLUSTER}-bastion-host-role` }]);
    const profile = resource(template, 'bastionhostinstanceprofile');
    assert.deepEqual(profile.DependsOn, ['bastionhostrole430C4862']);
  });

  test('the inline policy uses the log-retention template', () => {
    const policy = (build().Resources as Json).bastionhostpolicy211766EC as Json;
    assert.ok(JSON.stringify(policy.Properties.PolicyDocument).includes('logs:PutRetentionPolicy'));
  });

  test('the instance profile carries no hash: it is an L1 child of the stack', () => {
    const profile = (build().Resources as Json).bastionhostinstanceprofile as Json;
    assert.equal(profile.Properties.InstanceProfileName, `${CLUSTER}-bastion-host-instance-profile-us-east-2`);
    assert.deepEqual(profile.Properties.Roles, [{ Ref: 'bastionhostrole430C4862' }]);
  });

  test('assumedBy renders one CompositePrincipal statement per service, in order', () => {
    const role = (build().Resources as Json).bastionhostrole430C4862 as Json;
    const services = (role.Properties.AssumeRolePolicyDocument.Statement as Json[]).map(
      (statement) => statement.Principal.Service['Fn::Join'][1][0],
    );
    assert.deepEqual(services, ['ssm.', 'ec2.']);
  });
});

describe('InstanceProfile: the two scheduler profiles', () => {
  test('both profiles keep their logical ids and names, each on its own role', () => {
    const h = harness({ moduleId: 'scheduler', moduleName: 'scheduler' });
    const config = h.ctx.config;
    // as the scheduler stack builds them: roles first so the profiles reference them
    const schedulerRole = new Role(h.ctx, 'scheduler-role', h.base.stack, {
      description: 'IAM role assigned to the scheduler',
      assumedBy: ['ssm', 'ec2'],
      managedPolicies: config.getList<string>('scheduler.iam.managed_policy_arns', []),
    });
    new InstanceProfile(h.ctx, 'scheduler-scheduler-instance-profile', h.base.stack, [schedulerRole]);
    const computeNodeRole = new Role(h.ctx, 'scheduler-compute-node-role', h.base.stack, {
      description: 'IAM role assigned to compute nodes',
      assumedBy: ['ssm', 'ec2'],
      managedPolicies: config.getList<string>('scheduler.compute_node_iam.managed_policy_arns', []),
    });
    new InstanceProfile(h.ctx, 'scheduler-compute-node-instance-profile', h.base.stack, [computeNodeRole]);

    const template = h.template();
    assert.deepEqual(resource(template, 'schedulerschedulerinstanceprofile').Properties, {
      InstanceProfileName: `${CLUSTER}-scheduler-scheduler-instance-profile-us-east-2`,
      Roles: [{ Ref: 'schedulerrole9B80A9F3' }],
    });
    assert.deepEqual(resource(template, 'schedulercomputenodeinstanceprofile').Properties, {
      InstanceProfileName: `${CLUSTER}-scheduler-compute-node-instance-profile-us-east-2`,
      Roles: [{ Ref: 'schedulercomputenoderoleB0A20C8B' }],
    });
  });
});

describe('ManagedPolicy', () => {
  test('vdc-host-policy keeps its logical id, name and template', () => {
    const h = harness({ moduleId: 'vdc', moduleName: 'virtual-desktop-controller' });
    new ManagedPolicy(h.ctx, 'vdc-host-policy', h.base.stack, {
      managedPolicyName: `${CLUSTER}-us-east-2-vdc-host`,
      description: 'Permissions assigned to virtual-desktop-host',
      policyTemplateName: 'virtual-desktop-dcv-host.yml',
    });
    const policy = resource(h.template(), 'vdchostpolicy897A655B');
    assert.equal(policy.Properties.ManagedPolicyName, `${CLUSTER}-us-east-2-vdc-host`);
    assert.equal(policy.Properties.Description, 'Permissions assigned to virtual-desktop-host');
    assert.equal(policy.Properties.Path, '/');
    assert.ok((policy.Properties.PolicyDocument.Statement as Json[]).length > 0);
    assert.equal(policy.Metadata.cdk_nag.rules_to_suppress[0].id, 'AwsSolutions-IAM5');
  });
});

describe('ManagedPolicy: the two cluster-stack copies of AWS managed policies', () => {
  test('both keep their logical ids and region-qualified names', () => {
    // the names carry the region, so the cluster stack passes them
    const h = harness({ moduleId: 'cluster', moduleName: 'cluster' });
    new ManagedPolicy(h.ctx, 'amazon-ssm-managed-instance-core', h.base.stack, {
      managedPolicyName: `${CLUSTER}-us-east-2-amazon-ssm-managed-instance-core`,
      description:
        'The policy for Amazon EC2 Role to enable AWS Systems Manager service core functionality.',
      policyTemplateName: 'amazon-ssm-managed-instance-core.yml',
    });
    new ManagedPolicy(h.ctx, 'cloud-watch-agent-server-policy', h.base.stack, {
      managedPolicyName: `${CLUSTER}-us-east-2-cloud-watch-agent-server-policy`,
      description: 'Permissions required to use AmazonCloudWatchAgent on servers',
      policyTemplateName: 'cloud-watch-agent-server-policy.yml',
    });
    const template = h.template();
    const ssm = resource(template, 'amazonssmmanagedinstancecore26547C9F');
    assert.equal(ssm.Properties.ManagedPolicyName, `${CLUSTER}-us-east-2-amazon-ssm-managed-instance-core`);
    assert.ok(JSON.stringify(ssm.Properties.PolicyDocument).includes('ssm:UpdateInstanceInformation'));
    const cloudWatch = resource(template, 'cloudwatchagentserverpolicy953A2E64');
    assert.equal(cloudWatch.Properties.ManagedPolicyName, `${CLUSTER}-us-east-2-cloud-watch-agent-server-policy`);
    assert.ok(JSON.stringify(cloudWatch.Properties.PolicyDocument).includes('cloudwatch:PutMetricData'));
  });
});

describe('SNSTopic', () => {
  test('the cluster ec2-state-change topic keeps its id, names and the stack Name tag', () => {
    const h = harness({ moduleId: 'cluster', moduleName: 'cluster' });
    const topic = new SNSTopic(h.ctx, 'cluster-ec2-state-change-sns-topic', h.base.stack, {
      displayName: `${CLUSTER}-cluster-ec2-state-change-sns-topic`,
      topicName: `${CLUSTER}-cluster-ec2-state-change-sns-topic`,
      masterKey: h.ctx.config.getString('cluster.sns.kms_key_id'),
    });
    // The stack re-tags the topic afterwards, and the later `Tags.of` call wins at equal
    // priority, so the `Name` tag is `<cluster>-<moduleId>`, not the topic's own name.
    h.base.addCommonTags(topic);
    const template = h.template();
    const resourceTopic = resource(template, 'clusterec2statechangesnstopic23ADD75C');
    assert.equal(resourceTopic.Properties.TopicName, `${CLUSTER}-cluster-ec2-state-change-sns-topic`);
    assert.equal(resourceTopic.Properties.DisplayName, `${CLUSTER}-cluster-ec2-state-change-sns-topic`);
    assert.deepEqual(resourceTopic.Properties.Tags, [COMMON_TAG, { Key: 'Name', Value: `${CLUSTER}-cluster` }]);
    const policy = resource(template, 'clusterec2statechangesnstopicPolicy5E552613');
    assert.equal(policy.Properties.PolicyDocument.Statement[0].Sid, 'AlwaysEncrypted');
  });

  test('the vdc ssm-commands topic keeps its id, names and the stack Name tag', () => {
    const h = harness({ moduleId: 'vdc', moduleName: 'virtual-desktop-controller' });
    const topic = new SNSTopic(h.ctx, 'virtual-desktop-controller-sns-topic', h.base.stack, {
      topicName: `${CLUSTER}-vdc-ssm-commands-sns-topic`,
      displayName: `${CLUSTER}-vdc-ssm-commands-topic`,
      masterKey: h.ctx.config.getString('cluster.sns.kms_key_id'),
    });
    h.base.addCommonTags(topic);
    const resourceTopic = resource(h.template(), 'virtualdesktopcontrollersnstopicB42DFA0E');
    assert.equal(resourceTopic.Properties.TopicName, `${CLUSTER}-vdc-ssm-commands-sns-topic`);
    assert.equal(resourceTopic.Properties.DisplayName, `${CLUSTER}-vdc-ssm-commands-topic`);
    assert.deepEqual(resourceTopic.Properties.Tags, [COMMON_TAG, { Key: 'Name', Value: `${CLUSTER}-vdc` }]);
  });

  test('without a master key the alias/aws/sns managed key is imported', () => {
    const h = harness({ moduleId: 'cluster', moduleName: 'cluster' });
    new SNSTopic(h.ctx, 'sample-topic', h.base.stack);
    const resources = h.template().Resources as Json;
    const topic = Object.values(resources).find((resource) => (resource as Json).Type === 'AWS::SNS::Topic') as Json;
    assert.equal(topic.Properties.TopicName, `${CLUSTER}-sample-topic`);
    assert.equal(topic.Properties.DisplayName, `${CLUSTER}-sample-topic`);
    let joined = topic.Properties.KmsMasterKeyId['Fn::Join'][1] as unknown[];
    assert.deepEqual(joined[0], 'arn:');
    assert.deepEqual(joined[1], { Ref: 'AWS::Partition' });
    assert.match(String(joined[2]), /^:kms:us-east-2:\d{12}:alias\/aws\/sns$/);

    // emptiness is tested after stripping, so a whitespace-only key is still empty and the
    // alias, not a `kms:...:key/   ` ARN, is what the topic gets.
    const blank = harness({ moduleId: 'cluster', moduleName: 'cluster' });
    new SNSTopic(blank.ctx, 'sample-topic', blank.base.stack, { masterKey: '  ', topicName: ' ', displayName: '\t' });
    const blankResources = blank.template().Resources as Json;
    const blankTopic = Object.values(blankResources).find(
      (resource) => (resource as Json).Type === 'AWS::SNS::Topic',
    ) as Json;
    assert.equal(blankTopic.Properties.TopicName, `${CLUSTER}-sample-topic`);
    assert.equal(blankTopic.Properties.DisplayName, `${CLUSTER}-sample-topic`);
    joined = blankTopic.Properties.KmsMasterKeyId['Fn::Join'][1] as unknown[];
    assert.match(String(joined[2]), /:alias\/aws\/sns$/);
  });
});
