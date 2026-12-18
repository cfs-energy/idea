/**
 * Shared test harness: builds a throwaway `IdeaBaseStack` on the committed sample cluster and
 * hands back a synthesized template.
 *
 * The sample cluster under `test/fixtures/sample-cluster` is synthetic: `values.yml` run through
 * the day-zero rehearsal (`tools/day-zero/rehearse.ts --complete-reads --emit-inputs`), with each
 * row a stack publishes given a shape-valid placeholder id, and the VPC lookup answered in
 * `cdk.context.json`. Every account id, name and address in it is a documentation value.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';

import { IdeaBaseStack } from '../../src/cdk/base-stack.ts';
import { makeContext, type IdeaContext } from '../../src/cdk/constructs/base.ts';
import { replaySynthReads } from '../../src/cdk/synth-reads.ts';
import { ClusterConfig } from '../../src/config/cluster-config.ts';
import { ideaVersion } from '../../src/version.ts';

export const PKG = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const FIXTURES = join(PKG, 'test', 'fixtures', 'sample-cluster');
export const CONFIG_FILE = join(FIXTURES, 'cluster-settings.json');
export const SYNTH_READS = join(FIXTURES, 'synth-reads.json');
export const CONTEXT_FILE = join(FIXTURES, 'cdk.context.json');

export const CLUSTER = 'sample-one';
export const REGION = 'us-east-2';
export const DEPLOYMENT_ID = '00000000-0000-4000-8000-000000000000';

export type Json = Record<string, any>;

export const readJson = (path: string): Json => JSON.parse(readFileSync(path, 'utf8')) as Json;

/** The sample cluster's account; it keys the `Vpc.fromLookup` context entry. */
export function fixtureAccount(): string {
  const reads = readJson(SYNTH_READS);
  return (reads['sts:GetCallerIdentity:{}'] as Json).account as string;
}

/** `app.ts`: the `cdk.json` context block plus `cdk.context.json`, plus path metadata. */
function appContext(): Record<string, unknown> {
  const cdkJson = readJson(join(PKG, 'cdk.json')) as { context?: Record<string, unknown> };
  return {
    'aws:cdk:enable-path-metadata': true,
    ...(cdkJson.context ?? {}),
    ...readJson(CONTEXT_FILE),
  };
}

export interface Harness {
  ctx: IdeaContext;
  base: IdeaBaseStack;
  template(): Json;
}

export interface HarnessOptions {
  moduleId: string;
  moduleName: string;
  /** Cluster-settings scan file; defaults to the sample cluster's. */
  configFile?: string;
}

export function harness(options: HarnessOptions): Harness {
  const config = ClusterConfig.fromFile(readFileSync(options.configFile ?? CONFIG_FILE, 'utf8'));
  const ctx = makeContext({
    config,
    awsRegion: REGION,
    moduleId: options.moduleId,
    releaseVersion: ideaVersion(),
    synthReads: replaySynthReads(SYNTH_READS),
  });
  const app = new App({ context: appContext() });
  const base = new IdeaBaseStack({
    scope: app,
    ctx,
    moduleName: options.moduleName,
    deploymentId: DEPLOYMENT_ID,
    terminationProtection: true,
    env: { account: fixtureAccount(), region: REGION },
  });
  return {
    ctx,
    base,
    template: () => Template.fromStack(base.stack).toJSON() as Json,
  };
}

const workdirs: string[] = [];

/**
 * A copy of the sample cluster-settings scan with the named keys replaced (added when absent).
 * `null` writes a DynamoDB NULL, which every getter reads as absent.
 */
export function configWith(overrides: Record<string, string | number | boolean | null>): string {
  const scan = readJson(CONFIG_FILE);
  const attribute = (value: string | number | boolean | null): Json => {
    if (value === null) return { NULL: true };
    if (typeof value === 'number') return { N: String(value) };
    if (typeof value === 'boolean') return { BOOL: value };
    return { S: value };
  };
  const remaining = new Set(Object.keys(overrides));
  for (const item of scan.Items as Json[]) {
    const key = item.key?.S as string | undefined;
    if (key !== undefined && remaining.delete(key)) {
      item.value = attribute(overrides[key] as string | number | boolean | null);
    }
  }
  for (const key of remaining) {
    (scan.Items as Json[]).push({
      key: { S: key },
      value: attribute(overrides[key] as string | number | boolean | null),
      version: { N: '1' },
    });
  }
  const workdir = mkdtempSync(join(tmpdir(), 'ideactl-construct-'));
  workdirs.push(workdir);
  const file = join(workdir, 'cluster-settings.json');
  writeFileSync(file, JSON.stringify(scan));
  return file;
}

/** Call from an `after()` hook. */
export function cleanup(): void {
  for (const workdir of workdirs) rmSync(workdir, { recursive: true, force: true });
  workdirs.length = 0;
}

/** The string rows of a cluster-settings scan file, by key. */
export function settingsLookup(scanFile: string): (key: string) => string | undefined {
  const values = new Map<string, string>();
  for (const item of readJson(scanFile).Items as Json[]) {
    if (typeof item.key?.S === 'string' && typeof item.value?.S === 'string') values.set(item.key.S, item.value.S);
  }
  return (key) => values.get(key);
}
