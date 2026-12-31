/** ECS templates after the sunset match the reviewed baselines, with reviewed release and browser-terminal additions. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { load } from 'js-yaml';
import { elbAccountIdForRegion, renderBootstrapStack } from '../../src/cdk/stacks/bootstrap.ts';
import { CostCollectorStack } from '../../src/cdk/stacks/cost-collector.ts';
import { rehearseDayZero } from '../../tools/day-zero/rehearse.ts';

const RELEASE = readFileSync(new URL('../../../../../IDEA_VERSION.txt', import.meta.url), 'utf8').trim();

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}

export function templateDigest(template: any): string {
  // These three fields already contain fresh UUIDs on every baseline synth. No other field is omitted.
  const resources = template.Resources;
  if (resources.opensearchprivateips) {
    assert.match(resources.opensearchprivateips.Properties.UpdateToken, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    resources.opensearchprivateips.Properties.UpdateToken = '<random-uuid>';
  }
  if (resources.ideatest1dashboardtargetgroup) {
    assert.match(resources.ideatest1dashboardtargetgroup.Properties.Name, /^idea-test1-dashboard-[0-9a-f-]+$/);
    resources.ideatest1dashboardtargetgroup.Properties.Name = 'idea-test1-dashboard-<random-suffix>';
  }
  if (resources.ideatest1userpooldomainEB5B2B9B) {
    assert.match(resources.ideatest1userpooldomainEB5B2B9B.Properties.Domain, /^idea-test1-[0-9a-f-]+$/);
    resources.ideatest1userpooldomainEB5B2B9B.Properties.Domain = 'idea-test1-<random-uuid>';
  }
  // Every stack names the release, so without this each version bump moves all eleven digests and
  // a real template change among them cannot be seen.
  const text = JSON.stringify(canonical(template)).replaceAll(RELEASE, '<release>');
  return createHash('sha256').update(text).digest('hex');
}

// Compared against the original v26.10.9 synth: only release versions/images and the
// terminal CA, SSH ingress, IAM grants and service dependency changed in 26.11.1.
// Cluster-manager also always grants the three read-only Cost Explorer actions.
// S-24 removes the unused scheduler, cluster-manager and VDC host roles and their settings.
// The bastion task also carries IDEA_VPC_CIDRS and IDEA_SSH_CLIENT_CIDRS, the sources sshd never penalizes.
// The scheduler and VDC roles no longer carry policy writes on service-linked roles.
// Analytics builds no dashboard route on the external load balancer unless it is enabled.
// The scheduler role can reach its scratch cleanup table and describe data repository associations.
// The cluster manager application policy carries the health collectors grants; the bastion, their switch.
// The scheduler and VDC roles can read the console of this cluster's instances, the scheduler its
// builder log, and the VDC the digest checkpoint.
// The bastion health check runs the role's check script, which also passes a sshd that refuses it
// under MaxStartups.
// The cluster manager application policy carries the two password secret statements.
// The cluster manager tasks queue states its retention, the 4 days it already had by default.
// The cluster manager can write scratch cleanup delivery receipts, the `delivered` rows only.
// Host and task roles hold only what their callers use: the gateway task no rendered policy, the
// broker its tables and metrics, and the controller's instance and command grants this cluster's tag.
// OpenSearch admits the analytics sink and the three control-plane services, not the VPC range.
// aws-cdk-lib 2.278.0 ships a new AwsCustomResource handler bundle: only the analytics singleton
// function's S3Key asset hash moved.
// Without the public access block the identity provider, the scheduler and the desktop controller are
// what they were before it existed; identity-provider.test.ts covers what is built without the row.
// The cluster manager policy also grants access to its file-operations DynamoDB table.
// The bastion's /tmp and /var/tmp are size-limited, with the task's memory limit raised to match.
// OpenSearch sink and task roles hold scoped es:ESHttp* grants; cluster-manager, desktop controller,
// broker and gateway run with read-only root filesystems and sized scratch mounts; the backup vault
// denies manual recovery-point deletion and vault modification unless allow_manual_delete is true;
// Active Directory security groups keep only outbound UDP 0-1024.
// New clusters start in the IDEA token state with an asymmetric KMS signing key, no Cognito user pool,
// standalone module service client secrets, and the internal ALB certificate injected into the DCV broker.
// The scheduler and the desktop controller can read the groups of an API token's owner.
// Keep hashing every field except the three validated random values above.
test('all eleven ECS module templates match the reviewed v26.11.1 baseline', async () => {
  const baseline = JSON.parse(readFileSync(new URL('./ecs-sunset-digests.json', import.meta.url), 'utf8'));
  const root = mkdtempSync(join(tmpdir(), 'ecs-template-baseline-'));
  try {
    const result = await rehearseDayZero({ valuesFile: join(import.meta.dirname, 'day-zero-new-cluster.values.yml'), workDir: root, completeReads: true, settings: { 'identity-provider.cognito.block_public_access': false } });
    assert.deepEqual(result.problems, []);
    const directories = readdirSync(root).filter(name => name.startsWith('cdk.out.')).sort();
    assert.deepEqual(directories.map(name => name.slice(8)), Object.keys(baseline).sort());
    for (const directory of directories) {
      const files = readdirSync(join(root, directory)).filter(name => name.endsWith('.template.json'));
      assert.equal(files.length, 1);
      const template = JSON.parse(readFileSync(join(root, directory, files[0]), 'utf8'));
      const digest = templateDigest(template);
      if (process.env.RECORD_DIGESTS) baseline[directory.slice(8)] = digest;
      assert.equal(digest, baseline[directory.slice(8)], directory);
    }
    if (process.env.RECORD_DIGESTS) writeFileSync(new URL('./ecs-sunset-digests.json', import.meta.url), JSON.stringify(baseline, null, 2) + '\n');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('bootstrap and the standalone cost collector match the pre-sunset v26.10.9 baseline', () => {
  const bootstrap = load(renderBootstrapStack({
    clusterName: 'idea-test1', awsDnsSuffix: 'amazonaws.com',
    awsElbAccountId: elbAccountIdForRegion('us-east-2'), inputPermissionsBoundary: '',
  }));
  // 26.11.2: load balancer log writes are limited to this account's AWSLogs path, and the bucket
  // no longer carries a backup plan tag no plan selects.
  assert.equal(templateDigest(bootstrap), '7c9e19f6ea4c8c0ac3bf0567c240af460476b7ae10de360bbc364cc0189ba143');
  const collector = new CostCollectorStack(new App(), 'cost-collector', {
    env: { account: '123456789012', region: 'us-east-1' }, clusterName: 'gov-cluster',
    controlPlaneImage: '123456789012.dkr.ecr.us-east-1.amazonaws.com/control:release',
    agentImage: `123456789012.dkr.ecr.us-east-1.amazonaws.com/agent@sha256:${'a'.repeat(64)}`,
    datadogApiKeySecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:datadog-abcdef',
    vpcId: 'vpc-0123456789abcdef0', subnetIds: ['subnet-0123456789abcdef0'], publicSubnets: true,
  });
  // 26.11.1: the collector's default interval is 24 hours (was 6). 26.11.2: its default lookback is
  // seven days (was 3). Nothing else in the template changed.
  assert.equal(templateDigest(Template.fromStack(collector).toJSON()), '4cf87837e520abf0435b13037143165104dba95573e5c77b4d340b1dc8c23c8d');
});
