/**
 * Single sign-on operator commands.
 *
 * The client and configuration writer are injected so callers can provide the
 * live implementations while tests replay each operation without a network.
 */

import { readFileSync } from "node:fs";

import { Command } from "commander";

import { ClusterConfig, ClusterConfigError, isEmpty } from "../../config/cluster-config.ts";
import {
  BLOCK_PUBLIC_ACCESS_KEY,
  SSO_CALLBACK_CONFIRMED_KEY,
  SSO_CHALLENGE_SECRET_KEY,
  blocksPublicAccess,
  hasUserPool,
  usesIdeaTokens,
} from "../../config/user-pool-access.ts";
import { ideaVersion } from "../../version.ts";
import { clusterArguments, portalCallbackUrl } from "../user-pool-domain.ts";

export const SSO_PROVIDER_OIDC = "OIDC";
export const SSO_PROVIDER_SAML = "SAML";

/** Invalid identity-provider input is reported without changing the process exit code. */
export class InvalidSsoParams extends ClusterConfigError {}

export interface CognitoUser {
  Username?: string;
  Enabled?: boolean;
  UserStatus?: string;
  Attributes?: Array<{ Name?: string; Value?: string }>;
}

export interface CognitoApi {
  getIdentityProviderByIdentifier(input: Record<string, unknown>): Promise<{ IdentityProvider?: Record<string, unknown> }>;
  createIdentityProvider(input: Record<string, unknown>): Promise<void>;
  updateIdentityProvider(input: Record<string, unknown>): Promise<void>;
  createUserPoolClient(input: Record<string, unknown>): Promise<{ UserPoolClient?: { ClientId?: string; ClientSecret?: string } }>;
  updateUserPoolClient(input: Record<string, unknown>): Promise<{ UserPoolClient?: { ClientId?: string; ClientSecret?: string } }>;
  listUsers(input: { UserPoolId: string; PaginationToken?: string }): Promise<{ Users?: CognitoUser[]; PaginationToken?: string }>;
  adminLinkProviderForUser(input: Record<string, unknown>): Promise<void>;
}

export interface SecretsApi {
  describeSecret(input: { SecretId: string }): Promise<{ ARN?: string }>;
  createSecret(input: Record<string, unknown>): Promise<{ ARN?: string }>;
  updateSecret(input: Record<string, unknown>): Promise<{ ARN?: string }>;
}

/** Account row read from `<cluster>.accounts.users` when checking for another enabled admin. */
export interface ClusterAccountSummary {
  username?: string;
  email?: string;
  enabled?: boolean;
  sudo?: boolean;
}

export interface SsoDeps {
  cognito: CognitoApi;
  secrets: SecretsApi;
  config: ClusterConfig;
  setConfigEntry(key: string, value: unknown): Promise<void>;
  sleep(ms: number): Promise<void>;
  out(line: string): void;
  /** Read rows from `<cluster>.accounts.users` to verify another enabled admin has an email. */
  listAccounts?(): Promise<ClusterAccountSummary[]>;
  /** Verifies the cluster and removes the user pool domain, or prints what still needs it. */
  removeDomain?(): Promise<void>;
  /** Verifies the cluster and removes the Cognito user pool after migration run 2. */
  removeUserPool?(options: { force?: boolean }): Promise<void>;
}

/** Builds command-scoped dependencies after Commander has parsed the selected AWS profile. */
export type SsoDepsFactory = (options: {
  clusterName: string;
  awsRegion: string;
  awsProfile?: string;
}) => Promise<SsoDeps>;

type SsoDepsSource = SsoDeps | SsoDepsFactory;

export interface SsoConfigureOptions {
  clusterName: string;
  providerName: string;
  providerType: string;
  providerEmailAttribute: string;
  refreshTokenValidityHours?: number;
  oidcClientId?: string;
  oidcClientSecret?: string;
  oidcIssuer?: string;
  oidcAttributesRequestMethod?: string;
  oidcAuthorizeScopes?: string;
  oidcAuthorizeUrl?: string;
  oidcTokenUrl?: string;
  oidcAttributesUrl?: string;
  oidcJwksUri?: string;
  samlMetadataUrl?: string;
  samlMetadataFile?: string;
}

function required(value: string | undefined, name: string): string {
  if (isEmpty(value)) throw new InvalidSsoParams(`${name} is required`);
  return value as string;
}

function identityProviderModuleId(config: ClusterConfig): string {
  return config.moduleId("identity-provider");
}

async function save(deps: Pick<SsoDeps, "config" | "setConfigEntry">, key: string, value: unknown): Promise<void> {
  await deps.setConfigEntry(`${identityProviderModuleId(deps.config)}.${key}`, value);
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && ((error as { name?: string }).name === "ResourceNotFoundException" || error.message.includes("ResourceNotFoundException"));
}

export function getSamlProviderDetails(options: SsoConfigureOptions): Record<string, string> {
  if (isEmpty(options.samlMetadataUrl) && isEmpty(options.samlMetadataFile)) {
    throw new InvalidSsoParams("Either one of [saml_metadata_url, saml_metadata_file] is required, when provider_type = SAML");
  }
  if (!isEmpty(options.samlMetadataFile)) {
    try {
      return { MetadataFile: readFileSync(options.samlMetadataFile as string, "utf8") };
    } catch {
      throw new InvalidSsoParams(`file not found: ${options.samlMetadataFile}`);
    }
  }
  return { MetadataURL: options.samlMetadataUrl as string };
}

export function getOidcProviderDetails(options: SsoConfigureOptions): Record<string, string> {
  const clientId = required(options.oidcClientId, "oidc_client_id");
  const clientSecret = required(options.oidcClientSecret, "oidc_client_secret");
  const issuer = required(options.oidcIssuer, "oidc_issuer");
  const details: Record<string, string> = {
    client_id: clientId,
    client_secret: clientSecret,
    attributes_request_method: options.oidcAttributesRequestMethod ?? "GET",
    authorize_scopes: (options.oidcAuthorizeScopes ?? "openid").replaceAll(",", " "),
    oidc_issuer: issuer,
  };
  const optional: ReadonlyArray<[string, string | undefined]> = [
    ["authorize_url", options.oidcAuthorizeUrl],
    ["token_url", options.oidcTokenUrl],
    ["attributes_url", options.oidcAttributesUrl],
    ["jwks_uri", options.oidcJwksUri],
  ];
  for (const [key, value] of optional) if (!isEmpty(value)) details[key] = value as string;
  return details;
}

function callbackUrls(config: ClusterConfig): string[] {
  const loadBalancerDns = config.getString("cluster.load_balancers.external_alb.load_balancer_dns_name", undefined, { required: true }) as string;
  const customDns = config.getString("cluster.load_balancers.external_alb.certificates.custom_dns_name") ??
    config.getString("cluster.load_balancers.external_alb.custom_dns_name");
  const contextPath = config.getString("cluster-manager.server.web_resources_context_path", undefined, { required: true }) as string;
  const path = contextPath === "/" ? "/sso/oauth2/callback" : `${contextPath}/oauth2/callback`;
  const callbackPath = path.startsWith("/") ? path : `/${path}`;
  return [
    `https://${loadBalancerDns}${callbackPath}`,
    ...(isEmpty(customDns) ? [] : [`https://${customDns}${callbackPath}`]),
  ];
}

async function existingIdentityProvider(deps: SsoDeps, userPoolId: string, identifier: string): Promise<boolean> {
  try {
    const result = await deps.cognito.getIdentityProviderByIdentifier({ UserPoolId: userPoolId, IdpIdentifier: identifier });
    return result.IdentityProvider !== undefined;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

async function configureIdentityProvider(deps: SsoDeps, options: SsoConfigureOptions): Promise<void> {
  required(options.providerName, "provider_name");
  required(options.providerType, "provider_type");
  required(options.providerEmailAttribute, "provider_email_attribute");
  const userPoolId = deps.config.getString("identity-provider.cognito.user_pool_id", undefined, { required: true }) as string;
  const identifier = deps.config.getString("identity-provider.cognito.sso_idp_identifier", "single-sign-on-identity-provider") as string;
  const providerDetails = options.providerType === SSO_PROVIDER_SAML ? getSamlProviderDetails(options) :
    options.providerType === SSO_PROVIDER_OIDC ? getOidcProviderDetails(options) :
      (() => { throw new InvalidSsoParams("provider type must be one of: SAML or OIDC"); })();
  const request = {
    UserPoolId: userPoolId,
    ProviderName: options.providerName,
    ProviderDetails: providerDetails,
    AttributeMapping: { email: options.providerEmailAttribute },
    IdpIdentifiers: [identifier],
  };
  if (await existingIdentityProvider(deps, userPoolId, identifier)) {
    await deps.cognito.updateIdentityProvider(request);
  } else {
    await deps.cognito.createIdentityProvider({ ...request, ProviderType: options.providerType });
  }
  await save(deps, "cognito.sso_idp_provider_name", options.providerName);
  await save(deps, "cognito.sso_idp_provider_type", options.providerType);
  await save(deps, "cognito.sso_idp_identifier", identifier);
  await save(deps, "cognito.sso_idp_provider_email_attribute", options.providerEmailAttribute);
}

async function configureUserPoolClient(deps: SsoDeps, options: SsoConfigureOptions): Promise<void> {
  const userPoolId = deps.config.getString("identity-provider.cognito.user_pool_id", undefined, { required: true }) as string;
  const configuredClientId = deps.config.getString("identity-provider.cognito.sso_client_id");
  const request: Record<string, unknown> = {
    UserPoolId: userPoolId,
    ClientName: "single-sign-on-client",
    AccessTokenValidity: 1,
    IdTokenValidity: 1,
    RefreshTokenValidity: options.refreshTokenValidityHours === undefined || options.refreshTokenValidityHours <= 0 ? 12 : options.refreshTokenValidityHours,
    TokenValidityUnits: { AccessToken: "hours", IdToken: "hours", RefreshToken: "hours" },
    ReadAttributes: ["address", "birthdate", "custom:aws_region", "custom:cluster_name", "custom:password_last_set", "custom:password_max_age", "email", "email_verified", "family_name", "gender", "given_name", "locale", "middle_name", "name", "nickname", "phone_number", "phone_number_verified", "picture", "preferred_username", "profile", "updated_at", "website", "zoneinfo"],
    AllowedOAuthFlows: ["code"],
    AllowedOAuthScopes: ["email", "openid", "aws.cognito.signin.user.admin"],
    CallbackURLs: callbackUrls(deps.config),
    SupportedIdentityProviders: [options.providerName],
    AllowedOAuthFlowsUserPoolClient: true,
  };
  let client: { ClientId?: string; ClientSecret?: string } | undefined;
  if (!isEmpty(configuredClientId)) {
    client = (await deps.cognito.updateUserPoolClient({ ...request, ClientId: configuredClientId })).UserPoolClient;
  } else {
    client = (await deps.cognito.createUserPoolClient({ ...request, GenerateSecret: true })).UserPoolClient;
    const secretName = `${options.clusterName}-sso-client-secret`;
    const kmsKeyId = deps.config.getString("cluster.secretsmanager.kms_key_id");
    let existing: { ARN?: string } | undefined;
    try {
      existing = await deps.secrets.describeSecret({ SecretId: secretName });
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    const secretRequest: Record<string, unknown> = existing === undefined ? {
      Name: secretName,
      Description: `Single Sign-On OAuth2 Client Secret for Cluster: ${options.clusterName}`,
      Tags: [{ Key: "idea:ClusterName", Value: options.clusterName }, { Key: "idea:ModuleName", Value: "cluster-manager" }],
      SecretString: client?.ClientSecret,
    } : { SecretId: existing.ARN, SecretString: client?.ClientSecret };
    if (!isEmpty(kmsKeyId)) secretRequest.KmsKeyId = kmsKeyId;
    const secret = existing === undefined ? await deps.secrets.createSecret(secretRequest) : await deps.secrets.updateSecret(secretRequest);
    await save(deps, "cognito.sso_client_secret", secret.ARN);
    await save(deps, "cognito.sso_client_id", client?.ClientId);
  }
}

async function linkExistingUsers(
  deps: SsoDeps,
  configured?: { providerName: string; providerType: string; providerEmailAttribute: string },
): Promise<string[]> {
  const userPoolId = deps.config.getString("identity-provider.cognito.user_pool_id", undefined, { required: true }) as string;
  const providerName = configured?.providerName ?? deps.config.getString("identity-provider.cognito.sso_idp_provider_name", undefined, { required: true }) as string;
  const providerType = configured?.providerType ?? deps.config.getString("identity-provider.cognito.sso_idp_provider_type", undefined, { required: true }) as string;
  const adminUsername = deps.config.getString("cluster.administrator_username", undefined, { required: true }) as string;
  const attribute = providerType === SSO_PROVIDER_OIDC ? "email" :
    configured?.providerEmailAttribute ?? deps.config.getString("identity-provider.cognito.sso_idp_provider_email_attribute", undefined, { required: true }) as string;
  const failed: string[] = [];
  let token: string | undefined;
  do {
    const page = await deps.cognito.listUsers({ UserPoolId: userPoolId, PaginationToken: token });
    for (const user of page.Users ?? []) {
      try {
        if (user.UserStatus === "EXTERNAL_PROVIDER") continue;
        const username = user.Username ?? "";
        // the one account that keeps local sign-in, as the server compares it: whole name
        if (username === adminUsername) {
          deps.out(`system administration user found: ${username}. skip linking with IDP.`);
          continue;
        }
        const email = user.Attributes?.find((entry) => entry.Name === "email")?.Value;
        const alreadyLinked = isLinked(user.Attributes?.find((entry) => entry.Name === "identities")?.Value, providerName);
        if (isEmpty(email)) continue;
        if (alreadyLinked) {
          deps.out(`user: ${username}, email: ${email} already linked. skip.`);
          continue;
        }
        deps.out(`linking user: ${username}, email: ${email} ...`);
        await deps.cognito.adminLinkProviderForUser({
          UserPoolId: userPoolId,
          DestinationUser: { ProviderName: "Cognito", ProviderAttributeName: "cognito:username", ProviderAttributeValue: username },
          SourceUser: { ProviderName: providerName, ProviderAttributeName: attribute, ProviderAttributeValue: email },
        });
        await deps.sleep(200);
      } catch (error) {
        failed.push(user.Username ?? "");
        deps.out(`failed to link user: ${user.Username ?? ""} with IDP: ${providerName} - ${String(error)}`);
      }
    }
    token = page.PaginationToken;
  } while (!isEmpty(token));
  return failed;
}

/** Whether the user pool's identities attribute (a JSON list) already names the provider. */
function isLinked(identities: string | undefined, providerName: string): boolean {
  if (isEmpty(identities)) return false;
  try {
    const parsed: unknown = JSON.parse(identities as string);
    return Array.isArray(parsed) && parsed.some((entry) => (entry as { providerName?: unknown })?.providerName === providerName);
  } catch {
    return false;
  }
}

/** Store or update the OIDC client secret in Secrets Manager with cluster-manager read tags. */
async function upsertSsoClientSecret(
  deps: Pick<SsoDeps, "config" | "secrets">,
  clusterName: string,
  secretValue: string | undefined,
): Promise<string | undefined> {
  // not `-sso-client-secret`: that one holds the user pool client's, which going back to Cognito needs
  const secretName = `${clusterName}-sso-oidc-client-secret`;
  const kmsKeyId = deps.config.getString("cluster.secretsmanager.kms_key_id");
  let existing: { ARN?: string } | undefined;
  try {
    existing = await deps.secrets.describeSecret({ SecretId: secretName });
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  const secretRequest: Record<string, unknown> = existing === undefined ? {
    Name: secretName,
    Description: `Single sign-on client secret at the identity provider for Cluster: ${clusterName}`,
    Tags: [{ Key: "idea:ClusterName", Value: clusterName }, { Key: "idea:ModuleName", Value: "cluster-manager" }],
    SecretString: secretValue,
  } : { SecretId: existing.ARN, SecretString: secretValue };
  if (!isEmpty(kmsKeyId)) secretRequest.KmsKeyId = kmsKeyId;
  const secret = existing === undefined ? await deps.secrets.createSecret(secretRequest) : await deps.secrets.updateSecret(secretRequest);
  return secret.ARN;
}

type ProviderStore = Pick<SsoDeps, "config" | "secrets" | "setConfigEntry">;

/** The provider's own client and endpoints, where the portal reads them once IDEA issues the tokens. */
async function saveOidcProvider(deps: ProviderStore, clusterName: string, details: Record<string, string | undefined>): Promise<void> {
  await save(deps, "cognito.sso_oidc_client_id", details.client_id);
  await save(deps, "cognito.sso_oidc_client_secret", await upsertSsoClientSecret(deps, clusterName, details.client_secret));
  await save(deps, "cognito.sso_oidc_authorize_scopes", details.authorize_scopes);
  for (const name of ["authorize_url", "token_url", "attributes_url", "jwks_uri"]) {
    // an address the provider no longer names is cleared, so discovery finds the current one
    if (details[name] !== undefined || !isEmpty(deps.config.getString(`identity-provider.cognito.sso_oidc_${name}`))) {
      await save(deps, `cognito.sso_oidc_${name}`, details[name] ?? "");
    }
  }
  // last: the portal uses these settings once the issuer is there
  await save(deps, "cognito.sso_oidc_issuer", details.oidc_issuer);
}

/**
 * Copy the OIDC provider out of the user pool before the cluster issues its own tokens. Until then the
 * pool holds the only copy of the provider's client, and removing the pool would end single sign-on.
 */
export async function copySsoProvider(deps: ProviderStore & Pick<SsoDeps, "cognito">, clusterName: string): Promise<void> {
  const { config } = deps;
  if (!config.getBool("identity-provider.cognito.sso_enabled", false)) return;
  const found = await deps.cognito.getIdentityProviderByIdentifier({
    UserPoolId: config.getString("identity-provider.cognito.user_pool_id", undefined, { required: true }),
    IdpIdentifier: config.getString("identity-provider.cognito.sso_idp_identifier", "single-sign-on-identity-provider"),
  });
  const details = (found.IdentityProvider?.ProviderDetails ?? {}) as Record<string, string | undefined>;
  const missing = ["oidc_issuer", "client_id", "client_secret"].filter((name) => isEmpty(details[name]));
  if (missing.length > 0) {
    throw new ClusterConfigError(
      `The user pool's single sign-on provider has no ${missing.join(", ")}. Run ideactl sso configure again, then run the upgrade.`,
    );
  }
  await saveOidcProvider(deps, clusterName, details);
}

/** Verify at least one enabled administrator other than the local cluster admin has an email. */
async function ensureAnotherAdminWithEmail(deps: SsoDeps): Promise<void> {
  if (deps.listAccounts === undefined) return;
  const adminUsername = (deps.config.getString("cluster.administrator_username", "clusteradmin") as string).trim().toLowerCase();
  const accounts = await deps.listAccounts();
  const eligible = accounts.some((account) => {
    const username = (account.username ?? "").trim().toLowerCase();
    const email = (account.email ?? "").trim();
    return account.enabled === true && account.sudo === true && username !== "" && username !== adminUsername && email !== "";
  });
  if (!eligible) {
    throw new ClusterConfigError(
      `Single sign-on was not enabled: no enabled administrator other than ${adminUsername} has an email address. ` +
        "Create one inside the cluster-manager container first, for example:\n" +
        "  accounts create-user --username <username> --email <email> --sudo",
    );
  }
}

function isIdeaSsoState(config: ClusterConfig): boolean {
  if (usesIdeaTokens(config)) return true;
  return !hasUserPool(config) && isEmpty(config.getString("identity-provider.cognito.domain_url"));
}

/** Execute the identity-provider, client, linking and final enablement sequence. */
export async function configureSso(deps: SsoDeps, options: SsoConfigureOptions): Promise<void> {
  const ideaState = isIdeaSsoState(deps.config);
  if (ideaState) {
    if (options.providerType !== SSO_PROVIDER_OIDC) {
      throw new ClusterConfigError(
        "This cluster issues IDEA tokens and supports OIDC single sign-on only. SAML is not supported.",
      );
    }
    required(options.providerName, "provider_name");
    required(options.providerEmailAttribute, "provider_email_attribute");
    const details = getOidcProviderDetails(options);
    deps.out(`Register this redirect URL at your identity provider: ${portalCallbackUrl(deps.config)}`);
    await ensureAnotherAdminWithEmail(deps);

    const identifier = deps.config.getString("identity-provider.cognito.sso_idp_identifier", "single-sign-on-identity-provider") as string;
    await save(deps, "cognito.sso_idp_provider_name", options.providerName);
    await save(deps, "cognito.sso_idp_provider_type", SSO_PROVIDER_OIDC);
    await save(deps, "cognito.sso_idp_identifier", identifier);
    await save(deps, "cognito.sso_idp_provider_email_attribute", options.providerEmailAttribute);
    await saveOidcProvider(deps, options.clusterName, details);
    await save(deps, "cognito.sso_enabled", true);
    return;
  }

  const noDomain = isEmpty(deps.config.getString("identity-provider.cognito.domain_url"));
  if (noDomain && options.providerType === SSO_PROVIDER_SAML) throw new ClusterConfigError(samlNeedsDomain(deps.config));
  await configureIdentityProvider(deps, options);
  await configureUserPoolClient(deps, options);
  const failed = await linkExistingUsers(deps, {
    providerName: options.providerName,
    providerType: options.providerType,
    providerEmailAttribute: options.providerEmailAttribute,
  });
  if (failed.length > 0) {
    // enabled now, these accounts could not sign in at all: local sign-in is refused
    throw new ClusterConfigError(
      `single sign-on was not enabled: ${failed.length} user(s) could not be linked: ${failed.join(", ")}. Fix them and run the command again.`,
    );
  }
  await save(deps, "cognito.sso_enabled", true);
  if (options.providerType === SSO_PROVIDER_OIDC && (noDomain || portalSignsIn(deps.config))) {
    deps.out(`The identity provider must accept this redirect URL: ${portalCallbackUrl(deps.config)}`);
  }
}

/** Whether the portal runs OIDC sign-in itself on a cluster that still has the domain. */
function portalSignsIn(config: ClusterConfig): boolean {
  return blocksPublicAccess(config) && config.getBool(SSO_CALLBACK_CONFIRMED_KEY, false);
}

function samlNeedsDomain(config: ClusterConfig): string {
  const args = clusterArguments({
    clusterName: config.getString("cluster.cluster_name", "<cluster-name>") as string,
    awsRegion: config.getString("cluster.aws.region", "<aws-region>") as string,
  });
  return `SAML single sign-on needs the user pool's public sign-in domain, and this cluster has none because ${BLOCK_PUBLIC_ACCESS_KEY} is on. Use OIDC, or turn the setting off and deploy the domain first: ` +
    `ideactl config set "Key=${BLOCK_PUBLIC_ACCESS_KEY},Type=bool,Value=false" ${args}, then ideactl deploy identity-provider --upgrade ${args}`;
}

/** Accounts of the pool, other than the administrator, that share an email address with another. */
async function sharedEmails(deps: SsoDeps): Promise<string[]> {
  const administrator = (deps.config.getString("cluster.administrator_username", undefined, { required: true }) as string).toLowerCase();
  const byEmail = new Map<string, string[]>();
  let token: string | undefined;
  do {
    const page = await deps.cognito.listUsers({
      UserPoolId: deps.config.getString("identity-provider.cognito.user_pool_id", undefined, { required: true }) as string,
      PaginationToken: token,
    });
    for (const user of page.Users ?? []) {
      const username = user.Username ?? "";
      const email = user.Attributes?.find((entry) => entry.Name === "email")?.Value?.trim().toLowerCase();
      if (user.Enabled === false || user.UserStatus === "EXTERNAL_PROVIDER" || username.toLowerCase() === administrator || isEmpty(email)) continue;
      byEmail.set(email as string, [...(byEmail.get(email as string) ?? []), username]);
    }
    token = page.PaginationToken;
  } while (!isEmpty(token));
  return [...byEmail.values()].filter((names) => names.length > 1).map((names) => names.join(" and "));
}

/**
 * The operator's word that the identity provider accepts the portal's own redirect URL. From here
 * on the portal runs single sign-on itself. The domain stays until `sso remove-domain`, so `undo`
 * puts the earlier sign-in back at once.
 */
export async function confirmCallback(
  deps: SsoDeps,
  options: { clusterName: string; awsRegion: string; awsProfile?: string; undo?: boolean },
): Promise<void> {
  const { config } = deps;
  const args = clusterArguments(options);
  const noDomain = isEmpty(config.getString("identity-provider.cognito.domain_url"));
  if (options.undo === true) {
    if (noDomain) {
      throw new ClusterConfigError(
        `The user pool has no public sign-in domain to go back to. Set ${BLOCK_PUBLIC_ACCESS_KEY} to false and deploy identity-provider to create it again.`,
      );
    }
    await save(deps, "cognito.sso_callback_confirmed", false);
    deps.out("Single sign-on goes through the user pool's public sign-in domain again.");
    return;
  }
  if (!blocksPublicAccess(config)) {
    throw new ClusterConfigError(`${BLOCK_PUBLIC_ACCESS_KEY} is false: single sign-on uses the user pool's public sign-in domain, and there is nothing to confirm.`);
  }
  if (!config.getBool("identity-provider.cognito.sso_enabled", false) || config.getString("identity-provider.cognito.sso_idp_provider_type") !== SSO_PROVIDER_OIDC) {
    throw new ClusterConfigError("There is nothing to confirm: this cluster does not use OIDC single sign-on.");
  }
  if (noDomain) {
    deps.out(`There is nothing to confirm: the portal already runs single sign-on itself, with the redirect URL ${portalCallbackUrl(config)}`);
    return;
  }
  const behind = config.modules().filter((module) =>
    module.status === "deployed" && ["identity-provider", "cluster-manager"].includes(module.name) && module.version !== ideaVersion());
  if (behind.length > 0 || isEmpty(config.getString(SSO_CHALLENGE_SECRET_KEY))) {
    throw new ClusterConfigError(
      `The portal cannot run single sign-on itself yet. Upgrade ${behind.length > 0 ? behind.map((module) => module.module_id).join(", ") : "identity-provider"} to release ${ideaVersion()} first; sign-in works as before until then.`,
    );
  }
  const shared = await sharedEmails(deps);
  if (shared.length > 0) {
    throw new ClusterConfigError(
      `Nothing was changed: the portal finds a person's account by email address, and these enabled accounts share one: ${shared.join("; ")}. Give each its own address, or disable the ones not in use, and run the command again.`,
    );
  }
  await save(deps, "cognito.sso_callback_confirmed", true);
  deps.out(`The portal now runs single sign-on itself. The identity provider must accept this redirect URL: ${portalCallbackUrl(config)}`);
  deps.out("Sign in to the portal in a new private window to check it.");
  deps.out(`If that works, remove the public sign-in domain: ideactl sso remove-domain ${args}`);
  deps.out(`If it does not, go back at once: ideactl sso confirm-callback --undo ${args}`);
}

/** Return the redirect information printed by `sso show-idp-info`. */
export function showIdpInfo(config: ClusterConfig, providerType: string): { redirectUrl: string; portalRedirectUrl?: string; entityId?: string } {
  const normalized = providerType.trim().toUpperCase();
  if (![SSO_PROVIDER_SAML, SSO_PROVIDER_OIDC].includes(normalized)) {
    throw new ClusterConfigError("Invalid provider type. Must be one of: [SAML, OIDC]");
  }
  if (isIdeaSsoState(config)) {
    if (normalized === SSO_PROVIDER_SAML) {
      throw new ClusterConfigError(
        "This cluster issues IDEA tokens and supports OIDC single sign-on only. SAML is not supported.",
      );
    }
    return { redirectUrl: portalCallbackUrl(config) };
  }
  if (blocksPublicAccess(config) && isEmpty(config.getString("identity-provider.cognito.domain_url")) && !isEmpty(config.getString("identity-provider.cognito.user_pool_id"))) {
    if (normalized === SSO_PROVIDER_SAML) throw new ClusterConfigError(samlNeedsDomain(config));
    return { redirectUrl: portalCallbackUrl(config) };
  }
  const domain = config.getString("identity-provider.cognito.domain_url", undefined, { required: true }) as string;
  if (providerType === SSO_PROVIDER_SAML) {
    const pool = config.getString("identity-provider.cognito.user_pool_id", undefined, { required: true }) as string;
    return { redirectUrl: `${domain}/saml2/idpresponse`, entityId: `urn:amazon:cognito:sp:${pool}` };
  }
  return {
    redirectUrl: `${domain}/oauth2/idpresponse`,
    ...(blocksPublicAccess(config) ? { portalRedirectUrl: portalCallbackUrl(config) } : {}),
  };
}

/** Register the `sso` command group. Its injected dependencies are supplied by the command core. */
export function registerSsoCommands(program: Command, deps: SsoDepsSource): Command {
  const resolveDeps = async (options: {
    clusterName: string;
    awsRegion: string;
    awsProfile?: string;
  }): Promise<SsoDeps> => typeof deps === "function" ? deps(options) : deps;
  const group = program.command("sso").description("single sign-on configuration");
  group.command("show-idp-info")
    .requiredOption("--cluster-name <cluster-name>")
    .requiredOption("--aws-region <aws-region>")
    .option("--aws-profile <aws-profile>")
    .requiredOption("--provider-type <provider-type>")
    .action(async (options: { clusterName: string; awsRegion: string; awsProfile?: string; providerType: string }) => {
      const actionDeps = await resolveDeps(options);
      const result = showIdpInfo(actionDeps.config, options.providerType);
      actionDeps.out("Redirect URL");
      actionDeps.out(result.redirectUrl);
      if (result.portalRedirectUrl !== undefined) {
        actionDeps.out("Portal Redirect URL (register this one too)");
        actionDeps.out(result.portalRedirectUrl);
      }
      if (result.entityId !== undefined) {
        actionDeps.out("Entity ID");
        actionDeps.out(result.entityId);
      }
    });
  group.command("confirm-callback")
    .description("confirm that the identity provider accepts the portal's own redirect URL")
    .requiredOption("--cluster-name <cluster-name>")
    .requiredOption("--aws-region <aws-region>")
    .option("--aws-profile <aws-profile>")
    .option("--undo", "Go back to signing in through the user pool's public domain, while it still exists.")
    .action(async (options: { clusterName: string; awsRegion: string; awsProfile?: string; undo?: boolean }) => {
      await confirmCallback(await resolveDeps(options), options);
    });
  group.command("remove-domain")
    .description("remove the user pool's public sign-in domain once nothing uses it")
    .requiredOption("--cluster-name <cluster-name>")
    .requiredOption("--aws-region <aws-region>")
    .option("--aws-profile <aws-profile>")
    .action(async (options: { clusterName: string; awsRegion: string; awsProfile?: string }) => {
      const actionDeps = await resolveDeps(options);
      if (actionDeps.removeDomain === undefined) throw new ClusterConfigError("This build cannot deploy the identity-provider module.");
      await actionDeps.removeDomain();
    });
  group.command("remove-user-pool")
    .description("remove the Cognito user pool and its module clients after migration run 2 is verified")
    .requiredOption("--cluster-name <cluster-name>")
    .requiredOption("--aws-region <aws-region>")
    .option("--aws-profile <aws-profile>")
    .option("--force", "Skip the removal confirmation prompt.")
    .action(async (options: { clusterName: string; awsRegion: string; awsProfile?: string; force?: boolean }) => {
      const actionDeps = await resolveDeps(options);
      if (actionDeps.removeUserPool === undefined) throw new ClusterConfigError("This build cannot remove the Cognito user pool.");
      await actionDeps.removeUserPool({ force: options.force === true });
    });
  group.command("configure")
    .requiredOption("--cluster-name <cluster-name>")
    .requiredOption("--aws-region <aws-region>")
    .option("--aws-profile <aws-profile>")
    .requiredOption("--provider-name <provider-name>")
    .requiredOption("--provider-type <provider-type>")
    .requiredOption("--provider-email-attribute <provider-email-attribute>")
    .option("--refresh-token-validity-hours <hours>", "Refresh token validity in hours. Default: 12", Number)
    .option("--oidc-client-id <id>").option("--oidc-client-secret <secret>").option("--oidc-issuer <issuer>")
    .option("--oidc-attributes-request-method <method>").option("--oidc-authorize-scopes <scopes>")
    .option("--oidc-authorize-url <url>").option("--oidc-token-url <url>").option("--oidc-attributes-url <url>")
    .option("--oidc-jwks-uri <uri>").option("--saml-metadata-url <url>").option("--saml-metadata-file <file>")
    .action(async (options: Record<string, unknown>) => {
      const actionDeps = await resolveDeps({
        clusterName: String(options.clusterName),
        awsRegion: String(options.awsRegion),
        awsProfile: typeof options.awsProfile === "string" ? options.awsProfile : undefined,
      });
      try {
        await configureSso(actionDeps, {
          clusterName: String(options.clusterName), providerName: String(options.providerName), providerType: String(options.providerType),
          providerEmailAttribute: String(options.providerEmailAttribute), refreshTokenValidityHours: options.refreshTokenValidityHours as number | undefined,
          oidcClientId: options.oidcClientId as string | undefined, oidcClientSecret: options.oidcClientSecret as string | undefined,
          oidcIssuer: options.oidcIssuer as string | undefined, oidcAttributesRequestMethod: options.oidcAttributesRequestMethod as string | undefined,
          oidcAuthorizeScopes: options.oidcAuthorizeScopes as string | undefined, oidcAuthorizeUrl: options.oidcAuthorizeUrl as string | undefined,
          oidcTokenUrl: options.oidcTokenUrl as string | undefined, oidcAttributesUrl: options.oidcAttributesUrl as string | undefined,
          oidcJwksUri: options.oidcJwksUri as string | undefined, samlMetadataUrl: options.samlMetadataUrl as string | undefined,
          samlMetadataFile: options.samlMetadataFile as string | undefined,
        });
      } catch (error) {
        if (error instanceof InvalidSsoParams) {
          actionDeps.out(error.message);
          return;
        }
        throw error;
      }
    });
  return group;
}
