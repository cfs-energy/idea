/**
 * Compare the settings table with every configuration write planned by an upgrade.
 *
 * The comparison reports the write classes used by the upgrade analysis. Values are
 * excluded from rendered output except the explicitly allowlisted SSH network restriction.
 */

import { isDeepStrictEqual } from "node:util";

import type { ConfigEntry } from "./generator.ts";

/** Stable display order for the upgrade action classes. */
export const UPGRADE_DRIFT_ACTIONS = [
  "GLOBAL_CHANGE",
  "GLOBAL_TYPE_CHANGE",
  "GLOBAL_REMOVE",
  "GLOBAL_REWRITE_SAME",
  "ADD",
  "VALUES_UPDATE",
  "PRESERVE_DRIFT",
  "PRESERVE_TYPE_DRIFT",
  "ORPHAN_PRESERVED",
  "PHASE3_OVERWRITE",
  "PROVIDER_CUTOVER",
  "STACK_OVERWRITE",
  "STACK_DELETE",
] as const;

export type UpgradeDriftAction = (typeof UPGRADE_DRIFT_ACTIONS)[number];
export type UpgradeDriftEffect = "ADD" | "CHANGE" | "DELETE" | "PRESERVE";

export const VALUES_OWNED_KEYS: ReadonlySet<string> = new Set(["cluster.network.ssh_client_ip"]);

/** A row last written from the portal (`api`) or the command line (`cli`) belongs to the operator. */
export function isOperatorSource(source: unknown): boolean {
  return source === "api" || source === "cli";
}

/**
 * A row of another module set the cluster has, for a module this release still generates: the
 * template writes only `module_sets.default`, so without this every other set's mapping would read
 * as obsolete. A row for a module the release no longer has stays obsolete in every set.
 */
export function isLiveModuleSetRow(key: string, generated: { has(key: string): boolean }): boolean {
  const match = /^global-settings\.module_sets\.([^.]+)\.([^.]+)\.(.+)$/.exec(key);
  return match !== null && generated.has(`global-settings.module_sets.default.${match[2]}.${match[3]}`);
}

/** Keys whose Phase 3 write moves a row from an old template default to the new one. */
export function isTemplateDefaultKey(key: string): boolean {
  return key.endsWith(".metrics.cost.interval_hours") || key.endsWith(".metrics.cost.lookback_days") || key.startsWith("global-settings.package_config.dcv.")
    || key.endsWith(".ssl_policy") || key.endsWith(".web_portal.default_landing_page");
}

/** One current table row, including the metadata the preview is allowed to print. */
export interface CurrentConfigRow extends ConfigEntry {
  source?: string;
  version?: number;
}

/**
 * Settings owned by one stack.
 *
 * `previous` is the settings map in the deployed custom resource. `target` is the
 * settings map that the selected deployment will submit. A missing target means the
 * caller knows ownership but cannot resolve the future values or removed keys.
 */
export interface StackSettingsPlan {
  moduleId: string;
  selected: boolean;
  previous: Readonly<Record<string, unknown>>;
  target?: Readonly<Record<string, unknown>>;
}

/** Complete, read-only input needed to model an upgrade. */
export interface UpgradeDriftInput {
  blockingFindings?: readonly string[];
  notices?: readonly string[];
  current: readonly CurrentConfigRow[];
  generated: readonly ConfigEntry[];
  phase3?: readonly ConfigEntry[];
  /**
   * The metrics rows the values file moves to the agent daemon. Written after Phase 3 and never
   * gated as operator drift: `metrics_provider: dogstatsd` in values is the operator asking.
   */
  providerCutover?: readonly ConfigEntry[];
  stacks?: readonly StackSettingsPlan[];
  replaceGlobalSettings?: boolean;
  syncFullConfiguration?: boolean;
}

/** One affected key, with an optional display of the non-secret SSH allowlist. */
export interface UpgradeDriftFinding {
  action: UpgradeDriftAction;
  effect: UpgradeDriftEffect;
  key: string;
  currentType: string;
  targetType: string;
  source?: string;
  version?: number;
  differsFromGenerated: boolean;
  routineUpdate?: "template default" | "release image" | "instance catalog";
  valuesChange?: string;
}

/** Findings are sorted by action and then key for deterministic terminal output. */
export interface UpgradeDriftReport {
  blockingFindings?: readonly string[];
  notices?: readonly string[];
  findings: UpgradeDriftFinding[];
  totals: Readonly<Record<UpgradeDriftEffect, number>>;
  changedRowsDifferingFromGenerated: string[];
}

interface ExpandedStackPlan {
  selected: boolean;
  previous: Map<string, ConfigEntry>;
  target?: Map<string, ConfigEntry>;
}

/** Return the DynamoDB document type represented by a JavaScript value. */
export function dynamoValueType(value: unknown): string {
  if (value === undefined || value === null) return "NULL";
  if (typeof value === "string") return "S";
  if (typeof value === "number" || typeof value === "bigint") return "N";
  if (typeof value === "boolean") return "BOOL";
  if (value instanceof Uint8Array) return "B";
  if (Array.isArray(value)) return "L";
  if (value instanceof Set) {
    const values = [...value];
    if (values.every((entry) => typeof entry === "string")) return "SS";
    if (values.every((entry) => typeof entry === "number" || typeof entry === "bigint")) return "NS";
    if (values.every((entry) => entry instanceof Uint8Array)) return "BS";
    return "SET";
  }
  if (typeof value === "object") return "M";
  throw new TypeError(`Unsupported configuration value type: ${typeof value}`);
}

/** Build a unique key map and reject malformed snapshots before comparing them. */
function keyedRows<T extends ConfigEntry>(rows: readonly T[], label: string): Map<string, T> {
  const result = new Map<string, T>();
  for (const row of rows) {
    if (typeof row.key !== "string" || row.key.trim() === "") {
      throw new TypeError(`${label} contains an empty configuration key`);
    }
    if (result.has(row.key)) {
      throw new TypeError(`${label} contains duplicate configuration key: ${row.key}`);
    }
    result.set(row.key, row);
  }
  return result;
}

/** Expand stack-relative setting names into full table keys. */
function expandStackPlans(plans: readonly StackSettingsPlan[]): {
  plans: ExpandedStackPlan[];
  ownedKeys: Set<string>;
} {
  const expanded: ExpandedStackPlan[] = [];
  const ownedKeys = new Set<string>();

  for (const plan of plans) {
    if (plan.moduleId.trim() === "" || plan.moduleId.includes(".")) {
      throw new TypeError(`Invalid stack module id: ${plan.moduleId}`);
    }
    const expand = (settings: Readonly<Record<string, unknown>>, label: string): Map<string, ConfigEntry> => {
      const entries = Object.entries(settings).map(([key, value]) => {
        if (key.trim() === "") throw new TypeError(`${label} contains an empty setting key`);
        return { key: `${plan.moduleId}.${key}`, value };
      });
      return keyedRows(entries, label);
    };
    const previous = expand(plan.previous, `${plan.moduleId} previous stack settings`);
    const target =
      plan.target === undefined
        ? undefined
        : expand(plan.target, `${plan.moduleId} target stack settings`);
    for (const key of previous.keys()) ownedKeys.add(key);
    for (const key of target?.keys() ?? []) ownedKeys.add(key);
    expanded.push({ selected: plan.selected, previous, target });
  }

  return { plans: expanded, ownedKeys };
}

/** True when the table row differs in value or DynamoDB type from generated configuration. */
function differsFromGenerated(
  current: CurrentConfigRow | undefined,
  generated: ConfigEntry | undefined,
): boolean {
  return (
    current !== undefined &&
    generated !== undefined &&
    (dynamoValueType(current.value) !== dynamoValueType(generated.value) ||
      !isDeepStrictEqual(current.value, generated.value))
  );
}

/** Construct one finding without exposing either value. */
function finding(
  action: UpgradeDriftAction,
  effect: UpgradeDriftEffect,
  key: string,
  current: CurrentConfigRow | undefined,
  generated: ConfigEntry | undefined,
  target: ConfigEntry | undefined,
  targetKnown: boolean,
): UpgradeDriftFinding {
  return {
    action,
    effect,
    key,
    currentType: current === undefined ? "-" : dynamoValueType(current.value),
    targetType: targetKnown ? (target === undefined ? "-" : dynamoValueType(target.value)) : "?",
    source: current?.source,
    version: current?.version,
    // A row whose future value is unknown cannot be claimed to differ from anything. The writer
    // there is a stack, not the generator, and a value a stack resolves at deploy time is normally
    // absent from generated configuration, so comparing the two flags every such row as an operator
    // edit at risk. The row still appears in the report, with `?` as its target type.
    differsFromGenerated: targetKnown && differsFromGenerated(current, generated),
  };
}

/** Compare one generated key using the add-only sync policy. */
function addOnlyFinding(
  key: string,
  current: CurrentConfigRow | undefined,
  generated: ConfigEntry,
): UpgradeDriftFinding | undefined {
  if (current === undefined) {
    return finding("ADD", "ADD", key, undefined, generated, generated, true);
  }
  if (dynamoValueType(current.value) !== dynamoValueType(generated.value)) {
    return finding("PRESERVE_TYPE_DRIFT", "PRESERVE", key, current, generated, generated, true);
  }
  if (!isDeepStrictEqual(current.value, generated.value)) {
    return finding("PRESERVE_DRIFT", "PRESERVE", key, current, generated, generated, true);
  }
  return undefined;
}

/**
 * Apply the upgrade policies in their real precedence order.
 *
 * Baseline generated settings are classified first. Phase 3 replaces that result
 * for its fixed keys, then a selected stack replaces it again because deployment
 * is the final writer.
 */
export function compareUpgradeDrift(input: UpgradeDriftInput): UpgradeDriftReport {
  const current = keyedRows(input.current, "current settings");
  const generated = keyedRows(input.generated, "generated settings");
  const phase3 = keyedRows(input.phase3 ?? [], "Phase 3 settings");
  const providerCutover = keyedRows(input.providerCutover ?? [], "metrics provider cutover");
  const { plans: stacks, ownedKeys } = expandStackPlans(input.stacks ?? []);
  const findings = new Map<string, UpgradeDriftFinding>();
  const replaceGlobals = input.replaceGlobalSettings !== false;
  const syncFull = input.syncFullConfiguration !== false;

  // Global rows are updated in place; a row this release no longer generates is removed only
  // after every stack has deployed, so nothing running reads a missing row.
  if (replaceGlobals) {
    const globalKeys = new Set(
      [...current.keys(), ...generated.keys()].filter((key) => key.startsWith("global-settings.")),
    );
    for (const key of [...globalKeys].sort()) {
      const currentRow = current.get(key);
      const generatedRow = generated.get(key);
      if (currentRow === undefined && generatedRow !== undefined) {
        findings.set(key, finding("ADD", "ADD", key, undefined, generatedRow, generatedRow, true));
      } else if (currentRow !== undefined && generatedRow === undefined && (isOperatorSource(currentRow.source) || isLiveModuleSetRow(key, generated))) {
        // the post-upgrade cleanup keeps an operator's row the template does not generate, and the
        // rows of the cluster's other module sets
        findings.set(key, finding("ORPHAN_PRESERVED", "PRESERVE", key, currentRow, undefined, undefined, true));
      } else if (currentRow !== undefined && generatedRow === undefined) {
        findings.set(
          key,
          finding("GLOBAL_REMOVE", "DELETE", key, currentRow, undefined, undefined, true),
        );
      } else if (currentRow !== undefined && generatedRow !== undefined && /^global-settings\.module_sets\.[^.]+\.[^.]+\.module_id$/.test(key)) {
        const result = addOnlyFinding(key, currentRow, generatedRow);
        if (result !== undefined) findings.set(key, result);
      } else if (currentRow !== undefined && generatedRow !== undefined && isOperatorSource(currentRow.source)) {
        // The operator's row wins over the template: preserved, so it is never listed as overwritten.
        const result = addOnlyFinding(key, currentRow, generatedRow);
        if (result !== undefined) findings.set(key, result);
      } else if (currentRow !== undefined && generatedRow !== undefined) {
        const typeChanged = dynamoValueType(currentRow.value) !== dynamoValueType(generatedRow.value);
        const valueChanged = !isDeepStrictEqual(currentRow.value, generatedRow.value);
        const action: UpgradeDriftAction = typeChanged
          ? "GLOBAL_TYPE_CHANGE"
          : valueChanged
            ? "GLOBAL_CHANGE"
            : "GLOBAL_REWRITE_SAME";
        findings.set(
          key,
          {
            ...finding(action, "CHANGE", key, currentRow, generatedRow, generatedRow, true),
            routineUpdate: valueChanged && currentRow.source === "template" ? "template default" : undefined,
          },
        );
      }
    }
  }

  // Values-owned rows replace stored settings; the rest of the full sync is add-only.
  if (syncFull) {
    for (const [key, generatedRow] of generated) {
      if (replaceGlobals && key.startsWith("global-settings.")) continue;
      const currentRow = current.get(key);
      if (VALUES_OWNED_KEYS.has(key) && currentRow !== undefined && isDeepStrictEqual(currentRow.value, generatedRow.value)) continue;
      const result = VALUES_OWNED_KEYS.has(key)
        ? {
          ...finding("VALUES_UPDATE", current.has(key) ? "CHANGE" : "ADD", key, currentRow, generatedRow, generatedRow, true),
          valuesChange: key === "cluster.network.ssh_client_ip"
            ? `${JSON.stringify(currentRow?.value ?? null)} -> ${JSON.stringify(generatedRow.value)}`
            : undefined,
        }
        : addOnlyFinding(key, currentRow, generatedRow);
      if (result !== undefined) findings.set(key, result);
    }
  }

  // Non-generated, non-stack rows survive because the full sync never deletes them.
  for (const [key, currentRow] of current) {
    if (generated.has(key) || ownedKeys.has(key)) continue;
    if (replaceGlobals && key.startsWith("global-settings.")) continue;
    findings.set(
      key,
      finding("ORPHAN_PRESERVED", "PRESERVE", key, currentRow, undefined, undefined, true),
    );
  }

  // Fixed operating-system, image, and default-type writes occur after generated sync.
  for (const [key, target] of phase3) {
    findings.set(
      key,
      {
        ...finding(
          "PHASE3_OVERWRITE",
          current.has(key) ? "CHANGE" : "ADD",
          key,
          current.get(key),
          generated.get(key),
          target,
          true,
        ),
        // Only the release repository planner adds an image write to Phase 3. The cost interval
        // and lookback planners write only a row still holding the old template default that no
        // operator set, and the DCV pin planner only a pair still holding the exact old template
        // default. The desktop instance planner only appends to the operator's allow list.
        routineUpdate: key === "ecs.image" || key === "ecs.release_image" || key === "ecs.previous_release_image"
          ? "release image"
          : isTemplateDefaultKey(key)
            ? "template default"
            : key.endsWith(".dcv_session.instance_types.allow")
              ? "instance catalog"
              : undefined,
      },
    );
  }

  // The values file names the metrics provider; a cluster whose modules move to the agent daemon
  // gets the rows the add-only sync would otherwise leave on the previous provider.
  for (const [key, target] of providerCutover) {
    findings.set(key, {
      ...finding("PROVIDER_CUTOVER", current.has(key) ? "CHANGE" : "ADD", key, current.get(key), generated.get(key), target, true),
      differsFromGenerated: false,
    });
  }

  // Selected stack writes are last. They can overwrite, add, or remove their owned rows.
  const selectedStackKeys = new Set<string>();
  for (const stack of stacks) {
    if (!stack.selected) continue;
    const targetRows = stack.target ?? stack.previous;
    for (const [key, target] of targetRows) {
      if (selectedStackKeys.has(key)) throw new TypeError(`Multiple selected stacks own configuration key: ${key}`);
      selectedStackKeys.add(key);
      // A Phase 3 write lands before the stack deploys and is the value the stack then reads
      // back, so the report keeps naming the Phase 3 target instead of the stack's unknown one.
      if (phase3.has(key)) continue;
      findings.set(
        key,
        finding(
          "STACK_OVERWRITE",
          current.has(key) ? "CHANGE" : "ADD",
          key,
          current.get(key),
          generated.get(key),
          stack.target === undefined ? undefined : target,
          stack.target !== undefined,
        ),
      );
    }
    if (stack.target === undefined) continue;
    for (const key of stack.previous.keys()) {
      if (stack.target.has(key) || !current.has(key)) continue;
      if (selectedStackKeys.has(key)) throw new TypeError(`Multiple selected stacks own configuration key: ${key}`);
      selectedStackKeys.add(key);
      findings.set(
        key,
        finding("STACK_DELETE", "DELETE", key, current.get(key), generated.get(key), undefined, true),
      );
    }
  }

  const actionOrder = new Map(UPGRADE_DRIFT_ACTIONS.map((action, index) => [action, index]));
  const sorted = [...findings.values()].sort(
    (left, right) =>
      (actionOrder.get(left.action) ?? 0) - (actionOrder.get(right.action) ?? 0) ||
      left.key.localeCompare(right.key),
  );
  const totals: Record<UpgradeDriftEffect, number> = {
    ADD: 0,
    CHANGE: 0,
    DELETE: 0,
    PRESERVE: 0,
  };
  for (const row of sorted) totals[row.effect] += 1;

  return {
    findings: sorted,
    blockingFindings: input.blockingFindings,
    notices: input.notices,
    totals,
    changedRowsDifferingFromGenerated: sorted
      .filter((row) => row.effect === "CHANGE" && row.differsFromGenerated && row.routineUpdate === undefined)
      .map((row) => row.key),
  };
}

/** Render a compact, value-free report grouped by upgrade action class. */
export function renderUpgradeDrift(report: UpgradeDriftReport): string {
  const lines = [
    "Configuration preview",
    `  Rows: ${report.totals.ADD} added, ${report.totals.CHANGE} changed, ${report.totals.DELETE} deleted, ${report.totals.PRESERVE} preserved`,
  ];

  for (const message of report.blockingFindings ?? []) lines.push(`  BLOCKING: ${message}`);
  for (const message of report.notices ?? []) lines.push(`  NOTICE: ${message}`);

  for (const action of UPGRADE_DRIFT_ACTIONS) {
    const rows = report.findings.filter((row) => row.action === action);
    if (rows.length === 0) continue;
    const effect = rows[0]?.effect ?? "PRESERVE";
    lines.push(`  ${action.padEnd(21)} ${effect.padEnd(8)} ${String(rows.length).padStart(3)}`);
    for (const row of rows) {
      const metadata = [
        `${row.currentType} -> ${row.targetType}`,
        `source=${row.source ?? "-"}`,
        `version=${row.version ?? "-"}`,
      ].join(", ");
      const marker = row.action === "VALUES_UPDATE"
        ? " [restored from values.yml]"
        : row.routineUpdate !== undefined
        ? ` [${row.routineUpdate} updated]`
        : row.effect === "CHANGE" && row.differsFromGenerated
          ? " [differs from generated configuration]"
          : "";
      lines.push(`    ${row.key} (${metadata})${marker}${row.valuesChange === undefined ? "" : ` ${row.valuesChange}`}`);
    }
  }

  if (report.findings.length === 0) lines.push("  No changes or preserved drift detected.");
  lines.push(
    `  Potential operator edits overwritten, changed rows differing from generated configuration: ${
      report.changedRowsDifferingFromGenerated.length === 0
        ? "none"
        : report.changedRowsDifferingFromGenerated.join(", ")
    }`,
  );
  const templates = report.findings.filter((row) => row.routineUpdate === "template default");
  if (templates.length > 0) lines.push(`  Template defaults updated: ${templates.map((row) => row.key).join(", ")}`);
  lines.push("  Values are hidden. New writes identify their source; legacy or missing markers do not reliably identify the last writer.");
  return lines.join("\n");
}
