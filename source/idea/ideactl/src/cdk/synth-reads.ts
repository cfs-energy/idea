/**
 * Provides the AWS reads that CDK synthesis needs behind one interface, so
 * synthesis can run without credentials.
 *
 * Replay is keyed `service:action:JSON(params)`, where params are the API parameters the
 * callers pass. A missing key throws rather than falling back to a default.
 */

import { readFileSync } from 'node:fs';
import type { Listener } from '@aws-sdk/client-elastic-load-balancing-v2';
import type { UserPoolType } from '@aws-sdk/client-cognito-identity-provider';
import type { Role } from '@aws-sdk/client-iam';
import type { DomainStatus } from '@aws-sdk/client-opensearch';
import { awsClientOptions } from "../cli/aws-client-options.ts";
import type { EgressNetwork } from '../config/user-pool-access.ts';

export type UserPool = UserPoolType;

export interface SynthReads {
  callerIdentity(): Promise<{ account: string; arn: string }>;
  describeListener(listenerArn: string): Promise<Listener>;
  describeUserPool(userPoolId: string): Promise<UserPool>;
  listServiceLinkedRoles(pathPrefix: string): Promise<Role[]>;
  describeDomain(domainName: string): Promise<DomainStatus>;
  /** The route tables, NAT gateways and interface endpoints of the cluster's VPC. */
  egressNetwork(vpcId: string): Promise<EgressNetwork>;
  /** The web ACL on a user pool, `{}` without one. */
  userPoolWebAcl(userPoolArn: string): Promise<{ arn?: string }>;
  /** Whether this region's Cognito API can issue service tokens (`GetClientToken`). */
  clientTokenApiAvailable(): Promise<boolean>;
}

export class SynthReadMiss extends Error {
  readonly key: string;
  constructor(key: string) {
    super(`SynthReadMiss: ${key}`);
    this.name = 'SynthReadMiss';
    this.key = key;
  }
}

/** The replay key for one read. Used by both the replay reader and `capture.ts`. */
export function synthReadKey(service: string, action: string, params: Record<string, unknown>): string {
  return `${service}:${action}:${JSON.stringify(params)}`;
}

export const CALLER_IDENTITY_KEY = synthReadKey('sts', 'GetCallerIdentity', {});
export const listenerKey = (listenerArn: string) => synthReadKey('elbv2', 'DescribeListeners', { ListenerArns: [listenerArn] });
export const userPoolKey = (userPoolId: string) => synthReadKey('cognito-idp', 'DescribeUserPool', { UserPoolId: userPoolId });
export const listRolesKey = (pathPrefix: string) => synthReadKey('iam', 'ListRoles', { PathPrefix: pathPrefix });
export const describeDomainKey = (domainName: string) => synthReadKey('opensearch', 'DescribeDomain', { DomainName: domainName });
export const egressNetworkKey = (vpcId: string) => synthReadKey('ec2', 'DescribeEgressNetwork', { VpcId: vpcId });
export const userPoolWebAclKey = (arn: string) => synthReadKey('wafv2', 'GetWebACLForResource', { ResourceArn: arn });
export const CLIENT_TOKEN_API_KEY = synthReadKey('cognito-idp', 'GetClientToken', {});

/** The answers that mean the operation is not offered here; every other one came from the operation. */
const OPERATION_MISSING = new Set(['OperationNotEnabledException', 'UnknownOperationException', 'InvalidAction']);

/**
 * Whether the answer to a `GetClientToken` call for a client that does not exist shows the
 * operation is offered. An error without a service answer, a network failure, is thrown on.
 */
export function clientTokenApiOffered(error: unknown): boolean {
  const { name, $metadata } = (error ?? {}) as { name?: string; $metadata?: { httpStatusCode?: number } };
  const status = $metadata?.httpStatusCode;
  if (name !== undefined && OPERATION_MISSING.has(name)) return false;
  if (name === undefined || status === undefined || status >= 500 || /Throttl|TooManyRequests/.test(name)) throw error;
  return true;
}

/**
 * Replays a `synth-reads.json` fixture. Values are unwrapped interface results:
 * one `Listener`, one `UserPool`, a `Role[]`, or one `DomainStatus`.
 */
export function replaySynthReads(file: string): SynthReads {
  const reads = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  const get = <T>(key: string): T => {
    if (!(key in reads)) throw new SynthReadMiss(key);
    return reads[key] as T;
  };
  return {
    async callerIdentity() {
      return get<{ account: string; arn: string }>(CALLER_IDENTITY_KEY);
    },
    async describeListener(listenerArn) {
      return get<Listener>(listenerKey(listenerArn));
    },
    async describeUserPool(userPoolId) {
      return get<UserPool>(userPoolKey(userPoolId));
    },
    async listServiceLinkedRoles(pathPrefix) {
      return get<Role[]>(listRolesKey(pathPrefix));
    },
    async describeDomain(domainName) {
      return get<DomainStatus>(describeDomainKey(domainName));
    },
    async egressNetwork(vpcId) {
      return get<EgressNetwork>(egressNetworkKey(vpcId));
    },
    async userPoolWebAcl(userPoolArn) {
      return get<{ arn?: string }>(userPoolWebAclKey(userPoolArn));
    },
    async clientTokenApiAvailable() {
      return get<boolean>(CLIENT_TOKEN_API_KEY);
    },
  };
}

/** Reads live AWS data. Clients load lazily so replay tests do not load the SDK. */
export function liveSynthReads(region: string, profile?: string): SynthReads {
  // The CDK app loads cluster configuration after this call through a client it does not own.
  if (profile !== undefined && profile.trim() !== "") process.env.AWS_PROFILE = profile;

  const once = <T>(make: () => Promise<T>): (() => Promise<T>) => {
    let p: Promise<T> | undefined;
    return () => (p ??= make());
  };
  const config = once(() => awsClientOptions(region, profile));
  const sts = once(async () => new (await import('@aws-sdk/client-sts')).STSClient(await config()));
  const elbv2 = once(async () => new (await import('@aws-sdk/client-elastic-load-balancing-v2')).ElasticLoadBalancingV2Client(await config()));
  const cognito = once(async () => new (await import('@aws-sdk/client-cognito-identity-provider')).CognitoIdentityProviderClient(await config()));
  const iam = once(async () => new (await import('@aws-sdk/client-iam')).IAMClient(await config()));
  const opensearch = once(async () => new (await import('@aws-sdk/client-opensearch')).OpenSearchClient(await config()));

  return {
    async callerIdentity() {
      const { GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
      const result = await (await sts()).send(new GetCallerIdentityCommand({}));
      return { account: result.Account ?? '', arn: result.Arn ?? '' };
    },
    async describeListener(listenerArn) {
      const { DescribeListenersCommand } = await import('@aws-sdk/client-elastic-load-balancing-v2');
      const result = await (await elbv2()).send(new DescribeListenersCommand({ ListenerArns: [listenerArn] }));
      const listener = result.Listeners?.[0];
      if (!listener) throw new Error(`no such listener: ${listenerArn}`);
      return listener;
    },
    async describeUserPool(userPoolId) {
      const { DescribeUserPoolCommand } = await import('@aws-sdk/client-cognito-identity-provider');
      const result = await (await cognito()).send(new DescribeUserPoolCommand({ UserPoolId: userPoolId }));
      if (!result.UserPool) throw new Error(`no such user pool: ${userPoolId}`);
      return result.UserPool;
    },
    async listServiceLinkedRoles(pathPrefix) {
      const { ListRolesCommand } = await import('@aws-sdk/client-iam');
      const result = await (await iam()).send(new ListRolesCommand({ PathPrefix: pathPrefix }));
      return result.Roles ?? [];
    },
    async describeDomain(domainName) {
      const { DescribeDomainCommand } = await import('@aws-sdk/client-opensearch');
      const result = await (await opensearch()).send(new DescribeDomainCommand({ DomainName: domainName }));
      if (!result.DomainStatus) throw new Error(`no such opensearch domain: ${domainName}`);
      return result.DomainStatus;
    },
    async egressNetwork(vpcId) {
      const { EC2Client, paginateDescribeNatGateways, paginateDescribeRouteTables, paginateDescribeVpcEndpoints } = await import('@aws-sdk/client-ec2');
      const client = new EC2Client(await config());
      const filter = [{ Name: 'vpc-id', Values: [vpcId] }];
      const network: EgressNetwork = { routeTables: [], natGateways: [], endpointServices: [] };
      for await (const page of paginateDescribeRouteTables({ client }, { Filters: filter })) {
        for (const table of page.RouteTables ?? []) {
          network.routeTables.push({
            main: (table.Associations ?? []).some((entry) => entry.Main === true),
            subnetIds: (table.Associations ?? []).flatMap((entry) => entry.SubnetId ?? []),
            routes: (table.Routes ?? []).map((route) => ({
              cidr: route.DestinationCidrBlock,
              prefixListId: route.DestinationPrefixListId,
              state: route.State,
              natGatewayId: route.NatGatewayId,
              gatewayId: route.GatewayId,
            })),
          });
        }
      }
      for await (const page of paginateDescribeNatGateways({ client }, { Filter: filter })) {
        for (const nat of page.NatGateways ?? []) {
          network.natGateways.push({
            id: nat.NatGatewayId ?? '',
            state: nat.State,
            connectivityType: nat.ConnectivityType,
            availabilityMode: nat.AvailabilityMode,
            publicIps: (nat.NatGatewayAddresses ?? []).flatMap((address) => address.PublicIp ?? []),
          });
        }
      }
      for await (const page of paginateDescribeVpcEndpoints({ client }, { Filters: filter })) {
        network.endpointServices.push(...(page.VpcEndpoints ?? [])
          .filter((endpoint) => endpoint.VpcEndpointType === 'Interface').flatMap((endpoint) => endpoint.ServiceName ?? []));
      }
      return network;
    },
    async userPoolWebAcl(userPoolArn) {
      const { GetWebACLForResourceCommand, WAFV2Client } = await import('@aws-sdk/client-wafv2');
      const result = await new WAFV2Client(await config()).send(new GetWebACLForResourceCommand({ ResourceArn: userPoolArn }));
      return { arn: result.WebACL?.ARN };
    },
    async clientTokenApiAvailable() {
      const { GetClientTokenCommand } = await import('@aws-sdk/client-cognito-identity-provider');
      try {
        // No such client: the answer tells only whether the operation exists.
        await (await cognito()).send(new GetClientTokenCommand({ ClientId: 'ideaoperationcheck', Secret: 'c'.repeat(24) }));
      } catch (error) {
        return clientTokenApiOffered(error);
      }
      return true;
    },
  };
}
