/**
 * `constructs/dns.ts`. The resolver endpoint/rule/association are covered end to end by
 * `directory-service.test.ts` (they only ever appear under `ActiveDirectory`); this file covers
 * the private hosted zone on the sample cluster, and the resolver defaults on their own.
 */

import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';

import { DNSResolverEndpoint, DNSResolverRule, PrivateHostedZone } from '../../src/cdk/constructs/dns.ts';
import { ExistingSocaCluster } from '../../src/cdk/constructs/existing-resources.ts';
import { CLUSTER, REGION, cleanup, harness } from '../support/construct-harness.ts';
import type { Json } from '../support/construct-harness.ts';

after(cleanup);

describe('PrivateHostedZone', () => {
  test('builds the zone, doubled cluster prefix in the Name tag included', () => {
    const h = harness({ moduleId: 'cluster', moduleName: 'cluster' });
    const cluster = new ExistingSocaCluster(h.ctx, h.base.stack);
    new PrivateHostedZone(h.ctx, h.base.stack, cluster.vpc);

    const zones = Object.values(h.template().Resources as Json).filter(
      (resource) => (resource as Json).Type === 'AWS::Route53::HostedZone',
    ) as Json[];
    assert.equal(zones.length, 1);
    const zone = zones[0] as Json;

    assert.equal(zone.Metadata['aws:cdk:path'], `${CLUSTER}-cluster/${CLUSTER}-private-hosted-zone/Resource`);
    assert.deepEqual(zone.Properties.HostedZoneConfig, {
      Comment: `Private Hosted Zone for IDEA Cluster: ${CLUSTER}`,
    });
    assert.deepEqual(zone.Properties.HostedZoneTags, [
      { Key: 'idea:ClusterName', Value: CLUSTER },
      { Key: 'Name', Value: `${CLUSTER}-${CLUSTER}-private-hosted-zone` },
    ]);
    assert.equal(
      zone.Properties.Name,
      `${h.ctx.config.getString('cluster.route53.private_hosted_zone_name', undefined, { required: true })}.`,
    );
    // the imported VPC is a literal id; the region and the arity are what this construct decides
    assert.deepEqual(zone.Properties.VPCs, [
      {
        VPCId: h.ctx.config.getString('cluster.network.vpc_id', undefined, { required: true }),
        VPCRegion: REGION,
      },
    ]);
  });
});

describe('DNS resolver defaults', () => {
  test('the endpoint defaults to OUTBOUND and the rule to FORWARD, with no port', () => {
    const h = harness({ moduleId: 'directoryservice', moduleName: 'directoryservice' });
    const cluster = new ExistingSocaCluster(h.ctx, h.base.stack);
    const endpoint = new DNSResolverEndpoint(h.ctx, CLUSTER, h.base.stack, {
      securityGroupIds: ['sg-0123456789abcdef0'],
      subnetIds: ['subnet-0123456789abcdef0'],
    });
    new DNSResolverRule(h.ctx, 'sample-rule', h.base.stack, {
      domainName: 'example.invalid',
      vpc: cluster.vpc,
      resolverEndpointId: endpoint.resolverEndpoint.attrResolverEndpointId,
      ipAddresses: ['192.0.2.10'],
    });

    const resources = h.template().Resources as Json;
    const endpointResource = resources.sampleonednsresolverendpoint;
    assert.equal(endpointResource.Properties.Direction, 'OUTBOUND');
    assert.equal(endpointResource.Properties.Name, CLUSTER);
    assert.deepEqual(endpointResource.Properties.IpAddresses, [{ SubnetId: 'subnet-0123456789abcdef0' }]);

    const rule = resources.samplerulednsresolverrule;
    assert.equal(rule.Properties.RuleType, 'FORWARD');
    assert.equal(rule.Properties.Name, 'sample-rule-dns-resolver-rule');
    assert.deepEqual(rule.Properties.TargetIps, [{ Ip: '192.0.2.10' }]);
    assert.deepEqual(rule.Properties.Tags, [
      { Key: 'idea:ClusterName', Value: CLUSTER },
      { Key: 'Name', Value: `${CLUSTER}-sample-rule` },
    ]);
  });
});
