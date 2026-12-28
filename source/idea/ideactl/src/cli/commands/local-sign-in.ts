/**
 * First sign-in and break-glass local sign-in commands.
 *
 * Runs `ideactl accounts open-local-sign-in --hours <n>` or `ideactl accounts close-local-sign-in`
 * inside the running cluster-manager container through ECS Exec, then reads
 * `identity-provider.local_sign_in.open_until` back: `aws ecs execute-command` exits 0 whatever the
 * command inside the container did.
 */

import type { Command } from "commander";

import { ClusterConfig, ClusterConfigError, isEmpty, type TableScanner } from "../../config/cluster-config.ts";
import { LOCAL_SIGN_IN_OPEN_UNTIL_KEY } from "../../config/user-pool-access.ts";
import { ExitWithCode } from "../cdk-invoker.ts";
import { clusterArguments } from "../user-pool-domain.ts";

/** Container name inside the cluster-manager ECS task definition. */
export const CLUSTER_MANAGER_CONTAINER_NAME = "cluster-manager-container";

export interface LocalSignInTaskSummary {
  taskArn: string;
  lastStatus?: string;
  containers?: Array<{
    name?: string;
    managedAgents?: Array<{ name?: string; lastStatus?: string }>;
  }>;
}

export interface LocalSignInEcsApi {
  listTasks(input: { cluster: string; serviceName: string }): Promise<string[]>;
  describeTasks(input: { cluster: string; tasks: string[] }): Promise<LocalSignInTaskSummary[]>;
}

export interface LocalSignInExecInput {
  cluster: string;
  task: string;
  container: string;
  command: string;
  awsRegion: string;
  awsProfile?: string;
}

export interface LocalSignInExecResult {
  exitCode: number;
  stderr?: string;
}

export interface LocalSignInDeps {
  scan: TableScanner;
  ecs: LocalSignInEcsApi;
  execCommand(input: LocalSignInExecInput): Promise<LocalSignInExecResult>;
  now(): number;
  out(line: string): void;
  err(line: string): void;
}

export type LocalSignInDepsFactory = (options: {
  clusterName: string;
  awsRegion: string;
  awsProfile?: string;
}) => Promise<LocalSignInDeps>;

type LocalSignInDepsSource = LocalSignInDeps | LocalSignInDepsFactory;

export interface LocalSignInTargetOptions {
  clusterName: string;
  awsRegion: string;
  awsProfile?: string;
  moduleSet?: string;
}

export interface OpenLocalSignInOptions extends LocalSignInTargetOptions {
  hours: number;
}

/** Build the first-sign-in / break-glass command shown by the installer and docs. */
export function firstSignInCommand(
  options: Pick<LocalSignInTargetOptions, "clusterName" | "awsRegion" | "awsProfile"> & { hours?: number },
): string {
  const hours = options.hours ?? 2;
  return `./idea-admin.sh local-sign-in open --hours ${hours} ${clusterArguments(options)}`;
}

/** Detect an AWS IAM permission refusal and name the exact missing action. */
export function missingPermissionFromError(error: unknown, fallbackAction: string): string | undefined {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  if (!/AccessDenied|NotAuthorized|Unauthorized|not authorized to perform/i.test(text)) {
    return undefined;
  }
  const explicit = text.match(/perform:\s*([a-z0-9-]+:[A-Za-z0-9*]+)/i);
  if (explicit?.[1]) return explicit[1];
  if (/StartSession/i.test(text)) return "ssm:StartSession";
  if (/ExecuteCommand/i.test(text)) return "ecs:ExecuteCommand";
  if (/DescribeTasks/i.test(text)) return "ecs:DescribeTasks";
  if (/ListTasks/i.test(text)) return "ecs:ListTasks";
  return fallbackAction;
}

function permissionError(action: string, operation: string): ClusterConfigError {
  return new ClusterConfigError(
    `Missing IAM permission ${action} to ${operation}. Grant ${action} (ECS Exec requires ecs:ListTasks, ecs:DescribeTasks, ecs:ExecuteCommand, and ssm:StartSession) and run the command again.`,
  );
}

/** Resolve the running cluster-manager ECS cluster name, service name, and task ARN. */
async function findClusterManagerTask(
  deps: LocalSignInDeps,
  options: LocalSignInTargetOptions,
): Promise<{ cluster: string; taskArn: string }> {
  const config = await ClusterConfig.fromDynamoDb(options.clusterName, options.awsRegion, {
    moduleSet: options.moduleSet ?? "default",
    scan: deps.scan,
  });
  const cmModuleId = config.moduleId("cluster-manager");
  const cluster = config.getString("ecs.cluster_name") ?? `${options.clusterName}-ecs`;
  const serviceName = config.getString(`${cmModuleId}.asg_name`) ?? `${options.clusterName}-${cmModuleId}`;

  let taskArns: string[];
  try {
    taskArns = await deps.ecs.listTasks({ cluster, serviceName });
  } catch (error) {
    const missing = missingPermissionFromError(error, "ecs:ListTasks");
    if (missing !== undefined) throw permissionError(missing, "find the running cluster-manager task");
    throw error;
  }
  if (taskArns.length === 0) {
    throw new ClusterConfigError(
      `No running task found for service ${serviceName} in ECS cluster ${cluster}. Check that cluster-manager is deployed and healthy.`,
    );
  }

  let tasks: LocalSignInTaskSummary[];
  try {
    tasks = await deps.ecs.describeTasks({ cluster, tasks: taskArns });
  } catch (error) {
    const missing = missingPermissionFromError(error, "ecs:DescribeTasks");
    if (missing !== undefined) throw permissionError(missing, "inspect the running cluster-manager task");
    throw error;
  }
  const running = tasks.filter((task) => task.lastStatus === undefined || task.lastStatus === "RUNNING");
  if (running.length === 0) {
    throw new ClusterConfigError(
      `No RUNNING task found for service ${serviceName} in ECS cluster ${cluster}. Wait for the service to stabilize and try again.`,
    );
  }

  const ready = running.find((task) => {
    const container = task.containers?.find((entry) => entry.name === CLUSTER_MANAGER_CONTAINER_NAME);
    const agent = container?.managedAgents?.find((entry) => entry.name === "ExecuteCommandAgent");
    return agent === undefined || agent.lastStatus === "RUNNING";
  });
  if (ready === undefined) {
    throw new ClusterConfigError(
      `ECS Exec agent is not running on ${CLUSTER_MANAGER_CONTAINER_NAME} in service ${serviceName}. Verify that enableExecuteCommand is enabled and the task has started.`,
    );
  }
  return { cluster, taskArn: ready.taskArn };
}

/** Run one accounts command inside the cluster-manager container through ECS Exec. */
async function runInClusterManager(
  deps: LocalSignInDeps,
  options: LocalSignInTargetOptions,
  command: string,
): Promise<void> {
  const { cluster, taskArn } = await findClusterManagerTask(deps, options);
  let result: LocalSignInExecResult;
  try {
    result = await deps.execCommand({
      cluster,
      task: taskArn,
      container: CLUSTER_MANAGER_CONTAINER_NAME,
      command,
      awsRegion: options.awsRegion,
      awsProfile: options.awsProfile,
    });
  } catch (error) {
    const missing = missingPermissionFromError(error, "ecs:ExecuteCommand");
    if (missing !== undefined) throw permissionError(missing, "run a command in the cluster-manager container");
    throw error;
  }
  if (result.exitCode !== 0) {
    const missing = result.stderr ? missingPermissionFromError(result.stderr, "ecs:ExecuteCommand") : undefined;
    if (missing !== undefined) throw permissionError(missing, "run a command in the cluster-manager container");
    if (result.stderr && /SessionManagerPlugin is not found/i.test(result.stderr)) {
      throw new ClusterConfigError(
        "AWS Session Manager plugin is not installed. Install session-manager-plugin or run this command through ./idea-admin.sh.",
      );
    }
    throw new ExitWithCode(result.exitCode);
  }
}

/** Open the administrator local sign-in window for the given number of hours (> 0). */
export async function openLocalSignIn(deps: LocalSignInDeps, options: OpenLocalSignInOptions): Promise<void> {
  if (!Number.isFinite(options.hours) || options.hours <= 0) {
    throw new ClusterConfigError("--hours is required and must be more than 0.");
  }
  await runInClusterManager(deps, options, `ideactl accounts open-local-sign-in --hours ${options.hours}`);
  if (!(await localSignInStatus(deps, options)).open) {
    throw new ClusterConfigError("Local sign-in was not opened. The output above says why.");
  }
}

/** Close the administrator local sign-in window immediately. */
export async function closeLocalSignIn(deps: LocalSignInDeps, options: LocalSignInTargetOptions): Promise<void> {
  await runInClusterManager(deps, options, "ideactl accounts close-local-sign-in");
  if ((await localSignInStatus(deps, options)).open) {
    throw new ClusterConfigError("Local sign-in is still open. The output above says why.");
  }
}

/** Format remaining duration in whole minutes/hours for operator output. */
function formatRemaining(seconds: number): string {
  const totalMinutes = Math.max(1, Math.ceil(seconds / 60));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  if (minutes === 0) return `${hours}h`;
  return `${hours}h ${minutes}m`;
}

/** Read and print whether the administrator local sign-in window is currently open. */
export async function localSignInStatus(deps: LocalSignInDeps, options: LocalSignInTargetOptions): Promise<{ open: boolean; openUntil?: number }> {
  const config = await ClusterConfig.fromDynamoDb(options.clusterName, options.awsRegion, {
    moduleSet: options.moduleSet ?? "default",
    scan: deps.scan,
  });
  const raw = config.get(LOCAL_SIGN_IN_OPEN_UNTIL_KEY);
  const parsed = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
  const nowSec = Math.floor(deps.now() / 1000);
  if (!Number.isFinite(parsed) || parsed <= nowSec) {
    deps.out("Local sign-in is closed.");
    return { open: false };
  }
  const iso = new Date(parsed * 1000).toISOString();
  deps.out(`Local sign-in is open until ${iso} (${formatRemaining(parsed - nowSec)} remaining).`);
  return { open: true, openUntil: parsed };
}

/** Register `local-sign-in open|close|status`. */
export function registerLocalSignInCommands(program: Command, deps: LocalSignInDepsSource): Command {
  const resolveDeps = async (options: LocalSignInTargetOptions): Promise<LocalSignInDeps> =>
    typeof deps === "function" ? deps(options) : deps;

  const group = program
    .command("local-sign-in")
    .description("open, close, or check the cluster administrator local sign-in window");

  group
    .command("open")
    .description("open the local sign-in window through ECS Exec in cluster-manager")
    .requiredOption("--hours <hours>", "Number of hours to keep local sign-in open (must be more than 0)", Number)
    .requiredOption("--cluster-name <cluster-name>", "Cluster Name")
    .requiredOption("--aws-region <aws-region>", "AWS Region")
    .option("--aws-profile <aws-profile>", "AWS Profile Name")
    .option("--module-set <module-set>", "Name of the ModuleSet. Default: default", "default")
    .action(async (options: OpenLocalSignInOptions) => {
      await openLocalSignIn(await resolveDeps(options), options);
    });

  group
    .command("close")
    .description("close the local sign-in window immediately through ECS Exec in cluster-manager")
    .requiredOption("--cluster-name <cluster-name>", "Cluster Name")
    .requiredOption("--aws-region <aws-region>", "AWS Region")
    .option("--aws-profile <aws-profile>", "AWS Profile Name")
    .option("--module-set <module-set>", "Name of the ModuleSet. Default: default", "default")
    .action(async (options: LocalSignInTargetOptions) => {
      await closeLocalSignIn(await resolveDeps(options), options);
    });

  group
    .command("status")
    .description("show whether the local sign-in window is open")
    .requiredOption("--cluster-name <cluster-name>", "Cluster Name")
    .requiredOption("--aws-region <aws-region>", "AWS Region")
    .option("--aws-profile <aws-profile>", "AWS Profile Name")
    .option("--module-set <module-set>", "Name of the ModuleSet. Default: default", "default")
    .action(async (options: LocalSignInTargetOptions) => {
      await localSignInStatus(await resolveDeps(options), options);
    });

  return group;
}
