/**
 * Every IAM policy template, rendered for the committed sample cluster and resolved the way synth
 * resolves it, compared with the committed golden documents. A change to a template or to the
 * settings it reads shows up here as a reviewable diff of the policy it grants.
 *
 * After an intended change, regenerate the golden file and read its diff:
 *   IDEACTL_UPDATE_GOLDEN=1 node --test test/config/policy-golden.test.ts
 */

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { Fn, Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';

import { ClusterConfig } from '../../src/config/cluster-config.ts';
import { renderPolicy, resourcesDir } from '../../src/cdk/policy.ts';

const SAMPLE = fileURLToPath(new URL('../fixtures/sample-cluster/', import.meta.url));
const GOLDEN = fileURLToPath(new URL('./fixtures/policy-golden.json', import.meta.url));
const POLICIES = join(resourcesDir(), 'policies');

/** The module each template is rendered for, where its stack passes one (`Policy(module_id=...)`). */
const MODULE_OF: Record<string, string> = {
  'bedrock-invocation-logging.yml': 'cluster-manager',
  'cluster-manager.yml': 'cluster-manager',
  'compute-node.yml': 'scheduler',
  'project-role-boundary.yml': 'cluster-manager',
  'scheduler-image-pipeline.yml': 'scheduler',
  'scheduler-read-only.yml': 'scheduler',
  'scheduler.yml': 'scheduler',
  'spot-fleet-request.yml': 'scheduler',
};

/** The role references the stacks pass as `vars`; tokens, as in a synthesis. */
const VARS = {
  role_arn: Fn.getAtt('taskrole', 'Arn').toString(),
  scheduler_role_arn: Fn.getAtt('schedulerrole', 'Arn').toString(),
  compute_node_role_arn: Fn.getAtt('computenoderole', 'Arn').toString(),
  challenge_secret_arn: Fn.ref('ssochallengekey'),
  opensearch_domain_arn: Fn.getAtt('analytics', 'Arn').toString(),
  spot_fleet_request_role_arn: Fn.getAtt('spotfleetrequestrole', 'Arn').toString(),
};

/**
 * What `iam.PolicyDocument.fromJson(rendered)` ends up as in a template: `toJSON()` normalises each
 * statement (a one-element `Action`/`Resource` list collapses to a string, duplicates inside a list
 * drop out), and resolving it through a stack drops statements that duplicate an earlier one and
 * turns CDK tokens into `Fn::GetAtt`. Statement sorting is disabled by the `minimizePolicies` flag.
 */
function policyDocumentForComparison(document: object): object {
  return new Stack().resolve(iam.PolicyDocument.fromJson(document)) as object;
}

function templates(): string[] {
  return readdirSync(POLICIES).filter((name) => name.endsWith('.yml')).sort();
}

function renderAll(): Record<string, object> {
  const config = ClusterConfig.fromFile(
    readFileSync(join(SAMPLE, 'cluster-settings.json'), 'utf-8'),
    readFileSync(join(SAMPLE, 'modules.json'), 'utf-8'),
  );
  return Object.fromEntries(templates().map((name) => {
    const module = MODULE_OF[name];
    const rendered = renderPolicy(name, {
      config,
      moduleId: module === undefined ? undefined : config.moduleId(module),
      vars: VARS,
    });
    return [name, policyDocumentForComparison(rendered)];
  }));
}

describe('policy templates rendered for the sample cluster', () => {
  const rendered = renderAll();

  it('match the committed golden documents', () => {
    if (process.env.IDEACTL_UPDATE_GOLDEN === '1') writeFileSync(GOLDEN, `${JSON.stringify(rendered, null, 2)}\n`);
    assert.ok(existsSync(GOLDEN), `golden file missing: ${GOLDEN}`);
    assert.deepStrictEqual(rendered, JSON.parse(readFileSync(GOLDEN, 'utf-8')));
  });

  it('cover every template, so a new one cannot be left out', () => {
    assert.deepStrictEqual(Object.keys(rendered), templates());
    assert.ok(templates().length > 20);
  });

  it('give the cluster manager the cost and inventory reads on every resource', () => {
    const cost = JSON.parse(readFileSync(new URL('./fixtures/cluster-manager-cost-policy.json', import.meta.url), 'utf-8')) as {
      requiredReadActions: string[];
      storageReadActions: string[];
      costReadActions: string[];
    };
    const statements = (rendered['cluster-manager.yml'] as { Statement: Array<{ Action: string | string[]; Effect: string; Resource: unknown }> }).Statement;
    const actions = (statement: { Action: string | string[] }) => (Array.isArray(statement.Action) ? statement.Action : [statement.Action]);
    for (const action of [...cost.requiredReadActions, ...cost.storageReadActions, ...cost.costReadActions]) {
      assert.ok(
        statements.some((statement) => actions(statement).includes(action) && statement.Effect === 'Allow' && statement.Resource === '*'),
        `read permission missing: ${action}`,
      );
    }
  });
});

describe('renderPolicy on a template that does not decode', () => {
  /** The four `cluster.aws.*` values and the cluster name `policyContext` reads with required=true. */
  function minimalConfig(): ClusterConfig {
    const rows: Record<string, string> = {
      'cluster.cluster_name': 'sample-cluster',
      'cluster.aws.region': 'us-east-2',
      'cluster.aws.dns_suffix': 'amazonaws.com',
      'cluster.aws.partition': 'aws',
      'cluster.aws.account_id': '123456789012',
    };
    const items = Object.entries(rows).map(([key, value]) => ({ key: { S: key }, value: { S: value } }));
    return ClusterConfig.fromFile(JSON.stringify({ Items: items }), JSON.stringify({ Items: [] }));
  }

  it('raises the decode error itself, naming the template', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ideactl-policy-'));
    writeFileSync(join(dir, 'broken.yml'), "Version: '2012-10-17'\nStatement:\n  - Action: [s3:GetObject\n");
    assert.throws(
      () => renderPolicy('broken.yml', { config: minimalConfig(), policiesDir: dir }),
      (error: Error) => error.name === 'YAMLException' && error.message.includes('broken.yml'),
    );
  });
});

describe('PolicyDocument comparison boundary', () => {
  it('drops a duplicated statement, the way synth does', () => {
    const statement = { Action: ['s3:GetObject', 's3:PutObject'], Effect: 'Allow', Resource: '*' };
    const document = policyDocumentForComparison({
      Version: '2012-10-17',
      Statement: [statement, statement],
    }) as { Statement: object[] };
    assert.equal(document.Statement.length, 1);
  });

  it('collapses a one-element Action list and resolves a token Resource', () => {
    const document = policyDocumentForComparison({
      Version: '2012-10-17',
      Statement: [{ Action: ['sts:AssumeRole'], Effect: 'Allow', Resource: [Fn.getAtt('someRole1234ABCD', 'Arn').toString()] }],
    }) as { Statement: { Action: unknown; Resource: unknown }[] };
    assert.equal(document.Statement[0].Action, 'sts:AssumeRole');
    assert.deepStrictEqual(document.Statement[0].Resource, { 'Fn::GetAtt': ['someRole1234ABCD', 'Arn'] });
  });

  it('leaves statement order and action order alone', () => {
    const document = policyDocumentForComparison({
      Version: '2012-10-17',
      Statement: [
        { Action: ['s3:PutObject', 's3:GetObject'], Effect: 'Allow', Resource: '*' },
        { Action: 'sqs:SendMessage', Effect: 'Allow', Resource: '*' },
      ],
    }) as { Statement: { Action: unknown }[] };
    assert.deepStrictEqual(document.Statement[0].Action, ['s3:PutObject', 's3:GetObject']);
    assert.equal(document.Statement[1].Action, 'sqs:SendMessage');
  });
});
