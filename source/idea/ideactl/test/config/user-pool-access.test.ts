import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { clientTokenApiOffered } from '../../src/cdk/synth-reads.ts';
import { ClusterConfig } from '../../src/config/cluster-config.ts';
import {
  ALLOWED_EGRESS_CIDRS_KEY,
  BLOCK_PUBLIC_ACCESS_KEY,
  allowedEgressCidrs,
  blocksPublicAccess,
  clusterEgress,
  type EgressNetwork,
} from '../../src/config/user-pool-access.ts';

const VIA_NAT = { cidr: '0.0.0.0/0', state: 'active', natGatewayId: 'nat-1' };
const LOCAL = { cidr: '10.0.0.0/16', state: 'active', gatewayId: 'local' };

function network(change: Partial<EgressNetwork> = {}): EgressNetwork {
  return {
    routeTables: [
      { main: true, subnetIds: [], routes: [LOCAL] },
      { main: false, subnetIds: ['subnet-a'], routes: [LOCAL, VIA_NAT] },
      { main: false, subnetIds: ['subnet-b'], routes: [LOCAL, { ...VIA_NAT, natGatewayId: 'nat-2' }] },
    ],
    natGateways: [
      { id: 'nat-1', state: 'available', connectivityType: 'public', publicIps: ['203.0.113.10'] },
      { id: 'nat-2', state: 'available', connectivityType: 'public', publicIps: ['203.0.113.11', '203.0.113.12'] },
    ],
    endpointServices: ['com.amazonaws.us-east-2.ec2'],
    ...change,
  };
}

const routes = (...extra: EgressNetwork['routeTables'][number]['routes']): EgressNetwork =>
  network({ routeTables: [{ main: true, subnetIds: [], routes: [LOCAL, ...extra] }] });
const config = (rows: Record<string, unknown>): ClusterConfig =>
  new ClusterConfig(Object.entries(rows).map(([key, value]) => ({ key, value })));

test('public access is blocked unless the setting says otherwise', () => {
  assert.equal(blocksPublicAccess(config({})), true);
  assert.equal(blocksPublicAccess(config({ [BLOCK_PUBLIC_ACCESS_KEY]: true })), true);
  assert.equal(blocksPublicAccess(config({ [BLOCK_PUBLIC_ACCESS_KEY]: false })), false);
});

describe('the addresses a cluster calls Cognito from', () => {
  test('are those of every NAT gateway its private subnets use', () => {
    assert.deepEqual(clusterEgress(network(), ['subnet-a', 'subnet-b']), {
      cidrs: ['203.0.113.10/32', '203.0.113.11/32', '203.0.113.12/32'],
    });
  });

  test('ignore private ranges and gateway endpoints', () => {
    const extra = [
      { cidr: '10.0.0.0/8', state: 'active' }, { cidr: '172.20.0.0/14', state: 'active' },
      { prefixListId: 'pl-1', state: 'active', gatewayId: 'vpce-1' },
    ];
    assert.deepEqual(clusterEgress(routes(VIA_NAT, ...extra), ['subnet-a']), { cidrs: ['203.0.113.10/32'] });
  });

  const nat = (change: object): EgressNetwork =>
    network({ natGateways: network().natGateways.map((entry) => ({ ...entry, ...change })) });
  const cases: Array<[string, EgressNetwork, string[], string | undefined, RegExp]> = [
    ['a proxy', network(), ['subnet-a'], 'http://proxy:3128', /proxy/],
    ['a Cognito endpoint', network({ endpointServices: ['com.amazonaws.us-east-2.cognito-idp'] }), ['subnet-a'], '', /endpoint/],
    ['no subnets', network(), [], undefined, /private subnets/],
    ['a subnet with no default route', network(), ['subnet-a', 'subnet-c'], undefined, /subnet-c has no default route/],
    ['a transit gateway', routes({ cidr: '0.0.0.0/0', state: 'active' }), ['subnet-a'], undefined, /somewhere other/],
    ['a public range sent elsewhere', routes(VIA_NAT, { cidr: '52.0.0.0/8', state: 'active' }), ['subnet-a'], undefined, /52\.0\.0\.0\/8/],
    ['a prefix list sent elsewhere', routes(VIA_NAT, { prefixListId: 'pl-2', state: 'active' }), ['subnet-a'], undefined, /pl-2/],
    ['a dead route', routes({ ...VIA_NAT, state: 'blackhole' }), ['subnet-a'], undefined, /somewhere other/],
    ['a private NAT gateway', nat({ connectivityType: 'private' }), ['subnet-a'], undefined, /no fixed public address/],
    ['a regional NAT gateway', nat({ availabilityMode: 'regional' }), ['subnet-a'], undefined, /no fixed public address/],
    ['a NAT gateway without an address', nat({ publicIps: [] }), ['subnet-a'], undefined, /no fixed public address/],
  ];
  for (const [name, input, subnets, proxy, why] of cases) {
    test(`are unknown with ${name}`, () => {
      const egress = clusterEgress(input, subnets, proxy);
      assert.ok('unknown' in egress);
      assert.match(egress.unknown, why);
    });
  }

  test('an operator list with an open, private or malformed entry is refused', () => {
    assert.deepEqual(allowedEgressCidrs(config({ [ALLOWED_EGRESS_CIDRS_KEY]: ['203.0.113.10/32'] })), ['203.0.113.10/32']);
    for (const bad of ['0.0.0.0/0', '10.0.0.0/16', '203.0.113.10', '203.0.113.300/32', '2001:db8::/32', 7]) {
      assert.throws(() => allowedEgressCidrs(config({ [ALLOWED_EGRESS_CIDRS_KEY]: ['203.0.113.10/32', bad] })), /must list public IPv4 ranges/, String(bad));
    }
  });
});

test('the token operation is offered when Cognito answers it, and a failed call decides nothing', () => {
  const answer = (name: string, httpStatusCode?: number): Error => Object.assign(new Error('x'), { name, $metadata: { httpStatusCode } });
  assert.equal(clientTokenApiOffered(answer('ResourceNotFoundException', 400)), true);
  assert.equal(clientTokenApiOffered(answer('NotAuthorizedException', 400)), true);
  assert.equal(clientTokenApiOffered(answer('OperationNotEnabledException', 400)), false);
  assert.equal(clientTokenApiOffered(answer('UnknownOperationException', 400)), false);
  for (const failure of [answer('TimeoutError'), answer('InternalErrorException', 500), answer('TooManyRequestsException', 400)]) {
    assert.throws(() => clientTokenApiOffered(failure), failure);
  }
});
