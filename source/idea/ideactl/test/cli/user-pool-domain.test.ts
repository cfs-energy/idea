import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { confirmCallback, configureSso, showIdpInfo, type CognitoUser, type SsoDeps } from "../../src/cli/commands/sso.ts";
import { portalCallbackUrl, removeUserPoolDomain, type UserPoolDomainOptions } from "../../src/cli/user-pool-domain.ts";
import { ClusterConfig, type ModuleInfo } from "../../src/config/cluster-config.ts";
import { ideaVersion } from "../../src/version.ts";

const DOMAIN = "https://sample-0a1b.auth.us-east-2.amazoncognito.com";
const CALLBACK = "https://portal.example.invalid/sso/oauth2/callback";
const TARGET: UserPoolDomainOptions = { clusterName: "sample", awsRegion: "us-east-2", moduleSet: "default" };
const IDP = "identity-provider.cognito";
const OIDC = { [`${IDP}.sso_enabled`]: true, [`${IDP}.sso_idp_provider_type`]: "OIDC" };
const NAMES: Array<[string, string]> = [
  ["identity-provider", "identity-provider"], ["cluster-manager", "cluster-manager"],
  ["scheduler", "scheduler"], ["vdc", "virtual-desktop-controller"],
];

function cluster(settings: Record<string, unknown> = {}, versions: Record<string, string> = {}) {
  const rows: Record<string, unknown> = {
    ...Object.fromEntries(NAMES.map(([id, name]) => [`global-settings.module_sets.default.${name}.module_id`, id])),
    "cluster.administrator_username": "clusteradmin",
    "cluster.load_balancers.external_alb.load_balancer_dns_name": "alb.example.invalid",
    "cluster.load_balancers.external_alb.certificates.custom_dns_name": "portal.example.invalid",
    [`${IDP}.user_pool_id`]: "pool",
    [`${IDP}.domain_url`]: DOMAIN,
    [`${IDP}.web_acl_arn`]: "web-acl",
    [`${IDP}.sso_challenge_secret_arn`]: "secret",
    "scheduler.service_token_api": true,
    "vdc.service_token_api": true,
    ...settings,
  };
  for (const [key, value] of Object.entries(rows)) if (value === undefined) delete rows[key];
  const modules = NAMES.map(([id, name]) => ({
    module_id: id, name, type: "stack", status: "deployed", version: versions[id] ?? ideaVersion(),
  }));
  return { rows, modules };
}

async function converge(state: ReturnType<typeof cluster>, options: Partial<UserPoolDomainOptions> = {}, removes = true) {
  const lines: string[] = [];
  const deploys: string[][] = [];
  const scan = async ({ TableName }: { TableName?: string }) => ({
    Items: (TableName as string).endsWith(".modules") ? state.modules : Object.entries(state.rows).map(([key, value]) => ({ key, value })),
  });
  await removeUserPoolDomain({ scan: scan as never, out: (line) => lines.push(line) }, { ...TARGET, ...options }, async (moduleId, prefix) => {
    deploys.push([moduleId, prefix]);
    if (removes) delete state.rows[`${IDP}.domain_url`];
  });
  return { said: lines.join("\n"), deploys };
}

describe("removing the user pool domain", () => {
  const removed = [["identity-provider", "sample-0a1b"]];
  for (const [name, settings] of [
    ["a cluster without single sign-on", {}],
    ["the setting written out as on", { [`${IDP}.block_public_access`]: true }],
    ["OIDC with the portal's redirect URL confirmed", { ...OIDC, [`${IDP}.sso_callback_confirmed`]: true }],
  ] as const) {
    it(`removes it for ${name}, with no step for the operator`, async () => {
      const { said, deploys } = await converge(cluster(settings));
      assert.deepEqual(deploys, removed);
      assert.match(said, /has no public sign-in domain any more/);
    });
  }

  it("does nothing with the setting off, or once the domain is gone", async () => {
    assert.deepEqual(await converge(cluster({ [`${IDP}.block_public_access`]: false })), { said: "", deploys: [] });
    assert.deepEqual(await converge(cluster({ [`${IDP}.domain_url`]: undefined })), { said: "", deploys: [] });
  });

  for (const [name, state, options, expected] of [
    ["OIDC is not confirmed", cluster(OIDC), {}, [CALLBACK, /Sign-in works as before/, /sso confirm-callback --cluster-name sample --aws-region us-east-2/, /sso remove-domain/]],
    ["sign-in is SAML", cluster({ ...OIDC, [`${IDP}.sso_idp_provider_type`]: "SAML", [`${IDP}.sso_callback_confirmed`]: true }), {}, [/signs in with SAML/, /Nothing is left to do/]],
    ["the provider type is not known", cluster({ [`${IDP}.sso_enabled`]: true }), {}, [/keeps its public/]],
    ["a module is on an earlier release", cluster({}, { vdc: "26.09.1" }), {}, [/vdc may still use it/, /sso remove-domain/]],
    ["a module still gets its tokens from it", cluster({ "scheduler.service_token_api": false }), {}, [/scheduler still gets its service tokens/, /sso remove-domain/]],
    ["a module never published where its tokens come from", cluster({ "vdc.service_token_api": undefined }), {}, [/vdc still gets its/]],
    ["identity-provider is outside a scoped upgrade", cluster(), { moduleIds: ["scheduler"] }, [/was not part of this upgrade/, /sso remove-domain/]],
    ["the cluster did not verify", cluster(), { unverified: true }, [/until the cluster verifies/, /sso remove-domain/]],
  ] as const) {
    it(`keeps it and says what is left when ${name}`, async () => {
      const { said, deploys } = await converge(state, options);
      assert.deepEqual(deploys, []);
      for (const text of expected) {
        if (typeof text === "string") assert.ok(said.includes(text), said);
        else assert.match(said, text);
      }
    });
  }

  it("says that the pool has no web ACL, whatever else it does", async () => {
    const { said, deploys } = await converge(cluster({ [`${IDP}.web_acl_arn`]: undefined }));
    assert.match(said, /warning: .*no web ACL.*allowed_egress_cidrs/s);
    assert.deepEqual(deploys, removed);
  });

  it("fails when the deploy left the domain in place", async () => {
    await assert.rejects(converge(cluster(), {}, false), /still has its public sign-in domain.*Every module is upgraded and serving/);
  });
});

function sso(settings: Record<string, unknown>, users: CognitoUser[] = [], versions: Record<string, string> = {}) {
  const { rows, modules } = cluster({ ...OIDC, ...settings }, versions);
  const config = new ClusterConfig(Object.entries(rows).map(([key, value]) => ({ key, value })), modules as ModuleInfo[]);
  const lines: string[] = [];
  const writes: Array<[string, unknown]> = [];
  const deps = {
    config,
    out: (line: string) => lines.push(line),
    setConfigEntry: async (key: string, value: unknown) => { writes.push([key, value]); },
    cognito: { listUsers: async () => ({ Users: users }) },
  } as unknown as SsoDeps;
  return { deps, config, lines, writes };
}

const account = (Username: string, email: string, Enabled = true): CognitoUser => ({
  Username, Enabled, UserStatus: "CONFIRMED", Attributes: [{ Name: "email", Value: email }],
});
const CONFIRMED = `${IDP}.sso_callback_confirmed`;

describe("sso confirm-callback", () => {
  it("records it and prints the redirect URL, the check, the next step and the way back", async () => {
    const { deps, lines, writes } = sso({}, [
      account("person", "shared@example.invalid"),
      // the administrator never signs in through single sign-on, so its address is not in the way
      account("clusteradmin", "shared@example.invalid"),
      account("left", "shared@example.invalid", false),
    ]);
    await confirmCallback(deps, TARGET);
    assert.deepEqual(writes, [[CONFIRMED, true]]);
    const said = lines.join("\n");
    for (const text of [CALLBACK, "sso remove-domain", "confirm-callback --undo"]) assert.ok(said.includes(text), said);
  });

  it("refuses while two people share an address, because neither could sign in", async () => {
    const { deps, writes } = sso({}, [account("one", "Shared@example.invalid"), account("two", "shared@example.invalid")]);
    await assert.rejects(confirmCallback(deps, TARGET), /one and two/);
    assert.deepEqual(writes, []);
  });

  for (const [name, settings, versions, message] of [
    ["the setting is off", { [`${IDP}.block_public_access`]: false }, {}, /nothing to confirm/],
    ["sign-in is SAML", { [`${IDP}.sso_idp_provider_type`]: "SAML" }, {}, /does not use OIDC/],
    ["there is no single sign-on", { [`${IDP}.sso_enabled`]: false }, {}, /does not use OIDC/],
    ["the sign-in trigger is not deployed", { [`${IDP}.sso_challenge_secret_arn`]: undefined }, {}, /Upgrade identity-provider/],
    ["the portal is on an earlier release", {}, { "cluster-manager": "26.09.1" }, /Upgrade cluster-manager/],
  ] as const) {
    it(`refuses when ${name}`, async () => {
      const { deps, writes } = sso(settings, [], versions);
      await assert.rejects(confirmCallback(deps, TARGET), message);
      assert.deepEqual(writes, []);
    });
  }

  it("--undo goes back only while there is a domain to go back to", async () => {
    const before = sso({ [CONFIRMED]: true });
    await confirmCallback(before.deps, { ...TARGET, undo: true });
    assert.deepEqual(before.writes, [[CONFIRMED, false]]);
    const after = sso({ [`${IDP}.domain_url`]: undefined });
    await assert.rejects(confirmCallback(after.deps, { ...TARGET, undo: true }), /no public sign-in domain to go back to/);
    assert.deepEqual(after.writes, []);
  });
});

describe("single sign-on settings on a cluster without the domain", () => {
  it("show-idp-info gives the portal's redirect URL, and SAML is refused with the way to have it", () => {
    const { config } = sso({ [`${IDP}.domain_url`]: undefined });
    assert.deepEqual(showIdpInfo(config, "OIDC"), { redirectUrl: CALLBACK });
    assert.throws(() => showIdpInfo(config, "SAML"), /needs the user pool's public sign-in domain.*Value=false/s);
  });

  it("show-idp-info gives both while the domain exists, and only the domain's with the setting off", () => {
    assert.deepEqual(showIdpInfo(sso({}).config, "OIDC"), { redirectUrl: `${DOMAIN}/oauth2/idpresponse`, portalRedirectUrl: CALLBACK });
    assert.deepEqual(showIdpInfo(sso({ [`${IDP}.block_public_access`]: false }).config, "OIDC"), { redirectUrl: `${DOMAIN}/oauth2/idpresponse` });
  });

  it("configure refuses SAML before it changes anything", async () => {
    const { deps, writes } = sso({ [`${IDP}.domain_url`]: undefined });
    await assert.rejects(configureSso(deps, {
      clusterName: "sample", providerName: "idp", providerType: "SAML", providerEmailAttribute: "email", samlMetadataUrl: "https://idp.example.invalid",
    }), /needs the user pool's public sign-in domain/);
    assert.deepEqual(writes, []);
  });

  it("builds the redirect URL as the portal does", () => {
    assert.equal(portalCallbackUrl(sso({ "cluster-manager.web_resources_context_path": "/portal/" }).config), "https://portal.example.invalid/portal/sso/oauth2/callback");
    assert.equal(portalCallbackUrl(sso({ "cluster.load_balancers.external_alb.certificates.custom_dns_name": undefined }).config), "https://alb.example.invalid/sso/oauth2/callback");
  });
});
