/**
 * Rehearse the first deployment from a values file without contacting AWS.
 *
 * Each stack receives the settings generated from the values file plus the
 * settings published by earlier stacks. CloudFormation references are replaced
 * with shape-valid local values after synthesis because their concrete values
 * do not exist until deployment completes.
 */

import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { IdeaCodeAsset } from "../../src/cdk/code-asset.ts";
import { buildApp } from "../../src/cdk/app.ts";
import { certificateHooks, deploymentOrder } from "../../src/cli/deployment-helper.ts";
import { ConfigKeyNotFound, ClusterConfig, type ModuleInfo } from "../../src/config/cluster-config.ts";
import { convertConfigToKeyValuePairs, generateConfig, type ConfigEntry, type ModuleEntry } from "../../src/config/generator.ts";
import { loadValuesFile, type UserValues } from "../../src/config/values.ts";
import { CALLER_IDENTITY_KEY, CLIENT_TOKEN_API_KEY, egressNetworkKey, listRolesKey } from "../../src/cdk/synth-reads.ts";
import { serviceLinkedRolePathPrefixes } from "../../src/cdk/stacks/analytics.ts";

const DEPLOYMENT_ID = "00000000-0000-4000-8000-000000000000";
/** Rows the deploy tool writes before a module's stack runs, so no stack produces them. */
const DEPLOY_TOOL_ORIGIN = "deploy-tool";

type Settings = Map<string, unknown>;
type SettingOrigins = Map<string, string>;

export interface StackRehearsal {
  moduleId: string;
  moduleName: string;
  status: "SYNTHESIZED" | "BLOCKED";
  reads: string[];
  priorSettingSources: string[];
  publishedSettings: string[];
  freshResourceChecks: string[];
  problem?: string;
}

export interface DayZeroRehearsal {
  clusterName: string;
  containerInstallRequested: boolean;
  generatedStateProblems: string[];
  deploymentOrder: string[];
  stacks: StackRehearsal[];
  problems: string[];
  orderingProblems: string[];
  dependencyProblems: string[];
  offlineReadBlocks: string[];
  localShims: string[];
}

export interface RehearseOptions {
  valuesFile: string;
  workDir?: string;
  keepWorkDir?: boolean;
  /**
   * Answers the fresh-account reads (no OpenSearch service-linked role yet) instead of leaving
   * them unanswered, so every stack synthesizes.
   */
  completeReads?: boolean;
  /**
   * Writes each synthesized stack's exact inputs (settings, replayed reads, CDK context) under
   * `<emitInputs>/<module id>/`, the run order to `<emitInputs>/modules.json` and the settings
   * after the last stack to `<emitInputs>/cluster-settings.json`, so another
   * build of the CDK app can synthesize the same stacks from the same inputs.
   */
  emitInputs?: string;
  /** Settings rows an operator changed before the first deploy, by full key. */
  settings?: Record<string, unknown>;
}

/** One emitted stack: what `cdk cdk-app` needs to synthesize it again from files. */
export interface EmittedStack {
  moduleId: string;
  moduleName: string;
  clusterName: string;
  awsRegion: string;
  deploymentId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function valueAttribute(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return { NULL: true };
  if (typeof value === "string") return { S: value };
  if (typeof value === "number") return { N: String(value) };
  if (typeof value === "boolean") return { BOOL: value };
  if (Array.isArray(value)) return { L: value.map(valueAttribute) };
  if (isRecord(value)) {
    return {
      M: Object.fromEntries(Object.entries(value).map(([key, item]) => [key, valueAttribute(item)])),
    };
  }
  throw new Error(`unsupported generated setting type: ${typeof value}`);
}

function scanJson(settings: Settings): string {
  return JSON.stringify({
    Items: [...settings.entries()].map(([key, value]) => ({
      key: { S: key },
      value: valueAttribute(value),
      version: { N: "1" },
      source: { S: "day-zero" },
    })),
  });
}

function settingKey(moduleId: string, key: string): string {
  return `${moduleId}.${key}`;
}

function settingValue(key: string, accountId: string): string {
  const name = `day-zero-${key.replace(/[^A-Za-z0-9-]/g, "-")}`;
  if (key.includes(".iam.roles.")) return `arn:aws:iam::${accountId}:role/${name}`;
  if (key.includes(".iam.policies.")) return `arn:aws:iam::${accountId}:policy/${name}`;
  if (key.endsWith("_lambda_arn")) return `arn:aws:lambda:us-east-2:${accountId}:function:${name}`;
  if (key.endsWith("_sqs_queue_arn") || key.endsWith("_topic_arn")) return `arn:aws:sqs:us-east-2:${accountId}:${name}`;
  // A backup vault ARN is parsed by the consuming construct, which wants a colon-separated resource
  // segment. Both `..._vault_arn` and `..._vault.arn` spellings occur in the settings.
  if (key.includes("backup_vault")) return `arn:aws:backup:us-east-2:${accountId}:backup-vault:${name}`;
  // Plural spellings carry a list of ARNs, and a consumer that parses one element rejects a bare
  // placeholder, so the plural branch emits an element of the right shape rather than a bare name.
  if (key.endsWith("_arns") || key.endsWith(".arns")) {
    return `arn:aws:elasticloadbalancing:us-east-2:${accountId}:targetgroup/${name}/0123456789abcdef`;
  }
  if (key.endsWith(".signing_key_arn")) return `arn:aws:kms:us-east-2:${accountId}:key/00000000-0000-0000-0000-000000000000`;
  if (key.endsWith(".public_keys")) {
    return JSON.stringify({ keys: [{ kty: "RSA", kid: "day-zero-key", use: "sig", alg: "RS256", n: "AQAB", e: "AQAB" }] });
  }
  if (key.endsWith("_arn") || key.endsWith(".arn")) {
    return `arn:aws:service:us-east-2:${accountId}:resource/${name}`;
  }
  if (key.endsWith("_url")) return "https://example.invalid/day-zero";
  if (key.endsWith("_dns_name") || key.endsWith("_hostname")) return "day-zero.example.invalid";
  if (key.endsWith("_ip") || key.endsWith("_ips")) return "192.0.2.10";
  if (key.endsWith(".vpc_id")) return "vpc-12345678";
  if (key.includes(".network.security_groups.")) return "sg-12345678";
  if (key.includes(".subnets")) return "subnet-12345678";
  if (key.endsWith("_id")) return "day-zero-id";
  return "day-zero-value";
}

function materializeSetting(value: unknown, key: string, accountId: string): unknown {
  if (Array.isArray(value)) return value.map((item) => materializeSetting(item, key, accountId));
  if (isRecord(value)) return settingValue(key, accountId);
  return value;
}

function initialSettings(entries: ConfigEntry[]): Settings {
  return new Map(entries.map((entry) => [entry.key, entry.value]));
}

/**
 * Verifies that the production generator represented the operator's container
 * install request. A detached template or an aggregate test map cannot satisfy
 * these checks.
 */
export function validateGeneratedContainerState(
  values: UserValues,
  modules: ModuleEntry[],
  settings: ReadonlyMap<string, unknown>,
): string[] {
  const enabled = values["enable_ecs"] ?? true;
  if (enabled !== true) {
    return [
      typeof enabled === "boolean" || enabled === undefined || enabled === null
        ? "values file must set enable_ecs: true"
        : `enable_ecs must be a Boolean, got ${typeof enabled}`,
    ];
  }

  const problems: string[] = [];
  const ecsModules = modules.filter((module) => module.name === "ecs" || module.id === "ecs");
  if (
    ecsModules.length !== 1 ||
    ecsModules[0]?.name !== "ecs" ||
    ecsModules[0]?.id !== "ecs" ||
    ecsModules[0]?.type !== "stack"
  ) {
    problems.push("production generator must emit one ecs stack module");
  }
  if (settings.get("global-settings.module_sets.default.ecs.module_id") !== "ecs") {
    problems.push("generated settings must map the ecs module name to module id ecs");
  }
  if (settings.get("ecs.enabled") !== true) {
    problems.push("generated settings must contain ecs.enabled=true");
  }
  return problems;
}

function toModuleInfo(module: ModuleEntry): ModuleInfo {
  return {
    module_id: module.id,
    name: module.name,
    type: module.type,
    status: "not-deployed",
  };
}

function resourceSettings(template: unknown): Array<{ moduleId: string; settings: Record<string, unknown> }> {
  if (!isRecord(template) || !isRecord(template.Resources)) return [];
  const result: Array<{ moduleId: string; settings: Record<string, unknown> }> = [];
  for (const resource of Object.values(template.Resources)) {
    if (!isRecord(resource) || resource.Type !== "Custom::ClusterSettings" || !isRecord(resource.Properties)) continue;
    const moduleId = resource.Properties.module_id;
    const settings = resource.Properties.settings;
    if (typeof moduleId === "string" && isRecord(settings)) result.push({ moduleId, settings });
  }
  return result;
}

function templateHasType(template: unknown, resourceType: string): boolean {
  if (!isRecord(template) || !isRecord(template.Resources)) return false;
  return Object.values(template.Resources).some((resource) => isRecord(resource) && resource.Type === resourceType);
}

function freshResourceChecks(moduleName: string, template: unknown, settings: Settings): string[] {
  if (moduleName !== "cluster") return [];
  const checks: string[] = [];
  const useExistingVpc = settings.get("cluster.network.use_existing_vpc");
  if (useExistingVpc !== true && templateHasType(template, "AWS::EC2::VPC")) {
    checks.push("new VPC emitted when use_existing_vpc=false");
  } else {
    checks.push("PROBLEM: new VPC was not emitted for use_existing_vpc=false");
  }
  return checks;
}

function appendPublishedSettings(
  template: unknown,
  settings: Settings,
  origins: SettingOrigins,
  accountId: string,
  moduleName: string,
): string[] {
  const published: string[] = [];
  for (const resource of resourceSettings(template)) {
    for (const [key, value] of Object.entries(resource.settings)) {
      const fullKey = settingKey(resource.moduleId, key);
      settings.set(fullKey, materializeSetting(value, fullKey, accountId));
      origins.set(fullKey, moduleName);
      published.push(fullKey);
    }
  }
  return published.sort();
}

function dependencies(reads: Set<string>, origins: SettingOrigins): string[] {
  // `values` and `deploy-tool` are not stacks, so neither is a module that has to deploy first.
  const notAStack = new Set(["values", DEPLOY_TOOL_ORIGIN]);
  return [...new Set([...reads].map((key) => origins.get(key)).filter((source): source is string => source !== undefined && !notAStack.has(source)))].sort();
}

/**
 * The certificate ARNs the deploy tool publishes before this module's stack synthesizes. The hooks
 * come from the deploy path itself, so a certificate added there is rehearsed without a second
 * declaration; only the placeholder ARNs are local, and they carry the shape their consumers parse.
 */
function appendCertificateSettings(
  module: ModuleEntry,
  modules: ModuleEntry[],
  settings: Settings,
  origins: SettingOrigins,
  clusterName: string,
  awsRegion: string,
  accountId: string,
): string[] {
  const config = new ClusterConfig(
    [...settings].map(([key, value]) => ({ key, value })),
    modules.map(toModuleInfo),
  );
  const published: string[] = [];
  for (const hook of certificateHooks(config, clusterName, toModuleInfo(module))) {
    const name = hook.request.certificateName;
    const rows: Array<[string, string]> = [
      // A complete secret ARN: the gateway task definition parses one, and a placeholder without
      // the six-character suffix is rejected at synthesis.
      [hook.certificateKey, `arn:aws:secretsmanager:${awsRegion}:${accountId}:secret:${name}-certificate-DayZer`],
      [hook.privateKeyKey, `arn:aws:secretsmanager:${awsRegion}:${accountId}:secret:${name}-private-key-DayZer`],
    ];
    if (hook.acmKey !== undefined) {
      rows.push([hook.acmKey, `arn:aws:acm:${awsRegion}:${accountId}:certificate/00000000-0000-4000-8000-000000000000`]);
    }
    for (const [key, value] of rows) {
      const fullKey = config.getRealKey(key);
      settings.set(fullKey, value);
      origins.set(fullKey, DEPLOY_TOOL_ORIGIN);
      published.push(fullKey);
    }
  }
  return published;
}

/**
 * Checks that every setting source observed during synthesis is deployed before
 * its consumer. The setting map is populated only after each successful stack,
 * so this catches a future change that makes the reported order inconsistent
 * with the local deployment boundary.
 */
export function validateDeploymentDependencies(report: Pick<DayZeroRehearsal, "deploymentOrder" | "stacks">): string[] {
  const orderIndex = new Map(report.deploymentOrder.map((moduleId, index) => [moduleId, index]));
  const moduleIdByName = new Map(report.stacks.map((stack) => [stack.moduleName, stack.moduleId]));
  const problems: string[] = [];

  for (const stack of report.stacks) {
    const consumerIndex = orderIndex.get(stack.moduleId);
    if (consumerIndex === undefined) {
      problems.push(`${stack.moduleId}: synthesized stack is absent from the deployment order`);
      continue;
    }
    for (const sourceName of stack.priorSettingSources) {
      const sourceId = moduleIdByName.get(sourceName);
      const sourceIndex = sourceId === undefined ? undefined : orderIndex.get(sourceId);
      if (sourceIndex === undefined) {
        problems.push(`${stack.moduleId}: setting source ${sourceName} is absent from the deployment order`);
      } else if (sourceIndex >= consumerIndex) {
        problems.push(`${stack.moduleId}: setting source ${sourceName} is not deployed before its consumer`);
      }
    }
  }
  return problems;
}

function traceReads(): { reads: Set<string>; restore(): void } {
  const reads = new Set<string>();
  const original = ClusterConfig.prototype.getRealKey;
  ClusterConfig.prototype.getRealKey = function (key: string, moduleId?: string): string {
    const resolved = original.call(this, key, moduleId);
    reads.add(resolved);
    return resolved;
  };
  return {
    reads,
    restore(): void {
      ClusterConfig.prototype.getRealKey = original;
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function classifyProblem(error: unknown): string {
  if (error instanceof ConfigKeyNotFound) return `missing required setting: ${error.message}`;
  const message = errorMessage(error);
  if (message.includes("SynthReadMiss:")) return `live read required: ${message}`;
  if (message.includes("Missing context key")) return `CDK context lookup required: ${message}`;
  return `synthesis failed: ${message}`;
}

function isOfflineReadBlock(problem: string): boolean {
  return problem.startsWith("live read required:") || problem.startsWith("CDK context lookup required:");
}

function writeReplay(file: string, accountId: string, dnsSuffix: string | undefined, vpcId: unknown): void {
  const reads: Record<string, unknown> = {
    [CALLER_IDENTITY_KEY]: {
      account: accountId,
      arn: `arn:aws:iam::${accountId}:root`,
    },
    [CLIENT_TOKEN_API_KEY]: true,
  };
  // The VPC the cluster stack built: its private subnets leave through its NAT gateway.
  if (typeof vpcId === "string") {
    reads[egressNetworkKey(vpcId)] = {
      routeTables: [{ main: true, subnetIds: [], routes: [{ cidr: "0.0.0.0/0", state: "active", natGatewayId: "nat-0123456789abcdef0" }] }],
      natGateways: [{ id: "nat-0123456789abcdef0", state: "available", connectivityType: "public", publicIps: ["203.0.113.10"] }],
      endpointServices: [],
    };
  }
  // A fresh account has no OpenSearch service-linked role yet.
  if (dnsSuffix !== undefined) {
    for (const prefix of serviceLinkedRolePathPrefixes(dnsSuffix)) reads[listRolesKey(prefix)] = [];
  }
  writeFileSync(file, JSON.stringify(reads));
}

function withRehearsalEnvironment<T>(workDir: string, action: () => Promise<T>): Promise<T> {
  const priorCwd = process.cwd();
  const priorOutDir = process.env.CDK_OUTDIR;
  const priorNag = process.env.IDEA_ADMIN_ENABLE_CDK_NAG_SCAN;
  const originalAssetPath = IdeaCodeAsset.prototype.assetPath;
  const assetDir = join(workDir, "empty-lambda-asset");
  mkdirSync(assetDir, { recursive: true });
  IdeaCodeAsset.prototype.assetPath = function (): string {
    return assetDir;
  };
  process.chdir(workDir);
  process.env.IDEA_ADMIN_ENABLE_CDK_NAG_SCAN = "false";
  return action().finally(() => {
    IdeaCodeAsset.prototype.assetPath = originalAssetPath;
    process.chdir(priorCwd);
    if (priorOutDir === undefined) delete process.env.CDK_OUTDIR;
    else process.env.CDK_OUTDIR = priorOutDir;
    if (priorNag === undefined) delete process.env.IDEA_ADMIN_ENABLE_CDK_NAG_SCAN;
    else process.env.IDEA_ADMIN_ENABLE_CDK_NAG_SCAN = priorNag;
  });
}

/**
 * Generates configuration and synthesizes every generated module in deployment order.
 * It never invokes the live configuration or AWS read implementations.
 */
export async function rehearseDayZero(options: RehearseOptions): Promise<DayZeroRehearsal> {
  const root = options.workDir ?? mkdtempSync(join(tmpdir(), "ideactl-day-zero-"));
  const removeRoot = options.workDir === undefined && options.keepWorkDir !== true;
  const configDir = join(root, "config");
  const configFile = join(root, "cluster-settings.json");
  const synthReadsFile = join(root, "synth-reads.json");
  const values = loadValuesFile(options.valuesFile);
  const clusterName = typeof values.cluster_name === "string" ? values.cluster_name : "";
  const accountId = values.aws_account_id == null ? "" : String(values.aws_account_id);
  const awsRegion = typeof values.aws_region === "string" ? values.aws_region : "";
  if (clusterName === "" || accountId === "" || awsRegion === "") {
    throw new Error("values file must provide cluster_name, aws_account_id, and aws_region");
  }

  const modules = generateConfig(options.valuesFile, configDir);
  const settings = initialSettings(convertConfigToKeyValuePairs(configDir));
  for (const [key, value] of Object.entries(options.settings ?? {})) settings.set(key, value);
  const containerInstallRequested = (values["enable_ecs"] ?? true) === true;
  const generatedStateProblems = validateGeneratedContainerState(values, modules, settings);
  const origins: SettingOrigins = new Map([...settings.keys()].map((key) => [key, "values"]));
  const orderedModules = deploymentOrder(modules.map(toModuleInfo), modules.map((module) => module.id), false);
  const modulesById = new Map(modules.map((module) => [module.id, module]));
  const stacks: StackRehearsal[] = [];
  const problems = generatedStateProblems.map((problem) => `generated state: ${problem}`);
  const orderingProblems = [...problems];
  const offlineReadBlocks: string[] = [];
  const emitted: EmittedStack[] = [];

  try {
    if (generatedStateProblems.length > 0) {
      return {
        clusterName,
        containerInstallRequested,
        generatedStateProblems,
        deploymentOrder: orderedModules,
        stacks,
        problems,
        orderingProblems,
        dependencyProblems: [],
        offlineReadBlocks,
        localShims: [],
      };
    }

    await withRehearsalEnvironment(root, async () => {
      writeFileSync(join(root, "cdk.context.json"), "{}\n");
      const dnsSuffix = typeof values.aws_dns_suffix === "string" ? values.aws_dns_suffix : "amazonaws.com";
      for (const moduleId of orderedModules) {
        const module = modulesById.get(moduleId);
        if (module === undefined) {
          const problem = `deployment order selected missing module id: ${moduleId}`;
          stacks.push({
            moduleId,
            moduleName: "<missing>",
            status: "BLOCKED",
            reads: [],
            priorSettingSources: [],
            publishedSettings: [],
            freshResourceChecks: [],
            problem,
          });
          problems.push(problem);
          orderingProblems.push(problem);
          continue;
        }

        appendCertificateSettings(module, modules, settings, origins, clusterName, awsRegion, accountId);
        writeFileSync(configFile, scanJson(settings));
        writeReplay(synthReadsFile, accountId, options.completeReads === true ? dnsSuffix : undefined, settings.get("cluster.network.vpc_id"));
        process.env.CDK_OUTDIR = join(root, `cdk.out.${module.id}`);
        const trace = traceReads();
        const originsBefore = new Map(origins);
        try {
          const app = await buildApp({
            clusterName,
            awsRegion,
            moduleId: module.id,
            moduleName: module.name,
            deploymentId: DEPLOYMENT_ID,
            terminationProtection: true,
            configFile,
            synthReadsFile,
          });
          const assembly = app.synth();
          const template = assembly.getStackArtifact(`${clusterName}-${module.id}`).template;
          if (options.emitInputs !== undefined) {
            const inputs = join(options.emitInputs, module.id);
            mkdirSync(inputs, { recursive: true });
            copyFileSync(configFile, join(inputs, "cluster-settings.json"));
            copyFileSync(synthReadsFile, join(inputs, "synth-reads.json"));
            copyFileSync(join(root, "cdk.context.json"), join(inputs, "cdk.context.json"));
            emitted.push({ moduleId: module.id, moduleName: module.name, clusterName, awsRegion, deploymentId: DEPLOYMENT_ID });
          }
          const checks = freshResourceChecks(module.name, template, settings);
          const publishedSettings = appendPublishedSettings(template, settings, origins, accountId, module.name);
          const stackProblems = checks.filter((check) => check.startsWith("PROBLEM:"));
          stacks.push({
            moduleId,
            moduleName: module.name,
            status: "SYNTHESIZED",
            reads: [...trace.reads].sort(),
            priorSettingSources: dependencies(trace.reads, originsBefore),
            publishedSettings,
            freshResourceChecks: checks,
          });
          const namedProblems = stackProblems.map((problem) => `${module.name}: ${problem}`);
          problems.push(...namedProblems);
          orderingProblems.push(...namedProblems);
        } catch (error) {
          const problem = classifyProblem(error);
          const namedProblem = `${module.name}: ${problem}`;
          stacks.push({
            moduleId,
            moduleName: module.name,
            status: "BLOCKED",
            reads: [...trace.reads].sort(),
            priorSettingSources: dependencies(trace.reads, originsBefore),
            publishedSettings: [],
            freshResourceChecks: [],
            problem,
          });
          problems.push(namedProblem);
          if (isOfflineReadBlock(problem)) offlineReadBlocks.push(namedProblem);
          else orderingProblems.push(namedProblem);
        } finally {
          trace.restore();
        }
      }
    });
    if (options.emitInputs !== undefined) {
      writeFileSync(join(options.emitInputs, "modules.json"), `${JSON.stringify(emitted, null, 2)}\n`);
      // Every stack's published rows included: the settings of the cluster once deployed.
      writeFileSync(join(options.emitInputs, "cluster-settings.json"), scanJson(settings));
    }
    const dependencyProblems = validateDeploymentDependencies({
      deploymentOrder: orderedModules,
      stacks,
    });
    orderingProblems.push(...dependencyProblems);
    return {
      clusterName,
      containerInstallRequested,
      generatedStateProblems,
      deploymentOrder: orderedModules,
      stacks,
      problems,
      orderingProblems,
      dependencyProblems,
      offlineReadBlocks,
      localShims: ["Lambda code assets use a temporary empty directory. Asset packaging is outside this rehearsal."],
    };
  } finally {
    if (removeRoot) rmSync(root, { recursive: true, force: true });
  }
}

export function renderRehearsal(report: DayZeroRehearsal): string {
  const lines = [
    `DAY_ZERO cluster=${report.clusterName}`,
    `INSTALL_INTENT containers=${report.containerInstallRequested}`,
    `GENERATED_STATE ${report.generatedStateProblems.length === 0 ? "valid" : `${report.generatedStateProblems.length} problem(s) found`}`,
    ...report.generatedStateProblems.map((problem) => `GENERATED_STATE_PROBLEM ${problem}`),
    `ORDER ${report.deploymentOrder.join(" -> ")}`,
  ];
  for (const stack of report.stacks) {
    const needs = stack.reads.length === 0 ? "none" : stack.reads.join(",");
    const from = stack.priorSettingSources.length === 0 ? "values" : stack.priorSettingSources.join(",");
    lines.push(`STACK ${stack.moduleId} ${stack.status} needs=${needs} prior=${from}`);
    if (stack.publishedSettings.length > 0) lines.push(`PUBLISHED ${stack.moduleId} ${stack.publishedSettings.join(",")}`);
    for (const check of stack.freshResourceChecks) lines.push(`CREATE_PATH ${stack.moduleId} ${check}`);
    if (stack.problem !== undefined) lines.push(`PROBLEM ${stack.moduleId} ${stack.problem}`);
  }
  if (report.generatedStateProblems.length > 0) {
    lines.push("DEPENDENCY_CHECK not run because generated state is invalid");
  } else if (report.dependencyProblems.length === 0) {
    lines.push("DEPENDENCY_CHECK all observed stack setting sources precede their consumers");
  } else {
    lines.push(`DEPENDENCY_CHECK ${report.dependencyProblems.length} problem(s) found`);
    for (const problem of report.dependencyProblems) lines.push(`DEPENDENCY_PROBLEM ${problem}`);
  }
  if (report.orderingProblems.length === 0) lines.push("RESULT no ordering or missing-value problems found");
  else {
    lines.push(`RESULT ${report.orderingProblems.length} ordering or missing-value problem(s) found`);
    for (const problem of report.orderingProblems) lines.push(`PROBLEM ${problem}`);
  }
  for (const problem of report.offlineReadBlocks) lines.push(`OFFLINE_BLOCK ${problem}`);
  for (const shim of report.localShims) lines.push(`LOCAL_SHIM ${shim}`);
  return lines.join("\n");
}

function parseArgs(argv: string[]): RehearseOptions {
  let valuesFile: string | undefined;
  let keepWorkDir = false;
  let completeReads = false;
  let emitInputs: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--complete-reads") {
      completeReads = true;
    } else if (value === "--emit-inputs") {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error("--emit-inputs requires a directory");
      emitInputs = resolve(next);
      index += 1;
    } else if (value === "--values-file") {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error("--values-file requires a path");
      valuesFile = resolve(next);
      index += 1;
    } else if (value === "--keep") {
      keepWorkDir = true;
    } else {
      throw new Error(`unknown option: ${value}`);
    }
  }
  if (valuesFile === undefined) throw new Error("--values-file requires a path");
  return { valuesFile, keepWorkDir, completeReads, emitInputs };
}

async function main(argv: string[]): Promise<number> {
  try {
    const report = await rehearseDayZero(parseArgs(argv));
    console.log(renderRehearsal(report));
    return report.orderingProblems.length === 0 ? 0 : 1;
  } catch (error) {
    console.error(`day-zero rehearsal failed before synthesis: ${errorMessage(error)}`);
    return 2;
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main(process.argv.slice(2)));
}
