import assert from "node:assert/strict";
import { test } from "node:test";

import { compareUpgradeDrift } from "../../src/config/upgrade-drift.ts";

test("the preview lists an operator's global row the template does not generate as preserved, as the upgrade keeps it", () => {
  const report = compareUpgradeDrift({
    current: [
      { key: "global-settings.package_config.efs_utils.commit", value: "0123", source: "cli" },
      { key: "global-settings.retired_template_row", value: "old", source: "template" },
    ],
    generated: [],
    replaceGlobalSettings: true,
  });
  const byKey = new Map(report.findings.map((row: { key: string; effect: string }) => [row.key, row] as const));
  assert.equal(byKey.get("global-settings.package_config.efs_utils.commit")?.effect, "PRESERVE");
  assert.equal(byKey.get("global-settings.retired_template_row")?.effect, "DELETE");
});

test("the preview keeps another module set's rows for live modules and deletes those of a module the release dropped", () => {
  const report = compareUpgradeDrift({
    current: [
      { key: "global-settings.module_sets.default.scheduler.module_id", value: "scheduler", source: "template" },
      { key: "global-settings.module_sets.secondary.scheduler.module_id", value: "scheduler-b", source: "template" },
      { key: "global-settings.module_sets.secondary.retired-module.module_id", value: "retired-b" },
      { key: "global-settings.module_sets.default.retired-module.module_id", value: "retired" },
    ],
    generated: [{ key: "global-settings.module_sets.default.scheduler.module_id", value: "scheduler" }],
    replaceGlobalSettings: true,
  });
  const byKey = new Map(report.findings.map((row: { key: string; effect: string }) => [row.key, row.effect] as const));
  assert.equal(byKey.get("global-settings.module_sets.secondary.scheduler.module_id"), "PRESERVE");
  assert.equal(byKey.get("global-settings.module_sets.secondary.retired-module.module_id"), "DELETE");
  assert.equal(byKey.get("global-settings.module_sets.default.retired-module.module_id"), "DELETE");
});

test("upgrade preserves an existing cluster's stored EFS mount_options instead of silently switching to TLS", () => {
  const existingNfs4 = "nfs4 nfsvers=4.1,rsize=1048576,wsize=1048576,hard,timeo=600,retrans=2,noresvport 0 0";
  const defaultTls = "efs _netdev,noresvport,tls 0 0";
  const report = compareUpgradeDrift({
    current: [
      { key: "shared-storage.apps.mount_options", value: existingNfs4, source: "template" },
      { key: "shared-storage.data.mount_options", value: existingNfs4, source: "template" },
    ],
    generated: [
      { key: "shared-storage.apps.mount_options", value: defaultTls },
      { key: "shared-storage.data.mount_options", value: defaultTls },
    ],
    replaceGlobalSettings: true,
  });
  for (const key of ["shared-storage.apps.mount_options", "shared-storage.data.mount_options"]) {
    const finding = report.findings.find((row) => row.key === key);
    assert.equal(finding?.effect, "PRESERVE", `${key} is never overwritten silently on upgrade`);
  }
});
