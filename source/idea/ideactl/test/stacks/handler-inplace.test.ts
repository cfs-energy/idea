/**
 * Every bundled Node handler keeps its logical id and type and runs the Node bundle. Logical ids
 * are pinned because a changed id makes CloudFormation replace the function on upgrade instead of
 * updating its code in place.
 */

import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { buildApp } from "../../src/cdk/app.ts";
import {
  CLUSTER,
  CONFIG_FILE,
  CONTEXT_FILE,
  cleanup,
  configWith,
  DEPLOYMENT_ID,
  PKG,
  REGION,
  SYNTH_READS,
} from "../support/construct-harness.ts";

interface JsonObject {
  [key: string]: unknown;
}

interface TemplateResource {
  Type: string;
  Properties: JsonObject;
}

interface Template {
  Resources: Record<string, TemplateResource>;
}

interface NodeHandler {
  /** The package directory under `src/lambda`. */
  packageName: string;
  logicalId: string;
  moduleId: string;
  moduleName: string;
}

/** The logical id is derived from the construct path inside the stack, so it is the same in every cluster. */
const NODE_HANDLERS: readonly NodeHandler[] = [
  {
    packageName: "idea_analytics_sink",
    logicalId: "analyticssinklambdaADB37882",
    moduleId: "analytics",
    moduleName: "analytics",
  },
  {
    packageName: "idea_custom_resource_opensearch_private_ips",
    logicalId: "opensearchprivateipslambda3D078D54",
    moduleId: "analytics",
    moduleName: "analytics",
  },
  {
    packageName: "idea_custom_resource_detach_project_boundaries",
    logicalId: "detachprojectboundarieslambdaBF006DAF",
    moduleId: "cluster-manager",
    moduleName: "cluster-manager",
  },
  {
    packageName: "idea_custom_resource_ensure_log_group",
    logicalId: "ensurebedrockloggrouplambda051BC7B4",
    moduleId: "cluster-manager",
    moduleName: "cluster-manager",
  },
  {
    packageName: "idea_custom_resource_self_signed_certificate",
    logicalId: "selfsignedcertificate1A65086D",
    moduleId: "cluster",
    moduleName: "cluster",
  },
  {
    packageName: "idea_custom_resource_update_cluster_settings",
    logicalId: "clustersettingsBECB5478",
    moduleId: "cluster",
    moduleName: "cluster",
  },
  {
    packageName: "idea_ec2_state_event_transformation_lambda",
    logicalId: "clusterec2stateeventtransformer918D245B",
    moduleId: "cluster",
    moduleName: "cluster",
  },
  {
    packageName: "idea_custom_resource_cluster_endpoints",
    logicalId: "clusterendpoints75A9A687",
    moduleId: "cluster",
    moduleName: "cluster",
  },
  {
    packageName: "idea_custom_resource_get_ad_security_group",
    logicalId: "getadsecuritygroupidlambdaA343A275",
    moduleId: "directoryservice",
    moduleName: "directoryservice",
  },
  {
    packageName: "idea_custom_resource_sso_claim_modifier",
    logicalId: "idtokenclaim18B64AB5",
    moduleId: "identity-provider",
    moduleName: "identity-provider",
  },
  {
    packageName: "idea_controller_scheduled_event_transformer",
    logicalId: "vdcscheduledeventtransformer32EA7695",
    moduleId: "vdc",
    moduleName: "virtual-desktop-controller",
  },
];

// Settings each stack needs so every listed function is built. Two functions are optional (the
// dashboards endpoint and Bedrock logging) and off in the sample cluster. Its synth reads hold no
// listener or user pool descriptions, so those stacks are synthesized as before those exist; no
// function's logical id depends on them.
const SETTINGS: Record<string, Record<string, boolean | null>> = {
  analytics: { "analytics.opensearch.endpoints.external.enabled": true },
  "cluster-manager": { "cluster-manager.bedrock.enabled": true },
  cluster: {
    "cluster.load_balancers.external_alb.https_listener_arn": null,
    "cluster.load_balancers.internal_alb.dcv_broker_client_listener_arn": null,
    "cluster.load_balancers.internal_alb.dcv_broker_agent_listener_arn": null,
    "cluster.load_balancers.internal_alb.dcv_broker_gateway_listener_arn": null,
  },
  "identity-provider": { "identity-provider.cognito.user_pool_id": null },
};

after(cleanup);

const NODE_RUNTIME = "nodejs22.x";
const NODE_HANDLER = "index.handler";

/** Validates a parsed JSON object before it is used as a template section. */
function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Reads one template, rejecting malformed resource records instead of masking them. */
function readTemplate(path: string): Template {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isObject(parsed) || !isObject(parsed.Resources)) {
    throw new Error(`${path}: expected a template Resources object`);
  }

  const resources: Record<string, TemplateResource> = {};
  for (const [logicalId, value] of Object.entries(parsed.Resources)) {
    if (!isObject(value) || typeof value.Type !== "string") {
      throw new Error(`${path}: ${logicalId} is not a resource`);
    }
    resources[logicalId] = {
      Type: value.Type,
      Properties: isObject(value.Properties) ? value.Properties : {},
    };
  }
  return { Resources: resources };
}

/** Synthesizes one stack of the sample cluster through the app entry point. */
async function synthModule(handler: NodeHandler): Promise<Template> {
  const workdir = mkdtempSync(join(tmpdir(), "ideactl-handler-inplace-"));
  const previousCwd = process.cwd();
  const previousOutdir = process.env.CDK_OUTDIR;
  const previousNag = process.env.IDEA_ADMIN_ENABLE_CDK_NAG_SCAN;

  try {
    cpSync(CONTEXT_FILE, join(workdir, "cdk.context.json"));
    cpSync(join(PKG, "cdk.json"), join(workdir, "cdk.json"));
    process.chdir(workdir);
    process.env.CDK_OUTDIR = join(workdir, `cdk.out.${handler.moduleId}`);
    process.env.IDEA_ADMIN_ENABLE_CDK_NAG_SCAN = "false";

    const app = await buildApp({
      clusterName: CLUSTER,
      awsRegion: REGION,
      moduleId: handler.moduleId,
      moduleName: handler.moduleName,
      deploymentId: DEPLOYMENT_ID,
      terminationProtection: true,
      configFile: handler.moduleId in SETTINGS ? configWith(SETTINGS[handler.moduleId]) : CONFIG_FILE,
      synthReadsFile: SYNTH_READS,
    });
    app.synth();
    return readTemplate(join(process.env.CDK_OUTDIR, `${CLUSTER}-${handler.moduleId}.template.json`));
  } finally {
    process.chdir(previousCwd);
    if (previousOutdir === undefined) delete process.env.CDK_OUTDIR;
    else process.env.CDK_OUTDIR = previousOutdir;
    if (previousNag === undefined) delete process.env.IDEA_ADMIN_ENABLE_CDK_NAG_SCAN;
    else process.env.IDEA_ADMIN_ENABLE_CDK_NAG_SCAN = previousNag;
    rmSync(workdir, { recursive: true, force: true });
  }
}

/** Reads one handler source and requires the file to export `handler`. */
function assertHandlerSource(packageName: string): void {
  const source = join(PKG, "src", "lambda", packageName, "index.ts");
  assert.ok(existsSync(source), `${packageName}: handler source is missing`);
  const text = readFileSync(source, "utf8");
  assert.match(
    text,
    /export (?:async function|const) handler\b/,
    `${packageName}: handler source does not export handler`,
  );
}

/** Lists every way a synthesized function lost its identity or is not the bundled Node handler. */
function handlerFindings(handler: NodeHandler, emitted: Template): string[] {
  const actual = emitted.Resources[handler.logicalId];
  if (actual === undefined) return [`${handler.packageName}: logical id ${handler.logicalId} was replaced or removed`];
  const findings: string[] = [];
  if (actual.Type !== "AWS::Lambda::Function") {
    findings.push(`${handler.packageName}: ${handler.logicalId} changed type to ${actual.Type}`);
  }
  if (actual.Properties.Runtime !== NODE_RUNTIME) {
    findings.push(`${handler.packageName}: Runtime is ${String(actual.Properties.Runtime)}, not ${NODE_RUNTIME}`);
  }
  if (actual.Properties.Handler !== NODE_HANDLER) {
    findings.push(`${handler.packageName}: Handler is ${String(actual.Properties.Handler)}, not ${NODE_HANDLER}`);
  }
  return findings;
}

test("every bundled handler function keeps its logical id and runs the Node bundle", async () => {
  const emitted = new Map<string, Template>();
  const findings: string[] = [];

  for (const handler of NODE_HANDLERS) {
    assertHandlerSource(handler.packageName);

    let template = emitted.get(handler.moduleId);
    if (template === undefined) {
      template = await synthModule(handler);
      emitted.set(handler.moduleId, template);
    }
    findings.push(...handlerFindings(handler, template));
  }

  assert.deepEqual(findings, [], `handler findings:\n${findings.join("\n")}`);
});

test("the check reports a removed logical id and a non-Node runtime", () => {
  const [handler] = NODE_HANDLERS;
  assert.deepEqual(handlerFindings(handler, { Resources: {} }), [
    `${handler.packageName}: logical id ${handler.logicalId} was replaced or removed`,
  ]);
  const otherRuntime: Template = {
    Resources: {
      [handler.logicalId]: {
        Type: "AWS::Lambda::Function",
        Properties: { Runtime: "python3.13", Handler: NODE_HANDLER },
      },
    },
  };
  assert.deepEqual(handlerFindings(handler, otherRuntime), [
    `${handler.packageName}: Runtime is python3.13, not ${NODE_RUNTIME}`,
  ]);
});
