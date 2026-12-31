/**
 * The last step of `identity-provider.cognito.block_public_access`: taking the user pool's public
 * sign-in domain away once nothing uses it. The identity-provider stack deploys before the modules
 * that get their tokens from the domain, so no ordinary deploy removes it. The upgrade runs this
 * after every module is verified on the new path, and `sso remove-domain` runs it alone.
 *
 * It either removes the domain and reads the result back, or keeps it and prints what is left.
 */

import { ClusterConfig, ClusterConfigError, isEmpty } from "../config/cluster-config.ts";
import {
  ALLOWED_EGRESS_CIDRS_KEY,
  BLOCK_PUBLIC_ACCESS_KEY,
  SSO_CALLBACK_CONFIRMED_KEY,
  TOKEN_ISSUER_KEY,
  WEB_ACL_ARN_KEY,
  blocksPublicAccess,
  hasUserPool,
  usesIdeaTokens,
} from "../config/user-pool-access.ts";
import { ideaVersion } from "../version.ts";
import type { Deps } from "./cdk-invoker.ts";

const DOMAIN_URL_KEY = "identity-provider.cognito.domain_url";
/** The modules that used the domain: sign-in, and the two that get service tokens. */
const SERVICE_TOKEN_MODULES = ["scheduler", "virtual-desktop-controller"];
const DOMAIN_MODULES = ["identity-provider", "cluster-manager", ...SERVICE_TOKEN_MODULES];

export interface UserPoolDomainOptions {
  clusterName: string;
  awsRegion: string;
  awsProfile?: string;
  moduleSet: string;
  /** A scoped upgrade's module ids. Nothing outside them is deployed. */
  moduleIds?: readonly string[];
  /** The cluster is not proven healthy: say what is left and deploy nothing. */
  unverified?: boolean;
}

/** The redirect URL the portal sends when it runs single sign-on itself, built as the portal builds it. */
export function portalCallbackUrl(config: ClusterConfig): string {
  const customDns = config.getString("cluster.load_balancers.external_alb.certificates.custom_dns_name");
  const host = isEmpty(customDns)
    ? config.getString("cluster.load_balancers.external_alb.load_balancer_dns_name", undefined, { required: true })
    : customDns;
  const contextPath = config.getString("cluster-manager.web_resources_context_path", "/") as string;
  return `https://${host as string}${contextPath.replace(/\/+$/, "")}/sso/oauth2/callback`;
}

/** The arguments every command printed for this cluster needs. */
export function clusterArguments(options: Pick<UserPoolDomainOptions, "clusterName" | "awsRegion" | "awsProfile">): string {
  return `--cluster-name ${options.clusterName} --aws-region ${options.awsRegion}${isEmpty(options.awsProfile) ? "" : ` --aws-profile ${options.awsProfile as string}`}`;
}

/** Why the domain has to stay, as the lines to print; undefined when nothing needs it any more. */
export function whyDomainStays(config: ClusterConfig, options: UserPoolDomainOptions): string[] | undefined {
  const args = clusterArguments(options);
  if (config.getBool("identity-provider.cognito.sso_enabled", false)) {
    const type = config.getString("identity-provider.cognito.sso_idp_provider_type");
    if (type !== "OIDC") {
      return [
        "The user pool keeps its public sign-in domain: this cluster signs in with SAML, and Cognito receives a SAML response only on that domain.",
        "Nothing is left to do. The domain can go only when single sign-on uses OIDC.",
      ];
    }
    if (!config.getBool(SSO_CALLBACK_CONFIRMED_KEY, false)) {
      return [
        "ACTION NEEDED: the user pool keeps its public sign-in domain, and single sign-on still goes through it. Sign-in works as before. To finish:",
        `  1. At the identity provider, add this redirect URL to the application. Keep the one that is there: ${portalCallbackUrl(config)}`,
        `  2. ideactl sso confirm-callback ${args}`,
        "  3. Sign in to the portal with single sign-on.",
        `  4. ideactl sso remove-domain ${args}`,
      ];
    }
  }
  const modules = config.modules().filter((module) => module.status === "deployed" && DOMAIN_MODULES.includes(module.name));
  const old = modules.filter((module) => module.version !== ideaVersion());
  if (old.length > 0) {
    return [
      `The user pool keeps its public sign-in domain: ${old.map((module) => module.module_id).join(", ")} may still use it, not being on release ${ideaVersion()}.`,
      `Upgrade them, then run: ideactl sso remove-domain ${args}`,
    ];
  }
  const onDomain = modules.filter((module) => SERVICE_TOKEN_MODULES.includes(module.name) && !config.getBool(`${module.module_id}.service_token_api`, false));
  if (onDomain.length > 0) {
    return [
      `The user pool keeps its public sign-in domain: ${onDomain.map((module) => module.module_id).join(", ")} still ${onDomain.length === 1 ? "gets its" : "get their"} service tokens from it.`,
      `Deploy with a role that may call cognito-idp:GetClientToken, in a Region that offers it (ideactl deploy ${onDomain.map((module) => module.module_id).join(" ")} --upgrade ${args}), then run: ideactl sso remove-domain ${args}`,
    ];
  }
  const owner = modules.find((module) => module.name === "identity-provider")?.module_id;
  if (owner === undefined || (options.moduleIds !== undefined && !options.moduleIds.includes(owner))) {
    return [
      "The user pool keeps its public sign-in domain: nothing uses it any more, but the identity-provider module was not part of this upgrade.",
      `To remove it, run: ideactl sso remove-domain ${args}`,
    ];
  }
  if (options.unverified === true) {
    return [
      "The user pool keeps its public sign-in domain until the cluster verifies as healthy.",
      `Once ideactl verify-cluster ${args} passes, run: ideactl sso remove-domain ${args}`,
    ];
  }
  return undefined;
}

/**
 * Remove the domain when nothing uses it. `deploy` deploys the one module id it is given, with the
 * change-set guard told of the one domain, by its prefix, that this deploy may remove.
 */
export async function removeUserPoolDomain(
  deps: Pick<Deps, "scan" | "out">,
  options: UserPoolDomainOptions,
  deploy: (moduleId: string, domainPrefix: string) => Promise<void>,
): Promise<void> {
  const read = (): Promise<ClusterConfig> =>
    ClusterConfig.fromDynamoDb(options.clusterName, options.awsRegion, { moduleSet: options.moduleSet, scan: deps.scan });
  const config = await read();
  // a cluster without the identity-provider module has no user pool of its own
  if (isEmpty(config.getString("identity-provider.cognito.user_pool_id")) || !blocksPublicAccess(config)) return;

  if (isEmpty(config.getString(WEB_ACL_ARN_KEY))) {
    deps.out(
      `warning: ${BLOCK_PUBLIC_ACCESS_KEY} is on, but this cluster has no web ACL of its own on the user pool, so its public operations may still be reachable from the internet. ` +
      `The identity-provider deploy said why. If it could not tell the cluster's egress addresses, set ${ALLOWED_EGRESS_CIDRS_KEY} and deploy identity-provider again.`,
    );
  }
  const domainUrl = config.getString(DOMAIN_URL_KEY);
  if (isEmpty(domainUrl)) return;
  const kept = whyDomainStays(config, options);
  if (kept !== undefined) {
    for (const line of kept) deps.out(line);
    return;
  }

  const moduleId = config.moduleId("identity-provider");
  const prefix = new URL(domainUrl as string).hostname.split(".")[0] as string;
  deps.out(`Nothing uses the user pool's public sign-in domain ${domainUrl as string} any more: deploying ${moduleId} again to remove it`);
  await deploy(moduleId, prefix);
  if (!isEmpty((await read()).getString(DOMAIN_URL_KEY))) {
    throw new ClusterConfigError(
      `The user pool still has its public sign-in domain ${domainUrl as string}. Every module is upgraded and serving; run ideactl sso remove-domain ${clusterArguments(options)} to remove it.`,
    );
  }
  deps.out("The user pool has no public sign-in domain any more");
}

/** Module names whose stacks hold Cognito resources referencing the user pool, removed before the pool itself. */
const USER_POOL_CLIENT_MODULES = ["cluster-manager", "scheduler", "virtual-desktop-controller"];

/** Stale Cognito-only settings rows cleared after the user pool is removed (never `sso_*`). */
const RETIRED_USER_POOL_KEYS = [
  "identity-provider.cognito.user_pool_id",
  "identity-provider.cognito.provider_url",
  "identity-provider.cognito.domain_url",
  "identity-provider.cognito.retired_domain_url",
  "identity-provider.cognito.web_acl_arn",
  "identity-provider.cognito.sso_challenge_secret_arn",
];

/** Why the user pool cannot be removed yet, or undefined when removal is allowed. */
export function whyUserPoolStays(config: ClusterConfig, options: Pick<UserPoolDomainOptions, "clusterName" | "awsRegion" | "awsProfile">): string[] | undefined {
  const args = clusterArguments(options);
  if (!usesIdeaTokens(config)) {
    return [
      `The Cognito user pool cannot be removed yet: ${TOKEN_ISSUER_KEY} is not set to idea.`,
      `Complete run 2 first: ./idea-admin.sh upgrade-cluster ${args}`,
    ];
  }
  const deployed = config.modules().filter((module) => module.status === "deployed" && DOMAIN_MODULES.includes(module.name));
  const behind = deployed.filter((module) => module.version !== ideaVersion());
  if (behind.length > 0) {
    return [
      `The Cognito user pool cannot be removed yet: ${behind.map((module) => module.module_id).join(", ")} are not on release ${ideaVersion()}.`,
      `Finish upgrading them first, then run ./idea-admin.sh sso remove-user-pool ${args}`,
    ];
  }
  if (config.getBool("identity-provider.cognito.sso_enabled", false) && config.getString("identity-provider.cognito.sso_idp_provider_type") === "SAML") {
    return [
      "The Cognito user pool cannot be removed while SAML single sign-on is configured. Move single sign-on to OIDC first.",
    ];
  }
  if (config.getBool("identity-provider.cognito.sso_enabled", false) && isEmpty(config.getString("identity-provider.cognito.sso_oidc_issuer"))) {
    return [
      "The Cognito user pool cannot be removed yet: it holds the only copy of the single sign-on provider's settings.",
      `Copy them first: ./idea-admin.sh sso configure ${args}`,
    ];
  }
  return undefined;
}

export interface RemoveUserPoolOptions extends Pick<UserPoolDomainOptions, "clusterName" | "awsRegion" | "awsProfile" | "moduleSet"> {
  force?: boolean;
}

/**
 * Remove the Cognito user pool and its per-module clients/groups after run 2 is verified.
 * Requires its own explicit confirmation unless `--force` is passed.
 */
export async function removeUserPool(
  deps: Pick<Deps, "scan" | "out" | "prompt" | "configWriter">,
  options: RemoveUserPoolOptions,
  deploy: (moduleIds: readonly string[], userPoolId: string) => Promise<void>,
): Promise<void> {
  const read = (): Promise<ClusterConfig> =>
    ClusterConfig.fromDynamoDb(options.clusterName, options.awsRegion, { moduleSet: options.moduleSet, scan: deps.scan });
  const config = await read();
  if (!hasUserPool(config)) {
    deps.out("This cluster has no Cognito user pool to remove.");
    return;
  }
  const blocked = whyUserPoolStays(config, options);
  if (blocked !== undefined) {
    throw new ClusterConfigError(blocked.join("\n"));
  }
  const userPoolId = config.getString("identity-provider.cognito.user_pool_id", undefined, { required: true }) as string;
  if (options.force !== true) {
    const answer = await deps.prompt({
      message: `Remove Cognito user pool ${userPoolId} from cluster ${options.clusterName}? Going back to Cognito sign-in will no longer be possible.`,
      default: false,
    });
    if (answer !== true && answer !== "Yes") {
      deps.out("User pool removal cancelled. Nothing was changed.");
      return;
    }
  }

  const clientModules = config
    .modules()
    .filter((module) => module.status === "deployed" && USER_POOL_CLIENT_MODULES.includes(module.name))
    .map((module) => module.module_id);
  const idpModuleId = config.moduleId("identity-provider");

  for (const moduleId of clientModules) {
    deps.out(`Removing Cognito client resources from ${moduleId}`);
    await deploy([moduleId], userPoolId);
  }
  deps.out(`Removing Cognito user pool ${userPoolId} from ${idpModuleId}`);
  await deploy([idpModuleId], userPoolId);

  const writer = await deps.configWriter({
    clusterName: options.clusterName,
    awsRegion: options.awsRegion,
    awsProfile: options.awsProfile,
  });
  for (const key of RETIRED_USER_POOL_KEYS) {
    await writer.deleteConfigEntries(key);
  }
  for (const moduleId of clientModules) {
    await writer.deleteConfigEntries(`${moduleId}.client_id`);
    await writer.deleteConfigEntries(`${moduleId}.client_secret`);
    await writer.deleteConfigEntries(`${moduleId}.service_token_api`);
  }
  deps.out(`Removed Cognito user pool ${userPoolId}.`);
}
