import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { App, Stack } from "aws-cdk-lib";
import { load } from "js-yaml";

import {
  buildStack,
  elbAccountIdForRegion,
  renderBootstrapStack,
  regionElbAccountIdPath,
} from "../../src/cdk/stacks/bootstrap.ts";
import { DEFAULT_STACK_REGISTRY, type StackBuildProps } from "../../src/cdk/app.ts";

const BOOTSTRAP_SOURCE = fileURLToPath(new URL("../../src/cdk/stacks/bootstrap.ts", import.meta.url));
const BOOTSTRAP_STACK_TEST = fileURLToPath(new URL("./bootstrap-stack.test.ts", import.meta.url));
const BOOTSTRAP_ARGV_TEST = fileURLToPath(new URL("./bootstrap-argv.test.ts", import.meta.url));
const HYGIENE_SCANNED_FILES = [
  BOOTSTRAP_STACK_TEST,
  BOOTSTRAP_ARGV_TEST,
];

describe("repository hygiene", () => {
  it("contains no non-synthetic account identifiers in the bootstrap source or tests", () => {
    const allowedAccountIds = new Set(["000000000000", "111111111111", "123456789012"]);
    for (const path of [BOOTSTRAP_SOURCE, ...HYGIENE_SCANNED_FILES]) {
      const source = readFileSync(path, "utf-8");
      const accountIds = source.match(/\b[0-9]{12}\b/g) ?? [];
      assert.ok(accountIds.every((accountId) => allowedAccountIds.has(accountId)), path);
    }
    const arnPattern = /[a]rn:/;
    assert.doesNotMatch(readFileSync(BOOTSTRAP_SOURCE, "utf-8"), arnPattern);
    assert.doesNotMatch(readFileSync(BOOTSTRAP_ARGV_TEST, "utf-8"), arnPattern);
    assert.doesNotMatch(readFileSync(BOOTSTRAP_STACK_TEST, "utf-8"), arnPattern);
  });
});

describe("elbAccountIdForRegion", () => {
  it("keeps twelve-digit account ids as written and refuses anything else", () => {
    assert.equal(existsSync(regionElbAccountIdPath()), true);
    // the shipped file: the one all-octal-digit id keeps its leading zero
    assert.match(elbAccountIdForRegion("me-south-1") ?? "", /^0\d{11}$/);
    const directory = mkdtempSync(join(tmpdir(), "ideactl-bootstrap-stack-"));
    const path = join(directory, "region-elb-account-id.yml");
    try {
      writeFileSync(path, "sample-region: 123456789012\nleading-zero: 000000000000\n", "utf-8");
      assert.equal(elbAccountIdForRegion("sample-region", path), "123456789012");
      assert.equal(elbAccountIdForRegion("leading-zero", path), "000000000000");
      assert.equal(elbAccountIdForRegion("missing-region", path), undefined);
      writeFileSync(path, "short-region: 0123\n", "utf-8");
      assert.throws(() => elbAccountIdForRegion("short-region", path), /not a twelve-digit account id/);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });
});

describe("renderBootstrapStack", () => {
  it("renders the toolkit stack's sections, parameters, resource ids and outputs", () => {
    // Logical ids are pinned: a changed id replaces that resource in every deployed toolkit stack.
    const rendered = renderBootstrapStack({
      clusterName: "sample-one",
      awsDnsSuffix: "amazonaws.com",
      awsElbAccountId: elbAccountIdForRegion("us-east-2"),
      inputPermissionsBoundary: "",
    });
    const doc = load(rendered) as {
      Description: string;
      Parameters: Record<string, unknown>;
      Resources: Record<string, { Type: string }>;
      Outputs: Record<string, unknown>;
    };
    assert.deepEqual(Object.keys(doc), ["Description", "Parameters", "Conditions", "Resources", "Outputs"]);
    assert.equal(doc.Description, "CDK ToolKit Stack, Cluster: sample-one");
    assert.deepEqual(Object.keys(doc.Parameters), [
      "TrustedAccounts",
      "TrustedAccountsForLookup",
      "CloudFormationExecutionPolicies",
      "FileAssetsBucketName",
      "FileAssetsBucketKmsKeyId",
      "ContainerAssetsRepositoryName",
      "Qualifier",
      "PublicAccessBlockConfiguration",
      "InputPermissionsBoundary",
      "UseExamplePermissionsBoundary",
      "BootstrapVariant",
    ]);
    assert.deepEqual(
      Object.fromEntries(Object.entries(doc.Resources).map(([id, resource]) => [id, resource.Type])),
      {
        FileAssetsBucketEncryptionKey: "AWS::KMS::Key",
        FileAssetsBucketEncryptionKeyAlias: "AWS::KMS::Alias",
        StagingBucket: "AWS::S3::Bucket",
        StagingBucketPolicy: "AWS::S3::BucketPolicy",
        ContainerAssetsRepository: "AWS::ECR::Repository",
        FilePublishingRole: "AWS::IAM::Role",
        ImagePublishingRole: "AWS::IAM::Role",
        LookupRole: "AWS::IAM::Role",
        FilePublishingRoleDefaultPolicy: "AWS::IAM::Policy",
        ImagePublishingRoleDefaultPolicy: "AWS::IAM::Policy",
        DeploymentActionRole: "AWS::IAM::Role",
        CloudFormationExecutionRole: "AWS::IAM::Role",
        CdkBootstrapPermissionsBoundaryPolicy: "AWS::IAM::ManagedPolicy",
        CdkBootstrapVersion: "AWS::SSM::Parameter",
      },
    );
    assert.deepEqual(Object.keys(doc.Outputs), [
      "BucketName",
      "BucketDomainName",
      "FileAssetKeyArn",
      "ImageRepositoryName",
      "BootstrapVersion",
    ]);
  });

  it("falls back to the log-delivery service principal when the region has no ELB account id", () => {
    const rendered = renderBootstrapStack({
      clusterName: "sample-cluster",
      awsDnsSuffix: "amazonaws.com",
      awsElbAccountId: undefined,
      inputPermissionsBoundary: "",
    });
    assert.match(rendered, /Service: logdelivery\.elasticloadbalancing\.amazonaws\.com/);
    assert.doesNotMatch(rendered, /iam::undefined:root/);
  });

  it("renders a non-empty custom permissions boundary into the parameter default", () => {
    const rendered = renderBootstrapStack({
      clusterName: "sample-cluster",
      awsDnsSuffix: "amazonaws.com",
      awsElbAccountId: "111111111111",
      inputPermissionsBoundary: "my-boundary-policy",
    });
    const doc = load(rendered) as { Parameters: { InputPermissionsBoundary: { Default: string } } };
    assert.equal(doc.Parameters.InputPermissionsBoundary.Default, "my-boundary-policy");
  });
});

describe("buildStack", () => {
  it("is registered and creates exactly one empty CDK stack target", async () => {
    const registryBuilder = await DEFAULT_STACK_REGISTRY.bootstrap();
    assert.equal(registryBuilder, buildStack);

    const app = new App();
    const props: StackBuildProps = {
      app,
      ctx: { clusterName: "sample-cluster" } as StackBuildProps["ctx"],
      moduleName: "bootstrap",
      deploymentId: "sample-deployment",
      terminationProtection: true,
      env: { account: "123456789012", region: "us-east-2" },
    };
    buildStack(props);

    const stack = Stack.of(app.node.findChild("sample-cluster-bootstrap"));
    assert.equal(app.node.children.length, 1);
    assert.equal(stack.stackName, "sample-cluster-bootstrap");
    assert.deepEqual(app.synth().getStackArtifact(stack.artifactId).template.Resources ?? {}, {});
  });
});
