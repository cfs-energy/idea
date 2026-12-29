/**
 * Upgrade an existing cluster by applying the administrator's ordered upgrade
 * sequence. Each external operation is injected so callers can replay it.
 */

import { refuseLustreSharedStorage } from "../../config/values.ts";
import { WIDE_BROKER_CLIENT_RULE } from "../../cdk/broker-rules.ts";
import { EXTERNAL_TLS_POLICY, RETIRED_EXTERNAL_TLS_POLICIES, RETIRED_TLS_POLICIES, TLS_POLICY } from "../../cdk/tls-policy.ts";
import { refreshHostsCommand } from "../host-pool.ts";
import { createLiveRemainingOperatorDeps, liveContainerHosts } from "../live-operator-adapters.ts";
import { copySsoProvider } from "./sso.ts";
import { clusterArguments, removeUserPoolDomain } from "../user-pool-domain.ts";
import { IDEA_MIGRATION_KEY, SSO_CALLBACK_CONFIRMED_KEY, TOKEN_ISSUER_KEY } from "../../config/user-pool-access.ts";

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { Command } from "commander";
import { EnvHttpProxyAgent, fetch as registryFetch, type Dispatcher, type RequestInit as RegistryRequestInit } from "undici";

import { ClusterConfigError, GeneralException, type ModuleInfo } from "../../config/cluster-config.ts";
import {
  convertConfigToKeyValuePairs,
  generateConfigFromTemplates,
  readModulesFromFiles,
  type ConfigEntry,
} from "../../config/generator.ts";
import { loadRegionAmiConfig, resolveRegionAmi, type RegionsConfig } from "../../config/region-ami.ts";
import { planDesktopAllowList } from "../../config/desktop-instance-types.ts";
import {
  compareUpgradeDrift,
  isLiveModuleSetRow,
  isOperatorSource,
  isTemplateDefaultKey,
  VALUES_OWNED_KEYS,
  renderUpgradeDrift,
  type CurrentConfigRow,
  type StackSettingsPlan,
  type UpgradeDriftInput,
  type UpgradeDriftReport,
} from "../../config/upgrade-drift.ts";
import { loadValuesFile, SUNSET_BASEOS } from "../../config/values.ts";
import { vpcEndpointsFor } from "../../config/vpc-endpoints.ts";
import { ideaVersion } from "../../version.ts";
import { awsClientOptions, type AwsClientOptions } from "../aws-client-options.ts";
import { ExitWithCode, VALUES_FILE_S3_KEY, valuesFilePath, type Deps } from "../cdk-invoker.ts";
import { DEFAULT_MAX_PARALLEL, DeploymentHelper, refuseAnalyticsAheadOfServices, refuseLustreAppsOrData, type StackTiming } from "../deployment-helper.ts";
import { compareIdeaRelease, upgradeFloorRefusal, HOST_CONTROL_PLANE_REFUSAL, RECOVERY_COMMAND } from "../upgrade-floor.ts";
import {
  buildTree,
  renderTable,
  toYaml,
  type ConfigDriftPreviewDeps,
  type ConfigUpgradePreviewOptions,
} from "./config.ts";
import { asBoolFlag } from "./deploy.ts";
import { liveClusterHealth, registerVerifyClusterCommand, SETTLE_LIMIT_MS, verifyCluster, type ClusterHealthApi } from "./verify-cluster.ts";

export const EOL_BASE_OS: Readonly<Record<string, string>> = {
  amazonlinux2: "amazonlinux2023",
};

export const UPGRADE_BASE_OS: readonly string[] = [
  "amazonlinux2023",
  "rhel8",
  "rhel9",
  "rhel10",
  "rocky8",
  "rocky9",
  "rocky10",
];

const ECS_MODULE = "ecs";

/** One effective ECS account setting returned by the pre-flight reader. */
export interface EcsAccountSetting {
  name: string;
  value: string;
}

/** Read-only ECS account settings required before an ECS deployment. */
export interface EcsAccountSettingsApi {
  listAccountSettings(input: {
    awsProfile?: string;
    awsRegion: string;
    effectiveSettings: true;
    name: "awsvpcTrunking";
  }): Promise<EcsAccountSetting[]>;
}

/** The injected dependencies used by the ECS trunking pre-flight. */
export interface EcsTrunkingPreflightDeps {
  out?: (line: string) => void;
  accountId(): Promise<string>;
  ecsAccountSettings?: EcsAccountSettingsApi;
  err(line: string): void;
}

/** The operator-selected values needed to print the remediation command. */
export interface EcsTrunkingPreflightOptions {
  awsProfile?: string;
  awsRegion: string;
}

/**
 * Builds the one-time operator command for the account-wide ECS prerequisite.
 */
export function awsvpcTrunkingCommand(options: EcsTrunkingPreflightOptions): string {
  return [
    "aws",
    "ecs",
    "put-account-setting-default",
    "--name",
    "awsvpcTrunking",
    "--value",
    "enabled",
    "--region",
    options.awsRegion,
    ...(options.awsProfile === undefined ? [] : ["--profile", options.awsProfile]),
  ].join(" ");
}

/** Client options for the live upgrade readers, with the operator's profile bound. */
export async function upgradeLiveClientOptions(
  awsRegion: string,
  awsProfile?: string,
): Promise<AwsClientOptions> {
  return awsClientOptions(awsRegion, awsProfile);
}

/**
 * Refuses an ECS deployment until the account's effective task ENI trunking
 * setting is enabled. This check reads account state only.
 */
export async function checkAwsvpcTrunking(
  deps: EcsTrunkingPreflightDeps,
  options: EcsTrunkingPreflightOptions,
): Promise<void> {
  if (deps.ecsAccountSettings === undefined) {
    throw new GeneralException("ECS account-settings reader is required for the awsvpcTrunking pre-flight");
  }
  const [account, settings] = await Promise.all([
    deps.accountId(),
    deps.ecsAccountSettings.listAccountSettings({
      // Read the account the rest of the run will deploy into, which a named profile selects.
      ...(options.awsProfile === undefined ? {} : { awsProfile: options.awsProfile }),
      awsRegion: options.awsRegion,
      effectiveSettings: true,
      name: "awsvpcTrunking",
    }),
  ]);
  const enabled = settings.some((setting) => setting.name === "awsvpcTrunking" && setting.value === "enabled");
  if (enabled) {
    deps.out?.(`ECS awsvpcTrunking is enabled for account ${account} in ${options.awsRegion}.`);
    return;
  }

  deps.err(
    `ECS awsvpcTrunking is not enabled for account ${account} in ${options.awsRegion}. Without it, an m7g.large host of the planned size fits only two tasks, so placement silently starves.`,
  );
  deps.err("Run this once for the account, then repeat the deploy:");
  deps.err(awsvpcTrunkingCommand(options));
  throw new ExitWithCode(1);
}

const MODULE_HOST_INSTANCE_TYPE = "m7i.large";
const MODULE_HOST_INSTANCE_TYPE_OLD = "m6i.large";
const OPENSEARCH_DATA_NODE_INSTANCE_TYPE = "m7g.large.search";
const OPENSEARCH_DATA_NODE_INSTANCE_TYPE_OLD = "m5.large.search";
// 26.11.1 collects Cost Explorer spend once a day; earlier releases installed six hours.
const COST_INTERVAL_HOURS = 24;
const COST_INTERVAL_HOURS_OLD = 6;
// Cost Explorer posted the first of the month's tax after a three-day window had moved past it.
const COST_LOOKBACK_DAYS = 7;
const COST_LOOKBACK_DAYS_OLD = 3;
const COMPUTE_IMAGE_PREFIX = ["idea", "compute", "node", ""].join("-");

const AMI_UPDATE_KEYS: Readonly<Record<string, ReadonlyArray<readonly [string, string]>>> = {
  directoryservice: [["base_os", "instance_ami"]],
  scheduler: [["compute_node_os", "compute_node_ami"]],
};

const HOST_INSTANCE_TYPE_KEYS: Readonly<Record<string, readonly string[]>> = {
  directoryservice: ["instance_type"],
};

export interface InstanceImage {
  ImageId?: string;
  Name?: string;
  CreationDate?: string;
}

export interface UpgradeEc2Api {
  describeImages(input: { awsRegion: string; imageIds: string[] }): Promise<InstanceImage[]>;
  describeInstanceTypeOfferings(input: { awsRegion: string; instanceType: string }): Promise<string[]>;
  describeInstanceAttribute(input: { awsRegion: string; instanceId: string }): Promise<boolean>;
  modifyInstanceAttribute(input: { awsRegion: string; instanceId: string; protected: boolean }): Promise<void>;
  createTags(input: { awsRegion: string; instanceId: string; value: string }): Promise<void>;
  deleteTags(input: { awsRegion: string; instanceId: string }): Promise<void>;
  describeLiveInstances(input: { awsRegion: string; instanceIds: string[]; tagKey?: string }): Promise<string[]>;
}

export interface UpgradeCloudFormationApi {
  listStackResources(input: {
    awsRegion: string;
    stackName: string;
    nextToken?: string;
  }): Promise<{ instanceIds: string[]; nextToken?: string }>;
}

export interface UpgradeOpenSearchApi {
  describeDomain(input: { awsRegion: string; domainName?: string }): Promise<{
    engineVersion?: string;
    serviceSoftwareOptions?: { newVersion?: string; updateAvailable?: boolean; updateStatus?: string };
  }>;
  listInstanceTypeDetails(input: { awsRegion: string; engineVersion?: string }): Promise<string[]>;
}

export interface EolSoftwareStackApi {
  setEnabled(input: { awsRegion: string; tableName: string; baseOs: string; stackId: string; enabled: boolean }): Promise<void>;
  delete(input: { awsRegion: string; tableName: string; baseOs: string; stackId: string }): Promise<void>;
}

export interface UpgradeDeploymentOptions {
  refreshHosts?: boolean;
  hostPoolRerunCommand?: string;
  clusterName: string;
  awsRegion: string;
  awsProfile?: string;
  terminationProtection: boolean;
  deploymentId?: string;
  forceBuildBootstrap: boolean;
  rollback: boolean;
  optimizeDeployment: boolean;
  moduleSet: string;
  allModules: boolean;
  moduleIds?: readonly string[];
  allowReplacement?: readonly string[];
  /** The prefix of the user pool domain the identity-provider deploy is to remove. */
  removeUserPoolDomain?: string;
  onStack?: (event: StackTiming) => void;
  serial?: boolean;
  maxParallel?: number;
}

export interface ContainerHost {
  attributes?: Record<string, string>;
  arn: string;
  instanceId: string;
  status: string;
  runningTasks: number;
  registeredAt?: string;
  /** false when the host's container agent is not connected: it takes no task */
  agentConnected?: boolean;
}

/** The container host group behind a cluster's capacity provider. */
export interface ContainerHostsApi {
  launchTemplateVersions(input: { awsRegion: string; awsProfile?: string; name: string }): Promise<{
    current: { id: string; version: string };
    instances: Array<{ instanceId: string; id?: string; version?: string }>;
  }>;
  /** The hosts whose system image is not the one the group's template resolves to now. */
  hostsOnOlderImage(input: { awsRegion: string; awsProfile?: string; name: string }): Promise<string[]>;
  /** The fstab lines one launch template version's user data mounts; undefined when it cannot be read. */
  launchTemplateMountLines(input: { awsRegion: string; awsProfile?: string; id: string; version: string }): Promise<string[] | undefined>;
  startInstanceRefresh(input: {
    awsRegion: string; awsProfile?: string; name: string; preferences: {
      MinHealthyPercentage: number; MaxHealthyPercentage?: number; InstanceWarmup: number; ScaleInProtectedInstances: "Refresh" | "Ignore" | "Wait";
    }
  }): Promise<string>;
  describeInstanceRefresh(input: { awsRegion: string; awsProfile?: string; name: string; id: string }): Promise<{
    status: string; percentageComplete?: number; reason?: string;
  }>;
  hostGroup(input: { awsRegion: string; awsProfile?: string; capacityProvider: string }): Promise<{ name: string; minSize: number; desiredCapacity: number; instanceIds: string[] }>;
  containerInstances(input: { awsRegion: string; awsProfile?: string; cluster: string }): Promise<ContainerHost[]>;
  drain(input: { awsRegion: string; awsProfile?: string; cluster: string; arn: string }): Promise<void>;
  /** Put a host back in service after a drain that could not empty it. */
  activate(input: { awsRegion: string; awsProfile?: string; cluster: string; arn: string }): Promise<void>;
  /** Poll until the host runs no tasks; false when the wait runs out. */
  waitUntilEmpty(input: { awsRegion: string; awsProfile?: string; cluster: string; arn: string; timeoutMs: number }): Promise<boolean>;
  /** Clear scale-in protection on the empty host and shrink the group so it is the one removed. */
  release(input: { awsRegion: string; awsProfile?: string; name: string; instanceId: string; desiredCapacity: number }): Promise<void>;
}

export interface UpgradeDeps extends ConfigDriftPreviewDeps {
  ec2: UpgradeEc2Api;
  containerHosts?: ContainerHostsApi;
  ecsAccountSettings?: EcsAccountSettingsApi;
  cloudFormation: UpgradeCloudFormationApi;
  openSearch: UpgradeOpenSearchApi;
  eolSoftwareStacks: EolSoftwareStackApi;
  deploy(options: UpgradeDeploymentOptions): Promise<void>;
  /** Copies the single sign-on provider's settings out of the user pool, before migration run 2. */
  copySsoProvider(options: Pick<UpgradeCommandOptions, "clusterName" | "awsRegion" | "awsProfile">): Promise<void>;
  /** The reads behind the end-of-upgrade verification; without it those lines read "not checked". */
  clusterHealth?: ClusterHealthApi;
  regionAmiConfig?: () => RegionsConfig;
  /** Whether the registry serves this tagged image; throws when the registry cannot say. */
  releaseImageExists?: (image: string) => Promise<boolean>;
  releaseImageDigest?: (image: string) => Promise<string | undefined>;
}

export interface UpgradeCommandOptions {
  refreshHosts?: boolean;
  clusterName: string;
  awsRegion: string;
  awsProfile?: string;
  terminationProtection?: string | boolean;
  keepBorrowedHosts?: boolean;
  deploymentId?: string;
  baseOs?: string;
  forceBuildBootstrap?: boolean;
  rollback?: boolean;
  optimizeDeployment?: boolean;
  moduleSet: string;
  force?: boolean;
  acceptConfigDrift?: boolean;
  skipGlobalSettingsUpdate?: boolean;
  skipReleaseImageCheck?: boolean;
  disableEolStacksInUse?: boolean;
  /** Run 1 of the Cognito-to-IDEA migration: deploy dual-token verification while Cognito still issues tokens. */
  migrationMode?: boolean;
  modules?: readonly string[];
  allowReplacement?: string[];
  serial?: boolean;
  maxParallel?: string | number;
}

interface EolStack {
  stackId: string;
  baseOs: string;
  name: string;
  architecture: string;
}

interface EolSession {
  stackId: string;
  baseOs: string;
  sessionId: string;
  owner: string;
  name: string;
}

interface EolPlan {
  tableName: string;
  sessions: EolSession[];
  toDelete: EolStack[];
  toDisable: EolStack[];
}

interface ClearedInstance {
  stackName: string;
  instanceId: string;
}

function valueAsString(value: unknown, defaultValue = ""): string {
  return typeof value === "string" && value !== "" ? value : defaultValue;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function toModuleInfo(row: Record<string, unknown>): ModuleInfo | undefined {
  const moduleId = valueAsString(row["module_id"]);
  const name = valueAsString(row["name"]);
  const type = valueAsString(row["type"]);
  return moduleId === "" || name === "" || type === "" ? undefined : { ...row, module_id: moduleId, name, type };
}

/** Deployed modules not on this release. A config module (global-settings) has no stack, so its row never carries a version. */
function modulesBehindRelease(modules: readonly ModuleInfo[]): ModuleInfo[] {
  return modules.filter((module) => module.type !== "config" && module.status === "deployed" && module.version !== ideaVersion());
}

function settingString(rows: readonly Record<string, unknown>[], key: string): string | undefined {
  const value = rows.find((entry) => entry["key"] === key)?.["value"];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * Give back the host the upgrade borrowed. Services roll with more tasks than they keep, so the
 * host group grows past its minimum; managed scaling only removes an empty host and nothing moves
 * tasks off one by itself. Drain the newest extra host, wait for it to empty, then shrink the group
 * with that host unprotected so it is the one removed.
 */
export async function returnBorrowedHosts(
  deps: UpgradeDeps,
  options: Pick<UpgradeCommandOptions, "clusterName" | "awsRegion" | "awsProfile">,
  rows?: readonly Record<string, unknown>[],
): Promise<void> {
  const hostsApi = deps.containerHosts;
  if (hostsApi === undefined) return;
  const settings = rows ?? await scanAll(deps, `${options.clusterName}.cluster-settings`);
  const cluster = settingString(settings, "ecs.cluster_name");
  const capacityProvider = settingString(settings, "ecs.capacity_provider");
  if (cluster === undefined || capacityProvider === undefined) return;
  const group = await hostsApi.hostGroup({ awsRegion: options.awsRegion, awsProfile: options.awsProfile, capacityProvider });
  const extra = group.instanceIds.length - group.minSize;
  if (extra <= 0) {
    deps.out(`Host group ${group.name} holds ${group.instanceIds.length} hosts at its minimum; nothing to return`);
    return;
  }
  const hosts = (await hostsApi.containerInstances({ awsRegion: options.awsRegion, awsProfile: options.awsProfile, cluster }))
    .filter((host) => host.status === "ACTIVE" && group.instanceIds.includes(host.instanceId))
    .sort((a, b) => (b.registeredAt ?? "").localeCompare(a.registeredAt ?? "") || a.runningTasks - b.runningTasks);
  let desired = group.instanceIds.length;
  for (const host of hosts.slice(0, extra)) {
    deps.out(`Returning borrowed host ${host.instanceId} (${host.runningTasks} tasks): draining`);
    await hostsApi.drain({ awsRegion: options.awsRegion, awsProfile: options.awsProfile, cluster, arn: host.arn });
    const empty = await hostsApi.waitUntilEmpty({ awsRegion: options.awsRegion, awsProfile: options.awsProfile, cluster, arn: host.arn, timeoutMs: 15 * 60_000 });
    if (!empty) {
      await hostsApi.activate({ awsRegion: options.awsRegion, awsProfile: options.awsProfile, cluster, arn: host.arn });
      deps.out(`warning: ${host.instanceId} still ran tasks after 15 minutes and is back in service; its tasks found no room elsewhere. Run return-hosts later.`);
      return;
    }
    desired -= 1;
    await hostsApi.release({ awsRegion: options.awsRegion, awsProfile: options.awsProfile, name: group.name, instanceId: host.instanceId, desiredCapacity: desired });
    deps.out(`Returned ${host.instanceId}; host group ${group.name} desired capacity is now ${desired}`);
  }
}

async function scanAll(deps: Deps, tableName: string): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await deps.scan({ TableName: tableName, ExclusiveStartKey: startKey, ConsistentRead: true });
    rows.push(...(page.Items ?? []));
    startKey = page.LastEvaluatedKey;
  } while (startKey !== undefined);
  return rows;
}

async function scanModuleTable(deps: Deps, tableName: string): Promise<Array<Record<string, unknown>>> {
  try {
    return await scanAll(deps, tableName);
  } catch (error) {
    if ((error as { name?: string }).name === "ResourceNotFoundException") return [];
    throw error;
  }
}

async function clusterModules(deps: Deps, clusterName: string): Promise<ModuleInfo[]> {
  const result: ModuleInfo[] = [];
  for (const row of await scanAll(deps, `${clusterName}.modules`)) {
    const module = toModuleInfo(row);
    if (module === undefined) throw new ClusterConfigError("Malformed module row; repair the module inventory before upgrading");
    result.push(module);
  }
  return result;
}

function describeStack(stack: EolStack): string {
  return `${stack.stackId} (${stack.name}, ${stack.architecture})`;
}

async function findEolReferences(deps: UpgradeDeps, clusterName: string): Promise<string[]> {
  const findings: string[] = [];
  for (const entry of await scanAll(deps, `${clusterName}.cluster-settings`)) {
    const key = valueAsString(entry["key"]);
    const value = valueAsString(entry["value"]);
    if ((key.endsWith("base_os") || key.endsWith("compute_node_os")) && EOL_BASE_OS[value] !== undefined) {
      findings.push(`cluster setting ${key} = ${value}`);
    }
  }
  for (const module of await clusterModules(deps, clusterName)) {
    if (module.name !== "scheduler") continue;
    for (const row of await scanModuleTable(deps, `${clusterName}.${module.module_id}.queue-profiles`)) {
      const baseOs = valueAsString(row["param_base_os"]);
      if (EOL_BASE_OS[baseOs] !== undefined) {
        findings.push(`HPC queue profile ${valueAsString(row["queue_profile_name"], "<unnamed>")} = ${baseOs}`);
      }
    }
  }
  return findings;
}

async function findSunsetSoftwareStacks(
  deps: UpgradeDeps,
  clusterName: string,
  modules?: readonly ModuleInfo[],
): Promise<EolStack[]> {
  const affected: EolStack[] = [];
  for (const module of modules ?? await clusterModules(deps, clusterName)) {
    if (module.name !== "virtual-desktop-controller") continue;
    const tableName = `${clusterName}.${module.module_id}.controller.software-stacks`;
    for (const row of await scanModuleTable(deps, tableName)) {
      const baseOs = valueAsString(row["base_os"]);
      if (SUNSET_BASEOS[baseOs] === undefined) continue;
      if (row["enabled"] === false) continue;
      if (row["allow_sunset_os"] === true) continue;
      affected.push({
        stackId: valueAsString(row["stack_id"]),
        baseOs,
        name: valueAsString(row["name"], "<unnamed>"),
        architecture: valueAsString(row["architecture"], "<unknown>"),
      });
    }
  }
  return affected;
}

function formatSunsetStacksNotice(stacks: readonly EolStack[]): string[] {
  if (stacks.length === 0) return [];
  const list = stacks
    .map((stack) => `${stack.name} (${stack.stackId}, ${stack.baseOs} -> ${SUNSET_BASEOS[stack.baseOs]})`)
    .join(", ");
  return [
    `${stacks.length} enabled software stack(s) use a Base OS being retired and will stop accepting new desktops: ${list}. Existing desktops are unaffected. To allow new desktops on a stack, open Software stacks in the portal and choose Actions -> Allow new desktops, or edit the stack.`,
  ];
}

async function planEolSoftwareStacks(deps: UpgradeDeps, clusterName: string): Promise<EolPlan[]> {
  const plans: EolPlan[] = [];
  for (const module of await clusterModules(deps, clusterName)) {
    if (module.name !== "virtual-desktop-controller") continue;
    const tableName = `${clusterName}.${module.module_id}.controller.software-stacks`;
    const eolStacks = (await scanModuleTable(deps, tableName))
      .filter((row) => EOL_BASE_OS[valueAsString(row["base_os"])] !== undefined)
      .map((row) => ({
        stackId: valueAsString(row["stack_id"]),
        baseOs: valueAsString(row["base_os"]),
        name: valueAsString(row["name"], "<unnamed>"),
        architecture: valueAsString(row["architecture"], "<unknown>"),
      }));
    if (eolStacks.length === 0) continue;

    const ids = new Set(eolStacks.map((stack) => stack.stackId));
    const sessions: EolSession[] = [];
    for (const row of await scanModuleTable(deps, `${clusterName}.${module.module_id}.controller.user-sessions`)) {
      if (valueAsString(row["state"]).toUpperCase() === "DELETED") continue;
      const softwareStack = asRecord(row["software_stack"]);
      const stackId = valueAsString(softwareStack["stack_id"]);
      const baseOs = valueAsString(softwareStack["base_os"]) || valueAsString(row["base_os"]);
      if (ids.has(stackId) || EOL_BASE_OS[baseOs] !== undefined) {
        sessions.push({
          stackId,
          baseOs,
          sessionId: valueAsString(row["idea_session_id"], "<unknown>"),
          owner: valueAsString(row["owner"], "<unknown>"),
          name: valueAsString(row["name"], "<unnamed>"),
        });
      }
    }

    const idsInUse = new Set(sessions.filter((session) => session.stackId !== "").map((session) => session.stackId));
    const baseOsInUse = new Set(sessions.filter((session) => session.stackId === "").map((session) => session.baseOs));
    plans.push({
      tableName,
      sessions,
      toDelete: eolStacks.filter((stack) => !idsInUse.has(stack.stackId) && !baseOsInUse.has(stack.baseOs)),
      toDisable: eolStacks.filter((stack) => idsInUse.has(stack.stackId) || baseOsInUse.has(stack.baseOs)),
    });
  }
  return plans;
}

async function checkEolBaseOs(
  deps: UpgradeDeps,
  options: UpgradeCommandOptions,
): Promise<EolPlan[]> {
  const findings = await findEolReferences(deps, options.clusterName);
  if (findings.length > 0) {
    deps.err("This cluster still references a Base OS that has reached end-of-life and is no longer supported by IDEA.");
    for (const finding of findings) deps.err(`  - ${finding}`);
    deps.err(`Move each to a supported Base OS first, for example: ideactl config set --cluster-name ${options.clusterName} --aws-region ${options.awsRegion} 'Key=scheduler.compute_node_os,Type=str,Value=amazonlinux2023' (queue profiles change in the portal's HPC queue settings). upgrade-cluster then sets the matching compute image.`);
    throw new ExitWithCode(1);
  }

  const plans = await planEolSoftwareStacks(deps, options.clusterName);
  const sessions = plans.flatMap((plan) => plan.sessions);
  if (sessions.length > 0 && options.disableEolStacksInUse !== true) {
    deps.err(`${sessions.length} virtual desktop session(s) still use a Base OS that has reached end-of-life. Nothing has been changed.`);
    for (const session of sessions) {
      deps.err(`  - session ${session.sessionId} owned by ${session.owner} on software stack ${session.stackId || session.baseOs}`);
    }
    deps.err("Delete these virtual desktops, then re-run upgrade-cluster.");
    throw new ExitWithCode(1);
  }

  for (const plan of plans) {
    for (const stack of plan.toDisable) deps.out(`will disable end-of-life eVDI software stack ${describeStack(stack)}`);
    for (const stack of plan.toDelete) deps.out(`will delete end-of-life eVDI software stack ${describeStack(stack)}`);
  }
  return plans;
}

async function applyEolSoftwareStacks(deps: UpgradeDeps, awsRegion: string, plans: EolPlan[]): Promise<void> {
  let disabled = 0;
  for (const plan of plans) {
    for (const stack of plan.toDisable) {
      await deps.eolSoftwareStacks.setEnabled({
        awsRegion,
        tableName: plan.tableName,
        baseOs: stack.baseOs,
        stackId: stack.stackId,
        enabled: false,
      });
      disabled += 1;
      const inUse = plan.sessions
        .filter((session) => session.stackId === stack.stackId || (session.stackId === "" && session.baseOs === stack.baseOs))
        .map((session) => `${session.owner} (${session.name})`)
        .join(", ");
      deps.out(`disabled end-of-life eVDI software stack ${describeStack(stack)}, still in use by ${inUse}`);
    }
    for (const stack of plan.toDelete) {
      await deps.eolSoftwareStacks.delete({
        awsRegion,
        tableName: plan.tableName,
        baseOs: stack.baseOs,
        stackId: stack.stackId,
      });
      deps.out(`deleted end-of-life eVDI software stack ${describeStack(stack)}`);
    }
  }
  if (disabled > 0) {
    deps.out(`${disabled} software stack(s) are disabled in DynamoDB but still read as enabled in the eVDI search index until it is reindexed.`);
  }
}

async function resolveUpgradeBaseOs(
  deps: UpgradeDeps,
  options: Pick<UpgradeCommandOptions, "clusterName" | "baseOs">,
): Promise<string> {
  let current: string[] = [];
  try {
    const settings = await scanAll(deps, `${options.clusterName}.cluster-settings`);
    const hostSettings = settings.filter((entry) => valueAsString(entry["key"]).endsWith(".base_os"));
    const defaults = hostSettings.length > 0 ? hostSettings : settings.filter((entry) => valueAsString(entry["key"]).endsWith(".compute_node_os"));
    current = [...new Set(defaults.map((entry) => valueAsString(entry["value"])).filter((value) => value !== ""))].sort();
  } catch (error) {
    if (options.baseOs === undefined || options.baseOs === "") {
      deps.err(`Could not read the cluster settings to determine the current Base OS: ${(error as Error).message}. Re-run with an explicit --base-os.`);
      throw new ExitWithCode(1);
    }
  }

  if (options.baseOs === undefined || options.baseOs === "") {
    if (current.length !== 1) {
      const found = current.length === 0 ? "no base_os setting found" : current.join(", ");
      deps.err(`Could not determine the Base OS this cluster runs from its settings (${found}). Re-run with an explicit --base-os to say which Base OS every module should use.`);
      throw new ExitWithCode(1);
    }
    const [baseOs] = current;
    deps.out(`No --base-os given: keeping the Base OS this cluster runs: ${baseOs}`);
    return baseOs;
  }

  if (current.length > 0 && !current.includes(options.baseOs)) {
    deps.out(`--base-os ${options.baseOs} changes this cluster from ${current.join(", ")}: every module is redeployed onto ${options.baseOs}.`);
  }
  return options.baseOs;
}

async function validateBaseOs(deps: UpgradeDeps, options: UpgradeCommandOptions, baseOs: string): Promise<void> {
  const replacement = EOL_BASE_OS[baseOs];
  if (replacement !== undefined) {
    deps.err(`Base OS ${baseOs} has reached end-of-life and is no longer supported by IDEA. Upgrade to ${replacement} instead.`);
    throw new ExitWithCode(1);
  }
  if (!UPGRADE_BASE_OS.includes(baseOs)) {
    deps.err(`Invalid base_os: ${baseOs}. Must be one of: ${UPGRADE_BASE_OS.join(", ")}`);
    throw new ExitWithCode(1);
  }
}

function backupDir(configDir: string, now: number): string {
  const date = new Date(now);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${configDir}.golden.${pad(date.getMonth() + 1)}${pad(date.getDate())}${date.getFullYear()}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

async function updateValuesBaseOs(deps: UpgradeDeps, options: UpgradeCommandOptions, baseOs: string): Promise<string> {
  const path = valuesFilePath(options.clusterName, options.awsRegion);
  if (existsSync(path)) {
    try {
      const bucket = (await scanAll(deps, `${options.clusterName}.cluster-settings`))
        .find((entry) => entry["key"] === "cluster.cluster_s3_bucket")?.["value"];
      if (typeof bucket === "string") {
        const remote = await deps.s3.getObject({ Bucket: bucket, Key: VALUES_FILE_S3_KEY });
        if (remote !== readFileSync(path, "utf8")) deps.out("warning: local values.yml differs from the copy in the cluster bucket.");
      }
    } catch (error) {
      deps.out(`warning: could not compare local values.yml with the cluster bucket: ${(error as Error).message}`);
    }
  } else {
    const bucket = (await scanAll(deps, `${options.clusterName}.cluster-settings`))
      .find((entry) => entry["key"] === "cluster.cluster_s3_bucket")?.["value"];
    if (typeof bucket !== "string" || bucket === "") throw new ClusterConfigError("cluster.cluster_s3_bucket is required to restore values.yml");
    deps.out(`values.yml not found at ${path}, restoring it from the cluster bucket ...`);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, await deps.s3.getObject({ Bucket: bucket, Key: VALUES_FILE_S3_KEY }));
  }

  const values = readFileSync(path, "utf8");
  const updated = values.replace(/^base_os:.*$/m, `base_os: ${baseOs}`);
  if (updated === values && !/^base_os:.*$/m.test(values)) {
    deps.err(`${path} has no base_os key, so the upgrade cannot set it to ${baseOs}.`);
    throw new ExitWithCode(1);
  }
  writeFileSync(path, updated);
  deps.out(`Successfully updated base_os to ${baseOs} in values.yml`);
  return path;
}

async function exportConfiguration(deps: UpgradeDeps, options: UpgradeCommandOptions, configDir: string): Promise<void> {
  const entries = await scanAll(deps, `${options.clusterName}.cluster-settings`);
  const modules = await clusterModules(deps, options.clusterName);
  const tree = buildTree(entries.map((entry) => ({ key: valueAsString(entry["key"]), value: entry["value"] })));
  mkdirSync(configDir, { recursive: true });
  const idea: { modules: Array<{ name: string; id: string; type: string; config_files: string[] }> } = { modules: [] };
  for (const module of modules) {
    const moduleDir = join(configDir, module.module_id);
    mkdirSync(moduleDir, { recursive: true });
    writeFileSync(join(moduleDir, "settings.yml"), toYaml(tree[module.module_id] ?? {}));
    idea.modules.push({ name: module.name, id: module.module_id, type: module.type, config_files: ["settings.yml"] });
  }
  writeFileSync(join(configDir, "idea.yml"), toYaml(idea));
}

/** `global-settings.module_sets.<set>.<module>.<field>` names a module; anything else does not. */
function moduleSetEntryModule(key: string): string | undefined {
  const parts = key.split(".");
  return parts[0] === "global-settings" && parts[1] === "module_sets" && parts.length >= 5 ? parts[3] : undefined;
}

/** The first release whose cluster-manager resolves the container module in its module table. */

// Global rows are rewritten in place so a running application never sees a missing row; the rows
// this release no longer generates are removed only once every stack has deployed and nothing
// running reads them. The writer deletes by prefix, so a key that prefixes another current key is
// left alone and named.
// A row the operator wrote (portal or command line) is the operator's, generated or not: a pin
// such as `package_config.efs_utils.commit` is set by hand and never by the template, and Phase 2
// keeps operator rows by the same rule.
async function removeObsoleteGlobalSettings(deps: UpgradeDeps, options: UpgradeCommandOptions, configDir: string): Promise<void> {
  if (!existsSync(join(configDir, "idea.yml"))) return;
  const generated = new Set(convertConfigToKeyValuePairs(configDir, "global-settings").map((entry) => entry.key));
  const rows = await scanAll(deps, `${options.clusterName}.cluster-settings`);
  const current = rows.map((row) => String(row["key"]));
  const operator = new Set(rows.filter((row) => isOperatorSource(row["source"])).map((row) => String(row["key"])));
  const notGenerated = current.filter((key) => key.startsWith("global-settings.") && !generated.has(key)).sort();
  const kept = notGenerated.filter((key) => operator.has(key));
  if (kept.length > 0) deps.out(`Operator values kept although no longer generated: ${kept.join(", ")}`);
  const otherSets = notGenerated.filter((key) => !operator.has(key) && isLiveModuleSetRow(key, generated));
  if (otherSets.length > 0) deps.out(`Module set rows kept for the cluster's other module sets: ${otherSets.join(", ")}`);
  const obsolete = notGenerated.filter((key) => !operator.has(key) && !otherSets.includes(key));
  if (obsolete.length === 0) return;
  const writer = await deps.configWriter({ clusterName: options.clusterName, awsRegion: options.awsRegion, awsProfile: options.awsProfile });
  for (const key of obsolete) {
    if (current.some((other) => other !== key && other.startsWith(key))) {
      deps.out(`${key} is no longer generated but prefixes another row; left in place`);
      continue;
    }
    await writer.deleteConfigEntries(key);
    deps.out(`removed ${key}: no longer generated by this release`);
  }
}

function maintenanceModuleId(entries: Array<Record<string, unknown>>, moduleSet: string): string {
  const key = `global-settings.module_sets.${moduleSet}.cluster-manager.module_id`;
  const id = entries.find((entry) => entry["key"] === key)?.["value"]
    ?? asRecord(entries.find((entry) => entry["key"] === "cluster.upgrade_module_set_owners")?.["value"])[key];
  if (typeof id !== "string" || id.trim() === "") throw new ClusterConfigError(`${key} is required`);
  return id;
}

async function backupAndUpdateGlobalSettings(deps: UpgradeDeps, options: UpgradeCommandOptions, modules: ModuleInfo[]): Promise<string> {
  const regionDir = join(valuesFilePath(options.clusterName, options.awsRegion), "..");
  const configDir = join(regionDir, "config");
  await exportConfiguration(deps, options, configDir);
  const golden = backupDir(configDir, deps.now());
  if (existsSync(golden)) rmSync(golden, { recursive: true });
  cpSync(configDir, golden, { recursive: true });
  deps.out(`Backup created successfully at ${golden}`);

  const values = loadValuesFile(join(regionDir, "values.yml"));
  generateConfigFromTemplates(values, configDir, { vpcEndpoints: await vpcEndpointsFor(deps, values, options.awsProfile) });
  const writer = await deps.configWriter({
    clusterName: options.clusterName,
    awsRegion: options.awsRegion,
    awsProfile: options.awsProfile,
  });
  const settings = await scanAll(deps, `${options.clusterName}.cluster-settings`);
  const ownerKey = `global-settings.module_sets.${options.moduleSet}.cluster-manager.module_id`;
  const ownerId = maintenanceModuleId(settings, options.moduleSet);
  const generated = convertConfigToKeyValuePairs(configDir, "global-settings");
  // Template defaults must not redirect a running application to a different module id.
  // Keeping its selected mapping also lets a retry find the durable baseline.
  const moduleIds = new Map(settings.filter((row) => moduleSetEntryModule(String(row["key"])) !== undefined && String(row["key"]).endsWith(".module_id"))
    .map((row) => [String(row["key"]), row["value"]]));
  const entries = generated.filter((entry) => entry.key !== ownerKey).map((entry) =>
    moduleIds.has(entry.key) ? { ...entry, value: moduleIds.get(entry.key) } : entry);
  entries.push({ key: ownerKey, value: ownerId });
  // Keep the maintenance owner durable across retries of older interrupted upgrades.
  const savedOwners = asRecord(settings.find((entry) => entry["key"] === "cluster.upgrade_module_set_owners")?.["value"]);
  const owners = { ...savedOwners, ...Object.fromEntries(settings.filter((entry) => valueAsString(entry["key"]).startsWith("global-settings.module_sets.") && valueAsString(entry["key"]).endsWith(".cluster-manager.module_id")).map((entry) => [String(entry["key"]), entry["value"]])) };
  await writer.setConfigEntry("cluster.upgrade_module_set_owners", owners);
  // A row written from the portal or the command line is the operator's: it keeps its value and
  // its marker. The template refreshes only rows it wrote itself or rows with no marker.
  const operatorRows = new Map(settings.filter((row) => isOperatorSource(row["source"])).map((row) => [String(row["key"]), row["value"]]));
  const kept = entries.filter((entry) => operatorRows.has(entry.key) && !isDeepStrictEqual(operatorRows.get(entry.key), entry.value)).map((entry) => entry.key);
  if (kept.length > 0) deps.out(`Operator values kept: ${kept.join(", ")}`);
  const refreshed = entries.filter((entry) => !operatorRows.has(entry.key));
  // Update rows in place. Running applications resolve module sets and global settings on
  // requests; deleting the prefix exposes missing configuration even when the rewrite succeeds.
  // Retain obsolete rows for old tasks and scoped upgrades that leave some modules untouched.
  await writer.syncClusterSettingsInDb(refreshed, true, 'template');
  return configDir;
}

async function syncFullConfiguration(
  deps: UpgradeDeps,
  options: UpgradeCommandOptions,
  configDir: string,
  modules: ModuleInfo[],
): Promise<void> {
  const writer = await deps.configWriter({
    clusterName: options.clusterName,
    awsRegion: options.awsRegion,
    awsProfile: options.awsProfile,
  });
  // A regenerated configuration can describe a module the table has no row for. The deployment
  // order reads the table, so an unregistered module is skipped while every other stack deploys.
  // Add-only: an existing row keeps its type, status, stack name and version.
  await writer.syncModulesInDb(
    readModulesFromFiles(configDir).map((module) => ({ id: module.id, name: module.name, type: module.type })),
  );
  const entries = convertConfigToKeyValuePairs(configDir).filter((entry) => entry.key !== TOKEN_ISSUER_KEY);
  // values-owned keys (ssh_client_ip) overwrite, so values.yml stays the source of truth
  await writer.syncClusterSettingsInDb(entries.filter((entry) => !VALUES_OWNED_KEYS.has(entry.key)), false, 'template');
  await writer.syncClusterSettingsInDb(entries.filter((entry) => VALUES_OWNED_KEYS.has(entry.key)), true, 'template');
}

export function buildAmiUpdateEntries(
  amiId: string,
  baseOs: string,
  modules: ModuleInfo[],
  keepKeys: ReadonlySet<string> = new Set(),
): Array<{ key: string; value: string }> {
  const entries: Array<{ key: string; value: string }> = [];
  for (const module of modules) {
    for (const [baseOsKey, amiKey] of AMI_UPDATE_KEYS[module.name] ?? []) {
      const keys = [`${module.module_id}.${baseOsKey}`, `${module.module_id}.${amiKey}`];
      if (keys.some((key) => keepKeys.has(key))) continue;
      entries.push({ key: keys[0] as string, value: baseOs }, { key: keys[1] as string, value: amiId });
    }
  }
  return entries;
}

export function keepBuiltComputeImage(current: InstanceImage | undefined, pinned = false): boolean {
  return pinned || current?.Name?.startsWith(COMPUTE_IMAGE_PREFIX) === true;
}

async function computeAmiKeepKeys(
  deps: UpgradeDeps,
  options: Pick<UpgradeCommandOptions, "awsRegion">,
  modules: ModuleInfo[],
  settings: readonly CurrentConfigRow[],
): Promise<Set<string>> {
  const kept = new Set<string>();
  for (const scheduler of modules.filter((module) => module.name === "scheduler")) {
    const current = settings.find((entry) => entry.key === `${scheduler.module_id}.compute_node_ami`)?.value;
    if (typeof current !== "string" || current === "") continue;
    const pinned = settings.find((entry) => entry.key === `${scheduler.module_id}.images.default_image_pinned`)?.value === true;
    let keep = pinned;
    if (!keep) {
      try {
        const images = await deps.ec2.describeImages({ awsRegion: options.awsRegion, imageIds: [current] });
        const image = images.find((entry) => entry.ImageId === current);
        // Missing metadata cannot establish that replacing a managed image is safe.
        keep = image === undefined || keepBuiltComputeImage(image);
      } catch (error) {
        deps.out(`warning: could not describe compute image ${current}: ${(error as Error).message}. Keeping it until validated promotion.`);
        keep = true;
      }
    }
    if (!keep) continue;
    deps.out(`keeping built compute image or pinned default ${current} for ${scheduler.module_id} until validated promotion`);
    kept.add(`${scheduler.module_id}.compute_node_os`);
    kept.add(`${scheduler.module_id}.compute_node_ami`);
  }
  return kept;
}

async function planModuleHostInstanceTypes(
  deps: UpgradeDeps,
  options: Pick<UpgradeCommandOptions, "awsRegion">,
  modules: ModuleInfo[],
  settings: readonly CurrentConfigRow[],
): Promise<ConfigEntry[]> {
  const values = new Map(settings.map((entry) => [entry.key, valueAsString(entry.value)]));
  const keys = modules.flatMap((module) => (HOST_INSTANCE_TYPE_KEYS[module.name] ?? []).map((key) => `${module.module_id}.${key}`))
    .filter((key) => values.get(key) !== "");
  const oldKeys = keys.filter((key) => values.get(key) === MODULE_HOST_INSTANCE_TYPE_OLD);
  if (oldKeys.length === 0) return [];
  let offered: string[];
  try {
    offered = await deps.ec2.describeInstanceTypeOfferings({ awsRegion: options.awsRegion, instanceType: MODULE_HOST_INSTANCE_TYPE });
  } catch (error) {
    deps.out(`warning: could not read whether this region offers ${MODULE_HOST_INSTANCE_TYPE}: ${(error as Error).message}. Keeping ${MODULE_HOST_INSTANCE_TYPE_OLD}.`);
    return [];
  }
  if (!offered.includes(MODULE_HOST_INSTANCE_TYPE)) {
    deps.out(`${MODULE_HOST_INSTANCE_TYPE} is not offered in this region. Keeping ${MODULE_HOST_INSTANCE_TYPE_OLD}.`);
    return [];
  }
  return oldKeys.sort().map((key) => ({ key, value: MODULE_HOST_INSTANCE_TYPE }));
}

/** Add the desktop instance catalog's families the region offers; never removes (desktop-instance-types.ts). */
async function planDesktopInstanceTypes(
  deps: UpgradeDeps,
  options: Pick<UpgradeCommandOptions, "awsRegion">,
  modules: ModuleInfo[],
  settings: readonly CurrentConfigRow[],
): Promise<ConfigEntry[]> {
  const entries: ConfigEntry[] = [];
  for (const module of modules.filter((entry) => entry.name === "virtual-desktop-controller")) {
    const key = `${module.module_id}.dcv_session.instance_types.allow`;
    const current = settings.find((row) => row.key === key)?.value;
    if (!Array.isArray(current)) continue;
    let offered: Set<string>;
    try {
      offered = new Set(await deps.ec2.describeInstanceTypeOfferings({ awsRegion: options.awsRegion, instanceType: "*" }));
    } catch (error) {
      deps.out(`warning: could not read the instance types this region offers: ${(error as Error).message}. Leaving ${key} as it is.`);
      return [];
    }
    const denied = settings.find((row) => row.key === `${module.module_id}.dcv_session.instance_types.deny`)?.value;
    const { add, notOffered } = planDesktopAllowList(current.map(String), offered, Array.isArray(denied) ? denied.map(String) : []);
    if (notOffered.length > 0) deps.out(`${key} names instance types this region does not offer (kept): ${notOffered.join(", ")}`);
    if (add.length === 0) continue;
    deps.out(`${key}: adding ${add.join(", ")}`);
    entries.push({ key, value: [...current, ...add] });
  }
  return entries;
}

async function planOpenSearchDataNodeInstanceType(
  deps: UpgradeDeps,
  options: Pick<UpgradeCommandOptions, "awsRegion">,
  modules: ModuleInfo[],
  settings: readonly CurrentConfigRow[],
): Promise<ConfigEntry[]> {
  const analytics = modules.find((module) => module.name === "analytics");
  if (analytics === undefined) return [];
  const current = settings.find((entry) => entry.key === `${analytics.module_id}.opensearch.data_node_instance_type`)?.value;
  if (typeof current !== "string" || current === "" || current !== OPENSEARCH_DATA_NODE_INSTANCE_TYPE_OLD) return [];
  const domainName = settings.find((entry) => entry.key === `${analytics.module_id}.opensearch.domain_name`)?.value;
  try {
    const domain = await deps.openSearch.describeDomain({
      awsRegion: options.awsRegion,
      domainName: typeof domainName === "string" ? domainName : undefined,
    });
    const update = domain.serviceSoftwareOptions;
    if (update?.updateAvailable !== false || update.updateStatus !== "COMPLETED") {
      deps.out(`Apply and complete OpenSearch service software update ${update?.newVersion ?? "(version unavailable)"} before changing the analytics data node instance type (status ${update?.updateStatus ?? "unavailable"}). Keeping analytics data node instance type ${current}.`);
      return [];
    }
    const offered = await deps.openSearch.listInstanceTypeDetails({ awsRegion: options.awsRegion, engineVersion: domain.engineVersion });
    if (!offered.includes(OPENSEARCH_DATA_NODE_INSTANCE_TYPE)) {
      deps.out(`${OPENSEARCH_DATA_NODE_INSTANCE_TYPE} is not offered for ${domain.engineVersion ?? ""} in this region. Keeping analytics data node instance type ${current}.`);
      return [];
    }
    return [{
      key: `${analytics.module_id}.opensearch.data_node_instance_type`,
      value: OPENSEARCH_DATA_NODE_INSTANCE_TYPE,
    }];
  } catch (error) {
    deps.out(`warning: could not read the instance types offered for the analytics domain: ${(error as Error).message}. Keeping analytics data node instance type ${current}.`);
    return [];
  }
}

/**
 * The cost collector's interval moves from the old default to the new one only when the row still
 * holds the old default and the operator did not write it. Any other value, a row the operator
 * set, or no row at all is left alone; a second upgrade finds 24 and plans nothing.
 *
 * `config update` at install stamps every row it writes `cli` at version 1, so such a row holding
 * the old default is the template's, not a choice. Every later write raises the version, so a row
 * an operator set with `config set` or the portal, even back to the old default, stays.
 */
export function planCostIntervalDefault(modules: ModuleInfo[], settings: readonly CurrentConfigRow[]): ConfigEntry[] {
  return planCostSettingDefault(modules, settings, "interval_hours", COST_INTERVAL_HOURS_OLD, COST_INTERVAL_HOURS);
}

/** The cost lookback moves under the same rule as the interval. */
export function planCostLookbackDefault(modules: ModuleInfo[], settings: readonly CurrentConfigRow[]): ConfigEntry[] {
  return planCostSettingDefault(modules, settings, "lookback_days", COST_LOOKBACK_DAYS_OLD, COST_LOOKBACK_DAYS);
}

function planCostSettingDefault(
  modules: ModuleInfo[],
  settings: readonly CurrentConfigRow[],
  name: string,
  oldDefault: number,
  newDefault: number,
): ConfigEntry[] {
  return modules.filter((module) => module.name === "cluster-manager").flatMap((module) => {
    const key = `${module.module_id}.metrics.cost.${name}`;
    const row = settings.find((entry) => entry.key === key);
    if (row === undefined || row.value !== oldDefault) return [];
    const installed = row.source === "cli" && row.version === 1;
    if (isOperatorSource(row.source) && !installed) return [];
    return [{ key, value: newDefault }];
  });
}

/**
 * Every load balancer TLS policy row still holding a retired policy moves to TLS_POLICY
 * (the portal's listener to the TLS 1.3 only EXTERNAL_TLS_POLICY), whatever
 * its source: install stamps these rows `cli`, and a row identical to a retired default is not a
 * customization. Any other value is the operator's and is left alone and named, so a cluster on a
 * stricter policy (a FIPS or CNSA 2.0 one) keeps it.
 */
export function planTlsPolicyDefault(settings: readonly CurrentConfigRow[], out: (line: string) => void = () => {}): ConfigEntry[] {
  return settings.filter((row) => row.key.endsWith(".ssl_policy")).flatMap((row) => {
    const [policy, retired] = row.key.endsWith(".external_alb.ssl_policy")
      ? [EXTERNAL_TLS_POLICY, RETIRED_EXTERNAL_TLS_POLICIES] : [TLS_POLICY, RETIRED_TLS_POLICIES];
    if (row.value === policy) return [];
    if (typeof row.value === "string" && retired.includes(row.value)) return [{ key: row.key, value: policy }];
    out(`${row.key} holds ${String(row.value)}, so it is not moved to ${policy} (post-quantum key exchange).`);
    return [];
  });
}

/**
 * The portal's default landing page moves from My costs to Home, whatever wrote it: 26.10 made
 * `my-costs` the template default and coerced a saved `home` to it, so the value says nothing about
 * a choice. Any other value is left alone, and a second upgrade finds `home` and plans nothing.
 */
export function planLandingPageDefault(settings: readonly CurrentConfigRow[]): ConfigEntry[] {
  return settings.filter((row) => row.key.endsWith(".web_portal.default_landing_page") && row.value === "my-costs")
    .map((row) => ({ key: row.key, value: "home" }));
}

const DCV_CDN = "https://d1uj6qtbmh3dt5.cloudfront.net";
/**
 * NICE does not sign the Ubuntu 24.04 and 26.04 DCV packages, so 26.11.1 desktops install them from
 * versioned URLs and require the SHA-256 in `sha256sum` (see global-settings/settings.yml). Earlier
 * releases stored the unversioned URL and a `.sha256sum` URL in these rows, which the desktop
 * bootstrap now refuses. Each entry: key prefix, old url, new url, new sha256.
 */
const DCV_UBUNTU_PINS: ReadonlyArray<readonly [string, string, string, string]> = [
  ["dcv.x86_64.debian.ubuntu2404", "nice-dcv-ubuntu2404-x86_64.tgz", "2026.0/Servers/nice-dcv-2026.0-26285-ubuntu2404-x86_64.tgz", "13206d4b38cd8996d7332ccc92100ef14c6177f378808afbcd27b4baf33126a3"],
  ["dcv.x86_64.debian.ubuntu2604", "nice-dcv-ubuntu2604-x86_64.tgz", "2026.0/Servers/nice-dcv-2026.0-26285-ubuntu2604-x86_64.tgz", "f3060526bd2a27d15929bf963a719ef68633603fe223f472f429f7ad6eb18fa7"],
  ["dcv.aarch64.linux.ubuntu2404", "nice-dcv-ubuntu2404-aarch64.tgz", "2026.0/Servers/nice-dcv-2026.0-26285-ubuntu2404-aarch64.tgz", "2038b380dd1d64d3d0a53a9503300610026b404047ad233e06c8b909b3246ebe"],
  ["dcv.aarch64.linux.ubuntu2604", "nice-dcv-ubuntu2604-aarch64.tgz", "2026.0/Servers/nice-dcv-2026.0-26285-ubuntu2604-aarch64.tgz", "68647c4230fab98ca5e4fdbf65fd86880516985f3b3c98c40d55946428603b29"],
  ["dcv.agent.x86_64.ubuntu.ubuntu2404", "nice-dcv-session-manager-agent_amd64.ubuntu2404.deb", "2026.0/SessionManagerAgents/nice-dcv-session-manager-agent_2026.0.920-1_amd64.ubuntu2404.deb", "f9aa283bb06c8712ea24ce51a4629f9091e97052e2e1cda83e7451595dafb8b5"],
  ["dcv.agent.x86_64.ubuntu.ubuntu2604", "nice-dcv-session-manager-agent_amd64.ubuntu2604.deb", "2026.0/SessionManagerAgents/nice-dcv-session-manager-agent_2026.0.920-1_amd64.ubuntu2604.deb", "fb1349024ed196bbfe296f6197322afe2f9d9de9ac989790dee2afa0c4061f96"],
  ["dcv.agent.aarch64.linux.ubuntu2404", "nice-dcv-session-manager-agent_arm64.ubuntu2404.deb", "2026.0/SessionManagerAgents/nice-dcv-session-manager-agent_2026.0.920-1_arm64.ubuntu2404.deb", "67367504faca6bf133d3fcada7aa1ecdc245eb5db80bd86477b92fd2ffb064ec"],
  ["dcv.agent.aarch64.linux.ubuntu2604", "nice-dcv-session-manager-agent_arm64.ubuntu2604.deb", "2026.0/SessionManagerAgents/nice-dcv-session-manager-agent_2026.0.920-1_arm64.ubuntu2604.deb", "9eaa17391f29b8bced8c18b02e9581a3f2a9a570b03e6ac772a98f1c4a612965"],
];

/** Pins an earlier release of ours wrote, key prefix -> [url, sha256]; they move to the current pin. */
const DCV_UBUNTU_EARLIER_PINS: ReadonlyArray<readonly [string, string, string]> = [
  ["dcv.x86_64.debian.ubuntu2404", "2026.0/Servers/nice-dcv-2026.0-25174-ubuntu2404-x86_64.tgz", "4694071af44270952e375aceeddf402e90aaa110b2c586ae973aa3e503d907e7"],
  ["dcv.x86_64.debian.ubuntu2604", "2026.0/Servers/nice-dcv-2026.0-25174-ubuntu2604-x86_64.tgz", "92765147dc09f1b2a6c08c7d35fc81f7cad810dcd43d0a5fb6c8cc244094afde"],
  ["dcv.aarch64.linux.ubuntu2404", "2026.0/Servers/nice-dcv-2026.0-25174-ubuntu2404-aarch64.tgz", "8010ea95cfa6b11c2904e37ad50bd1d7d19040f2631eca9099a023e65aa7c65e"],
  ["dcv.aarch64.linux.ubuntu2604", "2026.0/Servers/nice-dcv-2026.0-25174-ubuntu2604-aarch64.tgz", "589431ebd3818ec7b14a8c61e6cf18caf1fe4af34fa60993f6f80059d082be17"],
];

/** The pinned url/sha256sum pairs this release writes, keyed by setting. */
export function dcvUbuntuPinTargets(): Map<string, string> {
  return new Map(DCV_UBUNTU_PINS.flatMap(([prefix, , url, sha256]) => [
    [`global-settings.package_config.${prefix}.url`, `${DCV_CDN}/${url}`],
    [`global-settings.package_config.${prefix}.sha256sum`, sha256],
  ]));
}

/**
 * Move each Ubuntu 24.04/26.04 DCV url/sha256sum pair to its pinned release when BOTH rows still
 * hold the exact old template default or a pin an earlier release of ours wrote, whatever their source: a `cli` or `api` row whose value is
 * identical to the old default is not a customization (clusters bulk-set the defaults), and the
 * template sync keeps such rows. Any other value is the operator's: it is left alone and named
 * here, because desktops on that OS refuse a URL-shaped sha256sum until it is updated by hand. A
 * missing row is left to the configuration sync, and a pair already pinned plans nothing.
 */
export function planDcvUbuntuPins(settings: readonly CurrentConfigRow[], out: (line: string) => void = () => {}): ConfigEntry[] {
  const rows = new Map(settings.map((row) => [row.key, row.value]));
  return DCV_UBUNTU_PINS.flatMap(([prefix, oldName, url, sha256]) => {
    const urlKey = `global-settings.package_config.${prefix}.url`;
    const sumKey = `global-settings.package_config.${prefix}.sha256sum`;
    const [currentUrl, currentSum] = [rows.get(urlKey), rows.get(sumKey)];
    if (currentUrl === undefined || currentSum === undefined) return [];
    if (currentUrl === `${DCV_CDN}/${url}` && currentSum === sha256) return [];
    const ours = currentUrl === `${DCV_CDN}/${oldName}` && currentSum === `${DCV_CDN}/${oldName}.sha256sum`
      || DCV_UBUNTU_EARLIER_PINS.some(([earlier, earlierUrl, earlierSum]) =>
        earlier === prefix && currentUrl === `${DCV_CDN}/${earlierUrl}` && currentSum === earlierSum);
    if (ours) {
      return [{ key: urlKey, value: `${DCV_CDN}/${url}` }, { key: sumKey, value: sha256 }];
    }
    out(`${urlKey} and ${sumKey} hold custom values, so they are not moved to the pinned DCV release. `
      + `Ubuntu desktops refuse a sha256sum that is not the package's SHA-256: set the url to a versioned package `
      + `and sha256sum to its SHA-256 (this release pins ${DCV_CDN}/${url} ${sha256}).`);
    return [];
  });
}

/** Resolve every Phase 3 write before the upgrade asks for approval. */
export async function planUpgradePhase3Entries(
  deps: UpgradeDeps,
  options: Pick<UpgradeCommandOptions, "awsRegion" | "skipReleaseImageCheck">,
  modules: ModuleInfo[],
  settings: readonly CurrentConfigRow[],
  amiId: string,
  baseOs: string,
  releaseVersion: string = ideaVersion(),
  onReleaseImageFailure?: (message: string) => void,
): Promise<ConfigEntry[]> {
  const keepKeys = await computeAmiKeepKeys(deps, options, modules, settings);
  return [
    ...buildAmiUpdateEntries(amiId, baseOs, modules, keepKeys),
    ...modules.filter((module) => module.name === "scheduler").map((module) => ({
      key: `${module.module_id}.images.refresh_requested_release`, value: releaseVersion,
    })),
    ...await planModuleHostInstanceTypes(deps, options, modules, settings),
    ...await planDesktopInstanceTypes(deps, options, modules, settings),
    ...await planOpenSearchDataNodeInstanceType(deps, options, modules, settings),
    ...planCostIntervalDefault(modules, settings),
    ...planCostLookbackDefault(modules, settings),
    ...planDcvUbuntuPins(settings, deps.out),
    ...planTlsPolicyDefault(settings, deps.out),
    ...planLandingPageDefault(settings),
    ...await verifyReleaseImage(deps, planEcsImageFollowsRelease(settings, releaseVersion), settings, options.skipReleaseImageCheck, onReleaseImageFailure, releaseVersion),
  ];
}

/**
 * Unless explicitly skipped, keep an image move only when the registry serves the release image.
 * Preview records the same refusal through onFailure and continues planning other changes.
 * The executable cannot tell
 * whether it is a release or the candidate it was promoted from (the files are identical), and a
 * candidate's release tag does not exist until the candidate is promoted. A missing or unknown
 * release image stops the upgrade before anything is written, rather than rolling every task onto
 * an image that cannot be pulled.
 */
export async function verifyReleaseImage(
  deps: Pick<UpgradeDeps, "releaseImageExists" | "releaseImageDigest" | "out">,
  entries: ConfigEntry[],
  settings: readonly CurrentConfigRow[],
  skipReleaseImageCheck = false,
  onFailure?: (message: string) => void,
  releaseVersion: string = ideaVersion(),
): Promise<ConfigEntry[]> {
  const move = entries.find((entry) => entry.key === "ecs.image");
  if (move === undefined) {
    const rows = new Map(settings.map((row) => [row.key, row.value]));
    const image = rows.get("ecs.image");
    const pinned = pinnedReleaseOf(rows);
    if (pinned !== undefined && (compareIdeaRelease(pinned, releaseVersion) ?? 0) < 0) {
      // The new bastion health check needs this release's image; stop before any write.
      const message = `ecs.image ${String(image)} is a ${pinned} build the upgrade leaves in place, older than ${releaseVersion}, ` +
        `so nothing was changed. Set ecs.image to a ${releaseVersion} or later image and run the upgrade again.`;
      if (onFailure === undefined) throw new Error(message);
      onFailure(message);
      return entries;
    }
    if (typeof image === "string" && image.includes("@sha256:") &&
      image !== rows.get("ecs.release_image") && image !== rows.get("ecs.previous_release_image")) {
      deps.out(`ecs.image stays ${image}; this digest is an operator pin and does not follow releases.`);
    }
    return entries;
  }
  const target = String(move.value);
  const rows = new Map(settings.map((row) => [row.key, row.value]));
  const pinPublicFallback = rows.get("cluster.aws.partition") === "aws-us-gov" &&
    !rows.get("ecs.image_repositories.aws-us-gov") && target.startsWith("public.ecr.aws/");
  if (skipReleaseImageCheck && !pinPublicFallback) {
    deps.out(`Release image ${target} was not verified (--skip-release-image-check).`);
    return entries;
  }
  const refuse = (message: string): ConfigEntry[] => {
    if (onFailure === undefined) throw new Error(message);
    onFailure(message);
    return entries.filter((entry) => entry !== move);
  };
  const current = String(settings.find((row) => row.key === "ecs.image")?.value ?? "(unset)");
  const lookup = deps.releaseImageExists ?? publicRegistryImageExists;
  let exists: boolean;
  let digest: string | undefined;
  try {
    if (pinPublicFallback) {
      digest = await (deps.releaseImageDigest ?? publicRegistryImageDigest)(target);
      if (digest !== undefined && !/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid release image digest");
      exists = digest !== undefined;
    } else exists = await lookup(target);
  } catch (error) {
    return refuse(
      `Could not confirm that the release image ${target} exists, so ecs.image stays ${current} and nothing was changed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!exists) {
    return refuse(
      `The release image ${target} does not exist yet, so ecs.image stays ${current} and nothing was changed. ` +
      `To prove a release candidate, set ecs.image to its candidate image (${target}-rc.<N>) and run the upgrade again.`,
    );
  }
  if (digest !== undefined) {
    const pinned = `${target}@${digest}`;
    deps.out(`GovCloud public release image resolved to ${pinned}`);
    return [
      // Preserve ownership of the current digest before replacing its marker.
      ...(current.includes("@sha256:") &&
        (current === rows.get("ecs.release_image") || current === rows.get("ecs.previous_release_image"))
        ? [{ key: "ecs.previous_release_image", value: current }] : []),
      { key: "ecs.release_image", value: pinned },
      ...entries.map((entry) => entry === move ? { ...entry, value: pinned } : entry),
    ];
  }
  return entries;
}

const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

type RegistryResponse = Pick<Response, "ok" | "status" | "json"> & Partial<Pick<Response, "headers">>;
type RegistryFetcher = (url: string, init: RegistryRequestInit & { dispatcher: Dispatcher }) => Promise<RegistryResponse>;

/** Ask ECR Public, anonymously, for a tagged image's manifest headers. */
async function publicRegistryManifest(
  image: string,
  fetcher: RegistryFetcher = registryFetch,
  createDispatcher: () => Dispatcher = () => new EnvHttpProxyAgent(),
): Promise<RegistryResponse | undefined> {
  const match = /^public\.ecr\.aws\/([^:@]+):([^:@/]+)$/.exec(image);
  if (match === null) throw new Error(`${image} is not a tagged ECR Public image`);
  const [, path, tag] = match;
  const dispatcher = createDispatcher();
  try {
    const tokenResponse = await fetcher(
      `https://public.ecr.aws/token/?scope=repository:${path}:pull`,
      { dispatcher, signal: AbortSignal.timeout(15_000) },
    );
    if (!tokenResponse.ok) throw new Error(`ECR Public token request returned HTTP ${tokenResponse.status}`);
    const token = ((await tokenResponse.json()) as { token?: unknown }).token;
    if (typeof token !== "string" || token === "") throw new Error("ECR Public returned no pull token");
    const manifest = await fetcher(`https://public.ecr.aws/v2/${path}/manifests/${tag}`, {
      dispatcher,
      method: "HEAD",
      headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_TYPES },
      signal: AbortSignal.timeout(15_000),
    });
    if (manifest.status === 200) return manifest;
    if (manifest.status === 404) return undefined;
    throw new Error(`ECR Public manifest request returned HTTP ${manifest.status}`);
  } finally {
    await dispatcher.close();
  }
}

/** Whether the tagged image exists; transport and registry failures throw. */
export async function publicRegistryImageExists(
  image: string,
  fetcher: RegistryFetcher = registryFetch,
  createDispatcher: () => Dispatcher = () => new EnvHttpProxyAgent(),
): Promise<boolean> {
  return await publicRegistryManifest(image, fetcher, createDispatcher) !== undefined;
}

export async function publicRegistryImageDigest(
  image: string,
  fetcher: RegistryFetcher = registryFetch,
  createDispatcher: () => Dispatcher = () => new EnvHttpProxyAgent(),
): Promise<string | undefined> {
  const manifest = await publicRegistryManifest(image, fetcher, createDispatcher);
  if (manifest === undefined) return undefined;
  const digest = manifest.headers?.get("docker-content-digest");
  if (digest == null || !/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error("ECR Public returned no valid manifest digest");
  return digest;
}

/** The rows the add-only sync leaves on the previous provider when values move metrics to the daemon. */
export const METRICS_PROVIDER_CUTOVER_KEYS = ["metrics.provider", "metrics.dogstatsd.url"] as const;

/**
 * Plan the metrics provider cutover: with `metrics_provider: dogstatsd` and `enable_ecs: true`
 * in values the generated configuration turns the agent daemon on, and the modules must send to
 * it. The full sync never overwrites, so the two rows the modules read are written after Phase 3,
 * from the same generated values, when the table still names another provider or another
 * destination. A cluster whose rows already agree plans nothing.
 */
export function planMetricsProviderCutover(
  generated: readonly ConfigEntry[],
  current: readonly CurrentConfigRow[],
): ConfigEntry[] {
  const generatedRows = new Map(generated.map((entry) => [entry.key, entry.value]));
  if (generatedRows.get("ecs.datadog.enabled") !== true) return [];
  const currentRows = new Map(current.map((entry) => [entry.key, entry.value]));
  const entries: ConfigEntry[] = [];
  for (const key of METRICS_PROVIDER_CUTOVER_KEYS) {
    const value = generatedRows.get(key);
    if (typeof value !== "string" || value === "") continue;
    if (currentRows.get(key) === value) continue;
    entries.push({ key, value });
  }
  return entries;
}

/** A release tag as the release pipeline publishes it: two-digit year, month, patch. */
const RELEASE_IMAGE_TAG = /^\d{2}\.\d{2}\.\d+$/;

/** A release candidate tag: the release it becomes, then -rc and its number. */
const CANDIDATE_IMAGE_TAG = /^(\d{2}\.\d{2}\.\d+)-rc\.[1-9]\d*$/;

/**
 * Plan the image row's move to the release being installed. The row is add-only for the sync, so
 * a routine upgrade would otherwise deploy the new templates on the previous image. Only a row
 * that names this partition's release repository at an older release tag, or at a candidate of
 * an earlier release, moves. Automatically selected digests keep following releases. Images
 * outside that repository, operator-set digests, build tags and newer tags stay as set.
 */
export function planEcsImageFollowsRelease(
  current: readonly CurrentConfigRow[],
  releaseVersion: string,
): ConfigEntry[] {
  const rows = new Map(current.map((entry) => [entry.key, entry.value]));
  const storedImage = rows.get("ecs.image");
  // Only a digest recorded by this planner follows releases; operator pins remain untouched.
  const image = typeof storedImage === "string" &&
    (storedImage === rows.get("ecs.release_image") || storedImage === rows.get("ecs.previous_release_image"))
    ? storedImage.replace(/@sha256:[a-f0-9]{64}$/, "") : storedImage;
  const repository = releaseRepository(rows);
  if (typeof image !== "string" || typeof repository !== "string" || repository === "") return [];
  if (!image.startsWith(`${repository}:`)) return [];
  const tag = image.slice(repository.length + 1);
  const candidate = CANDIDATE_IMAGE_TAG.exec(tag);
  if (candidate !== null) {
    // A candidate of this release is the build being proven; only an earlier release's moves.
    if ((compareIdeaRelease(candidate[1], releaseVersion) ?? 0) >= 0) return [];
    return [{ key: "ecs.image", value: `${repository}:${releaseVersion}` }];
  }
  if (!RELEASE_IMAGE_TAG.test(tag) || (compareIdeaRelease(tag, releaseVersion) ?? 0) >= 0) return [];
  return [{ key: "ecs.image", value: `${repository}:${releaseVersion}` }];
}

function releaseRepository(rows: ReadonlyMap<string, unknown>): unknown {
  const partition = rows.get("cluster.aws.partition") ?? "aws";
  const configured = rows.get(`ecs.image_repositories.${String(partition)}`);
  // GovCloud can pull the public release image without a separate registry.
  return partition === "aws-us-gov" && (configured == null || configured === "")
    ? rows.get("ecs.image_repositories.aws")
    : configured;
}

/**
 * The release an operator-pinned `repository:<release or candidate>@sha256:...` image names.
 * Anything else (a bare digest, another repository, a build tag) cannot be read and is undefined.
 */
function pinnedReleaseOf(rows: ReadonlyMap<string, unknown>): string | undefined {
  const image = rows.get("ecs.image");
  const repository = releaseRepository(rows);
  if (typeof image !== "string" || typeof repository !== "string" || repository === "") return undefined;
  if (!image.startsWith(`${repository}:`)) return undefined;
  const tag = image.slice(repository.length + 1).replace(/@sha256:[a-f0-9]{64}$/, "");
  return CANDIDATE_IMAGE_TAG.exec(tag)?.[1] ?? (RELEASE_IMAGE_TAG.test(tag) ? tag : undefined);
}

/** Apply the already previewed Phase 3 plan without recalculating it after approval. */
async function applyPhase3Entries(
  writer: Awaited<ReturnType<UpgradeDeps["configWriter"]>>,
  entries: readonly ConfigEntry[],
  current: readonly CurrentConfigRow[],
  out: (line: string) => void,
): Promise<void> {
  const previous = new Map(current.map((entry) => [entry.key, entry.value]));
  for (const entry of entries) {
    // A move to the new template default is the template's value: stamped cli, the row would read
    // as an operator's from then on, and the template refresh and later default moves would skip it.
    await writer.setConfigEntry(entry.key, entry.value, isTemplateDefaultKey(entry.key) ? "template" : "cli");
    if (entry.key === "ecs.image") {
      out(`${entry.key} moves from ${String(previous.get(entry.key) ?? "(unset)")} to ${String(entry.value)}; every task rolls to the release image`);
    } else if (entry.key === "metrics.provider") {
      out(`${entry.key} moves from ${String(previous.get(entry.key) ?? "(unset)")} to ${String(entry.value)}; the modules send to the agent daemon once they run as tasks`);
    } else if (entry.value === MODULE_HOST_INSTANCE_TYPE && previous.get(entry.key) === MODULE_HOST_INSTANCE_TYPE_OLD) {
      out(`${entry.key} moves from ${MODULE_HOST_INSTANCE_TYPE_OLD} to ${MODULE_HOST_INSTANCE_TYPE}; the host runs it when the instance is next replaced`);
    } else if (
      entry.value === OPENSEARCH_DATA_NODE_INSTANCE_TYPE &&
      previous.get(entry.key) === OPENSEARCH_DATA_NODE_INSTANCE_TYPE_OLD
    ) {
      out(`analytics data nodes move from ${OPENSEARCH_DATA_NODE_INSTANCE_TYPE_OLD} to ${OPENSEARCH_DATA_NODE_INSTANCE_TYPE}. OpenSearch Service applies this as a blue/green deployment.`);
    } else if (entry.key.endsWith(".web_portal.default_landing_page")) {
      out(`${entry.key} moves from my-costs to home; the portal opens Home for users without a landing preference of their own`);
    } else if (entry.key.endsWith(".metrics.cost.interval_hours")) {
      out(`${entry.key} moves from the old default ${COST_INTERVAL_HOURS_OLD} to ${COST_INTERVAL_HOURS}; cost collection runs once a day from the next cycle`);
    } else if (entry.key.endsWith(".metrics.cost.lookback_days")) {
      out(`${entry.key} moves from the old default ${COST_LOOKBACK_DAYS_OLD} to ${COST_LOOKBACK_DAYS}; each collection re-reads a week of Cost Explorer days from the next cycle`);
    } else if (entry.key.startsWith("global-settings.package_config.dcv.")) {
      out(`${entry.key} moves from the old default ${String(previous.get(entry.key))} to the pinned ${String(entry.value)}`);
    }
  }
}

/** Keep only table fields used by the value-free comparison report. */
function currentConfigRows(rows: readonly Record<string, unknown>[]): CurrentConfigRow[] {
  return rows.flatMap((row) => {
    const key = row["key"];
    if (typeof key !== "string" || key === "") return [];
    return [{
      key,
      value: row["value"],
      source: typeof row["source"] === "string" ? row["source"] : undefined,
      version: typeof row["version"] === "number" ? row["version"] : undefined,
    }];
  });
}

/**
 * Generate the upgrade target in a temporary directory. The cluster's local
 * values and generated configuration remain unchanged until approval.
 */
async function generatedPreviewEntries(
  deps: UpgradeDeps,
  options: ConfigUpgradePreviewOptions,
  baseOs: string,
  current: readonly CurrentConfigRow[],
): Promise<ConfigEntry[]> {
  const root = mkdtempSync(join(tmpdir(), "ideactl-drift-preview-"));
  try {
    const configuredValuesPath = options.valuesFile ?? valuesFilePath(options.clusterName, options.awsRegion);
    let sourceValuesPath = configuredValuesPath;
    if (!existsSync(configuredValuesPath)) {
      if (options.valuesFile !== undefined) {
        throw new ClusterConfigError(`file not found: ${configuredValuesPath}`);
      }
      const bucket = current.find((entry) => entry.key === "cluster.cluster_s3_bucket")?.value;
      if (typeof bucket !== "string" || bucket === "") {
        throw new ClusterConfigError("cluster.cluster_s3_bucket is required to preview a missing values.yml");
      }
      sourceValuesPath = join(root, "values.yml");
      writeFileSync(sourceValuesPath, await deps.s3.getObject({ Bucket: bucket, Key: VALUES_FILE_S3_KEY }));
    }

    const values = { ...loadValuesFile(sourceValuesPath), base_os: baseOs };
    const configDir = join(root, "config");
    generateConfigFromTemplates(values, configDir, { vpcEndpoints: await vpcEndpointsFor(deps, values, options.awsProfile) });
    return convertConfigToKeyValuePairs(configDir).filter((entry) => entry.key !== TOKEN_ISSUER_KEY);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Build a conservative stack ownership plan from current source markers.
 *
 * The marker identifies rows a stack owns, not who last edited them. Without a
 * resolved target settings map the preview reports the unconditional rewrite
 * but does not guess future values or deletions.
 */
function inferredStackPlans(
  current: readonly CurrentConfigRow[],
  modules: readonly ModuleInfo[],
  selectedModuleIds: readonly string[] | undefined,
): StackSettingsPlan[] {
  const settings = new Map<string, Array<[string, unknown]>>();
  for (const row of current) {
    if (row.source !== "stack") continue;
    const module = modules.find((candidate) => row.key.startsWith(`${candidate.module_id}.`));
    if (module === undefined) continue;
    const relativeKey = row.key.slice(module.module_id.length + 1);
    const rows = settings.get(module.module_id) ?? [];
    rows.push([relativeKey, row.value]);
    settings.set(module.module_id, rows);
  }

  const selected = new Set(selectedModuleIds ?? []);
  const allModules = selected.size === 0;
  return modules.flatMap((module) => {
    const rows = settings.get(module.module_id);
    if (rows === undefined) return [];
    return [{
      moduleId: module.module_id,
      selected: allModules || selected.has(module.module_id),
      previous: Object.fromEntries(rows),
    }];
  });
}

/**
 * Read and generate every input needed by both preview entry points.
 *
 * Replay callers may inject a complete input. The normal path reads the table,
 * resolves Phase 3 conditions, and generates configuration only in a temporary
 * directory.
 */
export async function prepareUpgradeDriftInput(
  deps: UpgradeDeps,
  options: ConfigUpgradePreviewOptions,
  preview = false,
): Promise<UpgradeDriftInput> {
  if (deps.loadUpgradeDriftInput !== undefined) return deps.loadUpgradeDriftInput(options);

  const baseOs = options.baseOs ?? await resolveUpgradeBaseOs(deps, options);
  const current = currentConfigRows(await scanAll(deps, `${options.clusterName}.cluster-settings`));
  const modules = await clusterModules(deps, options.clusterName);
  const amiId = resolveRegionAmi(
    (deps.regionAmiConfig ?? loadRegionAmiConfig)(),
    options.awsRegion,
    baseOs,
  );
  const generated = await generatedPreviewEntries(deps, options, baseOs, current);
  const blockingFindings: string[] = [];
  const notices = formatSunsetStacksNotice(
    await findSunsetSoftwareStacks(deps, options.clusterName, modules),
  );
  const phase3 = await planUpgradePhase3Entries(
    deps, options, modules, current, amiId, baseOs, ideaVersion(),
    preview ? (message) => blockingFindings.push(message) : undefined,
  );

  return {
    current,
    generated,
    phase3,
    blockingFindings,
    ...(notices.length > 0 ? { notices } : {}),
    providerCutover: planMetricsProviderCutover(generated, current),
    stacks: inferredStackPlans(current, modules, options.modules),
    replaceGlobalSettings: options.skipGlobalSettingsUpdate !== true,
    syncFullConfiguration: true,
  };
}

async function moduleInstances(deps: UpgradeDeps, options: UpgradeCommandOptions): Promise<ClearedInstance[]> {
  const instances: ClearedInstance[] = [];
  for (const module of await clusterModules(deps, options.clusterName)) {
    if (module.type === "config") continue;
    const stackName = valueAsString(module.stack_name) || `${options.clusterName}-${module.module_id}`;
    let nextToken: string | undefined;
    try {
      do {
        const page = await deps.cloudFormation.listStackResources({ awsRegion: options.awsRegion, stackName, nextToken });
        instances.push(...page.instanceIds.map((instanceId) => ({ stackName, instanceId })));
        nextToken = page.nextToken;
      } while (nextToken !== undefined);
    } catch (error) {
      const errorShape = error as { name?: string; message?: string };
      if (errorShape.name === "ValidationError" && errorShape.message?.includes("does not exist") === true) continue;
      throw error;
    }
  }
  return instances;
}

const TERMINATION_PROTECTION_TAG = "idea:TerminationProtectionCleared";

async function clearTerminationProtection(
  deps: UpgradeDeps,
  awsRegion: string,
  instances: ClearedInstance[],
): Promise<ClearedInstance[]> {
  const cleared: ClearedInstance[] = [];
  for (const instance of instances) {
    try {
      if (!await deps.ec2.describeInstanceAttribute({ awsRegion, instanceId: instance.instanceId })) continue;
      // Persist the baseline first so an interrupted run can recover it on a later upgrade.
      // If tagging fails, leaving protection enabled avoids losing that baseline.
      await deps.ec2.createTags({ awsRegion, instanceId: instance.instanceId, value: new Date(deps.now()).toISOString() });
      await deps.ec2.modifyInstanceAttribute({ awsRegion, instanceId: instance.instanceId, protected: false });
      cleared.push(instance);
      deps.out(`cleared instance termination protection on ${instance.instanceId} (${instance.stackName})`);
    } catch (error) {
      deps.out(`warning: could not clear termination protection on ${instance.instanceId} (${instance.stackName}): ${(error as Error).message}.`);
    }
  }
  return cleared;
}

async function restoreTerminationProtection(deps: UpgradeDeps, awsRegion: string, instances: ClearedInstance[], originals: ClearedInstance[] = []): Promise<void> {
  if (instances.length === 0) return;
  const alive = new Set<string>();
  for (const input of [
    ...(originals.length === 0 ? [] : [{ awsRegion, instanceIds: originals.map((instance) => instance.instanceId) }]),
    { awsRegion, instanceIds: instances.map((instance) => instance.instanceId), tagKey: TERMINATION_PROTECTION_TAG },
  ]) {
    try {
      for (const id of await deps.ec2.describeLiveInstances(input)) alive.add(id);
    } catch (error) {
      deps.out(`warning: could not read surviving instances for protection restoration: ${(error as Error).message}`);
    }
  }
  for (const instance of instances) {
    if (!alive.has(instance.instanceId)) {
      continue;
    }
    try {
      await deps.ec2.modifyInstanceAttribute({ awsRegion, instanceId: instance.instanceId, protected: true });
      await deps.ec2.deleteTags({ awsRegion, instanceId: instance.instanceId });
      deps.out(`restored instance termination protection on ${instance.instanceId} (${instance.stackName})`);
    } catch (error) {
      deps.out(`warning: could not restore termination protection on ${instance.instanceId} (${instance.stackName}): ${(error as Error).message}. Re-enable it by hand.`);
    }
  }
}

async function warnClearedProtection(deps: UpgradeDeps, awsRegion: string, cleared: ClearedInstance[]): Promise<void> {
  if (cleared.length === 0) return;
  // An instance the deployment replaced is gone; naming it would send the operator after a ghost.
  let alive: string[] | undefined;
  try {
    alive = await deps.ec2.describeLiveInstances({ awsRegion, instanceIds: cleared.map((instance) => instance.instanceId) });
  } catch {
    alive = undefined;
  }
  const remaining = alive === undefined ? cleared : cleared.filter((instance) => alive.includes(instance.instanceId));
  if (remaining.length > 0) {
    deps.out(`warning: termination protection is still cleared on ${remaining.map((instance) => instance.instanceId).join(", ")}. Re-enable it by hand once the cluster is stable.`);
  }
}

async function saveValuesFile(deps: UpgradeDeps, options: UpgradeCommandOptions): Promise<void> {
  let bucket: string | undefined;
  try {
    const found = (await scanAll(deps, `${options.clusterName}.cluster-settings`))
      .find((entry) => entry["key"] === "cluster.cluster_s3_bucket")?.["value"];
    bucket = typeof found === "string" ? found : undefined;
    if (typeof bucket !== "string" || bucket === "") throw new ClusterConfigError("cluster.cluster_s3_bucket is required");
    await deps.s3.putObject({
      Bucket: bucket,
      Key: VALUES_FILE_S3_KEY,
      Body: readFileSync(valuesFilePath(options.clusterName, options.awsRegion)),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const location =
      typeof bucket === "string" && bucket !== ""
        ? `s3://${bucket}/${VALUES_FILE_S3_KEY}`
        : "the cluster bucket";
    deps.out(
      `warning: Upgrade of ${options.clusterName}: values.yml was not saved to ${location} (${detail}). The cluster bucket still has the previous file. Retry ideactl config save-values --cluster-name ${options.clusterName} --aws-region ${options.awsRegion}. Until that works, a run on another machine can restore the old values.yml.`,
    );
  }
}

async function defaultDeployment(deps: Deps, options: UpgradeDeploymentOptions): Promise<void> {
  const helper = await DeploymentHelper.open({
    clusterName: options.clusterName,
    awsRegion: options.awsRegion,
    awsProfile: options.awsProfile,
    terminationProtection: options.terminationProtection,
    deploymentId: options.deploymentId,
    upgrade: true,
    refreshHosts: options.refreshHosts,
    hostPoolRerunCommand: options.hostPoolRerunCommand,
    moduleSet: options.moduleSet,
    allModules: options.allModules,
    forceBuildBootstrap: options.forceBuildBootstrap,
    optimizeDeployment: options.optimizeDeployment,
    moduleIds: options.moduleIds,
    rollback: options.rollback,
    allowReplacement: options.allowReplacement,
    removeUserPoolDomain: options.removeUserPoolDomain,
    onStack: options.onStack,
    serial: options.serial,
    maxParallel: options.maxParallel,
    deps,
  });
  await helper.invoke();
}

/**
 * Stop for differing overwritten rows unless they are template defaults or planned release images. An upgrade whose rows all match proceeds without asking: a question asked on every
 * run is a question nobody reads. `--force` skips confirmations; it does not accept losing an edit,
 * so accepting these rows in an unattended run needs the flag that says only that.
 */
async function confirmConfigDrift(
  deps: UpgradeDeps,
  options: UpgradeCommandOptions,
  report: UpgradeDriftReport,
): Promise<void> {
  const atRisk = report.changedRowsDifferingFromGenerated;
  if (atRisk.length === 0) return;

  deps.err(
    `${atRisk.length} configuration row(s) hold a value this upgrade overwrites, and the value differs from generated configuration: ${atRisk.join(", ")}`,
  );
  if (options.acceptConfigDrift === true) {
    deps.out("--accept-config-drift: overwriting the rows above");
    return;
  }
  if (options.force === true) {
    deps.err(
      "Reconcile those rows, or re-run with --accept-config-drift. --force skips confirmations and does not cover them.",
    );
    throw new ExitWithCode(1);
  }
  const confirm = await deps.prompt({
    message: `Overwrite the ${atRisk.length} row(s) above and continue with the cluster upgrade?`,
    default: false,
  });
  if (confirm !== true && confirm !== "Yes") throw new ExitWithCode(0);
}

async function upgradeDeploysEcs(deps: UpgradeDeps, options: UpgradeCommandOptions): Promise<boolean> {
  const requested = options.modules ?? [];
  if (requested.length > 0) return requested.includes(ECS_MODULE);
  const modules = await clusterModules(deps, options.clusterName);
  return modules.some((module) => module.module_id === ECS_MODULE || module.name === ECS_MODULE);
}

/** The cluster stack's VPC-wide rule on the broker client listener (cluster.ts buildDcvBrokerListener). */
const WIDE_BROKER_RULE = WIDE_BROKER_CLIENT_RULE;

/**
 * The cluster stack deploys before the desktop controller stack, so on an upgrade from a release
 * whose controller stack had no broker listener rules of its own, the cluster stack keeps the
 * VPC-wide ones. Once this run's controller stack has published its rules, the cluster stack is
 * deployed once more, which removes the wide rules, and the result is read back. A controller
 * stack that failed or rolled back publishes nothing, so the wide rules stay.
 */
async function convergeBrokerListenerRules(deps: UpgradeDeps, options: UpgradeCommandOptions, deployment: UpgradeDeploymentOptions): Promise<void> {
  if (deps.cfn.getTemplate === undefined) return;
  const settings = await scanAll(deps, `${options.clusterName}.cluster-settings`);
  const owner = settings.find((row) => row["key"] === `global-settings.module_sets.${options.moduleSet}.virtual-desktop-controller.module_id`)?.["value"];
  if (typeof owner !== "string" || owner === "") return;
  const rules = settings.find((row) => row["key"] === `${owner}.dcv_broker.listener_ingress_rules`)?.["value"];
  if (!Array.isArray(rules) || rules.length !== 2) return;
  const clusterId = settings.find((row) => row["key"] === `global-settings.module_sets.${options.moduleSet}.cluster.module_id`)?.["value"];
  const clusterModule = typeof clusterId === "string" && clusterId !== "" ? clusterId : "cluster";
  const clusterStack = `${options.clusterName}-${clusterModule}`;
  const wide = async () => (await deps.cfn.getTemplate!(clusterStack) ?? "").includes(WIDE_BROKER_RULE);
  if (!await wide()) return;
  if (deployment.moduleIds !== undefined && !deployment.moduleIds.includes(clusterModule)) {
    deps.out(`${clusterStack} still admits the whole VPC to the broker listeners; include the cluster module in an upgrade to remove it`);
    return;
  }
  deps.out("The desktop controller stack holds its own broker listener rules: deploying the cluster stack again to remove the VPC-wide ones");
  await deps.deploy({ ...deployment, allModules: false, moduleIds: [clusterModule] });
  if (await wide()) throw new ClusterConfigError(`Completion verification failed: ${clusterStack} still admits the whole VPC to the broker listeners. Every module is upgraded and serving; re-run upgrade-cluster to remove it.`);
}

/**
 * The module-relative keys a deployed stack's settings resources publish, read from the deployed
 * template. A stack that stops publishing a key (the metrics stack drops its CloudWatch dashboard
 * once the provider is DogStatsD) deletes the row through its settings handler, and the read-back
 * must not demand it. Undefined when the template cannot be read or carries no settings resource,
 * in which case the caller falls back to requiring every previously published row.
 */
async function deployedPublishedKeys(deps: UpgradeDeps, stackName: string): Promise<Set<string> | undefined> {
  if (deps.cfn.getTemplate === undefined) return undefined;
  let template: string | undefined;
  try {
    template = await deps.cfn.getTemplate(stackName);
  } catch {
    return undefined;
  }
  if (template === undefined) return undefined;
  const resources = asRecord(asRecord(JSON.parse(template))["Resources"]);
  const keys = new Set<string>();
  let found = false;
  for (const resource of Object.values(resources)) {
    if (asRecord(resource)["Type"] !== "Custom::ClusterSettings") continue;
    found = true;
    for (const key of Object.keys(asRecord(asRecord(asRecord(resource)["Properties"])["settings"]))) keys.add(key);
  }
  return found ? keys : undefined;
}

// A successful stack operation does not prove that its settings publisher finished.
// Read back the intended writes and deployed versions before reopening submission.
async function verifyUpgradeCompletion(
  deps: UpgradeDeps, options: UpgradeCommandOptions, modules: ModuleInfo[], expected: Map<string, unknown>,
  drift: UpgradeDriftInput,
): Promise<void> {
  const settings = await scanAll(deps, `${options.clusterName}.cluster-settings`);
  const current = new Map(settings.map((row) => [String(row["key"]), row["value"]]));
  const published = new Set(drift.current.filter((row) => row.source === "stack").map((row) => row.key));
  const checkpoints = new Set([
    ...modules.filter((module) => module.name === "cluster-manager").flatMap((module) =>
      // accounts.reconcile.last_run is rewritten by every reconcile, periodic or manual; metrics.backfill.* is the heartbeat of a running backfill.
      ["metrics.cost.last_collected", "metrics.storage.last_collected", "metrics.storage.usage_snapshot", "accounts.reconcile.last_completed", "accounts.reconcile.last_run", "metrics.backfill.cost"].map((key) => `${module.module_id}.${key}`)),
    ...modules.filter((module) => module.name === "scheduler").flatMap((module) =>
      ["images.refresh_requested_release", "images.refreshed_release", "images.image_refresh_last_run_on", "metrics.backfill.jobs"].map((key) => `${module.module_id}.${key}`)),
    // The image pipelines advance their release and monthly checkpoints as soon as the new modules run.
    ...modules.filter((module) => module.name === "virtual-desktop-controller").flatMap((module) =>
      // The stack expiry digest claims its weekly row on the first tick after the controller starts.
      ["software_stacks.image_refresh_last_run_on", "software_stacks.images_baked_release", "software_stacks.expiry_last_digest_on"].map((key) => `${module.module_id}.${key}`)),
    // The desktop controller records the release it seeded base stacks for when it starts on a new version.
    ...modules.filter((module) => module.name === "virtual-desktop-controller").map((module) => `${module.module_id}.software_stacks.base_stacks_seeded_release`),
  ]);
  for (const [key, value] of expected) {
    // Application checkpoints can advance while deployment runs; configuration cannot.
    if (!published.has(key) && checkpoints.has(key)) continue;
    if (!published.has(key) && !isDeepStrictEqual(current.get(key), value)) {
      const scheduler = modules.find((module) => module.name === "scheduler" && key === `${module.module_id}.compute_node_ami`);
      if (scheduler !== undefined && typeof current.get(key) === "string" && current.get(key) !== ""
        && settings.find((row) => row["key"] === key)?.["source"] === "sdk") {
        // Promotion atomically updates the default AMI and this row after validation.
        const builds = await scanModuleTable(deps, `${options.clusterName}.${scheduler.module_id}.image-builds`);
        if (builds.some((row) => row["base_os"] === expected.get(`${scheduler.module_id}.compute_node_os`)
          && ["x86_64", "arm64"].includes(String(row["architecture"]))
          && row["kind"] === "compute" && row["status"] !== "failed"
          && row["current_image_id"] === current.get(key))) {
          deps.out(`Completion verified pipeline promotion for ${key}: ${String(current.get(key))}`);
          continue;
        }
      }
      throw new ClusterConfigError(`Completion verification failed for setting ${key}`);
    }
  }
  for (const stack of drift.stacks ?? []) {
    if (!stack.selected) continue;
    const stackName = valueAsString(modules.find((module) => module.module_id === stack.moduleId)?.stack_name) || `${options.clusterName}-${stack.moduleId}`;
    const publishedNow = stack.target === undefined ? await deployedPublishedKeys(deps, stackName) : undefined;
    for (const [key, value] of Object.entries(stack.target ?? stack.previous)) {
      const fullKey = `${stack.moduleId}.${key}`;
      // Skip keys the deployed stack no longer publishes; its template is the completion contract.
      if (publishedNow !== undefined && !publishedNow.has(key)) {
        deps.out(`${fullKey} is no longer published by the deployed ${stackName} stack`);
        continue;
      }
      if (!current.has(fullKey) || (stack.target !== undefined && !isDeepStrictEqual(current.get(fullKey), value))) {
        throw new ClusterConfigError(`Completion verification failed for published setting ${fullKey}`);
      }
    }
  }
  if (drift.replaceGlobalSettings !== false) {
    for (const key of current.keys()) if (key.startsWith("global-settings.") && !expected.has(key)) throw new ClusterConfigError(`Completion verification failed for removed setting ${key}`);
  }
  const after = await clusterModules(deps, options.clusterName);
  for (const module of modules.filter((entry) => entry.type !== "config")) {
    if (options.modules?.length && !options.modules.includes(module.module_id)) continue;
    const updated = after.find((row) => row.module_id === module.module_id);
    if (updated?.status !== "deployed" || updated.version !== ideaVersion()) throw new ClusterConfigError(`Completion verification failed for module ${module.module_id}`);
  }
  deps.out("Completion verified: settings and deployed module versions read back");
}

const wholeSeconds = (ms: number): number => Math.round(ms / 1000);

/**
 * Wall-clock marks for one upgrade run: a line when each phase starts and ends and when each stack
 * ends, and a table at the end. Measurement only; nothing waits on it.
 */
export class UpgradeTiming {
  private readonly rows: string[][] = [];
  private startedAt: number | undefined;
  private current: { name: string; startedAt: number } | undefined;
  private readonly deps: Pick<UpgradeDeps, "now" | "out">;

  // The clock is first read by the first phase, so a refusal before it touches nothing else.
  constructor(deps: Pick<UpgradeDeps, "now" | "out">) {
    this.deps = deps;
  }

  private mark(at: number): string {
    return `${new Date(at).toISOString().slice(11, 19)}Z +${wholeSeconds(at - (this.startedAt ?? at))}s`;
  }

  phase(name: string): void {
    this.close();
    const at = this.deps.now();
    this.startedAt ??= at;
    this.current = { name, startedAt: at };
    this.deps.out(`timing ${this.mark(at)}: ${name} started`);
  }

  stack(event: StackTiming): void {
    const took = wholeSeconds(event.endedAt - event.startedAt);
    this.rows.push([this.current?.name ?? "", event.stackName, String(took)]);
    this.deps.out(`timing ${this.mark(event.endedAt)}: ${event.stackName} ${event.ok ? "deployed" : "failed"} in ${took}s`);
  }

  /** Closes the open phase and prints the table, whatever the run's outcome. */
  summary(): void {
    if (this.startedAt === undefined) return;
    this.close();
    this.rows.push(["total", "", String(wholeSeconds(this.deps.now() - this.startedAt))]);
    this.deps.out(`Upgrade timing (seconds)\n${renderTable(["phase", "stack", "seconds"], this.rows)}`);
  }

  private close(): void {
    if (this.current === undefined) return;
    const at = this.deps.now();
    const took = wholeSeconds(at - this.current.startedAt);
    this.rows.push([this.current.name, "", String(took)]);
    this.deps.out(`timing ${this.mark(at)}: ${this.current.name} took ${took}s`);
    this.current = undefined;
  }
}

/**
 * The deployment id of an upgrade that did not finish. Phase 2 writes the module-set owners row and
 * only a completed upgrade removes it; every stack the run deployed published the run's id, the
 * cluster stack first. Undefined when no upgrade was left unfinished or no stack recorded an id.
 */
export function unfinishedUpgradeDeploymentId(settings: readonly Record<string, unknown>[], moduleSet: string): string | undefined {
  if (!settings.some((row) => row["key"] === "cluster.upgrade_module_set_owners")) return undefined;
  const clusterModule = settingString(settings, `global-settings.module_sets.${moduleSet}.cluster.module_id`) ?? "cluster";
  return settingString(settings, `${clusterModule}.deployment_id`);
}

/** Execute Phases 1 through 4 after every pre-flight refusal has passed. */
export async function upgradeCluster(deps: UpgradeDeps, options: UpgradeCommandOptions): Promise<void> {
  const timing = new UpgradeTiming(deps);
  try {
    await runUpgrade(deps, options, timing);
  } finally {
    timing.summary();
  }
}

export type TokenMigrationPhase = "run1" | "run2" | "none";

/**
 * Enforce the two-run Cognito-to-IDEA migration guards before any state is mutated.
 *
 * - An older cluster (Cognito user pool present, `token_issuer` absent or `cognito`) without
 *   `--migration-mode` and without `identity-provider.idea.migration = ready` stops and prints the
 *   run 1 command.
 * - Run 1 (`--migration-mode`) allows SAML with a warning and keeps `token_issuer` on Cognito.
 * - Run 2 (without `--migration-mode`, after `migration = ready`) refuses SAML and verifies every
 *   deployed module finished run 1 on this release before switching `token_issuer` to `idea`.
 */
export function checkTokenMigration(
  deps: Pick<UpgradeDeps, "out">,
  options: Pick<UpgradeCommandOptions, "clusterName" | "awsRegion" | "awsProfile" | "migrationMode" | "moduleSet">,
  settings: readonly Record<string, unknown>[],
  modules: readonly ModuleInfo[],
): TokenMigrationPhase {
  const args = clusterArguments(options);
  const issuer = settingString(settings, TOKEN_ISSUER_KEY) ?? "cognito";
  const userPoolId = settingString(settings, "identity-provider.cognito.user_pool_id");
  const hasPool = userPoolId !== undefined && userPoolId.trim() !== "";
  const migration = settingString(settings, IDEA_MIGRATION_KEY);
  const ssoEnabled = settings.find((row) => row.key === "identity-provider.cognito.sso_enabled")?.value === true;
  const ssoType = settingString(settings, "identity-provider.cognito.sso_idp_provider_type");

  if (issuer === "idea") {
    if (options.migrationMode === true) {
      throw new ClusterConfigError(
        `This cluster already issues IDEA tokens (${TOKEN_ISSUER_KEY} = idea). Run upgrade-cluster without --migration-mode:\n  ./idea-admin.sh upgrade-cluster ${args}`,
      );
    }
    if (hasPool && migration === "ready" && unfinishedUpgradeDeploymentId(settings, options.moduleSet) !== undefined) {
      return "run2";
    }
    return "none";
  }
  if (!hasPool) {
    return "none";
  }
  if (options.migrationMode === true) {
    if (ssoEnabled && ssoType === "SAML") {
      deps.out(
        "warning: this cluster uses SAML single sign-on. Run 1 allows it, but run 2 refuses SAML. Move single sign-on to OIDC before running upgrade-cluster without --migration-mode.",
      );
    }
    return "run1";
  }
  if (migration !== "ready") {
    throw new ClusterConfigError(
      `This cluster still issues Cognito tokens and has not completed migration run 1. Nothing was changed. Run:\n  ./idea-admin.sh upgrade-cluster --migration-mode ${args}`,
    );
  }
  if (ssoEnabled && ssoType === "SAML") {
    throw new ClusterConfigError(
      "Run 2 refuses a cluster on SAML single sign-on. Move single sign-on to OIDC before running upgrade-cluster.",
    );
  }
  // from run 2 on the portal signs people in with the provider itself, at its own redirect URL
  const usesDomain = (settingString(settings, "identity-provider.cognito.domain_url") ?? "") !== "";
  if (ssoEnabled && usesDomain && settings.find((row) => row.key === SSO_CALLBACK_CONFIRMED_KEY)?.value !== true) {
    throw new ClusterConfigError(
      "Run 2 needs the identity provider to accept the portal's own redirect URL. Nothing was changed. " +
        `Print the URL and register it, then confirm it and sign in once:\n  ./idea-admin.sh sso show-idp-info --provider-type OIDC ${args}\n  ./idea-admin.sh sso confirm-callback ${args}`,
    );
  }
  const behind = modulesBehindRelease(modules);
  if (behind.length > 0) {
    throw new ClusterConfigError(
      `Run 2 requires every deployed module to have finished run 1 on release ${ideaVersion()}, but ${behind.map((module) => module.module_id).join(", ")} are still behind. Run:\n  ./idea-admin.sh upgrade-cluster --migration-mode ${args}`,
    );
  }
  return "run2";
}

async function runUpgrade(deps: UpgradeDeps, options: UpgradeCommandOptions, timing: UpgradeTiming): Promise<void> {
  // Validate the source release and deployment mode before any mutation.
  // An incomplete inventory cannot establish a safe starting release.
  const modulesBefore = await clusterModules(deps, options.clusterName);
  if (modulesBefore.length === 0) throw new ClusterConfigError("Missing module rows");
  const floorRefusal = upgradeFloorRefusal(options.clusterName, modulesBefore);
  if (floorRefusal !== undefined) throw new ClusterConfigError(floorRefusal);
  const initialSettings = await scanAll(deps, `${options.clusterName}.cluster-settings`);
  if (initialSettings.find((row) => row.key === "ecs.enabled")?.value !== true ||
    initialSettings.find((row) => row.key === "ecs.retain_existing_hosts")?.value === true) {
    throw new ClusterConfigError(HOST_CONTROL_PLANE_REFUSAL);
  }
  const incompleteMigration = initialSettings.filter((row) =>
    (row.key === "cluster.upgrade_historical_pending" && row.value === true) ||
    (typeof row.key === "string" && row.key.endsWith(".maintenance.upgrade_baseline") && row.value != null));
  if (incompleteMigration.length > 0) {
    throw new ClusterConfigError(`Incomplete migration (${incompleteMigration.map((row) => row.key).join(", ")}): recover and complete the previous upgrade with the 26.10.9 administrator first.\nRun from the checkout with your cluster name and region: ${RECOVERY_COMMAND}`);
  }
  const migrationPhase = checkTokenMigration(deps, options, initialSettings, modulesBefore);
  // Refused before anything is written: an analytics upgrade that would drop the VPC-wide OpenSearch
  // rule while a deployed service holds no rule of its own (the deploy re-checks the same rule).
  const published = new Set(initialSettings.filter((row) => typeof row.key === "string" && row.key.endsWith(".opensearch_ingress_rule")
    && typeof row.value === "string" && row.value !== "").map((row) => String(row.key).slice(0, -".opensearch_ingress_rule".length)));
  const selectedIds = options.modules?.length ? options.modules : modulesBefore.map((module) => module.module_id);
  refuseAnalyticsAheadOfServices(modulesBefore, selectedIds, true, (module) => published.has(module.module_id));
  // A module id the modules table does not hold would deploy nothing while the settings are rewritten.
  const unknown = (options.modules ?? []).filter((id) => !modulesBefore.some((module) => module.module_id === id));
  if (unknown.length > 0) throw new ClusterConfigError(`Unknown module ${unknown.join(", ")}: this cluster's modules are ${modulesBefore.map((module) => module.module_id).join(", ")}`);
  // a bad value fails here, before any write, rather than when the deploy starts
  const terminationProtection = asBoolFlag(options.terminationProtection, true);
  const maxParallel = Number(options.maxParallel ?? DEFAULT_MAX_PARALLEL);
  if (!Number.isInteger(maxParallel) || maxParallel < 1) {
    throw new ClusterConfigError(`--max-parallel must be a whole number of at least 1, not ${String(options.maxParallel)}`);
  }
  refuseLustreAppsOrData((key) => {
    const value = initialSettings.find((row) => row.key === key)?.value;
    return typeof value === "string" ? value : undefined;
  });
  // the values file the run regenerates from is checked too, before the run writes anything
  const localValues = valuesFilePath(options.clusterName, options.awsRegion);
  if (existsSync(localValues)) {
    const values = loadValuesFile(localValues);
    for (const name of ["apps", "data"] as const) {
      const provider = values[`storage_${name}_provider`];
      refuseLustreSharedStorage(name, typeof provider === "string" ? provider : undefined);
    }
  }
  let cleared: ClearedInstance[] = [];
  timing.phase("Pre-flight");
  const startedAt = deps.now();
  try {
    if (await upgradeDeploysEcs(deps, options)) await checkAwsvpcTrunking(deps, options);
    const baseOs = await resolveUpgradeBaseOs(deps, options);
    await validateBaseOs(deps, options, baseOs);
    const eolPlans = await checkEolBaseOs(deps, options);
    const allModules = options.modules === undefined || options.modules.length === 0;
    deps.out(allModules ? "No modules specified, upgrading all modules" : `Upgrade scope: Specific modules - ${options.modules?.join(", ")}`);
    const driftInput = await prepareUpgradeDriftInput(deps, { ...options, baseOs });
    const driftReport = compareUpgradeDrift(driftInput);
    deps.out(renderUpgradeDrift(driftReport));
    await confirmConfigDrift(deps, options, driftReport);
    const expected = new Map(driftInput.current.map((row) => [row.key, row.value]));
    const expectedModules = new Map(modulesBefore.map((module) => [module.module_id, module]));
    const originalDeps = deps;
    deps = Object.create(deps) as UpgradeDeps;
    deps.configWriter = async (input) => {
      const writer = await originalDeps.configWriter(input);
      return {
        async syncModulesInDb(modules) {
          for (const module of modules) if (!expectedModules.has(module.id)) expectedModules.set(module.id, { module_id: module.id, name: module.name, type: module.type });
          await writer.syncModulesInDb(modules);
        },
        async syncClusterSettingsInDb(entries, overwrite, source) {
          for (const entry of entries) if (overwrite || !expected.has(entry.key)) expected.set(entry.key, entry.value);
          await writer.syncClusterSettingsInDb(entries, overwrite, source);
        },
        async setConfigEntry(key, value, source) { expected.set(key, value); await writer.setConfigEntry(key, value, source); },
        async deleteConfigEntries(prefix) {
          for (const key of expected.keys()) if (key.startsWith(prefix)) expected.delete(key);
          await writer.deleteConfigEntries(prefix);
        },
      };
    };
    // The stack rows change only after the operator agrees, as the upgrade guide says.
    if (options.force !== true && eolPlans.some((plan) => plan.toDelete.length > 0 || plan.toDisable.length > 0)) {
      const confirm = await deps.prompt({ message: "Apply the end-of-life eVDI software stack changes listed above?", default: false });
      if (confirm !== true && confirm !== "Yes") throw new ExitWithCode(0);
    }
    await applyEolSoftwareStacks(deps, options.awsRegion, eolPlans);

    timing.phase("Phase 1");
    deps.out("Phase 1: Update Base OS in values.yml");
    resolveRegionAmi((deps.regionAmiConfig ?? loadRegionAmiConfig)(), options.awsRegion, baseOs);
    await updateValuesBaseOs(deps, options, baseOs);

    let configDir = join(valuesFilePath(options.clusterName, options.awsRegion), "..", "config");
    if (options.skipGlobalSettingsUpdate !== true) {
      if (options.force !== true) {
        const confirm = await deps.prompt({ message: "Continue with global settings backup and update?", default: true });
        if (confirm !== true && confirm !== "Yes") throw new ExitWithCode(0);
      }
      timing.phase("Phase 2");
      deps.out("Phase 2: Global Settings Backup and Update");
      configDir = await backupAndUpdateGlobalSettings(deps, options, modulesBefore);
    }

    let syncFullConfig = options.force === true;
    if (options.force !== true) {
      const confirm = await deps.prompt({ message: "Sync full configuration to add new values?", default: true });
      syncFullConfig = confirm === true || confirm === "Yes";
    }
    if (syncFullConfig) {
      if (options.skipGlobalSettingsUpdate === true) {
        const values = loadValuesFile(valuesFilePath(options.clusterName, options.awsRegion));
        generateConfigFromTemplates(values, configDir, { vpcEndpoints: await vpcEndpointsFor(deps, values, options.awsProfile) });
      }
      timing.phase("Phase 2b");
      deps.out("Phase 2b: Sync full configuration without overwrite");
      await syncFullConfiguration(deps, options, configDir, modulesBefore);
    }

    timing.phase("Phase 3");
    deps.out("Phase 3: Update AMI IDs and Settings");
    let updateAmis = options.force === true;
    if (options.force !== true) {
      const confirm = await deps.prompt({ message: "Continue with AMI and settings updates?", default: true });
      updateAmis = confirm === true || confirm === "Yes";
    }
    if (updateAmis) {
      const writer = await deps.configWriter({ clusterName: options.clusterName, awsRegion: options.awsRegion, awsProfile: options.awsProfile });
      await applyPhase3Entries(writer, [...(driftInput.phase3 ?? []), ...(driftInput.providerCutover ?? [])], driftInput.current, deps.out);
    }
    // This release's task definitions (the bastion health check among them) need this release's
    // image; deploying them on the stored older one rolls the bastion back and stops the upgrade.
    const imageMove = (driftInput.phase3 ?? []).find((entry) => entry.key === "ecs.image");
    if (!updateAmis && imageMove !== undefined) {
      throw new Error(`Phase 3 (AMI and settings updates) was skipped, so ecs.image is still ${String(driftInput.current.find((row) => row.key === "ecs.image")?.value)}, ` +
        `and this release's modules cannot deploy on it. Nothing was deployed. Run the upgrade again and answer Yes to the AMI and settings updates.`);
    }

    timing.phase("Phase 4");
    deps.out("Phase 4: Module Deployment");
    if (!options.force && allModules) {
      const confirm = await deps.prompt({ message: "Proceed with deploying all modules?", default: true });
      if (confirm !== true && confirm !== "Yes") throw new ExitWithCode(0);
    }
    if (migrationPhase === "run2") {
      await deps.copySsoProvider(options);
      const writer = await deps.configWriter({ clusterName: options.clusterName, awsRegion: options.awsRegion, awsProfile: options.awsProfile });
      await writer.setConfigEntry(TOKEN_ISSUER_KEY, "idea");
      deps.out(`Set ${TOKEN_ISSUER_KEY} = idea for migration run 2`);
    }
    try {
      cleared = await clearTerminationProtection(deps, options.awsRegion, await moduleInstances(deps, options));
    } catch (error) {
      deps.out(`warning: pre-upgrade termination-protection sweep failed: ${(error as Error).message}. Verify replaced instances are terminated after the upgrade.`);
    }
    // Reusing an unfinished run's id keeps the templates of the stacks it deployed identical, so a
    // re-run finds them unchanged (an empty change set, nothing executed) instead of updating each.
    const resumedId = options.deploymentId ? undefined : unfinishedUpgradeDeploymentId(initialSettings, options.moduleSet);
    const deploymentId = options.deploymentId || resumedId || deps.uuid();
    deps.out(resumedId === undefined
      ? `Deployment id ${deploymentId}. If this run is interrupted, run the same upgrade-cluster command again: it reuses this id, and stacks already deployed show no changes.`
      : `Deployment id ${deploymentId}, reused from the upgrade that did not finish: stacks it deployed show no changes.`);
    const deployment: UpgradeDeploymentOptions = {
      refreshHosts: options.refreshHosts,
      hostPoolRerunCommand: refreshHostsCommand("upgrade-cluster", options, options.modules),
      clusterName: options.clusterName,
      awsRegion: options.awsRegion,
      awsProfile: options.awsProfile,
      terminationProtection,
      deploymentId,
      forceBuildBootstrap: options.forceBuildBootstrap === true,
      rollback: options.rollback !== false,
      optimizeDeployment: options.optimizeDeployment === true,
      moduleSet: options.moduleSet,
      allModules,
      moduleIds: allModules ? undefined : options.modules,
      allowReplacement: options.allowReplacement,
      onStack: (event) => timing.stack(event),
      serial: options.serial === true,
      maxParallel,
    };
    try {
      await deps.deploy(deployment);
    } catch (error) {
      // The settings Phases 2 and 3 wrote stay with the stacks that deployed, so the bucket copy
      // of values.yml follows them and a retry from another machine regenerates the same rows.
      // Termination protection stays cleared: a stack may still be replacing an instance.
      await saveValuesFile(deps, options);
      timing.phase("Verification");
      try {
        await verifyCluster(deps, { ...options, since: startedAt });
      } catch (verification) {
        deps.out(`warning: could not verify the cluster after the failed deployment: ${(verification as Error).message}`);
      }
      throw error;
    }
    // Every module is upgraded and serving by now; a failed second cluster pass leaves the wide
    // rule in place, so the rest of the upgrade still runs and the failure is reported at the end.
    let convergence: unknown;
    timing.phase("Broker rule pass");
    try {
      await convergeBrokerListenerRules(deps, options, deployment);
    } catch (error) {
      convergence = error;
      deps.out(`warning: ${(error as Error).message}`);
    }
    timing.phase("Completion");
    if (options.skipGlobalSettingsUpdate !== true) await removeObsoleteGlobalSettings(deps, options, configDir);
    let restore = cleared;
    try {
      restore = [...new Map([...cleared, ...await moduleInstances(deps, options)].map((instance) => [instance.instanceId, instance])).values()];
    } catch (error) {
      deps.out(`warning: could not enumerate current instances for protection restoration: ${(error as Error).message}`);
    }
    try {
      await restoreTerminationProtection(deps, options.awsRegion, restore, cleared);
    } catch (error) {
      deps.out(`warning: could not restore termination protection: ${(error as Error).message}`);
      await warnClearedProtection(deps, options.awsRegion, cleared);
    }
    // restored, or already reported above; the outer catch must not report it again
    cleared = [];
    await verifyUpgradeCompletion(deps, options, [...expectedModules.values()], expected, driftInput);
    await saveValuesFile(deps, options);
    if (options.keepBorrowedHosts !== true) {
      try {
        await returnBorrowedHosts(deps, options);
      } catch (error) {
        deps.out(`warning: could not return a borrowed host: ${(error as Error).message}. Run return-hosts later.`);
      }
    }
    await (await deps.configWriter(options)).deleteConfigEntries("cluster.upgrade_module_set_owners");
    // the rollout wait has its own row, so the Verification row stays comparable with earlier runs
    timing.phase("Rollout settle");
    const verified = await verifyCluster(deps, { ...options, since: startedAt, settleMs: SETTLE_LIMIT_MS, onSettled: () => timing.phase("Verification") });
    if (convergence !== undefined || !verified) {
      await removeUserPoolDomain(deps, { ...options, unverified: true }, async () => {})
        .catch((error: unknown) => deps.out(`warning: could not check the user pool domain: ${(error as Error).message}`));
    }
    if (convergence !== undefined) throw convergence;
    if (!verified) {
      throw new ClusterConfigError(`Every stack deployed, but the verification above found problems. Re-run ideactl verify-cluster --cluster-name ${options.clusterName} --aws-region ${options.awsRegion}${options.awsProfile ? ` --aws-profile ${options.awsProfile}` : ""} once they settle; it changes nothing. Do not re-run the upgrade for this: it has finished and would roll every stack again.`);
    }
    // last, with every module proven healthy without it: the domain is what they would fall back to
    timing.phase("User pool domain");
    await removeUserPoolDomain(deps, { ...options, moduleIds: deployment.moduleIds }, (moduleId, domainPrefix) =>
      deps.deploy({ ...deployment, allModules: false, moduleIds: [moduleId], removeUserPoolDomain: domainPrefix }));
    if (migrationPhase === "run1") {
      const modulesAfter = await clusterModules(deps, options.clusterName);
      const remaining = modulesBehindRelease(modulesAfter);
      if (remaining.length === 0) {
        const writer = await deps.configWriter({ clusterName: options.clusterName, awsRegion: options.awsRegion, awsProfile: options.awsProfile });
        await writer.setConfigEntry(IDEA_MIGRATION_KEY, "ready");
        deps.out(
          `Migration run 1 finished (${IDEA_MIGRATION_KEY} = ready). Start run 2 with: ./idea-admin.sh upgrade-cluster ${clusterArguments(options)}`,
        );
      } else {
        deps.out(
          `Migration run 1 is not ready for run 2 yet: ${remaining.map((module) => module.module_id).join(", ")} are not on release ${ideaVersion()}.`,
        );
      }
    } else if (migrationPhase === "run2") {
      deps.out(
        `Migration run 2 finished (${TOKEN_ISSUER_KEY} = idea). The Cognito user pool stays in place until removed. To remove it later, run: ./idea-admin.sh sso remove-user-pool ${clusterArguments(options)}`,
      );
    }
    deps.out("All upgrade phases completed successfully");
  } catch (error) {
    await warnClearedProtection(deps, options.awsRegion, cleared);
    throw error;
  }
}

/** Register the command group. The caller supplies all replayable external effects. */
export function registerUpgradeCommands(program: Command, deps: UpgradeDeps): void {
  program
    .command("upgrade-cluster")
    .description("upgrade an existing cluster")
    .requiredOption("--cluster-name <cluster-name>", "Cluster Name")
    .requiredOption("--aws-region <aws-region>", "AWS Region")
    .option("--aws-profile <aws-profile>", "AWS Profile Name")
    .option("--termination-protection <termination-protection>", "Set termination protection to true or false. Default: true", "true")
    .option("--refresh-hosts", "Replace outdated ECS hosts and wait for directory join before deploying further modules.")
    .option("--keep-borrowed-hosts", "Leave a container host the upgrade added beyond the host group minimum in service.")
    .option("--deployment-id <deployment-id>", "A UUID to identify the deployment.")
    .option("--base-os <base-os>", "Base OS to upgrade to.")
    .option("--force-build-bootstrap", "Render bootstrap packages again.")
    .option("--rollback", "Rollback stack to stable state on failure. Default.", true)
    .option("--no-rollback", "Do not roll back on failure.")
    // An upgrade redeploys every module, and stacks of one deployment priority read nothing the
    // others write, so they go together: the scheduler no longer queues behind the desktop stack.
    .option("--optimize-deployment", "Deploy the stacks of one priority group in parallel. Default.", true)
    .option("--no-optimize-deployment", "Deploy one stack at a time.")
    .option("--serial", "Use the earlier priority groups: analytics and the bastion each deploy in a group of their own.")
    .option("--max-parallel <count>", `Stacks of one priority group deployed at once. Default: ${DEFAULT_MAX_PARALLEL}`, String(DEFAULT_MAX_PARALLEL))
    .option("--module-set <module-set>", "Name of the ModuleSet. Default: default", "default")
    .option("--force", "Skip all confirmation prompts.")
    .option(
      "--accept-config-drift",
      "Accept differing operator or unknown-source rows this upgrade overwrites. Not covered by --force.",
    )
    .option(
      "--allow-replacement <logical-id>",
      "Accept a change-set entry the deploy guard would refuse, by logical ID. Repeatable.",
      (value: string, previous: string[] = []) => [...previous, value],
    )
    .option("--skip-release-image-check", "Skip the registry lookup and move to the release image without verifying it exists.")
    .option("--skip-global-settings-update", "Skip updating global settings.")
    .option("--disable-eol-stacks-in-use", "Disable end-of-life eVDI software stacks that are in use.")
    .option(
      "--migration-mode",
      "Run 1 of the Cognito-to-IDEA sign-in migration: deploy dual-token verification while Cognito still issues tokens.",
    )
    .argument("[modules...]", "module ids")
    .action(async (modules: string[], commandOptions: UpgradeCommandOptions) => {
      await upgradeCluster(deps, { ...commandOptions, modules });
    });
  registerVerifyClusterCommand(program, deps);
  program
    .command("return-hosts")
    .description("drain and remove a container host the host group holds beyond its minimum")
    .requiredOption("--cluster-name <cluster-name>", "Cluster Name")
    .requiredOption("--aws-region <aws-region>", "AWS Region")
    .option("--aws-profile <aws-profile>", "AWS Profile Name")
    .action(async (options: Pick<UpgradeCommandOptions, "clusterName" | "awsRegion" | "awsProfile">) => {
      await returnBorrowedHosts(deps, options);
    });
}

/**
 * Attach live SDK implementations to the command-core dependencies. Imports
 * occur only when an upgrade operation reaches the corresponding phase.
 */
/**
 * The live account-settings reader behind the container pre-flight. Deploy, quick-setup and
 * upgrade all run that pre-flight, so they all need it: without it the check cannot read the
 * account and refuses every container deployment.
 */
export function liveEcsAccountSettings(): EcsAccountSettingsApi {
  return {
    async listAccountSettings(input) {
      const { ECSClient, ListAccountSettingsCommand } = await import("@aws-sdk/client-ecs");
      const client = new ECSClient(await upgradeLiveClientOptions(input.awsRegion, input.awsProfile));
      const result = await client.send(
        new ListAccountSettingsCommand({ effectiveSettings: input.effectiveSettings, name: input.name }),
      );
      return (result.settings ?? []).flatMap((setting) =>
        setting.name === undefined || setting.value === undefined
          ? []
          : [{ name: setting.name.toString(), value: setting.value }],
      );
    },
  };
}

export function createLiveUpgradeDeps(deps: Deps): UpgradeDeps {
  const ecsAccountSettings = liveEcsAccountSettings();
  const containerHosts = deps.containerHosts ?? liveContainerHosts();
  const ec2: UpgradeEc2Api = {
    async describeImages(input) {
      const { DescribeImagesCommand, EC2Client } = await import("@aws-sdk/client-ec2");
      const result = await new EC2Client(await awsClientOptions(input.awsRegion)).send(
        new DescribeImagesCommand({ ImageIds: input.imageIds }),
      );
      return (result.Images ?? []).map((image) => ({
        ImageId: image.ImageId,
        Name: image.Name,
        CreationDate: image.CreationDate,
      }));
    },
    async describeInstanceTypeOfferings(input) {
      const { DescribeInstanceTypeOfferingsCommand, EC2Client } = await import("@aws-sdk/client-ec2");
      const client = new EC2Client(await awsClientOptions(input.awsRegion));
      const types: string[] = [];
      let nextToken: string | undefined;
      do {
        const result = await client.send(
          new DescribeInstanceTypeOfferingsCommand({
            LocationType: "region",
            Filters: [{ Name: "instance-type", Values: [input.instanceType] }],
            NextToken: nextToken,
          }),
        );
        for (const offering of result.InstanceTypeOfferings ?? []) if (offering.InstanceType !== undefined) types.push(offering.InstanceType.toString());
        nextToken = result.NextToken;
      } while (nextToken);
      return types;
    },
    async describeInstanceAttribute(input) {
      const { DescribeInstanceAttributeCommand, EC2Client } = await import("@aws-sdk/client-ec2");
      const result = await new EC2Client(await awsClientOptions(input.awsRegion)).send(
        new DescribeInstanceAttributeCommand({ InstanceId: input.instanceId, Attribute: "disableApiTermination" }),
      );
      return result.DisableApiTermination?.Value === true;
    },
    async modifyInstanceAttribute(input) {
      const { EC2Client, ModifyInstanceAttributeCommand } = await import("@aws-sdk/client-ec2");
      await new EC2Client(await awsClientOptions(input.awsRegion)).send(
        new ModifyInstanceAttributeCommand({
          InstanceId: input.instanceId,
          DisableApiTermination: { Value: input.protected },
        }),
      );
    },
    async createTags(input) {
      const { CreateTagsCommand, EC2Client } = await import("@aws-sdk/client-ec2");
      await new EC2Client(await awsClientOptions(input.awsRegion)).send(
        new CreateTagsCommand({ Resources: [input.instanceId], Tags: [{ Key: TERMINATION_PROTECTION_TAG, Value: input.value }] }),
      );
    },
    async deleteTags(input) {
      const { DeleteTagsCommand, EC2Client } = await import("@aws-sdk/client-ec2");
      await new EC2Client(await awsClientOptions(input.awsRegion)).send(
        new DeleteTagsCommand({ Resources: [input.instanceId], Tags: [{ Key: TERMINATION_PROTECTION_TAG }] }),
      );
    },
    async describeLiveInstances(input) {
      const { DescribeInstancesCommand, EC2Client } = await import("@aws-sdk/client-ec2");
      const client = new EC2Client(await awsClientOptions(input.awsRegion));
      const ids: string[] = [];
      let nextToken: string | undefined;
      do {
        const result = await client.send(new DescribeInstancesCommand({
          Filters: [
            { Name: "instance-id", Values: input.instanceIds },
            { Name: "instance-state-name", Values: ["pending", "running", "stopping", "stopped"] },
            ...(input.tagKey === undefined ? [] : [{ Name: "tag-key", Values: [input.tagKey] }]),
          ],
          NextToken: nextToken,
        }));
        ids.push(...(result.Reservations ?? []).flatMap((reservation) => reservation.Instances ?? [])
          .flatMap((instance) => instance.InstanceId === undefined ? [] : [instance.InstanceId]));
        nextToken = result.NextToken;
      } while (nextToken);
      return ids;
    },
  };

  return {
    ...deps,
    ec2,
    ecsAccountSettings,
    containerHosts,
    clusterHealth: liveClusterHealth(),
    async copySsoProvider(options) {
      const { sso } = createLiveRemainingOperatorDeps(deps);
      await copySsoProvider(typeof sso === "function" ? await sso(options) : sso, options.clusterName);
    },
    cloudFormation: {
      async listStackResources(input) {
        const { CloudFormationClient, ListStackResourcesCommand } = await import("@aws-sdk/client-cloudformation");
        const result = await new CloudFormationClient(await awsClientOptions(input.awsRegion)).send(
          new ListStackResourcesCommand({ StackName: input.stackName, NextToken: input.nextToken }),
        );
        return {
          instanceIds: (result.StackResourceSummaries ?? [])
            .filter((resource) => resource.ResourceType === "AWS::EC2::Instance")
            .map((resource) => resource.PhysicalResourceId)
            .filter((instanceId): instanceId is string => instanceId !== undefined),
          nextToken: result.NextToken,
        };
      },
    },
    openSearch: {
      async describeDomain(input) {
        const { DescribeDomainCommand, OpenSearchClient } = await import("@aws-sdk/client-opensearch");
        const result = await new OpenSearchClient(await awsClientOptions(input.awsRegion)).send(
          new DescribeDomainCommand({ DomainName: input.domainName }),
        );
        const serviceSoftware = result.DomainStatus?.ServiceSoftwareOptions;
        return {
          engineVersion: result.DomainStatus?.EngineVersion,
          serviceSoftwareOptions: serviceSoftware === undefined ? undefined : {
            newVersion: serviceSoftware.NewVersion,
            updateAvailable: serviceSoftware.UpdateAvailable,
            updateStatus: serviceSoftware.UpdateStatus,
          },
        };
      },
      async listInstanceTypeDetails(input) {
        const { ListInstanceTypeDetailsCommand, OpenSearchClient } = await import("@aws-sdk/client-opensearch");
        const result = await new OpenSearchClient(await awsClientOptions(input.awsRegion)).send(
          new ListInstanceTypeDetailsCommand({ EngineVersion: input.engineVersion }),
        );
        return (result.InstanceTypeDetails ?? []).flatMap((detail) =>
          detail.InstanceType === undefined ? [] : [detail.InstanceType.toString()],
        );
      },
    },
    eolSoftwareStacks: {
      async setEnabled(input) {
        const { DynamoDBClient } = await import("@aws-sdk/client-dynamodb");
        const { DynamoDBDocumentClient, UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
        const client = DynamoDBDocumentClient.from(new DynamoDBClient(await awsClientOptions(input.awsRegion)));
        await client.send(
          new UpdateCommand({
            TableName: input.tableName,
            Key: { base_os: input.baseOs, stack_id: input.stackId },
            UpdateExpression: "SET #enabled = :enabled",
            ExpressionAttributeNames: { "#enabled": "enabled" },
            ExpressionAttributeValues: { ":enabled": input.enabled },
          }),
        );
      },
      async delete(input) {
        const { DynamoDBClient } = await import("@aws-sdk/client-dynamodb");
        const { DeleteCommand, DynamoDBDocumentClient } = await import("@aws-sdk/lib-dynamodb");
        const client = DynamoDBDocumentClient.from(new DynamoDBClient(await awsClientOptions(input.awsRegion)));
        await client.send(
          new DeleteCommand({
            TableName: input.tableName,
            Key: { base_os: input.baseOs, stack_id: input.stackId },
          }),
        );
      },
    },
    deploy: (options) => defaultDeployment({ ...deps, containerHosts }, options),
  };
}

/** Build the standard deployment adapter for callers that have no special deployment hook. */
export function withDefaultUpgradeDeployment(deps: Omit<UpgradeDeps, "deploy">): UpgradeDeps {
  // Layered rather than copied: a copy drops the prototype methods of a class based deps object
  // and hides anything the caller replaces after this returns.
  return new Proxy(deps, {
    get: (target, property, receiver) =>
      property === "deploy"
        ? (options: UpgradeDeploymentOptions) => defaultDeployment(deps, options)
        : Reflect.get(target, property, receiver),
  }) as UpgradeDeps;
}
