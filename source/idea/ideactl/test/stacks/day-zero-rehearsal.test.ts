/**
 * The fresh container-cluster rehearsal is a single offline command.
 *
 * The fixture carries the same values-file request as an operator and contains
 * no captured account state. The IAM service-linked-role check stays blocked,
 * which proves the rehearsal reports an account-only read instead of inventing
 * its result.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";


import { rehearseDayZero, validateDeploymentDependencies } from "../../tools/day-zero/rehearse.ts";
import { firstSignInCommand } from "../../src/cli/commands/local-sign-in.ts";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const REHEARSAL = join(PKG, "tools/day-zero/rehearse.ts");
const VALUES = join(PKG, "test/stacks/day-zero-new-cluster.values.yml");

test("the new container-cluster rehearsal checks the generated deployment order offline", () => {
  const result = spawnSync(process.execPath, [REHEARSAL, "--values-file", VALUES], {
    cwd: PKG,
    encoding: "utf8",
  });

  const diagnostic = result.stdout.length > 0 ? result.stdout : result.stderr;
  assert.equal(result.status, 0, diagnostic);
  assert.match(result.stdout, /^INSTALL_INTENT containers=true$/m);
  assert.match(result.stdout, /^GENERATED_STATE valid$/m);
  assert.match(
    result.stdout,
    /^ORDER cluster -> analytics -> identity-provider -> directoryservice -> metrics -> shared-storage -> ecs -> cluster-manager -> scheduler -> vdc -> bastion-host$/m,
  );
  assert.equal((result.stdout.match(/^STACK /gm) ?? []).length, 11);
  assert.match(result.stdout, /^STACK cluster SYNTHESIZED /m);
  assert.match(result.stdout, /^STACK ecs SYNTHESIZED /m);
  assert.match(result.stdout, /^CREATE_PATH cluster new VPC emitted when use_existing_vpc=false$/m);
  assert.match(result.stdout, /^DEPENDENCY_CHECK all observed stack setting sources precede their consumers$/m);
  assert.match(result.stdout, /^STACK analytics BLOCKED /m);
  assert.match(result.stdout, /^OFFLINE_BLOCK analytics: live read required: SynthReadMiss: iam:ListRoles:/m);
  assert.match(result.stdout, /^RESULT no ordering or missing-value problems found$/m);
});

test("the ordering check rejects a setting source deployed after its consumer", () => {
  const problems = validateDeploymentDependencies({
    deploymentOrder: ["consumer", "provider"],
    stacks: [
      {
        moduleId: "consumer",
        moduleName: "consumer",
        status: "SYNTHESIZED",
        reads: ["provider.setting"],
        priorSettingSources: ["provider"],
        publishedSettings: [],
        freshResourceChecks: [],
      },
      {
        moduleId: "provider",
        moduleName: "provider",
        status: "SYNTHESIZED",
        reads: [],
        priorSettingSources: [],
        publishedSettings: ["provider.setting"],
        freshResourceChecks: [],
      },
    ],
  });

  assert.deepEqual(problems, ["consumer: setting source provider is not deployed before its consumer"]);
});

test("the shipped sample rehearses without the retired enable_ecs switch", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "idea-sample-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sample = readFileSync(join(PKG, "resources/config/values.yml"), "utf8");
  // Select the application modules for this rehearsal, as an operator does at install time.
  const valuesFile = join(directory, "values.yml");
  writeFileSync(valuesFile, sample.replace('enabled_modules: []', 'enabled_modules: [scheduler, virtual-desktop-controller, bastion-host]'));
  const result = spawnSync(process.execPath, [REHEARSAL, "--values-file", valuesFile], {
    cwd: PKG,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^INSTALL_INTENT containers=true$/m);
  assert.match(result.stdout, /^GENERATED_STATE valid$/m);
  assert.match(result.stdout, /^STACK ecs SYNTHESIZED /m);
});

test("day-zero IDEA sign-in bootstrap rehearses without administrator_email or Cognito", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "idea-no-cognito-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sample = readFileSync(join(PKG, "resources/config/values.yml"), "utf8");
  // Omit administrator_email completely and enable scheduler + vdc + bastion-host.
  const withoutEmail = sample
    .replace(/^administrator_email:.*\n/m, "")
    .replace("enabled_modules: []", "enabled_modules: [scheduler, virtual-desktop-controller, bastion-host]");
  const valuesFile = join(directory, "values.yml");
  writeFileSync(valuesFile, withoutEmail);

  const workDir = join(directory, "work");
  const report = await rehearseDayZero({ valuesFile, workDir, keepWorkDir: true, completeReads: true });
  assert.deepEqual(report.generatedStateProblems, []);
  assert.deepEqual(report.problems, []);
  assert.deepEqual(report.dependencyProblems, []);

  // Every synthesized stack template must contain zero AWS::Cognito::* resources.
  const stackTemplates: Array<{ name: string; resources: Record<string, { Type: string; Properties?: Record<string, unknown> }> }> = [];
  for (const entry of readdirSync(workDir)) {
    if (!entry.startsWith("cdk.out.")) continue;
    const outDir = join(workDir, entry);
    for (const file of readdirSync(outDir)) {
      if (!file.endsWith(".template.json")) continue;
      const parsed = JSON.parse(readFileSync(join(outDir, file), "utf8")) as {
        Resources?: Record<string, { Type: string; Properties?: Record<string, unknown> }>;
      };
      const resources = parsed.Resources ?? {};
      stackTemplates.push({ name: file, resources });
      const cognitoTypes = Object.values(resources)
        .map((resource) => resource.Type)
        .filter((type) => type.startsWith("AWS::Cognito::"));
      assert.deepEqual(cognitoTypes, [], `${file} must not declare Cognito resources`);
    }
  }
  assert.ok(stackTemplates.length >= 10, `expected at least 10 synthesized stack templates, got ${stackTemplates.length}`);

  // identity-provider publishes signing_key_arn, issuer, public_keys, and token_issuer=idea.
  const idp = report.stacks.find((stack) => stack.moduleId === "identity-provider");
  assert.ok(idp);
  assert.ok(idp.publishedSettings.includes("identity-provider.idea.signing_key_arn"));
  assert.ok(idp.publishedSettings.includes("identity-provider.idea.issuer"));
  assert.ok(idp.publishedSettings.includes("identity-provider.idea.public_keys"));

  // scheduler and vdc publish standalone service client settings + scopes.
  for (const moduleId of ["scheduler", "vdc"]) {
    const stack = report.stacks.find((entry) => entry.moduleId === moduleId);
    assert.ok(stack, moduleId);
    assert.ok(stack.publishedSettings.includes(`${moduleId}.service_client_id`), moduleId);
    assert.ok(stack.publishedSettings.includes(`${moduleId}.service_client_secret`), moduleId);
    assert.ok(stack.publishedSettings.includes(`${moduleId}.service_client_scopes`), moduleId);
  }

  // vdc dcv-broker-container carries IDEA_ISSUER and IDEA_INTERNAL_ALB_CERTIFICATE_PEM, never IDEA_COGNITO_PROVIDER_URL.
  const vdcTemplate = stackTemplates.find((entry) => entry.name.includes("-vdc."));
  assert.ok(vdcTemplate);
  const brokerTaskDef = Object.values(vdcTemplate.resources).find(
    (resource) =>
      resource.Type === "AWS::ECS::TaskDefinition" &&
      JSON.stringify(resource.Properties ?? {}).includes("dcv-broker-container"),
  );
  assert.ok(brokerTaskDef);
  const brokerJson = JSON.stringify(brokerTaskDef.Properties ?? {});
  assert.match(brokerJson, /IDEA_ISSUER/);
  assert.match(brokerJson, /IDEA_INTERNAL_ALB_CERTIFICATE_PEM/);
  assert.doesNotMatch(brokerJson, /IDEA_COGNITO_PROVIDER_URL/);

  // First-sign-in command formats cleanly for the rehearsed cluster.
  assert.match(
    firstSignInCommand({ clusterName: report.clusterName, awsRegion: "us-east-2" }),
    /^\.\/idea-admin\.sh local-sign-in open --hours 2 --cluster-name /,
  );
});
