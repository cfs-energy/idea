/**
 * Backup-continuity assertions for the container cutover.
 *
 * Synthetic cases pin the two supported tag selectors; the sample cluster's shared storage
 * stack shows the file systems carry the cluster plan's tag.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";

import { App, Stack } from "aws-cdk-lib";
import * as backup from "aws-cdk-lib/aws-backup";
import * as iam from "aws-cdk-lib/aws-iam";
import { Template } from "aws-cdk-lib/assertions";

import { BackupPlan } from "../../src/cdk/constructs/backup.ts";
import {
  addBackupTags,
  IDEA_TAG_BACKUP_PLAN,
  makeContext,
  MODULE_CLUSTER,
} from "../../src/cdk/constructs/base.ts";
import { ClusterConfig } from "../../src/config/cluster-config.ts";
import type { SynthReads } from "../../src/cdk/synth-reads.ts";
import { buildStack as buildSharedStorageStack } from "../../src/cdk/stacks/shared-storage.ts";
import { cleanupWorkdirs, FIXTURE_CLUSTER, synthModuleStack } from "../support/ecs-harness.ts";

type Json = boolean | number | string | Json[] | JsonObject | null;
interface JsonObject {
  [key: string]: Json;
}

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const configTemplates = join(packageRoot, "resources", "config", "templates");
const clusterSettingsTemplate = join(configTemplates, "cluster", "settings.yml");
const vdcSettingsTemplate = join(configTemplates, "virtual-desktop-controller", "settings.yml");

const UNUSED_SYNTH_READS: SynthReads = {
  callerIdentity: async () => ({ account: "123456789012", arn: "synthetic-caller" }),
  describeDomain: async () => {
    throw new Error("addBackupTags does not read domain settings");
  },
  describeListener: async () => ({}),
  describeUserPool: async () => ({}),
  listServiceLinkedRoles: async () => [],
  egressNetwork: async () => ({ routeTables: [], natGateways: [], endpointServices: [] }),
  userPoolWebAcl: async () => ({}),
  clientTokenApiAvailable: async () => true,
};

/** Narrows a validated JSON value to a non-array object. */
function isJsonObject(value: Json): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads the backup selection tag key from a settings template. The value side
 * must stay `{{ cluster_name }}-{{ module_id }}` so the rendered selector
 * matches the plan name the stacks write.
 */
function selectionTagKey(templatePath: string): string {
  const text = readFileSync(templatePath, "utf8");
  const match = /Key=([^,\s]+),Value=\{\{\s*cluster_name\s*\}\}-\{\{\s*module_id\s*\}\}/.exec(text);
  if (match === null) {
    throw new Error(`${templatePath} does not declare the cluster-name module-id backup tag`);
  }
  return match[1];
}

/** Synthesizes one plan and selection from a template-declared selector key. */
function createSelection(planName: string, tagKey: string): Template {
  const app = new App();
  const stack = new Stack(app, "sample-cluster-cluster");
  const vault = new backup.BackupVault(stack, "backup-vault", {
    backupVaultName: "sample-cluster-cluster-backup-vault",
  });
  const role = new iam.Role(stack, "cluster-backup-role", {
    assumedBy: new iam.ServicePrincipal("backup.amazonaws.com"),
    roleName: "sample-cluster-cluster-backup-role-us-east-2",
  });

  new BackupPlan(stack, {
    backupPlanName: planName,
    backupPlanConfig: {
      rules: {
        default: {
          completion_window_minutes: 480,
          delete_after_days: 7,
          schedule_expression: "cron(0 5 * * ? *)",
          start_window_minutes: 60,
        },
      },
      selection: { tags: [`Key=${tagKey},Value=${planName}`] },
    },
    backupRole: role,
    backupVault: vault,
  });

  return Template.fromStack(stack);
}

/** Pins all rule and tag values emitted for one backup plan. */
function assertSelectorByValue(planName: string, tagKey: string): void {
  const template = createSelection(planName, tagKey);
  template.hasResourceProperties("AWS::Backup::BackupPlan", {
    BackupPlan: {
      BackupPlanName: planName,
      BackupPlanRule: [
        {
          CompletionWindowMinutes: 480,
          Lifecycle: { DeleteAfterDays: 7 },
          RuleName: "default",
          ScheduleExpression: "cron(0 5 * * ? *)",
          StartWindowMinutes: 60,
        },
      ],
    },
  });
  template.hasResourceProperties("AWS::Backup::BackupSelection", {
    BackupSelection: {
      ListOfTags: [
        {
          ConditionKey: IDEA_TAG_BACKUP_PLAN,
          ConditionType: "STRINGEQUALS",
          ConditionValue: planName,
        },
      ],
      SelectionName: `${planName}-selection`,
    },
  });
}

/** Finds a literal tag value in either standard or EFS tag properties. */
function tagValue(resource: JsonObject, tagKey: string): string | undefined {
  const properties = resource["Properties"];
  if (!isJsonObject(properties)) return undefined;
  // EFS uses FileSystemTags while the EC2 resources use Tags.
  const tags = properties["Tags"] ?? properties["FileSystemTags"];
  if (!Array.isArray(tags)) return undefined;

  for (const tag of tags) {
    if (!isJsonObject(tag) || tag["Key"] !== tagKey || typeof tag["Value"] !== "string") continue;
    return tag["Value"];
  }
  return undefined;
}

after(cleanupWorkdirs);

describe("backup continuity", () => {
  test("the cluster plan selects only the cluster infrastructure tag", () => {
    const tagKey = selectionTagKey(clusterSettingsTemplate);
    assert.equal(tagKey, IDEA_TAG_BACKUP_PLAN);
    assertSelectorByValue("sample-cluster-cluster", tagKey);
  });

  test("the VDI plan selects only the VDI host tag", () => {
    const tagKey = selectionTagKey(vdcSettingsTemplate);
    assert.equal(tagKey, IDEA_TAG_BACKUP_PLAN);
    assertSelectorByValue("sample-cluster-vdc", tagKey);
  });

  test("addBackupTags writes the cluster plan selector", () => {
    const app = new App();
    const stack = new Stack(app, "sample-cluster-cluster");
    const role = new iam.Role(stack, "tagged-role", {
      assumedBy: new iam.ServicePrincipal("backup.amazonaws.com"),
      roleName: "sample-cluster-tagged-role",
    });
    addBackupTags(
      makeContext({
        awsRegion: "us-east-2",
        config: new ClusterConfig([{ key: "cluster.cluster_name", value: "sample-cluster" }]),
        moduleId: MODULE_CLUSTER,
        releaseVersion: "0.0.0",
        synthReads: UNUSED_SYNTH_READS,
      }),
      role,
    );

    const template = Template.fromStack(stack).toJSON() as JsonObject;
    const resources = template["Resources"];
    if (!isJsonObject(resources)) throw new Error("tagged role stack has no Resources");
    const tagKey = selectionTagKey(clusterSettingsTemplate);
    let found = false;
    for (const resource of Object.values(resources)) {
      if (!isJsonObject(resource) || resource["Type"] !== "AWS::IAM::Role") continue;
      assert.equal(tagValue(resource, tagKey), `sample-cluster-${MODULE_CLUSTER}`);
      found = true;
    }
    assert.ok(found, "tagged role");
  });

  test("the shared file systems carry the cluster plan selector", async () => {
    const template = (await synthModuleStack({
      moduleId: "shared-storage",
      moduleName: "shared-storage",
      stackBuilder: buildSharedStorageStack,
    })) as JsonObject;
    const resources = template["Resources"];
    if (!isJsonObject(resources)) throw new Error("shared storage stack has no Resources");
    const fileSystems = Object.values(resources).filter(
      (resource): resource is JsonObject => isJsonObject(resource) && resource["Type"] === "AWS::EFS::FileSystem",
    );
    assert.equal(fileSystems.length, 2);
    for (const fileSystem of fileSystems) {
      assert.equal(tagValue(fileSystem, IDEA_TAG_BACKUP_PLAN), `${FIXTURE_CLUSTER}-cluster`);
    }
  });
});
