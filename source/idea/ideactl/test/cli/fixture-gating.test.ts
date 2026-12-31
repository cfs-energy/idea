import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  PUBLIC_CHECKOUT_ENV,
  optionalService,
  requireFixtures,
  requiredService,
} from "../support/fixtures.ts";

test("required fixtures name each missing path and regeneration command", () => {
  const root = mkdtempSync(join(tmpdir(), "ideactl-fixtures-"));
  const missing = join(root, "missing.json");
  const alsoMissing = join(root, "also-missing.json");
  const regenerate = "node tools/day-zero/rehearse.ts --emit-inputs OUTPUT";
  try {
    assert.throws(
      () => requireFixtures([missing, alsoMissing], regenerate),
      {
        message: [
          "Required fixture is missing:",
          `  ${missing}`,
          `  ${alsoMissing}`,
          `Regenerate it with: ${regenerate}`,
        ].join("\n"),
      },
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("optional services skip only in explicit public checkout mode", () => {
  const previous = process.env[PUBLIC_CHECKOUT_ENV];
  try {
    delete process.env[PUBLIC_CHECKOUT_ENV];
    assert.equal(optionalService(true, "emulator", "start-it"), true);
    assert.throws(() => optionalService(false, "emulator", "start-it"), /Required service is unavailable: emulator/);
    process.env[PUBLIC_CHECKOUT_ENV] = "1";
    assert.equal(optionalService(false, "emulator", "start-it"), false);
  } finally {
    if (previous === undefined) delete process.env[PUBLIC_CHECKOUT_ENV];
    else process.env[PUBLIC_CHECKOUT_ENV] = previous;
  }
});

test("required services name their setup command", () => {
  const setup = "docker run --rm -p 8000:8000 amazon/dynamodb-local";
  assert.throws(
    () => requiredService("local database emulator", setup),
    {
      message: `Required service is unavailable: local database emulator\nStart it with: ${setup}`,
    },
  );
});
