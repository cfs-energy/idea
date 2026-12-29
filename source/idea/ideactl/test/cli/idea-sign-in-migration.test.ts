/**
 * Unit tests for IDEA-signed token operator commands:
 * - separate user-pool removal and scoped change-set guard
 * - local-sign-in CLI commands (open, close, status, missing IAM permissions)
 * - SSO OIDC setup on IDEA-signed clusters
 */

import assert from "node:assert/strict";
import { createCipheriv, createPublicKey, encapsulate } from "node:crypto";
import { describe, test } from "node:test";

import { removableUserPoolResources, type ConfigWriter } from "../../src/cli/cdk-invoker.ts";
import {
  closeLocalSignIn,
  firstSignInCommand,
  localSignInStatus,
  openLocalSignIn,
  type LocalSignInDeps,
} from "../../src/cli/commands/local-sign-in.ts";
import {
  configureSso,
  copySsoProvider,
  showIdpInfo,
  type ClusterAccountSummary,
  type CognitoApi,
  type SecretsApi,
  type SsoDeps,
} from "../../src/cli/commands/sso.ts";
import { removeUserPool } from "../../src/cli/user-pool-domain.ts";
import { ClusterConfig, type TableScanner } from "../../src/config/cluster-config.ts";
import { ideaVersion } from "../../src/version.ts";

/** Builds a ClusterConfig from flat dotted key-value rows. */
function makeConfig(
  entries: Record<string, unknown>,
  modules: Array<{ module_id: string; name: string; status: string; version: string }> = [],
): ClusterConfig {
  const rows = Object.entries(entries).map(([key, value]) => ({ key, value }));
  return new ClusterConfig(
    rows,
    modules.map((m) => ({
      module_id: m.module_id,
      name: m.name,
      type: "app",
      status: m.status,
      version: m.version,
    })),
  );
}

/** Builds an in-memory TableScanner for ClusterConfig.fromDynamoDb. */
function makeScanner(
  clusterName: string,
  settings: Record<string, unknown>,
  modules: Array<Record<string, unknown>>,
): TableScanner {
  return async ({ TableName }) => {
    if (TableName === `${clusterName}.cluster-settings`) {
      return { Items: Object.entries(settings).map(([key, value]) => ({ key, value })) };
    }
    if (TableName === `${clusterName}.modules`) {
      return { Items: modules };
    }
    return { Items: [] };
  };
}

describe("separate user-pool removal and change-set guard", () => {
  test("removableUserPoolResources allows only this cluster's Cognito resources and Cognito-only secrets", () => {
    const allowed = removableUserPoolResources(
      {
        Changes: [
          {
            ResourceChange: {
              Action: "Remove",
              LogicalResourceId: "pool",
              PhysicalResourceId: "us-east-2_TESTPOOL1",
              ResourceType: "AWS::Cognito::UserPool",
            },
          },
          {
            ResourceChange: {
              Action: "Remove",
              LogicalResourceId: "otherPool",
              PhysicalResourceId: "us-east-2_OTHERPOOL",
              ResourceType: "AWS::Cognito::UserPool",
            },
          },
          {
            ResourceChange: {
              Action: "Remove",
              LogicalResourceId: "clientSecret",
              PhysicalResourceId:
                "arn:aws:secretsmanager:us-east-2:123456789012:secret:sample-one-vdc-client-secret-AbCdEf",
              ResourceType: "AWS::SecretsManager::Secret",
            },
          },
          {
            ResourceChange: {
              Action: "Remove",
              LogicalResourceId: "serviceSecret",
              PhysicalResourceId:
                "arn:aws:secretsmanager:us-east-2:123456789012:secret:sample-one-vdc-service-client-secret-AbCdEf",
              ResourceType: "AWS::SecretsManager::Secret",
            },
          },
          {
            ResourceChange: {
              Action: "Remove",
              LogicalResourceId: "signingKey",
              PhysicalResourceId: "arn:aws:kms:us-east-2:123456789012:key/k1",
              ResourceType: "AWS::KMS::Key",
            },
          },
        ],
      },
      "us-east-2_TESTPOOL1",
    );

    assert.equal(allowed.has("pool"), true);
    assert.equal(allowed.has("clientSecret"), true);
    assert.equal(allowed.has("otherPool"), false);
    assert.equal(allowed.has("serviceSecret"), false);
    assert.equal(allowed.has("signingKey"), false);
  });

  test("removeUserPool refuses before Run 2, prompts for confirmation, deploys client modules before identity-provider, and preserves sso_* keys", async () => {
    const current = ideaVersion();
    const baseModules = [
      { module_id: "identity-provider", name: "identity-provider", type: "stack", status: "deployed", version: current },
      { module_id: "cluster-manager", name: "cluster-manager", type: "app", status: "deployed", version: current },
      { module_id: "vdc", name: "virtual-desktop-controller", type: "app", status: "deployed", version: current },
    ];
    const baseSettings: Record<string, unknown> = {
      "global-settings.module_sets.default.identity-provider.module_id": "identity-provider",
      "global-settings.module_sets.default.cluster-manager.module_id": "cluster-manager",
      "identity-provider.cognito.user_pool_id": "us-east-2_TESTPOOL1",
      "identity-provider.cognito.sso_enabled": true,
      "identity-provider.cognito.sso_idp_provider_type": "OIDC",
      "identity-provider.cognito.sso_oidc_issuer": "https://idp.example.invalid",
    };

    const makeHarness = (settings: Record<string, unknown>, confirmAnswer: boolean) => {
      const deployed: string[] = [];
      const deletedKeys: string[] = [];
      const lines: string[] = [];
      const writer: ConfigWriter = {
        syncModulesInDb: async () => {},
        syncClusterSettingsInDb: async () => {},
        setConfigEntry: async () => {},
        deleteConfigEntries: async (prefix) => {
          deletedKeys.push(prefix);
        },
      };
      return {
        deps: {
          scan: makeScanner("sample-one", settings, baseModules),
          out: (line: string) => lines.push(line),
          prompt: async () => confirmAnswer,
          configWriter: async () => writer,
        },
        deploy: async (moduleIds: readonly string[]) => {
          deployed.push(...moduleIds);
        },
        deployed,
        deletedKeys,
        lines,
      };
    };

    // Refused before Run 2 (token_issuer not set to idea).
    const pre = makeHarness(baseSettings, true);
    await assert.rejects(
      removeUserPool(pre.deps, { clusterName: "sample-one", awsRegion: "us-east-2", moduleSet: "default" }, pre.deploy),
      /not set to idea/,
    );
    assert.deepEqual(pre.deployed, []);

    // Declined confirmation changes nothing.
    const readySettings = { ...baseSettings, "identity-provider.token_issuer": "idea" };
    const declined = makeHarness(readySettings, false);
    await removeUserPool(declined.deps, { clusterName: "sample-one", awsRegion: "us-east-2", moduleSet: "default" }, declined.deploy);
    assert.deepEqual(declined.deployed, []);
    assert.ok(declined.lines.some((line) => line.includes("cancelled")));

    // The pool holds the only copy of the provider until it is copied out.
    const uncopied: Record<string, unknown> = { ...readySettings, "identity-provider.cognito.sso_enabled": true };
    delete uncopied["identity-provider.cognito.sso_oidc_issuer"];
    const blocked = makeHarness(uncopied, true);
    await assert.rejects(
      removeUserPool(blocked.deps, { clusterName: "sample-one", awsRegion: "us-east-2", moduleSet: "default" }, blocked.deploy),
      /only copy of the single sign-on provider/,
    );
    assert.deepEqual(blocked.deployed, []);

    // Confirmed removal deploys client modules before identity-provider and keeps sso_* keys.
    const confirmed = makeHarness(readySettings, true);
    await removeUserPool(confirmed.deps, { clusterName: "sample-one", awsRegion: "us-east-2", moduleSet: "default" }, confirmed.deploy);
    assert.deepEqual(confirmed.deployed, ["cluster-manager", "vdc", "identity-provider"]);
    assert.ok(confirmed.deletedKeys.includes("identity-provider.cognito.user_pool_id"));
    assert.ok(confirmed.deletedKeys.includes("identity-provider.cognito.sso_challenge_secret_arn"));
    // OIDC SSO settings must be preserved when the user pool is removed.
    for (const preserved of [
      "identity-provider.cognito.sso_enabled",
      "identity-provider.cognito.sso_idp_provider_type",
      "identity-provider.cognito.sso_idp_provider_name",
      "identity-provider.cognito.sso_client_id",
      "identity-provider.cognito.sso_client_secret",
      "identity-provider.cognito.sso_oidc_issuer",
    ]) {
      assert.equal(confirmed.deletedKeys.includes(preserved), false, `${preserved} must not be deleted`);
    }
  });
});

describe("local-sign-in CLI", () => {
  /** Creates LocalSignInDeps with an injectable ECS and exec stub. */
  function makeDeps(
    settings: Record<string, unknown> = {},
    overrides: Partial<LocalSignInDeps> = {},
  ): { deps: LocalSignInDeps; executed: string[]; lines: string[] } {
    const executed: string[] = [];
    const lines: string[] = [];
    const deps: LocalSignInDeps = {
      scan: makeScanner(
        "sample-one",
        {
          "global-settings.module_sets.default.cluster-manager.module_id": "cluster-manager",
          "ecs.cluster_name": "sample-one-ecs",
          "cluster-manager.asg_name": "sample-one-cluster-manager",
          "identity-provider.token_issuer": "idea",
          ...settings,
        },
        [],
      ),
      ecs: {
        listTasks: async () => ["arn:aws:ecs:us-east-2:123456789012:task/sample-one-ecs/abc123"],
        describeTasks: async () => [
          {
            taskArn: "arn:aws:ecs:us-east-2:123456789012:task/sample-one-ecs/abc123",
            lastStatus: "RUNNING",
            containers: [
              {
                name: "cluster-manager-container",
                managedAgents: [{ name: "ExecuteCommandAgent", lastStatus: "RUNNING" }],
              },
            ],
          },
        ],
      },
      execCommand: async (input) => {
        executed.push(input.command);
        return { exitCode: 0 };
      },
      now: () => Date.parse("2026-12-28T12:00:00.000Z"),
      sleep: async () => {},
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
      ...overrides,
    };
    return { deps, executed, lines };
  }

  test("rejects non-positive --hours before calling ECS", async () => {
    const { deps, executed } = makeDeps();
    await assert.rejects(
      openLocalSignIn(deps, { clusterName: "sample-one", awsRegion: "us-east-2", hours: 0 }),
      /more than 0/,
    );
    assert.deepEqual(executed, []);
  });

  test("open and close invoke accounts commands inside cluster-manager-container", async () => {
    const target = { clusterName: "sample-one", awsRegion: "us-east-2" };
    const opened = makeDeps({ "identity-provider.local_sign_in.open_until": Date.parse("2026-12-28T14:00:00.000Z") / 1000 });
    // the cluster manager's half: seal a password to the key in the command
    const marker = "Aa1!".repeat(4);
    const reads: string[] = [];
    const settings = (sealed: string) => makeDeps({
      "identity-provider.local_sign_in.open_until": Date.parse("2026-12-28T14:00:00.000Z") / 1000,
      "identity-provider.local_sign_in.sealed_password": sealed,
    }).deps.scan;
    opened.deps.scan = async (...input) => {
      const key = opened.executed[0]?.split("--public-key ")[1];
      if (key === undefined) return settings("")(...input);
      const { sharedKey, ciphertext } = encapsulate(createPublicKey({ key: Buffer.from(key, "base64url"), format: "der", type: "spki" }));
      const nonce = Buffer.alloc(12, 1);
      const cipher = createCipheriv("aes-256-gcm", sharedKey, nonce);
      const sealed = Buffer.concat([ciphertext, nonce, cipher.update(marker), cipher.final(), cipher.getAuthTag()]).toString("base64");
      // the first reads still see an earlier run's
      return settings(reads.length > 0 ? sealed : Buffer.alloc(1132, 7).toString("base64"))(...input);
    };
    opened.deps.sleep = async () => { reads.push("again"); };
    await openLocalSignIn(opened.deps, { ...target, hours: 2 });
    const closed = makeDeps();
    await closeLocalSignIn(closed.deps, target);
    assert.match(opened.executed[0]!, /^ideactl accounts open-local-sign-in --hours 2 --public-key [\w-]+$/);
    assert.deepEqual(closed.executed, ["ideactl accounts close-local-sign-in"]);
    assert.deepEqual(reads, ["again"]);
    assert.ok(opened.lines.at(-1)?.endsWith(marker));
    // a directory IDEA cannot write to keeps its own password: nothing to show
    const readonly = makeDeps();
    readonly.deps.scan = settings("directory");
    await openLocalSignIn(readonly.deps, { ...target, hours: 2 });
    assert.doesNotMatch(readonly.lines.join("\n"), /Password/);
    // ECS Exec exits 0 when the command inside failed; the setting is what says it worked
    await assert.rejects(openLocalSignIn(closed.deps, { ...target, hours: 2 }), /was not opened/);
    await assert.rejects(closeLocalSignIn(opened.deps, target), /still open/);
    assert.equal(
      firstSignInCommand({ clusterName: "sample-one", awsRegion: "us-east-2" }),
      "./idea-admin.sh local-sign-in open --hours 2 --cluster-name sample-one --aws-region us-east-2",
    );
  });

  test("status reports closed when absent and open with remaining time when in the future", async () => {
    const closed = makeDeps();
    await localSignInStatus(closed.deps, { clusterName: "sample-one", awsRegion: "us-east-2" });
    assert.match(closed.lines.join("\n"), /closed/i);

    const openUntilEpoch = Math.floor(Date.parse("2026-12-28T13:30:00.000Z") / 1000);
    const open = makeDeps({
      "identity-provider.local_sign_in.open_until": openUntilEpoch,
    });
    await localSignInStatus(open.deps, { clusterName: "sample-one", awsRegion: "us-east-2" });
    assert.match(open.lines.join("\n"), /open until 2026-12-28T13:30:00\.000Z \(1h 30m remaining\)/i);
  });

  test("names the exact missing IAM permission when ECS or SSM refuses the call", async () => {
    const deniedExec = makeDeps({}, {
      execCommand: async () => ({
        exitCode: 255,
        stderr: "An error occurred (AccessDeniedException) when calling the ExecuteCommand operation: User is not authorized to perform: ecs:ExecuteCommand",
      }),
    });
    await assert.rejects(
      openLocalSignIn(deniedExec.deps, { clusterName: "sample-one", awsRegion: "us-east-2", hours: 1 }),
      /Missing IAM permission ecs:ExecuteCommand/,
    );

    const deniedList = makeDeps({}, {
      ecs: {
        listTasks: async () => {
          throw new Error("AccessDeniedException: User is not authorized to perform: ecs:ListTasks");
        },
        describeTasks: async () => [],
      },
    });
    await assert.rejects(
      closeLocalSignIn(deniedList.deps, { clusterName: "sample-one", awsRegion: "us-east-2" }),
      /Missing IAM permission ecs:ListTasks/,
    );
  });
});

describe("SSO OIDC configuration on IDEA-signed clusters", () => {
  /** Creates SsoDeps configured for an IDEA-signed cluster with no user pool. */
  function makeSsoHarness(accounts: ClusterAccountSummary[]): {
    deps: SsoDeps;
    savedSettings: Record<string, unknown>;
    savedSecrets: Record<string, string>;
    lines: string[];
    getCognitoCalls: () => number;
  } {
    const savedSettings: Record<string, unknown> = {};
    const savedSecrets: Record<string, string> = {};
    const lines: string[] = [];
    let cognitoCalls = 0;

    const config = makeConfig({
      "global-settings.module_sets.default.identity-provider.module_id": "identity-provider",
      "cluster.cluster_name": "sample-one",
      "cluster.aws.region": "us-east-2",
      "cluster.load_balancers.external_alb.load_balancer_dns_name": "portal.example.invalid",
      "cluster-manager.server.web_resources_context_path": "/",
      "identity-provider.token_issuer": "idea",
    });

    const bumpCognito = async (): Promise<never> => {
      cognitoCalls += 1;
      throw new Error("Cognito must not be called on an IDEA-signed cluster");
    };
    const cognito: CognitoApi = {
      getIdentityProviderByIdentifier: bumpCognito,
      createIdentityProvider: bumpCognito,
      updateIdentityProvider: bumpCognito,
      createUserPoolClient: bumpCognito,
      updateUserPoolClient: bumpCognito,
      listUsers: bumpCognito,
      adminLinkProviderForUser: bumpCognito,
    };
    const secrets: SecretsApi = {
      describeSecret: async () => {
        const err = new Error("ResourceNotFoundException");
        err.name = "ResourceNotFoundException";
        throw err;
      },
      createSecret: async (input) => {
        const name = String(input.Name ?? "");
        savedSecrets[name] = String(input.SecretString ?? "");
        return { ARN: `arn:aws:secretsmanager:us-east-2:123456789012:secret:${name}` };
      },
      updateSecret: async (input) => {
        const name = String(input.SecretId ?? "");
        savedSecrets[name] = String(input.SecretString ?? "");
        return { ARN: `arn:aws:secretsmanager:us-east-2:123456789012:secret:${name}` };
      },
    };

    const deps: SsoDeps = {
      cognito,
      secrets,
      config,
      setConfigEntry: async (key, value) => {
        savedSettings[key] = value;
      },
      sleep: async () => {},
      out: (line) => lines.push(line),
      listAccounts: async () => accounts,
    };
    return { deps, savedSettings, savedSecrets, lines, getCognitoCalls: () => cognitoCalls };
  }

  test("refuses SAML in showIdpInfo and configureSso", async () => {
    const h = makeSsoHarness([]);
    assert.throws(() => showIdpInfo(h.deps.config, "SAML"), /SAML is not supported/i);
    await assert.rejects(
      configureSso(h.deps, {
        clusterName: "sample-one",
        providerName: "CorpSAML",
        providerType: "SAML",
        providerEmailAttribute: "email",
      }),
      /SAML is not supported/i,
    );
  });

  test("prints the portal redirect URL first and refuses without another enabled admin with an email", async () => {
    const h = makeSsoHarness([
      { username: "clusteradmin", email: "admin@example.invalid", sudo: true, enabled: true },
      { username: "ops", email: "", sudo: true, enabled: true },
    ]);

    await assert.rejects(
      configureSso(h.deps, {
        clusterName: "sample-one",
        providerName: "CorpOIDC",
        providerType: "OIDC",
        providerEmailAttribute: "email",
        oidcClientId: "client-1",
        oidcClientSecret: "secret-1",
        oidcIssuer: "https://idp.example.invalid",
      }),
      /accounts create-user/,
    );
    assert.ok(h.lines[0]?.includes("https://portal.example.invalid/sso/oauth2/callback"));
    assert.deepEqual(h.savedSettings, {});
    assert.equal(h.getCognitoCalls(), 0);
  });

  test("writes OIDC settings and secret without calling Cognito when another enabled admin has an email", async () => {
    const h = makeSsoHarness([
      { username: "clusteradmin", sudo: true, enabled: true },
      { username: "alice", email: "alice@example.invalid", sudo: true, enabled: true },
    ]);

    await configureSso(h.deps, {
      clusterName: "sample-one",
      providerName: "CorpOIDC",
      providerType: "OIDC",
      providerEmailAttribute: "email",
      oidcClientId: "client-1",
      oidcClientSecret: "secret-1",
      oidcIssuer: "https://idp.example.invalid",
    });

    assert.ok(h.lines[0]?.includes("https://portal.example.invalid/sso/oauth2/callback"));
    assert.equal(h.savedSettings["identity-provider.cognito.sso_enabled"], true);
    assert.equal(h.savedSettings["identity-provider.cognito.sso_idp_provider_type"], "OIDC");
    assert.equal(h.savedSettings["identity-provider.cognito.sso_idp_provider_name"], "CorpOIDC");
    assert.equal(h.savedSettings["identity-provider.cognito.sso_oidc_client_id"], "client-1");
    assert.equal(h.savedSettings["identity-provider.cognito.sso_client_id"], undefined);
    assert.equal(h.savedSettings["identity-provider.cognito.sso_oidc_issuer"], "https://idp.example.invalid");
    assert.equal(h.savedSecrets["sample-one-sso-oidc-client-secret"], "secret-1");
    assert.equal(h.getCognitoCalls(), 0);
  });

  test("copies the provider out of the user pool, issuer last, and refuses an incomplete one", async () => {
    const h = makeSsoHarness([]);
    const config = makeConfig({
      "global-settings.module_sets.default.identity-provider.module_id": "identity-provider",
      "identity-provider.cognito.sso_enabled": true,
      "identity-provider.cognito.user_pool_id": "us-east-2_TESTPOOL1",
      "identity-provider.cognito.sso_client_id": "pool-client",
    });
    const provider = (details: Record<string, string>) => ({
      ...h.deps,
      config,
      cognito: { ...h.deps.cognito, getIdentityProviderByIdentifier: async () => ({ IdentityProvider: { ProviderDetails: details } }) },
    });

    await assert.rejects(
      copySsoProvider(provider({ oidc_issuer: "https://idp.example.invalid", client_id: "client-1" }), "sample-one"),
      /no client_secret/,
    );
    assert.deepEqual(h.savedSettings, {});

    await copySsoProvider(provider({
      oidc_issuer: "https://idp.example.invalid",
      client_id: "client-1",
      client_secret: "secret-1",
      authorize_scopes: "openid email",
      token_url: "https://idp.example.invalid/token",
    }), "sample-one");
    assert.equal(h.savedSettings["identity-provider.cognito.sso_oidc_client_id"], "client-1");
    assert.equal(h.savedSettings["identity-provider.cognito.sso_oidc_token_url"], "https://idp.example.invalid/token");
    assert.match(String(h.savedSettings["identity-provider.cognito.sso_oidc_client_secret"]), /^arn:/);
    assert.equal("identity-provider.cognito.sso_client_id" in h.savedSettings, false);
    assert.equal(Object.keys(h.savedSettings).at(-1), "identity-provider.cognito.sso_oidc_issuer");
    assert.deepEqual(h.savedSecrets, { "sample-one-sso-oidc-client-secret": "secret-1" });
  });
});
