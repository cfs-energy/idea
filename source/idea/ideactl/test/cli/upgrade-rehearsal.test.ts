/** Offline check that ECS config generation works on the public sample values. */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { generateConfigFromTemplates, flattenConfigDir } from "../../src/config/generator.ts";
import { loadValuesFile } from "../../src/config/values.ts";

const PKG = resolve(import.meta.dirname, "../..");

test("P-60: supported ECS generation works with the public fixture", () => {
  const root = mkdtempSync(join(tmpdir(), "upgrade-generation-"));
  try {
    const values = loadValuesFile(join(PKG, "test/stacks/ecs-values.yml"));
    const modules = generateConfigFromTemplates(values, root);
    assert.ok(modules.some((module) => module.id === "ecs"));
    assert.equal(flattenConfigDir(root)["ecs.enabled"], true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
