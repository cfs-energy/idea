// replaySynthReads: each read comes back from the file under its key, and a miss is loud.
import { deepStrictEqual, match, ok, rejects, strictEqual } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { liveSynthReads, SynthReadMiss, replaySynthReads, synthReadKey } from '../../src/cdk/synth-reads.ts';
import { AwsProfileCredentialsError } from '../../src/cli/aws-client-options.ts';

/** Write a replay file holding one read per method, keyed as the live reads record them. */
function replayFile(directory: string): { file: string; listenerArn: string; values: Record<string, unknown> } {
  const listenerArn = 'arn:aws:elasticloadbalancing:us-east-2:123456789012:listener/app/sample-one-external-alb/0123456789abcdef/0123456789abcdef';
  const values: Record<string, unknown> = {
    [synthReadKey('sts', 'GetCallerIdentity', {})]: { account: '123456789012', arn: 'arn:aws:iam::123456789012:root' },
    [synthReadKey('elbv2', 'DescribeListeners', { ListenerArns: [listenerArn] })]: {
      ListenerArn: listenerArn,
      Port: 443,
      DefaultActions: [{ Type: 'forward', TargetGroupArn: 'arn:aws:elasticloadbalancing:us-east-2:123456789012:targetgroup/sample-one-web-portal-8fd19a5c/0123456789abcdef' }],
    },
    [synthReadKey('cognito-idp', 'DescribeUserPool', { UserPoolId: 'us-east-2_SampleOne' })]: {
      Id: 'us-east-2_SampleOne',
      AdminCreateUserConfig: { InviteMessageTemplate: { EmailMessage: 'You have been invited to join' } },
    },
    [synthReadKey('opensearch', 'DescribeDomain', { DomainName: 'sample-one-analytics' })]: { ClusterConfig: { InstanceCount: 2 } },
    [synthReadKey('iam', 'ListRoles', { PathPrefix: '/aws-service-role/es.amazonaws.com' })]: [{ RoleName: 'AWSServiceRoleForAmazonOpenSearchService' }],
    [synthReadKey('iam', 'ListRoles', { PathPrefix: '/aws-service-role/opensearchservice.amazonaws.com' })]: [],
  };
  const file = join(directory, 'synth-reads.json');
  writeFileSync(file, JSON.stringify(values));
  return { file, listenerArn, values };
}

test('the key format is service:action:JSON(params)', () => {
  strictEqual(synthReadKey('sts', 'GetCallerIdentity', {}), 'sts:GetCallerIdentity:{}');
  strictEqual(synthReadKey('iam', 'ListRoles', { PathPrefix: '/x' }), 'iam:ListRoles:{"PathPrefix":"/x"}');
});

test('each read replays the value recorded under its key', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ideactl-replay-'));
  try {
    const { file, listenerArn, values } = replayFile(directory);
    const reads = replaySynthReads(file);
    deepStrictEqual(await reads.callerIdentity(), values['sts:GetCallerIdentity:{}']);
    const listener = await reads.describeListener(listenerArn);
    strictEqual(listener.Port, 443);
    strictEqual(listener.DefaultActions?.[0]?.Type, 'forward');
    // the invitation email must be replayed, or an upgrade silently rewrites it
    match((await reads.describeUserPool('us-east-2_SampleOne')).AdminCreateUserConfig?.InviteMessageTemplate?.EmailMessage ?? '', /You have been invited to join/);
    strictEqual((await reads.describeDomain('sample-one-analytics')).ClusterConfig?.InstanceCount, 2);
    strictEqual((await reads.listServiceLinkedRoles('/aws-service-role/es.amazonaws.com')).length, 1);
    deepStrictEqual(await reads.listServiceLinkedRoles('/aws-service-role/opensearchservice.amazonaws.com'), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a miss throws SynthReadMiss naming the key', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ideactl-replay-'));
  try {
    const reads = replaySynthReads(replayFile(directory).file);
    const absent = 'arn:aws:elasticloadbalancing:us-east-2:000000000000:listener/app/nope/1/2';
    await rejects(
      () => reads.describeListener(absent),
      (e: Error) => {
        ok(e instanceof SynthReadMiss);
        strictEqual(e.message, `SynthReadMiss: elbv2:DescribeListeners:{"ListenerArns":["${absent}"]}`);
        return true;
      },
    );
    await rejects(() => reads.describeDomain('not-a-domain'), SynthReadMiss);
    await rejects(() => reads.describeUserPool('not-a-pool'), SynthReadMiss);
    await rejects(() => reads.listServiceLinkedRoles('/aws-service-role/nope'), SynthReadMiss);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Restore one environment variable without turning an absent value into a string. */
function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test("liveSynthReads selects a named profile without putting profile on the client", async () => {
  const previous = {
    profile: process.env.AWS_PROFILE,
    credentialsFile: process.env.AWS_SHARED_CREDENTIALS_FILE,
    configFile: process.env.AWS_CONFIG_FILE,
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    sessionToken: process.env.AWS_SESSION_TOKEN,
    metadata: process.env.AWS_EC2_METADATA_DISABLED,
  };
  const directory = mkdtempSync(join(tmpdir(), "ideactl-synth-reads-"));
  writeFileSync(join(directory, "credentials"), "");
  writeFileSync(join(directory, "config"), "");
  process.env.AWS_SHARED_CREDENTIALS_FILE = join(directory, "credentials");
  process.env.AWS_CONFIG_FILE = join(directory, "config");
  process.env.AWS_EC2_METADATA_DISABLED = "true";
  delete process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_SECRET_ACCESS_KEY;
  delete process.env.AWS_SESSION_TOKEN;

  try {
    const reads = liveSynthReads("us-east-2", "ideactl-missing-profile");
    strictEqual(process.env.AWS_PROFILE, "ideactl-missing-profile");
    await rejects(
      () => reads.callerIdentity(),
      (error: unknown) => {
        ok(error instanceof AwsProfileCredentialsError);
        strictEqual(error.profile, "ideactl-missing-profile");
        match(error.message, /AWS profile ideactl-missing-profile was not found/);
        return true;
      },
    );

    const source = readFileSync(new URL("../../src/cdk/synth-reads.ts", import.meta.url), "utf8");
    const liveFn = source.slice(source.indexOf("export function liveSynthReads"));
    ok(liveFn.includes("STSClient(await config())"));
    ok(liveFn.includes("awsClientOptions(region, profile)"));
    ok(!liveFn.includes("config.profile"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
    restoreEnvironment("AWS_PROFILE", previous.profile);
    restoreEnvironment("AWS_SHARED_CREDENTIALS_FILE", previous.credentialsFile);
    restoreEnvironment("AWS_CONFIG_FILE", previous.configFile);
    restoreEnvironment("AWS_ACCESS_KEY_ID", previous.accessKeyId);
    restoreEnvironment("AWS_SECRET_ACCESS_KEY", previous.secretAccessKey);
    restoreEnvironment("AWS_SESSION_TOKEN", previous.sessionToken);
    restoreEnvironment("AWS_EC2_METADATA_DISABLED", previous.metadata);
  }
});
