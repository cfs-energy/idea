import assert from 'node:assert/strict';
import { test } from 'node:test';

import { domainNameFromEndpoint } from '../../src/cdk/stacks/analytics.ts';

test('the domain name is everything before the generated id, hyphens included', () => {
  assert.equal(domainNameFromEndpoint('vpc-sample-one-analytics-abc123xyz.us-east-2.es.amazonaws.com'), 'vpc-sample-one-analytics');
  // the generated id also appearing inside the name must not cut it short
  assert.equal(domainNameFromEndpoint('ab-x-cd-x.us-east-2.es.amazonaws.com'), 'ab-x-cd');
  assert.equal(domainNameFromEndpoint('plain.us-east-2.es.amazonaws.com'), 'plain');
});
