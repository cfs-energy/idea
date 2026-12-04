import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DESKTOP_INSTANCE_FAMILIES, planDesktopAllowList } from '../../src/config/desktop-instance-types.ts';

const sizes = ['large', '2xlarge', '4xlarge', '8xlarge', '16xlarge'];
const region = (...families: string[]) => new Set(families.flatMap((family) => sizes.map((size) => `${family}.${size}`)));
// us-east-2 offers every catalog family; us-gov-west-1 has no g5, g6e, g7e or z1d (2026-12-02)
const east = new Set([...region(...DESKTOP_INSTANCE_FAMILIES.filter((f) => !f.startsWith('hpc'))), 'hpc6a.48xlarge', 'hpc6id.32xlarge', 'hpc7a.96xlarge', 'm8a.16xlarge']);
const gov = new Set([...east].filter((type) => !/^(g5|g6e|g7e|z1d)\./.test(type)));

test('a cluster allowing whole families gets the missing catalog families, nothing removed', () => {
  const current = ['g6e', 'z1d.2xlarge', 'r8g', 'c7i', 'm7i', 'm7g', 'c8g', 'm8a.16xlarge'];
  assert.deepEqual(planDesktopAllowList(current, east), {
    add: ['g4dn', 'g5', 'g6', 'g7e', 'gr6', 'c6i', 'hpc6a', 'hpc6id', 'hpc7a'],
    notOffered: [],
  });
});

test('a cluster pinning sizes gets the same sizes of new families, only in classes it uses', () => {
  const current = ['c7i.2xlarge', 'c7i.4xlarge', 'g6e.2xlarge', 'g6e.4xlarge', 'z1d.2xlarge', 'r8g.2xlarge'];
  assert.deepEqual(planDesktopAllowList(current, east).add, [
    'g4dn.2xlarge', 'g4dn.4xlarge', 'g5.2xlarge', 'g5.4xlarge', 'g6.2xlarge', 'g6.4xlarge',
    'g7e.2xlarge', 'g7e.4xlarge', 'gr6.2xlarge', 'gr6.4xlarge',
    'c6i.2xlarge', 'c6i.4xlarge', 'c8g.2xlarge', 'c8g.4xlarge',
  ]);
});

test('families the region does not offer are skipped and stale entries are named, not removed', () => {
  const current = ['c6i.2xlarge', 'g5.2xlarge', 'g4dn.2xlarge', 'hpc6id.32xlarge', 'hpc6a.48xlarge', 'hpc7a.96xlarge', 'm7g', 'm7i'];
  const plan = planDesktopAllowList(current, gov);
  assert.deepEqual(plan.notOffered, ['g5.2xlarge']);
  assert.deepEqual(plan.add, ['g6.2xlarge', 'gr6.2xlarge', 'm8a', 'c7i.2xlarge', 'c8g.2xlarge', 'r8g']);
  assert.ok(!plan.add.some((entry) => /^(g6e|g7e|z1d)/.test(entry)));
});

test('a family an administrator disabled through the deny list is never added back', () => {
  const plan = planDesktopAllowList(['g6e', 'r8g', 'c7i'], east, ['g5', 'g4dn.2xlarge']);
  assert.ok(!plan.add.some((entry) => /^(g5|g4dn)/.test(entry)));
  assert.ok(plan.add.includes('g7e'));
});

test('a second run adds nothing', () => {
  const current = ['g6e', 'r8g', 'c7i'];
  const once = [...current, ...planDesktopAllowList(current, east).add];
  assert.deepEqual(planDesktopAllowList(once, east).add, []);
});
