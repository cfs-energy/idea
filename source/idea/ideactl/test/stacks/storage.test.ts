/**
 * `constructs/storage.ts` on the sample cluster's two EFS file systems, plus the FSx for Lustre
 * branch and the RETAIN removal policy.
 */

import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';

import * as ec2 from 'aws-cdk-lib/aws-ec2';

import { ExistingSocaCluster } from '../../src/cdk/constructs/existing-resources.ts';
import { AmazonEFS, FSxForLustre } from '../../src/cdk/constructs/storage.ts';
import { CLUSTER, cleanup, configWith, harness } from '../support/construct-harness.ts';
import type { Json } from '../support/construct-harness.ts';

after(cleanup);

/**
 * The shared-storage stack builds its security group with `SharedStorageSecurityGroup`; a
 * bare `ec2.SecurityGroup` at the same construct id produces the same logical ID, which is all the
 * mount targets reference.
 */
function buildStorage(configFile?: string): { resources: Json; ctx: ReturnType<typeof harness>['ctx'] } {
  const h = harness({ moduleId: 'shared-storage', moduleName: 'shared-storage', configFile });
  const cluster = new ExistingSocaCluster(h.ctx, h.base.stack);
  const securityGroup = new ec2.SecurityGroup(h.base.stack, 'shared-storage-security-group', {
    vpc: cluster.vpc,
  });

  for (const name of ['apps', 'data']) {
    new AmazonEFS(h.ctx, `${name}-storage-efs`, h.base.stack, {
      vpc: cluster.vpc,
      securityGroup,
      efsConfig: h.ctx.config.getConfig(`shared-storage.${name}.efs`),
      subnets: cluster.privateSubnets,
    });
  }
  return { resources: h.template().Resources as Json, ctx: h.ctx };
}

const PRIVATE_SUBNETS = ['subnet-0b000000000000000', 'subnet-0b000000000000001', 'subnet-0b000000000000002'];
const MOUNT_TARGETS: Record<string, string[]> = {
  appsstorageefs: [
    'appsstorageefsappsstorageefsmounttarget1C84B9898',
    'appsstorageefsappsstorageefsmounttarget28A944E76',
    'appsstorageefsappsstorageefsmounttarget33B69C4FB',
  ],
  datastorageefs: [
    'datastorageefsdatastorageefsmounttarget1FD7BFB76',
    'datastorageefsdatastorageefsmounttarget298D72046',
    'datastorageefsdatastorageefsmounttarget3E03986E1',
  ],
};

describe('AmazonEFS', () => {
  test('two file systems and six mount targets, under their logical ids', () => {
    const { resources } = buildStorage();
    const efsLogicalIds = Object.entries(resources)
      .filter(([, resource]) => String((resource as Json).Type).startsWith('AWS::EFS::'))
      .map(([logicalId]) => logicalId)
      .sort();
    assert.deepEqual(efsLogicalIds, Object.entries(MOUNT_TARGETS).flatMap(([fs, targets]) => [fs, ...targets]).sort());

    for (const [fileSystem, targets] of Object.entries(MOUNT_TARGETS)) {
      targets.forEach((logicalId, index) => {
        assert.deepEqual(resources[logicalId].Properties, {
          FileSystemId: { Ref: fileSystem },
          SecurityGroups: [{ 'Fn::GetAtt': ['sharedstoragesecuritygroup68537F4D', 'GroupId'] }],
          SubnetId: PRIVATE_SUBNETS[index],
        });
      });
    }
  });

  test('the file system is encrypted, mount-target only, and tagged for the cluster backup plan', () => {
    const { resources } = buildStorage();
    assert.deepEqual(resources.appsstorageefs.Properties, {
      Encrypted: true,
      FileSystemPolicy: {
        Version: '2012-10-17',
        Id: 'efs-prevent-anonymous-access-policy',
        Statement: [
          {
            Sid: 'efs-statement',
            Effect: 'Allow',
            Principal: { AWS: '*' },
            Action: [
              'elasticfilesystem:ClientRootAccess',
              'elasticfilesystem:ClientWrite',
              'elasticfilesystem:ClientMount',
            ],
            Condition: { Bool: { 'elasticfilesystem:AccessedViaMountTarget': 'true' } },
          },
        ],
      },
      FileSystemTags: [
        { Key: 'idea:BackupPlan', Value: `${CLUSTER}-cluster` },
        { Key: 'idea:ClusterName', Value: CLUSTER },
        { Key: 'Name', Value: `${CLUSTER}-apps-storage-efs` },
      ],
      PerformanceMode: 'generalPurpose',
      ThroughputMode: 'bursting',
    });
  });

  test('mount targets are children of the file system, one per private subnet', () => {
    const { resources } = buildStorage();
    const mountTargets = Object.entries(resources).filter(
      ([, resource]) => (resource as Json).Type === 'AWS::EFS::MountTarget',
    );
    const appsPaths = mountTargets
      .map(([, resource]) => (resource as Json).Metadata['aws:cdk:path'] as string)
      .filter((path) => path.includes('apps-storage-efs'))
      .sort();
    assert.deepEqual(appsPaths, [
      `${CLUSTER}-shared-storage/apps-storage-efs/apps-storage-efs-mount-target-1`,
      `${CLUSTER}-shared-storage/apps-storage-efs/apps-storage-efs-mount-target-2`,
      `${CLUSTER}-shared-storage/apps-storage-efs/apps-storage-efs-mount-target-3`,
    ]);
  });

  test('DeletionPolicy is set from the config and no UpdateReplacePolicy is emitted', () => {
    const { resources } = buildStorage();
    assert.equal(resources.appsstorageefs.DeletionPolicy, 'Delete');
    assert.equal(resources.appsstorageefs.UpdateReplacePolicy, undefined);
  });

  test('a RETAIN removal policy is honoured', () => {
    const configFile = configWith({ 'shared-storage.apps.efs.removal_policy': 'RETAIN' });
    const { resources } = buildStorage(configFile);
    assert.equal(resources.appsstorageefs.DeletionPolicy, 'Retain');
    assert.equal(resources.appsstorageefs.UpdateReplacePolicy, undefined);
    // the other file system still follows its own key
    assert.equal(resources.datastorageefs.DeletionPolicy, 'Delete');
  });

  test('an unusable removal policy raises rather than silently emitting none', () => {
    const configFile = configWith({ 'shared-storage.apps.efs.removal_policy': null });
    assert.throws(() => buildStorage(configFile), /is not a valid CfnDeletionPolicy/);
  });

  test('transition_to_ia only emits LifecyclePolicies when it is set', () => {
    const { resources } = buildStorage();
    assert.equal(resources.appsstorageefs.Properties.LifecyclePolicies, undefined);
    assert.deepEqual(resources.datastorageefs.Properties.LifecyclePolicies, [
      { TransitionToIA: 'AFTER_30_DAYS' },
    ]);
  });

  test('cloudwatch_monitoring: true builds nothing (the alarm branch is dead code)', () => {
    const { ctx, resources } = buildStorage();
    assert.equal(ctx.config.getBool('shared-storage.apps.efs.cloudwatch_monitoring'), true);
    const types = new Set(Object.values(resources).map((resource) => (resource as Json).Type));
    for (const type of ['AWS::SNS::Topic', 'AWS::CloudWatch::Alarm', 'AWS::Lambda::Function']) {
      assert.ok(!types.has(type), `${type} should not be built`);
    }
  });

  test('encrypted defaults to true and can be turned off', () => {
    const defaulted = configWith({
      'shared-storage.apps.efs.encrypted': null,
      'shared-storage.data.efs.encrypted': null,
    });
    const { resources: defaults } = buildStorage(defaulted);
    assert.equal(defaults.appsstorageefs.Properties.Encrypted, true);
    assert.equal(defaults.datastorageefs.Properties.Encrypted, true);

    const overridden = configWith({
      'shared-storage.apps.efs.encrypted': false,
      'shared-storage.data.efs.encrypted': null,
    });
    const { resources } = buildStorage(overridden);
    assert.equal(resources.appsstorageefs.Properties.Encrypted, false);
    assert.equal(resources.datastorageefs.Properties.Encrypted, true);
  });
});

describe('FSxForLustre', () => {
  function buildLustre(fsxLustreConfig: Record<string, unknown>): Json {
    const h = harness({ moduleId: 'shared-storage', moduleName: 'shared-storage' });
    const cluster = new ExistingSocaCluster(h.ctx, h.base.stack);
    const securityGroup = new ec2.SecurityGroup(h.base.stack, 'shared-storage-security-group', {
      vpc: cluster.vpc,
    });
    new FSxForLustre(h.ctx, 'scratch-storage-fsx-lustre', h.base.stack, {
      vpc: cluster.vpc,
      securityGroup,
      fsxLustreConfig,
      subnets: cluster.privateSubnets,
    });
    return (h.template().Resources as Json).scratchstoragefsxlustre;
  }

  test('SSD + PERSISTENT_1 carries per-unit throughput and lands in the first subnet only', () => {
    const fileSystem = buildLustre({
      deployment_type: 'PERSISTENT_1',
      storage_type: 'SSD',
      per_unit_storage_throughput: 100,
      storage_capacity: 1200,
    });
    assert.equal(fileSystem.Type, 'AWS::FSx::FileSystem');
    assert.equal(fileSystem.Properties.FileSystemType, 'LUSTRE');
    assert.equal(fileSystem.Properties.StorageCapacity, 1200);
    assert.equal((fileSystem.Properties.SubnetIds as string[]).length, 1);
    assert.deepEqual(fileSystem.Properties.LustreConfiguration, {
      DeploymentType: 'PERSISTENT_1',
      PerUnitStorageThroughput: 100,
    });
    assert.deepEqual(fileSystem.Properties.Tags, [
      { Key: 'idea:BackupPlan', Value: `${CLUSTER}-cluster` },
      { Key: 'idea:ClusterName', Value: CLUSTER },
      { Key: 'Name', Value: `${CLUSTER}-scratch-storage-fsx-lustre` },
    ]);
    assert.equal(fileSystem.DeletionPolicy, undefined);
  });

  test('SSD + SCRATCH_2 drops per-unit throughput', () => {
    const fileSystem = buildLustre({
      deployment_type: 'SCRATCH_2',
      storage_type: 'SSD',
      per_unit_storage_throughput: 100,
      storage_capacity: 1200,
    });
    assert.deepEqual(fileSystem.Properties.LustreConfiguration, { DeploymentType: 'SCRATCH_2' });
  });

  test('HDD drops drive_cache_type, because it is read as an int', () => {
    const fileSystem = buildLustre({
      deployment_type: 'PERSISTENT_1',
      storage_type: 'HDD',
      drive_cache_type: 'READ',
      per_unit_storage_throughput: 12,
      storage_capacity: 6000,
    });
    assert.deepEqual(fileSystem.Properties.LustreConfiguration, { DeploymentType: 'PERSISTENT_1' });
  });
});
