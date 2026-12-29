/**
 * Whether anything outside the cluster can reach the Cognito user pool, and what that decision
 * needs: the operator's one setting, and the public addresses the cluster itself calls from.
 */

import type { ClusterConfig } from './cluster-config.ts';

/** The operator's setting. A cluster that does not have the row is on. */
export const BLOCK_PUBLIC_ACCESS_KEY = 'identity-provider.cognito.block_public_access';
/** Addresses the cluster calls Cognito from, for a VPC whose egress is not its own NAT gateways. */
export const ALLOWED_EGRESS_CIDRS_KEY = 'identity-provider.cognito.allowed_egress_cidrs';
/** Written by `sso confirm-callback`: the identity provider accepts the portal's own redirect URL. */
export const SSO_CALLBACK_CONFIRMED_KEY = 'identity-provider.cognito.sso_callback_confirmed';
/** The key the portal and the sign-in trigger share; its row also says the trigger is deployed. */
export const SSO_CHALLENGE_SECRET_KEY = 'identity-provider.cognito.sso_challenge_secret_arn';
/** The web ACL this cluster's identity-provider stack attached to its user pool. */
export const WEB_ACL_ARN_KEY = 'identity-provider.cognito.web_acl_arn';
/** The domain a deploy removed, so turning the setting off creates the same one again. */
export const RETIRED_DOMAIN_URL_KEY = 'identity-provider.cognito.retired_domain_url';
/** The CDK context entry that lets one deploy leave the user pool domain out of the template. */
export const REMOVE_DOMAIN_CONTEXT = 'idea:remove-user-pool-domain';
/** The CDK context entry that lets the user-pool removal command omit Cognito resources. */
export const REMOVE_USER_POOL_CONTEXT = 'idea:remove-user-pool';
/** Who issues new tokens: `cognito` (default when absent) or `idea`. */
export const TOKEN_ISSUER_KEY = 'identity-provider.token_issuer';
export const USER_POOL_ID_KEY = 'identity-provider.cognito.user_pool_id';
/** Issuer URL for IDEA-signed tokens; matches the `iss` claim and base of `/.well-known/jwks.json`. */
export const IDEA_ISSUER_KEY = 'identity-provider.idea.issuer';
/** JSON Web Key Set text published for IDEA-signed tokens. */
export const IDEA_PUBLIC_KEYS_KEY = 'identity-provider.idea.public_keys';
/** KMS asymmetric signing key ARN used by cluster-manager to sign IDEA tokens. */
export const IDEA_SIGNING_KEY_ARN_KEY = 'identity-provider.idea.signing_key_arn';
/** Set to `ready` after run 1 (`--migration-mode`) verifies on every deployed module. */
export const IDEA_MIGRATION_KEY = 'identity-provider.idea.migration';
/** Epoch seconds until which the cluster administrator may sign in with a directory password while SSO is on. */
export const LOCAL_SIGN_IN_OPEN_UNTIL_KEY = 'identity-provider.local_sign_in.open_until';
/** The administrator's new password, encrypted to the key `local-sign-in open` passed; `directory` when IDEA cannot set one. */
export const LOCAL_SIGN_IN_SEALED_PASSWORD_KEY = 'identity-provider.local_sign_in.sealed_password';

export type TokenIssuer = 'cognito' | 'idea';

export function tokenIssuer(config: Pick<ClusterConfig, 'getString'>): TokenIssuer {
  return config.getString(TOKEN_ISSUER_KEY) === 'idea' ? 'idea' : 'cognito';
}

export function usesIdeaTokens(config: Pick<ClusterConfig, 'getString'>): boolean {
  return tokenIssuer(config) === 'idea';
}

export function hasUserPool(config: Pick<ClusterConfig, 'getString'>): boolean {
  const id = config.getString(USER_POOL_ID_KEY);
  return id !== undefined && id.trim() !== '';
}

export function blocksPublicAccess(config: Pick<ClusterConfig, 'getBool'>): boolean {
  return config.getBool(BLOCK_PUBLIC_ACCESS_KEY, true);
}

/** What `clusterEgress` reads: the VPC's route tables, NAT gateways and interface endpoints. */
export interface EgressNetwork {
  routeTables: Array<{
    main: boolean;
    subnetIds: string[];
    routes: Array<{ cidr?: string; prefixListId?: string; state?: string; natGatewayId?: string; gatewayId?: string }>;
  }>;
  natGateways: Array<{ id: string; state?: string; connectivityType?: string; availabilityMode?: string; publicIps: string[] }>;
  /** Service names of the VPC's interface endpoints. */
  endpointServices: string[];
}

export type Egress = { cidrs: string[] } | { unknown: string };

const PRIVATE_RANGES: ReadonlyArray<[string, number]> = [
  ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10], ['169.254.0.0', 16],
];

function ipv4Number(address: string): number | undefined {
  const parts = address.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return undefined;
  return parts.reduce((total, part) => total * 256 + Number(part), 0);
}

function parseCidr(cidr: string): { base: number; bits: number } | undefined {
  const match = /^([0-9.]+)\/(\d{1,2})$/.exec(cidr);
  const base = match === null ? undefined : ipv4Number(match[1]!);
  const bits = match === null ? 33 : Number(match[2]);
  return base === undefined || bits > 32 ? undefined : { base, bits };
}

function isPrivateCidr(cidr: string): boolean {
  const range = parseCidr(cidr);
  return range !== undefined && PRIVATE_RANGES.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    return range.bits >= bits && Math.floor(range.base / size) === Math.floor(ipv4Number(base)! / size);
  });
}

/**
 * The public addresses the given subnets reach the internet from, or why they cannot be told. Only
 * a subnet whose public traffic all leaves through NAT gateways of this VPC has a known answer: a
 * web ACL built from a wrong one would block the cluster itself.
 */
export function clusterEgress(network: EgressNetwork, subnetIds: readonly string[], httpsProxy?: string): Egress {
  if (httpsProxy !== undefined && httpsProxy.trim() !== '') return { unknown: 'the cluster uses an HTTPS proxy' };
  if (network.endpointServices.some((service) => /\.cognito-idp(-fips)?$/.test(service))) {
    return { unknown: 'the VPC has an interface endpoint for Cognito' };
  }
  if (subnetIds.length === 0) return { unknown: 'the cluster has no private subnets in its settings' };
  const addresses = new Set<string>();
  for (const subnetId of subnetIds) {
    const table = network.routeTables.find((entry) => entry.subnetIds.includes(subnetId)) ??
      network.routeTables.find((entry) => entry.main);
    const routes = (table?.routes ?? []).filter((route) =>
      route.gatewayId !== 'local' && !route.gatewayId?.startsWith('vpce-') &&
      (route.prefixListId !== undefined || (route.cidr !== undefined && !isPrivateCidr(route.cidr))));
    if (!routes.some((route) => route.cidr === '0.0.0.0/0')) return { unknown: `subnet ${subnetId} has no default route` };
    for (const route of routes) {
      const to = route.cidr ?? route.prefixListId;
      const nat = network.natGateways.find((entry) => entry.id === route.natGatewayId);
      if (nat === undefined || route.state === 'blackhole') {
        return { unknown: `subnet ${subnetId} routes ${to} somewhere other than a NAT gateway of this VPC` };
      }
      // a regional NAT gateway takes new addresses as it grows
      if (nat.connectivityType === 'private' || nat.availabilityMode === 'regional' || nat.publicIps.length === 0 || nat.state !== 'available') {
        return { unknown: `NAT gateway ${nat.id} has no fixed public address` };
      }
      for (const address of nat.publicIps) addresses.add(`${address}/32`);
    }
  }
  return { cidrs: [...addresses].sort() };
}

/** The operator's own list, refused as a whole when an entry is not a specific public IPv4 range. */
export function allowedEgressCidrs(config: Pick<ClusterConfig, 'getList'>): string[] {
  return config.getList<unknown>(ALLOWED_EGRESS_CIDRS_KEY, []).map((entry) => {
    const cidr = typeof entry === 'string' ? entry.trim() : '';
    const range = parseCidr(cidr);
    if (range === undefined || range.bits < 8 || isPrivateCidr(cidr)) {
      throw new Error(`${ALLOWED_EGRESS_CIDRS_KEY} must list public IPv4 ranges of /8 to /32, such as 203.0.113.10/32; got ${JSON.stringify(entry)}`);
    }
    return cidr;
  });
}
