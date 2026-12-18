import assert from 'node:assert/strict';
import { test } from 'node:test';
import { App, CfnResource, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { Construct } from 'constructs';
import { makeUniqueId } from '../../src/util/unique-id.ts';

test('makeUniqueId: rules that do not need fixtures', () => {
  // single component: no hash
  assert.equal(makeUniqueId(['sample-one-cluster-external-cert', 'Default']), 'sampleoneclusterexternalcert');
  // `Resource` dropped from the human part but kept in the hash
  assert.equal(makeUniqueId(['log-retention', 'Resource']), 'logretentionB69DFB48');
  // A component ending with the next component is deduplicated.
  assert.equal(makeUniqueId(['LogRetention', 'Resource']), 'LogRetentionDD0A1FA1');
  assert.throws(() => makeUniqueId(['Default']), /empty set of components/);
});

test('makeUniqueId: 240-char truncation, hash still appended', () => {
  const components = ['a'.repeat(300), 'b'];
  const id = makeUniqueId(components);
  assert.equal(id.length, 240 + 8);
  assert.equal(id.slice(0, 240), 'a'.repeat(240));
});

test('makeUniqueId reproduces the logical ids CDK assigns from aws:cdk:path', () => {
  const app = new App({ context: { 'aws:cdk:enable-path-metadata': true } });
  const stack = new Stack(app, 'sample-one-cluster');
  new CfnResource(stack, 'sample-one-cluster-external-cert', { type: 'Sample::Resource' });
  const group = new Construct(stack, 'log-retention');
  new CfnResource(group, 'Resource', { type: 'Sample::Resource' });
  new CfnResource(new Construct(group, 'nested'), 'x'.repeat(300), { type: 'Sample::Resource' });
  const resources = Template.fromStack(stack).toJSON().Resources as Record<string, { Metadata: Record<string, string> }>;
  assert.equal(Object.keys(resources).length, 3);
  for (const [logicalId, resource] of Object.entries(resources)) {
    // strip the leading stack-name component
    assert.equal(makeUniqueId(resource.Metadata['aws:cdk:path']!.split('/').slice(1)), logicalId);
  }
});
