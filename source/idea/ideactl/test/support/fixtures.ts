/**
 * Enforces machine-local test prerequisites.
 *
 * Committed fixtures are required everywhere. A local service (a container runtime, a
 * database emulator) may be skipped only where the checkout declares it cannot run one.
 */

import { existsSync } from "node:fs";

export const PUBLIC_CHECKOUT_ENV = "IDEACTL_PUBLIC_CHECKOUT";

/**
 * Require every committed input a test reads.
 *
 * The error names each missing path and how to regenerate it.
 */
export function requireFixtures(paths: readonly string[], regenerate: string): void {
  const missing = paths.filter((path) => !existsSync(path));
  if (missing.length === 0) return;
  throw new Error(
    [
      "Required fixture is missing:",
      ...missing.map((path) => `  ${path}`),
      `Regenerate it with: ${regenerate}`,
    ].join("\n"),
  );
}

/**
 * Return whether optional service-backed coverage may run.
 *
 * A missing service fails the test unless `IDEACTL_PUBLIC_CHECKOUT=1` says this checkout
 * cannot run it (the public CI runners have no image build for every service).
 */
export function optionalService(available: boolean, name: string, setup: string): boolean {
  if (available) return true;
  if (process.env[PUBLIC_CHECKOUT_ENV] === "1") return false;
  return requiredService(name, setup);
}

/**
 * Fail a test setup when its required local service cannot be reached.
 */
export function requiredService(name: string, setup: string): never {
  throw new Error(`Required service is unavailable: ${name}\nStart it with: ${setup}`);
}
