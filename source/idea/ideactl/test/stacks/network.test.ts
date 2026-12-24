/**
 * The network constructs, built in throwaway stacks named like the module stacks on the sample
 * cluster.
 *
 * Branch tests override single keys of the sample settings scan in memory.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

import { makeContext, type IdeaContext } from '../../src/cdk/constructs/base.ts';
import { ExistingSocaCluster } from '../../src/cdk/constructs/existing-resources.ts';
import * as network from '../../src/cdk/constructs/network.ts';
import { replaySynthReads } from '../../src/cdk/synth-reads.ts';
import { ClusterConfig } from '../../src/config/cluster-config.ts';
import { ideaVersion } from '../../src/version.ts';
import {
  CLUSTER,
  CONFIG_FILE,
  CONTEXT_FILE,
  REGION,
  SYNTH_READS,
  fixtureAccount,
  readJson,
  settingsLookup,
} from '../support/construct-harness.ts';

type Json = Record<string, any>;
type Attr = { S: string } | { N: string } | { BOOL: boolean } | { NULL: true } | { L: Attr[] };

/** The sample settings scan with the named keys replaced (or added); takes list values too. */
function scanWith(overrides: Record<string, Attr>): string {
  const scan = readJson(CONFIG_FILE);
  const remaining = new Set(Object.keys(overrides));
  for (const item of scan.Items as Json[]) {
    const key = item.key?.S as string | undefined;
    if (key !== undefined && remaining.delete(key)) item.value = overrides[key];
  }
  for (const key of remaining) {
    (scan.Items as Json[]).push({ key: { S: key }, value: overrides[key], version: { N: '1' } });
  }
  return JSON.stringify(scan);
}

/** A bare stack with the module stack id, env and context, so paths and lookups match the fixture. */
function makeStack(moduleId: string, overrides: Record<string, Attr> = {}): { stack: Stack; ctx: IdeaContext } {
  const config = ClusterConfig.fromFile(scanWith(overrides));
  const account = fixtureAccount();
  const app = new App({ context: { 'aws:cdk:enable-path-metadata': true, ...readJson(CONTEXT_FILE) } });
  const stack = new Stack(app, `${CLUSTER}-${moduleId}`, { env: { account, region: REGION } });
  const ctx = makeContext({
    config,
    awsRegion: REGION,
    moduleId,
    releaseVersion: ideaVersion(),
    synthReads: replaySynthReads(SYNTH_READS),
  });
  return { stack, ctx };
}

/** Synthesized resources minus `AWS::CDK::Metadata`, whose analytics blob is runtime-specific. */
function resources(stack: Stack): Json {
  return Object.fromEntries(
    Object.entries(Template.fromStack(stack).toJSON().Resources as Json).filter(
      ([, resource]) => (resource as Json).Type !== 'AWS::CDK::Metadata',
    ),
  );
}

/** A rule's peer or owning group, rendered short: `Fn::GetAtt` as `id.Attr`, literals as is. */
function render(value: unknown): string {
  if (typeof value === 'string') return value;
  const getAtt = (value as Json | undefined)?.['Fn::GetAtt'] as string[] | undefined;
  return getAtt ? getAtt.join('.') : JSON.stringify(value);
}

function ruleLine(direction: 'in' | 'out', rule: Json): string {
  const peer =
    rule.CidrIp ?? rule.CidrIpv6 ?? rule.SourcePrefixListId ?? rule.SourceSecurityGroupId ?? rule.DestinationSecurityGroupId;
  return `${direction} ${rule.IpProtocol} ${rule.FromPort ?? '*'}-${rule.ToPort ?? '*'} ${render(peer)}: ${rule.Description}`;
}

/**
 * One line per resource, plus one per inline security group rule, so a changed logical id, peer,
 * port or description shows up as a one-line diff.
 */
function describeResources(mine: Json): string[] {
  const lines: string[] = [];
  for (const [id, resource] of Object.entries(mine) as [string, Json][]) {
    const properties = resource.Properties as Json;
    if (resource.Type === 'AWS::EC2::SecurityGroup') {
      lines.push(`${id} group ${properties.GroupName}: ${properties.GroupDescription}`);
      for (const rule of properties.SecurityGroupIngress ?? []) lines.push(`  ${ruleLine('in', rule)}`);
      for (const rule of properties.SecurityGroupEgress ?? []) lines.push(`  ${ruleLine('out', rule)}`);
    } else if (resource.Type === 'AWS::EC2::SecurityGroupIngress') {
      lines.push(`${id} ${render(properties.GroupId)} ${ruleLine('in', properties)}`);
    } else if (resource.Type === 'AWS::EC2::SecurityGroupEgress') {
      lines.push(`${id} ${render(properties.GroupId)} ${ruleLine('out', properties)}`);
    } else {
      lines.push(`${id} ${resource.Type}`);
    }
  }
  return lines;
}

// the imported VPC's CIDR comes from the lookup context; the imported groups from the settings
const VPC_CIDR = '10.0.0.0/16';
const setting = settingsLookup(CONFIG_FILE);
const BASTION_SG = setting('cluster.network.security_groups.bastion-host');
const EXTERNAL_LB_SG = setting('cluster.network.security_groups.external-load-balancer');
const INTERNAL_LB_SG = setting('cluster.network.security_groups.internal-load-balancer');

const ACL = 'sampleoneexternalalbwebacl';
const LOG_GROUP = 'sampleoneexternalalbwafloggroupDC5EFA58';
const LOGGING = 'sampleoneexternalalbwafloggingconfig';

// --- the cluster stack: VPC, flow logs, the four groups, {IndirectPeer} counters, WAF ---------

function buildClusterNetwork(overrides: Record<string, Attr> = {}) {
  const { stack, ctx } = makeStack('cluster', overrides);
  const vpc = new network.Vpc(ctx, 'vpc', stack);
  // the cluster stack's prefix list: only its GetAtt token matters here
  const prefixList = new ec2.CfnPrefixList(stack, 'cluster-prefix-list', {
    addressFamily: 'IPv4',
    maxEntries: 10,
    prefixListName: `${CLUSTER}-prefix-list`,
  });
  const defaultGroup = new network.DefaultClusterSecurityGroup(ctx, 'default-security-group', stack, vpc);
  const bastion = new network.BastionHostSecurityGroup(
    ctx,
    'bastion-host-security-group',
    stack,
    vpc,
    prefixList.attrPrefixListId,
  );
  const external = new network.ExternalLoadBalancerSecurityGroup(
    ctx,
    'external-load-balancer-security-group',
    stack,
    vpc,
    prefixList.attrPrefixListId,
    bastion,
  );
  const internal = new network.InternalLoadBalancerSecurityGroup(
    ctx,
    'internal-load-balancer-security-group',
    stack,
    vpc,
  );
  external.addNatGatewayIpsIngressRule(vpc.natGatewayIps);
  return { stack, ctx, vpc, prefixList, defaultGroup, bastion, external, internal };
}

describe('cluster stack network', () => {
  test('vpc, flow logs, security groups and rule resources keep their ids, peers and ports', () => {
    const { stack, vpc, internal } = buildClusterNetwork();
    // the DCV broker listener rules the cluster stack adds to the internal group
    for (const [port, source] of [
      [8444, 'DCV Clients'],
      [8445, 'DCV Agents'],
      [8446, 'DCV Connection Gateway'],
    ] as const) {
      internal.addIngressRule(
        ec2.Peer.ipv4(vpc.vpcCidrBlock),
        ec2.Port.tcp(port),
        `Allow HTTPS traffic from ${source} to DCV Broker`,
      );
    }

    const mine = resources(stack);
    delete mine.clusterprefixlist; // built here without the stack's tags; not under test
    assert.deepEqual(describeResources(mine), [
      'vpcflowlogsgroup4676BF4E AWS::Logs::LogGroup',
      'vpcflowlogsroleA49E581D AWS::IAM::Role',
      'vpcflowlogsroleDefaultPolicyAAD1B3D4 AWS::IAM::Policy',
      'vpcA2121C38 AWS::EC2::VPC',
      'vpcpublicSubnet1SubnetA635257E AWS::EC2::Subnet',
      'vpcpublicSubnet1RouteTableA38152FE AWS::EC2::RouteTable',
      'vpcpublicSubnet1RouteTableAssociationB46101B8 AWS::EC2::SubnetRouteTableAssociation',
      'vpcpublicSubnet1DefaultRouteF0973989 AWS::EC2::Route',
      'vpcpublicSubnet1EIP909BE2D3 AWS::EC2::EIP',
      'vpcpublicSubnet1NATGateway974E731F AWS::EC2::NatGateway',
      'vpcpublicSubnet2Subnet027D165B AWS::EC2::Subnet',
      'vpcpublicSubnet2RouteTableA6135437 AWS::EC2::RouteTable',
      'vpcpublicSubnet2RouteTableAssociation73F6478A AWS::EC2::SubnetRouteTableAssociation',
      'vpcpublicSubnet2DefaultRoute13685A07 AWS::EC2::Route',
      'vpcpublicSubnet3Subnet3B90E684 AWS::EC2::Subnet',
      'vpcpublicSubnet3RouteTable901FAA39 AWS::EC2::RouteTable',
      'vpcpublicSubnet3RouteTableAssociationF6210B68 AWS::EC2::SubnetRouteTableAssociation',
      'vpcpublicSubnet3DefaultRoute02D8E508 AWS::EC2::Route',
      'vpcprivateSubnet1SubnetAE1393DC AWS::EC2::Subnet',
      'vpcprivateSubnet1RouteTableC1CE9D76 AWS::EC2::RouteTable',
      'vpcprivateSubnet1RouteTableAssociationD9FC1FAE AWS::EC2::SubnetRouteTableAssociation',
      'vpcprivateSubnet1DefaultRoute22F06BF9 AWS::EC2::Route',
      'vpcprivateSubnet2Subnet1C8B0CEE AWS::EC2::Subnet',
      'vpcprivateSubnet2RouteTable882A110C AWS::EC2::RouteTable',
      'vpcprivateSubnet2RouteTableAssociationF1D5617F AWS::EC2::SubnetRouteTableAssociation',
      'vpcprivateSubnet2DefaultRouteF7D5A1BD AWS::EC2::Route',
      'vpcprivateSubnet3SubnetE7E339A1 AWS::EC2::Subnet',
      'vpcprivateSubnet3RouteTable42E0F53B AWS::EC2::RouteTable',
      'vpcprivateSubnet3RouteTableAssociation2F6C13EA AWS::EC2::SubnetRouteTableAssociation',
      'vpcprivateSubnet3DefaultRoute6AF6D7C9 AWS::EC2::Route',
      'vpcIGWE57CBDCA AWS::EC2::InternetGateway',
      'vpcVPCGW7984C166 AWS::EC2::VPCGatewayAttachment',
      'vpccloudwatchFlowLog9D652F4D AWS::EC2::FlowLog',
      `defaultsecuritygroupD20FB948 group ${CLUSTER}-default-security-group: Default Cluster Security`,
      '  out icmp 252-86 255.255.255.255/32: Disallow all traffic',
      `bastionhostsecuritygroupA8DBD33A group ${CLUSTER}-bastion-host-security-group: Bastion host security group`,
      '  in tcp 22-22 vpcA2121C38.CidrBlock: Allow SSH traffic from all VPC nodes',
      '  in udp 0-1024 vpcA2121C38.CidrBlock: Allow UDP Traffic from VPC. Required for Directory Service',
      '  out tcp 0-65535 0.0.0.0/0: Allow all egress for TCP',
      '  out tcp 0-65535 ::/0: Allow all egress for TCP',
      '  out udp 0-1024 0.0.0.0/0: Allow UDP Traffic. Required for Directory Service',
      '  out udp 0-1024 ::/0: Allow UDP Traffic. Required for Directory Service',
      'bastionhostsecuritygroupfromIndirectPeer22CD87C3C1 bastionhostsecuritygroupA8DBD33A.GroupId in tcp 22-22 clusterprefixlist.PrefixListId: Allow SSH access from Cluster Prefix List to Bastion Host',
      `externalloadbalancersecuritygroupFBD9BF3A group ${CLUSTER}-external-load-balancer-security-group: External Application Load Balancer security group`,
      '  in tcp 443-443 {"Fn::Join":["",[{"Ref":"vpcpublicSubnet1EIP909BE2D3"},"/32"]]}: Allow NAT EIP to communicate to ALB.',
      '  out tcp 0-65535 0.0.0.0/0: Allow all egress for TCP',
      '  out tcp 0-65535 ::/0: Allow all egress for TCP',
      'externalloadbalancersecuritygroupfromIndirectPeer443CE4B1F46 externalloadbalancersecuritygroupFBD9BF3A.GroupId in tcp 443-443 clusterprefixlist.PrefixListId: Allow HTTPS access from Cluster Prefix List to ALB',
      'externalloadbalancersecuritygroupfromIndirectPeer280366DFBAA externalloadbalancersecuritygroupFBD9BF3A.GroupId in tcp 80-80 clusterprefixlist.PrefixListId: Allow HTTP access from Cluster Prefix List to ALB',
      'externalloadbalancersecuritygroupfromsampleoneclusterbastionhostsecuritygroup3D1D60EA80FD006265 externalloadbalancersecuritygroupFBD9BF3A.GroupId in tcp 80-80 bastionhostsecuritygroupA8DBD33A.GroupId: Allow HTTP from Bastion Host',
      'externalloadbalancersecuritygroupfromsampleoneclusterbastionhostsecuritygroup3D1D60EA443B54DE458 externalloadbalancersecuritygroupFBD9BF3A.GroupId in tcp 443-443 bastionhostsecuritygroupA8DBD33A.GroupId: Allow HTTPs from Bastion Host',
      `internalloadbalancersecuritygroup2176652C group ${CLUSTER}-internal-load-balancer-security-group: Internal load balancer security group`,
      '  in tcp 443-443 vpcA2121C38.CidrBlock: Allow HTTPS traffic from all VPC nodes to OpenSearch',
      '  in tcp 8444-8444 vpcA2121C38.CidrBlock: Allow HTTPS traffic from DCV Clients to DCV Broker',
      '  in tcp 8445-8445 vpcA2121C38.CidrBlock: Allow HTTPS traffic from DCV Agents to DCV Broker',
      '  in tcp 8446-8446 vpcA2121C38.CidrBlock: Allow HTTPS traffic from DCV Connection Gateway to DCV Broker',
      '  out tcp 0-65535 0.0.0.0/0: Allow all egress for TCP',
      '  out tcp 0-65535 ::/0: Allow all egress for TCP',
    ]);

    // the token peer counter: first `{IndirectPeer}`, then the quoted `'{IndirectPeer2}'`
    assert.equal(
      mine.bastionhostsecuritygroupfromIndirectPeer22CD87C3C1.Metadata['aws:cdk:path'],
      `${CLUSTER}-cluster/bastion-host-security-group/from {IndirectPeer}:22`,
    );
    assert.equal(
      mine.externalloadbalancersecuritygroupfromIndirectPeer280366DFBAA.Metadata['aws:cdk:path'],
      `${CLUSTER}-cluster/external-load-balancer-security-group/from '{IndirectPeer2}':80`,
    );
    // the NAT EIP rule is inline, after nothing: it is the only inline ingress on the external group
    assert.equal(mine.externalloadbalancersecuritygroupFBD9BF3A.Properties.SecurityGroupIngress.length, 1);
    assert.deepEqual(vpc.natGatewayIps.map((eip) => stack.resolve(eip.ref)), [{ Ref: 'vpcpublicSubnet1EIP909BE2D3' }]);
    assert.equal(vpc.publicSubnetIds.length, 3);
    assert.equal(vpc.privateSubnetIds.length, 3);
  });

  test('the WAF trio: web ACL, log group and logging configuration', () => {
    const { stack, ctx } = makeStack('cluster');
    const webAcl = new network.WebAcl(ctx, 'external-alb', stack);
    const mine = resources(stack);
    assert.deepEqual(Object.keys(mine), [ACL, LOG_GROUP, LOGGING]);

    const acl = mine[ACL].Properties;
    assert.equal(acl.Name, `${CLUSTER}-external-alb`);
    assert.equal(acl.Scope, 'REGIONAL');
    assert.deepEqual(acl.DefaultAction, { Allow: {} });
    assert.deepEqual(
      acl.Rules.map((rule: Json) => [rule.Name, rule.Priority]),
      [
        ['AWS-AWSManagedRulesAmazonIpReputationList', 0],
        ['AWS-AWSManagedRulesCommonRuleSet', 1],
        ['AWS-AWSManagedRulesKnownBadInputsRuleSet', 2],
        ['AWS-AWSManagedRulesBotControlRuleSet', 3],
      ],
    );
    // credentials never reach the logs: both headers are masked on the ACL and redacted from logging
    assert.deepEqual(
      acl.DataProtectionConfig.DataProtections.map((entry: Json) => [entry.Action, entry.Field.FieldKeys[0]]),
      [
        ['SUBSTITUTION', 'authorization'],
        ['SUBSTITUTION', 'cookie'],
      ],
    );

    const logGroup = mine[LOG_GROUP];
    assert.equal(logGroup.Properties.LogGroupName, `aws-waf-logs-${CLUSTER}-cluster-waf-external-alb`);
    assert.equal(logGroup.Properties.RetentionInDays, 90);
    assert.equal(logGroup.DeletionPolicy, 'Delete');

    const logging = mine[LOGGING];
    assert.deepEqual(logging.Properties.LogDestinationConfigs, [{ 'Fn::GetAtt': [LOG_GROUP, 'Arn'] }]);
    assert.deepEqual(logging.Properties.ResourceArn, { 'Fn::GetAtt': [ACL, 'Arn'] });
    assert.deepEqual(logging.Properties.RedactedFields, [
      { SingleHeader: { Name: 'authorization' } },
      { SingleHeader: { Name: 'cookie' } },
    ]);
    assert.deepEqual(logging.Properties.LoggingFilter, {
      DefaultBehavior: 'KEEP',
      Filters: [{ Behavior: 'DROP', Requirement: 'MEETS_ANY', Conditions: [{ ActionCondition: { Action: 'ALLOW' } }] }],
    });
    assert.deepEqual(logging.DependsOn, [LOG_GROUP, ACL]);

    assert.deepEqual(stack.resolve(webAcl.webAclArn), { 'Fn::GetAtt': [ACL, 'Arn'] });
    assert.deepEqual(stack.resolve(webAcl.webAclId), { 'Fn::GetAtt': [ACL, 'Id'] });
  });

  test('extra prefix lists add literal-id rules without touching the token counter', () => {
    const { stack, bastion } = buildClusterNetwork({
      'cluster.network.prefix_list_ids': { L: [{ S: 'pl-11111111111111111' }, { S: '' }, { S: 'pl-22222222222222222' }] },
    });
    const mine = resources(stack);
    const paths = Object.values(mine)
      .map((resource) => (resource as Json).Metadata?.['aws:cdk:path'] as string)
      .filter((path) => path?.includes('security-group/from '));
    assert.deepEqual(paths, [
      `${CLUSTER}-cluster/bastion-host-security-group/from {IndirectPeer}:22`,
      `${CLUSTER}-cluster/bastion-host-security-group/from pl-11111111111111111:22`,
      `${CLUSTER}-cluster/bastion-host-security-group/from pl-22222222222222222:22`,
      `${CLUSTER}-cluster/external-load-balancer-security-group/from {IndirectPeer}:443`,
      `${CLUSTER}-cluster/external-load-balancer-security-group/from '{IndirectPeer2}':80`,
      `${CLUSTER}-cluster/external-load-balancer-security-group/from pl-11111111111111111:443`,
      `${CLUSTER}-cluster/external-load-balancer-security-group/from pl-11111111111111111:80`,
      `${CLUSTER}-cluster/external-load-balancer-security-group/from pl-22222222222222222:443`,
      `${CLUSTER}-cluster/external-load-balancer-security-group/from pl-22222222222222222:80`,
      `${CLUSTER}-cluster/external-load-balancer-security-group/from sampleoneclusterbastionhostsecuritygroup3D1D60EA:80`,
      `${CLUSTER}-cluster/external-load-balancer-security-group/from sampleoneclusterbastionhostsecuritygroup3D1D60EA:443`,
    ]);
    const rule = Object.values(mine).find(
      (resource) => (resource as Json).Metadata?.['aws:cdk:path'] === `${CLUSTER}-cluster/bastion-host-security-group/from pl-11111111111111111:22`,
    ) as Json;
    assert.equal(rule.Properties.SourcePrefixListId, 'pl-11111111111111111');
    assert.equal(rule.Properties.Description, 'Allow SSH access from Prefix List to Bastion Host');
    assert.deepEqual(stack.resolve(bastion.securityGroupId), { 'Fn::GetAtt': ['bastionhostsecuritygroupA8DBD33A', 'GroupId'] });
  });

  test('without an Active Directory provider the bastion group has no UDP rules', () => {
    const { stack } = buildClusterNetwork({ 'directoryservice.provider': { S: 'openldap' } });
    const bastion = resources(stack).bastionhostsecuritygroupA8DBD33A.Properties;
    assert.deepEqual(
      bastion.SecurityGroupIngress.map((rule: Json) => rule.Description),
      ['Allow SSH traffic from all VPC nodes'],
    );
    assert.deepEqual(
      bastion.SecurityGroupEgress.map((rule: Json) => [rule.IpProtocol, rule.CidrIp ?? rule.CidrIpv6]),
      [['tcp', '0.0.0.0/0'], ['tcp', '::/0']],
    );
  });

  test('vpc without flow logs, with an isolated subnet group', () => {
    const { stack, ctx } = makeStack('cluster', {
      'cluster.network.vpc_flow_logs': { BOOL: false },
      'cluster.network.subnet_config.isolated.cidr_mask': { N: '24' },
      'cluster.network.max_azs': { N: '2' },
    });
    new network.Vpc(ctx, 'vpc', stack);
    const mine = resources(stack);
    const paths = Object.values(mine).map((resource) => (resource as Json).Metadata['aws:cdk:path'] as string);
    assert.ok(!paths.some((path) => path.includes('flow-logs') || path.includes('FlowLog')), 'no flow log resources');
    assert.ok(paths.includes(`${CLUSTER}-cluster/vpc/isolatedSubnet1/Subnet`));
    assert.ok(paths.includes(`${CLUSTER}-cluster/vpc/isolatedSubnet2/Subnet`));
    assert.ok(!paths.includes(`${CLUSTER}-cluster/vpc/isolatedSubnet3/Subnet`));
    assert.ok(!paths.includes(`${CLUSTER}-cluster/vpc/publicSubnet3/Subnet`));
    const isolated = Object.values(mine).find(
      (resource) => (resource as Json).Metadata['aws:cdk:path'] === `${CLUSTER}-cluster/vpc/isolatedSubnet1/Subnet`,
    ) as Json;
    assert.equal(isolated.Properties.Tags.find((tag: Json) => tag.Key === 'aws-cdk:subnet-type').Value, 'Isolated');
  });

  test('flow log group name and removal policy come from config', () => {
    const { stack, ctx } = makeStack('cluster', {
      'cluster.network.vpc_flow_logs_group_name': { S: 'sample-flow-logs' },
      'cluster.network.vpc_flow_logs_removal_policy': { S: 'RETAIN' },
    });
    new network.Vpc(ctx, 'vpc', stack);
    const group = resources(stack).vpcflowlogsgroup4676BF4E;
    assert.equal(group.Properties.LogGroupName, 'sample-flow-logs');
    assert.equal(group.DeletionPolicy, 'Retain');
    assert.equal(group.UpdateReplacePolicy, 'Retain');
  });

  test('an unknown flow log removal policy is refused', () => {
    const { stack, ctx } = makeStack('cluster', {
      'cluster.network.vpc_flow_logs_removal_policy': { S: 'destroy' },
    });
    assert.throws(() => new network.Vpc(ctx, 'vpc', stack), /'destroy' is not a valid RemovalPolicy/);
  });

  test('vpc endpoints: endpoint security group, gateway and interface endpoints, native tags', () => {
    const { stack, ctx, vpc } = buildClusterNetwork({ 'cluster.network.use_vpc_endpoints': { BOOL: true } });
    const endpointGroup = new network.VpcEndpointSecurityGroup(ctx, 'vpc-endpoint-security-group', stack, vpc);
    new network.VpcGatewayEndpoint(ctx, stack, 's3', vpc);
    const ssm = new network.VpcInterfaceEndpoint(ctx, stack, 'ssm', vpc, endpointGroup);

    const mine = resources(stack);
    const byPath = (path: string): Json => {
      const found = Object.values(mine).find((resource) => (resource as Json).Metadata?.['aws:cdk:path'] === path);
      assert.ok(found, path);
      return found as Json;
    };

    // allow_all_outbound=True: the L2's own egress, and the `open=True` 443 rule deduplicates
    const group = byPath(`${CLUSTER}-cluster/vpc-endpoint-security-group/Resource`);
    assert.equal(group.Properties.GroupDescription, 'VPC Endpoints Security Group');
    assert.equal(group.Properties.GroupName, `${CLUSTER}-vpc-endpoint-security-group`);
    assert.deepEqual(group.Properties.SecurityGroupEgress, [
      { CidrIp: '0.0.0.0/0', Description: 'Allow all outbound traffic by default', IpProtocol: '-1' },
    ]);
    assert.deepEqual(group.Properties.SecurityGroupIngress, [
      {
        CidrIp: { 'Fn::GetAtt': ['vpcA2121C38', 'CidrBlock'] },
        Description: 'Allow HTTPS traffic from VPC',
        FromPort: 443,
        IpProtocol: 'tcp',
        ToPort: 443,
      },
    ]);
    assert.deepEqual(group.Metadata.cdk_nag.rules_to_suppress.map((rule: Json) => rule.id), ['AwsSolutions-EC23']);

    const gateway = byPath(`${CLUSTER}-cluster/vpc/s3-gateway-endpoint/Resource`);
    assert.equal(gateway.Type, 'AWS::EC2::VPCEndpoint');
    assert.equal(gateway.Properties.VpcEndpointType, 'Gateway');
    assert.equal(gateway.Properties.RouteTableIds.length, 6);

    // the tags ride on the endpoint resource itself; nothing tags it out of band, and the
    // endpoint's own Name wins over the one it inherits from the VPC it hangs off
    assert.deepEqual(gateway.Properties.Tags, [
      { Key: 'idea:ClusterName', Value: CLUSTER },
      { Key: 'Name', Value: 's3-gateway-endpoint' },
    ]);
    assert.deepEqual(
      Object.values(mine).filter((resource: Json) => resource.Type === 'Custom::EC2CreateTags'),
      [],
    );

    const iface = byPath(`${CLUSTER}-cluster/vpc/ssm-vpc-endpoint/Resource`);
    assert.equal(iface.Properties.VpcEndpointType, 'Interface');
    assert.equal(iface.Properties.PrivateDnsEnabled, true);
    assert.equal(iface.Properties.ServiceName, 'com.amazonaws.us-east-2.ssm');
    const idByPath = (path: string): string =>
      Object.keys(mine).find((id) => (mine[id] as Json).Metadata?.['aws:cdk:path'] === path) as string;
    const groupId = idByPath(`${CLUSTER}-cluster/vpc-endpoint-security-group/Resource`);
    assert.match(groupId, /^vpcendpointsecuritygroup[0-9A-F]{8}$/);
    assert.deepEqual(iface.Properties.SecurityGroupIds, [{ 'Fn::GetAtt': [groupId, 'GroupId'] }]);
    assert.equal(iface.Properties.SubnetIds.length, 3);

    assert.deepEqual(iface.Properties.Tags, [
      { Key: 'idea:ClusterName', Value: CLUSTER },
      { Key: 'Name', Value: 'ssm-vpc-endpoint' },
    ]);
    const endpointId = idByPath(`${CLUSTER}-cluster/vpc/ssm-vpc-endpoint/Resource`);
    assert.match(endpointId, /^vpcssmvpcendpoint[0-9A-F]{8}$/);
    assert.deepEqual(stack.resolve(ssm.getEndpointUrl()), {
      'Fn::Join': [
        '',
        [
          'https://',
          {
            'Fn::Select': [
              1,
              { 'Fn::Split': [':', { 'Fn::Select': [0, { 'Fn::GetAtt': [endpointId, 'DnsEntries'] }] }] },
            ],
          },
        ],
      ],
    });
  });

  test('WAF without bot control, without cloudwatch logs', () => {
    const { stack, ctx } = makeStack('cluster', {
      'cluster.load_balancers.external_alb.waf.bot_control.enabled': { BOOL: false },
      'cluster.cloudwatch_logs.enabled': { BOOL: false },
    });
    new network.WebAcl(ctx, 'external-alb', stack);
    const mine = resources(stack);
    assert.deepEqual(Object.keys(mine), [ACL]);
    assert.deepEqual(
      mine[ACL].Properties.Rules.map((rule: Json) => [rule.Name, rule.Priority]),
      [
        ['AWS-AWSManagedRulesAmazonIpReputationList', 0],
        ['AWS-AWSManagedRulesCommonRuleSet', 1],
        ['AWS-AWSManagedRulesKnownBadInputsRuleSet', 2],
      ],
    );
  });

  test('WAF logging: an unknown retention keeps the default, allow actions can be kept', () => {
    const { stack, ctx } = makeStack('cluster', {
      'cluster.cloudwatch_logs.retention_in_days': { N: '45' },
      'cluster.load_balancers.external_alb.waf.logging.drop_allow_actions': { BOOL: false },
    });
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message: string) => warnings.push(message);
    try {
      new network.WebAcl(ctx, 'external-alb', stack);
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] as string, /^Invalid retention days value: 45\. Valid values are: \[1, 3, 5, 7, 14, 30/);
    const mine = resources(stack);
    assert.equal(mine[LOG_GROUP].Properties.RetentionInDays, 731);
    assert.equal(mine[LOGGING].Properties.LoggingFilter, undefined);
    assert.deepEqual(mine[LOGGING].DependsOn, [
      LOG_GROUP,
      ACL,
    ]);
  });
});

// --- module stacks: groups on the imported VPC with imported peers ----------------------------

describe('module stack security groups', () => {
  test('cluster-manager: WebPortalSecurityGroup', () => {
    const { stack, ctx } = makeStack('cluster-manager');
    const cluster = new ExistingSocaCluster(ctx, stack);
    new network.WebPortalSecurityGroup(
      ctx,
      'cluster-manager-security-group',
      stack,
      cluster.vpc,
      cluster.getSecurityGroup('bastion-host') as ec2.ISecurityGroup,
      cluster.getSecurityGroup('external-load-balancer') as ec2.ISecurityGroup,
    );
    assert.deepEqual(describeResources(resources(stack)), [
      `clustermanagersecuritygroupDD4A1A52 group ${CLUSTER}-cluster-manager-security-group: Web Portal security group`,
      `  in tcp 8443-8443 ${VPC_CIDR}: Allow HTTP traffic from all VPC nodes for API access`,
      `  in udp 0-1024 ${VPC_CIDR}: Allow UDP Traffic from VPC. Required for Directory Service`,
      '  out tcp 0-65535 0.0.0.0/0: Allow all egress for TCP',
      '  out tcp 0-65535 ::/0: Allow all egress for TCP',
      '  out udp 0-1024 0.0.0.0/0: Allow UDP Traffic. Required for Directory Service',
      '  out udp 0-1024 ::/0: Allow UDP Traffic. Required for Directory Service',
      `clustermanagersecuritygroupfromsampleoneclustermanagerbastionhostsecuritygroup846BBE4C22C5732739 clustermanagersecuritygroupDD4A1A52.GroupId in tcp 22-22 ${BASTION_SG}: Allow SSH from Bastion Host`,
      `clustermanagersecuritygroupfromsampleoneclustermanagerexternalloadbalancersecuritygroupC28CBA8C844384D529EE clustermanagersecuritygroupDD4A1A52.GroupId in tcp 8443-8443 ${EXTERNAL_LB_SG}: Allow HTTPs traffic from Load Balancer`,
    ]);
  });

  test('scheduler: SchedulerSecurityGroup and ComputeNodeSecurityGroup (self peers)', () => {
    const { stack, ctx } = makeStack('scheduler');
    const cluster = new ExistingSocaCluster(ctx, stack);
    new network.SchedulerSecurityGroup(
      ctx,
      'scheduler-security-group',
      stack,
      cluster.vpc,
      cluster.getSecurityGroup('bastion-host') as ec2.ISecurityGroup,
      cluster.getSecurityGroup('external-load-balancer') as ec2.ISecurityGroup,
    );
    new network.ComputeNodeSecurityGroup(ctx, 'scheduler-compute-node-security-group', stack, cluster.vpc);
    assert.deepEqual(describeResources(resources(stack)), [
      `schedulersecuritygroupFC4F1A4A group ${CLUSTER}-scheduler-security-group: Scheduler security group`,
      `  in tcp 8443-8443 ${VPC_CIDR}: Allow HTTP traffic from all VPC nodes for API access`,
      `  in tcp 0-65535 ${VPC_CIDR}: Allow all TCP traffic from VPC to scheduler`,
      `  in udp 0-1024 ${VPC_CIDR}: Allow UDP Traffic from VPC. Required for Directory Service`,
      '  out tcp 0-65535 0.0.0.0/0: Allow all egress for TCP',
      '  out tcp 0-65535 ::/0: Allow all egress for TCP',
      '  out udp 0-1024 0.0.0.0/0: Allow UDP Traffic. Required for Directory Service',
      '  out udp 0-1024 ::/0: Allow UDP Traffic. Required for Directory Service',
      `schedulersecuritygroupfromsampleoneschedulerbastionhostsecuritygroup01E5190422ECA1244E schedulersecuritygroupFC4F1A4A.GroupId in tcp 22-22 ${BASTION_SG}: Allow SSH from Bastion Host`,
      `schedulersecuritygroupfromsampleoneschedulerexternalloadbalancersecuritygroupD8EB0ED484438F66607C schedulersecuritygroupFC4F1A4A.GroupId in tcp 8443-8443 ${EXTERNAL_LB_SG}: Allow HTTPs traffic from Load Balancer`,
      `schedulercomputenodesecuritygroup98545405 group ${CLUSTER}-scheduler-compute-node-security-group: Compute Node security group`,
      `  in tcp 0-65535 ${VPC_CIDR}: All TCP traffic from all VPC nodes to compute node`,
      `  in udp 0-1024 ${VPC_CIDR}: Allow UDP Traffic from VPC. Required for Directory Service`,
      '  out tcp 0-65535 0.0.0.0/0: Allow all egress for TCP',
      '  out tcp 0-65535 ::/0: Allow all egress for TCP',
      '  out udp 0-1024 0.0.0.0/0: Allow UDP Traffic. Required for Directory Service',
      '  out udp 0-1024 ::/0: Allow UDP Traffic. Required for Directory Service',
      'schedulercomputenodesecuritygroupfromsampleoneschedulerschedulercomputenodesecuritygroup65C90711ALLTRAFFICC1F30AAA schedulercomputenodesecuritygroup98545405.GroupId in -1 *-* schedulercomputenodesecuritygroup98545405.GroupId: Allow all traffic between compute nodes and EFA',
      'schedulercomputenodesecuritygrouptosampleoneschedulerschedulercomputenodesecuritygroup65C90711ALLTRAFFIC6C736684 schedulercomputenodesecuritygroup98545405.GroupId out -1 *-* schedulercomputenodesecuritygroup98545405.GroupId: Allow all traffic between compute nodes and EFA',
    ]);
  });

  test('vdc: dcv host, broker, controller and gateway groups', () => {
    const { stack, ctx } = makeStack('vdc');
    const cluster = new ExistingSocaCluster(ctx, stack);
    const bastionHostSecurityGroup = cluster.getSecurityGroup('bastion-host') as ec2.ISecurityGroup;
    const publicLoadbalancerSecurityGroup = cluster.getSecurityGroup('external-load-balancer') as ec2.ISecurityGroup;

    new network.VirtualDesktopBastionAccessSecurityGroup(ctx, 'vdc-dcv-host-security-group', stack, cluster.vpc, {
      bastionHostSecurityGroup,
      description: 'Security Group for DCV Host',
      directoryServiceAccess: true,
      componentName: 'DCV Host',
    });
    new network.VirtualDesktopBrokerSecurityGroup(ctx, 'vdc-broker-security-group', stack, cluster.vpc, {
      bastionHostSecurityGroup,
      internalLoadBalancerSecurityGroup: cluster.getSecurityGroup('internal-load-balancer') as ec2.ISecurityGroup,
      publicLoadbalancerSecurityGroup,
      description: 'Security Group for Virtual Desktop DCV Broker',
      componentName: 'DCV Broker',
    });
    new network.VirtualDesktopPublicLoadBalancerAccessSecurityGroup(
      ctx,
      'vdc-controller-security-group',
      stack,
      cluster.vpc,
      {
        bastionHostSecurityGroup,
        publicLoadbalancerSecurityGroup,
        description: 'Security Group for Virtual Desktop Controller',
        directoryServiceAccess: true,
        componentName: 'Virtual Desktop Controller',
      },
    );
    const gateway = new network.VirtualDesktopPublicLoadBalancerAccessSecurityGroup(
      ctx,
      'vdc-gateway-security-group',
      stack,
      cluster.vpc,
      {
        bastionHostSecurityGroup,
        publicLoadbalancerSecurityGroup,
        description: 'Security Group for Virtual Desktop DCV Connection Gateway',
        directoryServiceAccess: false,
        componentName: 'DCV Connection Gateway',
      },
    );
    // the two rules the VDC stack adds itself: a literal prefix-list peer
    gateway.addIngressRule(
      ec2.Peer.ipv4(cluster.vpc.vpcCidrBlock),
      ec2.Port.tcp(8989),
      'Allow TCP traffic access for HealthCheck to DCV Connection Gateway',
    );
    gateway.addIngressRule(
      ec2.Peer.prefixList(ctx.config.getString('cluster.network.cluster_prefix_list_id') as string),
      ec2.Port.allTraffic(),
      'Allow all Traffic access from Cluster Prefix List to DCV Connection Gateway',
    );

    assert.deepEqual(describeResources(resources(stack)), [
      `vdcdcvhostsecuritygroup96258805 group ${CLUSTER}-vdc-dcv-host-security-group: Security Group for DCV Host`,
      `  in tcp 8443-8443 ${VPC_CIDR}: Allow HTTP traffic from all VPC nodes for API access`,
      `  in -1 *-* ${VPC_CIDR}: Allow all Internal traffic TO DCV Host`,
      `  in udp 0-1024 ${VPC_CIDR}: Allow UDP Traffic from VPC. Required for Directory Service`,
      '  out tcp 0-65535 0.0.0.0/0: Allow all egress for TCP',
      '  out tcp 0-65535 ::/0: Allow all egress for TCP',
      '  out udp 0-1024 0.0.0.0/0: Allow UDP Traffic. Required for Directory Service',
      '  out udp 0-1024 ::/0: Allow UDP Traffic. Required for Directory Service',
      `vdcdcvhostsecuritygroupfromsampleonevdcbastionhostsecuritygroup53C31859225D4F563E vdcdcvhostsecuritygroup96258805.GroupId in tcp 22-22 ${BASTION_SG}: Allow SSH from Bastion Host`,
      `vdcbrokersecuritygroupF5DE1FEA group ${CLUSTER}-vdc-broker-security-group: Security Group for Virtual Desktop DCV Broker`,
      `  in tcp 8445-8445 ${VPC_CIDR}: Allow VPC to broker port 8445`,
      '  out tcp 0-65535 0.0.0.0/0: Allow all egress for TCP',
      '  out tcp 0-65535 ::/0: Allow all egress for TCP',
      `vdcbrokersecuritygroupfromsampleonevdcinternalloadbalancersecuritygroup89255FEC8444F9D70E4F vdcbrokersecuritygroupF5DE1FEA.GroupId in tcp 8444-8444 ${INTERNAL_LB_SG}: Allow the internal load balancer to broker port 8444`,
      `vdcbrokersecuritygroupfromsampleonevdcinternalloadbalancersecuritygroup89255FEC8446CA3E8DFE vdcbrokersecuritygroupF5DE1FEA.GroupId in tcp 8446-8446 ${INTERNAL_LB_SG}: Allow the internal load balancer to broker port 8446`,
      'vdcbrokersecuritygroupfromsampleonevdcvdcbrokersecuritygroup639F3E6C4710064B356C4 vdcbrokersecuritygroupF5DE1FEA.GroupId in tcp 47100-47100 vdcbrokersecuritygroupF5DE1FEA.GroupId: Allow broker to broker port 47100',
      'vdcbrokersecuritygroupfromsampleonevdcvdcbrokersecuritygroup639F3E6C47200204D1CD7 vdcbrokersecuritygroupF5DE1FEA.GroupId in tcp 47200-47200 vdcbrokersecuritygroupF5DE1FEA.GroupId: Allow broker to broker port 47200',
      'vdcbrokersecuritygroupfromsampleonevdcvdcbrokersecuritygroup639F3E6C475000C56F52A vdcbrokersecuritygroupF5DE1FEA.GroupId in tcp 47500-47500 vdcbrokersecuritygroupF5DE1FEA.GroupId: Allow broker to broker port 47500',
      `vdcbrokersecuritygroupfromsampleonevdcbastionhostsecuritygroup53C3185922D574BA65 vdcbrokersecuritygroupF5DE1FEA.GroupId in tcp 22-22 ${BASTION_SG}: Allow SSH from Bastion Host`,
      `vdcbrokersecuritygroupfromsampleonevdcexternalloadbalancersecuritygroup74A1C1C78443F185EFCE vdcbrokersecuritygroupF5DE1FEA.GroupId in tcp 8443-8443 ${EXTERNAL_LB_SG}: Allow HTTPs traffic from Load Balancer`,
      `vdccontrollersecuritygroup06CB5FAA group ${CLUSTER}-vdc-controller-security-group: Security Group for Virtual Desktop Controller`,
      `  in tcp 8443-8443 ${VPC_CIDR}: Allow HTTP traffic from all VPC nodes for API access`,
      `  in -1 *-* ${VPC_CIDR}: Allow all Internal traffic TO Virtual Desktop Controller`,
      `  in udp 0-1024 ${VPC_CIDR}: Allow UDP Traffic from VPC. Required for Directory Service`,
      '  out tcp 0-65535 0.0.0.0/0: Allow all egress for TCP',
      '  out tcp 0-65535 ::/0: Allow all egress for TCP',
      '  out udp 0-1024 0.0.0.0/0: Allow UDP Traffic. Required for Directory Service',
      '  out udp 0-1024 ::/0: Allow UDP Traffic. Required for Directory Service',
      `vdccontrollersecuritygroupfromsampleonevdcbastionhostsecuritygroup53C31859228CC0680F vdccontrollersecuritygroup06CB5FAA.GroupId in tcp 22-22 ${BASTION_SG}: Allow SSH from Bastion Host`,
      `vdccontrollersecuritygroupfromsampleonevdcexternalloadbalancersecuritygroup74A1C1C7844319EAF684 vdccontrollersecuritygroup06CB5FAA.GroupId in tcp 8443-8443 ${EXTERNAL_LB_SG}: Allow HTTPs traffic from Load Balancer`,
      `vdcgatewaysecuritygroup4695D876 group ${CLUSTER}-vdc-gateway-security-group: Security Group for Virtual Desktop DCV Connection Gateway`,
      `  in tcp 8443-8443 ${VPC_CIDR}: Allow HTTP traffic from all VPC nodes for API access`,
      `  in -1 *-* ${VPC_CIDR}: Allow all Internal traffic TO DCV Connection Gateway`,
      `  in tcp 8989-8989 ${VPC_CIDR}: Allow TCP traffic access for HealthCheck to DCV Connection Gateway`,
      '  out tcp 0-65535 0.0.0.0/0: Allow all egress for TCP',
      '  out tcp 0-65535 ::/0: Allow all egress for TCP',
      `vdcgatewaysecuritygroupfromsampleonevdcbastionhostsecuritygroup53C3185922E5EE0EAD vdcgatewaysecuritygroup4695D876.GroupId in tcp 22-22 ${BASTION_SG}: Allow SSH from Bastion Host`,
      `vdcgatewaysecuritygroupfromsampleonevdcexternalloadbalancersecuritygroup74A1C1C78443CDAF9C1C vdcgatewaysecuritygroup4695D876.GroupId in tcp 8443-8443 ${EXTERNAL_LB_SG}: Allow HTTPs traffic from Load Balancer`,
      'vdcgatewaysecuritygroupfrompl0123456789abcdef0ALLTRAFFIC7BFDC15C vdcgatewaysecuritygroup4695D876.GroupId in -1 *-* pl-0123456789abcdef0: Allow all Traffic access from Cluster Prefix List to DCV Connection Gateway',
    ]);
  });

  test('analytics: OpenSearchSecurityGroup', () => {
    const { stack, ctx } = makeStack('analytics');
    const cluster = new ExistingSocaCluster(ctx, stack);
    new network.OpenSearchSecurityGroup(ctx, 'analytics-opensearch-security-group', stack, cluster.vpc);
    assert.deepEqual(describeResources(resources(stack)), [
      `analyticsopensearchsecuritygroupC59C8839 group ${CLUSTER}-analytics-opensearch-security-group: OpenSearch security group`,
      '  out tcp 0-65535 0.0.0.0/0: Allow all egress for TCP',
      '  out tcp 0-65535 ::/0: Allow all egress for TCP',
      'analyticsopensearchsecuritygroupfromsampleoneanalyticsanalyticsopensearchsecuritygroup4BA2DF034439D9A848D analyticsopensearchsecuritygroupC59C8839.GroupId in tcp 443-443 analyticsopensearchsecuritygroupC59C8839.GroupId: Allow HTTPS from the analytics sink to OpenSearch',
    ]);
  });

  test('shared-storage: SharedStorageSecurityGroup', () => {
    const { stack, ctx } = makeStack('shared-storage');
    const cluster = new ExistingSocaCluster(ctx, stack);
    new network.SharedStorageSecurityGroup(ctx, 'shared-storage-security-group', stack, cluster.vpc);
    assert.deepEqual(describeResources(resources(stack)), [
      `sharedstoragesecuritygroup68537F4D group ${CLUSTER}-shared-storage-security-group: Shared Storage security group for EFS/FSx file systems`,
      `  in tcp 2049-2049 ${VPC_CIDR}: Allow NFS traffic from all VPC nodes to EFS`,
      `  in tcp 988-988 ${VPC_CIDR}: Allow FSx Lustre traffic from all VPC nodes`,
      `  in tcp 1021-1023 ${VPC_CIDR}: Allow FSx Lustre traffic from all VPC nodes`,
      '  out tcp 0-65535 0.0.0.0/0: Allow all egress for TCP',
      '  out tcp 0-65535 ::/0: Allow all egress for TCP',
    ]);
  });

  test('directoryservice: OpenLDAPServerSecurityGroup rule order', () => {
    const { stack, ctx } = makeStack('directoryservice', { 'directoryservice.provider': { S: 'openldap' } });
    const cluster = new ExistingSocaCluster(ctx, stack);
    new network.OpenLDAPServerSecurityGroup(
      ctx,
      'directoryservice-security-group',
      stack,
      cluster.vpc,
      cluster.getSecurityGroup('bastion-host') as ec2.ISecurityGroup,
    );
    const mine = resources(stack);
    const group = Object.values(mine).find((resource) => (resource as Json).Type === 'AWS::EC2::SecurityGroup') as Json;
    assert.equal(group.Metadata['aws:cdk:path'], `${CLUSTER}-directoryservice/directoryservice-security-group/Resource`);
    assert.equal(group.Properties.GroupDescription, 'OpenLDAP server security group');
    assert.deepEqual(
      group.Properties.SecurityGroupIngress.map((rule: Json) => [rule.FromPort, rule.Description]),
      [
        [389, 'Allow LDAP traffic from all VPC nodes'],
        [8443, 'Allow HTTP traffic from all VPC nodes for API access'],
      ],
    );
    // the bastion rule is the only separate resource: an imported-group peer, after the inline ones
    const rules = Object.values(mine).filter((resource) => (resource as Json).Type === 'AWS::EC2::SecurityGroupIngress') as Json[];
    assert.equal(rules.length, 1);
    assert.match(
      rules[0]?.Metadata['aws:cdk:path'],
      /^sample-one-directoryservice\/directoryservice-security-group\/from sampleonedirectoryservicebastionhostsecuritygroup[0-9A-F]{8}:22$/,
    );
    assert.equal(rules[0]?.Properties.FromPort, 22);
    assert.equal(rules[0]?.Properties.SourceSecurityGroupId, ctx.config.getString('cluster.network.security_groups.bastion-host'));
  });

  test('the broker client and gateway ports admit only the internal load balancer; agents keep the VPC', () => {
    const { stack, ctx } = makeStack('vdc', {
      'vdc.dcv_broker.client_communication_port': { N: '8444' },
      'vdc.dcv_broker.agent_communication_port': { N: '8448' },
      'vdc.dcv_broker.gateway_communication_port': { N: '8446' },
    });
    const cluster = new ExistingSocaCluster(ctx, stack);
    new network.VirtualDesktopBrokerSecurityGroup(ctx, 'vdc-broker-security-group', stack, cluster.vpc, {
      bastionHostSecurityGroup: cluster.getSecurityGroup('bastion-host') as ec2.ISecurityGroup,
      internalLoadBalancerSecurityGroup: cluster.getSecurityGroup('internal-load-balancer') as ec2.ISecurityGroup,
      publicLoadbalancerSecurityGroup: cluster.getSecurityGroup('external-load-balancer') as ec2.ISecurityGroup,
      description: 'Security Group for Virtual Desktop DCV Broker',
      componentName: 'DCV Broker',
    });
    const mine = resources(stack);
    const group = mine.vdcbrokersecuritygroupF5DE1FEA;
    assert.deepEqual(
      group.Properties.SecurityGroupIngress.map((rule: Json) => [rule.FromPort, rule.ToPort, rule.CidrIp !== undefined, rule.Description]),
      [[8448, 8448, true, 'Allow VPC to broker port 8448']],
    );
    const fromBalancer = (Object.values(mine) as Json[]).filter((resource) => resource.Type === 'AWS::EC2::SecurityGroupIngress'
      && resource.Properties.SourceSecurityGroupId === ctx.config.getString('cluster.network.security_groups.internal-load-balancer'));
    assert.deepEqual(fromBalancer.map((rule) => rule.Properties.FromPort).sort(), [8444, 8446]);
  });

  test('a missing broker port is a config error', () => {
    const { stack, ctx } = makeStack('vdc', { 'vdc.dcv_broker.agent_communication_port': { NULL: true } });
    const cluster = new ExistingSocaCluster(ctx, stack);
    assert.throws(
      () =>
        new network.VirtualDesktopBrokerSecurityGroup(ctx, 'vdc-broker-security-group', stack, cluster.vpc, {
          bastionHostSecurityGroup: cluster.getSecurityGroup('bastion-host') as ec2.ISecurityGroup,
          internalLoadBalancerSecurityGroup: cluster.getSecurityGroup('internal-load-balancer') as ec2.ISecurityGroup,
          publicLoadbalancerSecurityGroup: cluster.getSecurityGroup('external-load-balancer') as ec2.ISecurityGroup,
          description: 'Security Group for Virtual Desktop DCV Broker',
          componentName: 'DCV Broker',
        }),
      /agent_communication_port/,
    );
  });

  test('ElasticIP is an unhashed L1 with the common tags', () => {
    const { stack, ctx } = makeStack('cluster');
    new network.ElasticIP(ctx, 'sample-eip', stack);
    const mine = resources(stack);
    assert.deepEqual(Object.keys(mine), ['sampleeip']);
    assert.deepEqual(mine.sampleeip.Properties.Tags, [
      { Key: 'idea:ClusterName', Value: CLUSTER },
      { Key: 'Name', Value: `${CLUSTER}-sample-eip` },
    ]);
  });
});
