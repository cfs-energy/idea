/**
 * Container stack synthesis checks.
 *
 * The test uses only synthetic settings and a replay-free VPC context. It asserts the deployment
 * controls whose removal would make a container cutover unsafe.
 *
 * The five application services are not here: each is created by the module stack that publishes
 * the settings its application reads. Their controls are asserted against those stacks, in
 * `ecs-constraints.test.ts`, `security-hardening.test.ts` and the three module stack tests.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { App, Aws, Fn, Stack } from "aws-cdk-lib";

import { ClusterConfig } from "../../src/config/cluster-config.ts";
import { checkAwsvpcTrunking } from "../../src/cli/commands/upgrade.ts";
import { makeContext } from "../../src/cdk/constructs/base.ts";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecs from "aws-cdk-lib/aws-ecs";
import { Template } from "aws-cdk-lib/assertions";

import { dockerLabels, addLogTailContainer, STREAM_PREFIX_APPLICATION, STREAM_PREFIX_OPENPBS, type ContainerScope, storageMounts } from "../../src/cdk/constructs/container.ts";
import { EcsStack } from "../../src/cdk/stacks/ecs.ts";
import { evaluateChangeSet } from "../../src/cli/cdk-invoker.ts";
import type { SynthReads } from "../../src/cdk/synth-reads.ts";
import { ideaVersion } from "../../src/version.ts";
import { ECS_HOST_SETTINGS, ECS_TASK_SETTINGS } from "../support/ecs-settings.ts";

type Json = Record<string, unknown>;

const ACCOUNT = "123456789012";
const CLUSTER = "idea-test1";
const REGION = "us-east-2";
const workdirs: string[] = [];

function syntheticArn(service: string, resource: string): string {
  const region = service === "iam" ? "" : REGION;
  return Fn.join("", ["arn:", Aws.PARTITION, ":", service, ":", region, ":", Aws.ACCOUNT_ID, ":", resource]);
}

const SYNTH_READS: SynthReads = {
  callerIdentity: async () => ({ account: ACCOUNT, arn: "synthetic-caller" }),
  describeDomain: async () => {
    throw new Error("synthetic ECS synthesis does not read domain settings");
  },
  describeListener: async () => ({}),
  describeUserPool: async () => ({}),
  listServiceLinkedRoles: async () => [],
  egressNetwork: async () => ({ routeTables: [], natGateways: [], endpointServices: [] }),
  userPoolWebAcl: async () => ({}),
  clientTokenApiAvailable: async () => true,
};

function vpcContext(): Json {
  return {
    [`vpc-provider:account=${ACCOUNT}:filter.vpc-id=vpc-0123456789abcdef0:region=${REGION}:returnAsymmetricSubnets=true`]: {
      availabilityZones: [],
      ownerAccountId: ACCOUNT,
      subnetGroups: [
        {
          name: "private",
          subnets: [
            {
              availabilityZone: "us-east-2a",
              cidr: "192.0.2.0/25",
              routeTableId: "rtb-0123456789abcdef0",
              subnetId: "subnet-0123456789abcdef0",
            },
            {
              availabilityZone: "us-east-2b",
              cidr: "192.0.2.128/25",
              routeTableId: "rtb-0123456789abcdef1",
              subnetId: "subnet-0123456789abcdef1",
            },
          ],
          type: "Private",
        },
      ],
      vpcCidrBlock: "192.0.2.0/24",
      vpcId: "vpc-0123456789abcdef0",
    },
  };
}

function settings(datadogEnabled = false, overrides: Json = {}): ClusterConfig {
  const values: Record<string, unknown> = {
    "cluster.aws.account_id": ACCOUNT,
    "cluster.aws.dns_suffix": "amazonaws.com",
    "cluster.aws.partition": "aws",
    "cluster.aws.region": REGION,
    "cluster.cluster_name": CLUSTER,
    "cluster.cluster_s3_bucket": "sample-cluster-bucket",
    "cluster.cluster_settings_lambda_arn": syntheticArn("lambda", "function:synthetic-settings-handler"),
    "cluster.iam.policies.amazon_ssm_managed_instance_core_arn": syntheticArn("iam", "policy/synthetic-ssm-policy"),
    "cluster.iam.policies.cloud_watch_agent_server_arn": syntheticArn("iam", "policy/synthetic-cloudwatch-policy"),
    "cluster.iam.roles": {},
    "cluster.load_balancers.internal_alb.load_balancer_dns_name": "internal.example.invalid",
    "cluster.network.private_subnets": ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"],
    "cluster.network.security_groups.external-load-balancer": "sg-0123456789abcdef0",
    "cluster.network.security_groups.internal-load-balancer": "sg-0123456789abcdef1",
    "cluster.network.vpc_id": "vpc-0123456789abcdef0",
    "cluster.route53.private_hosted_zone_id": "Z0123456789ABCDEF",
    "cm.iam_role_arn": syntheticArn("iam", "role/synthetic-cluster-manager-role"),
    "cm.security_group_id": "sg-0123456789abcdef2",
    "ecs.datadog.api_key_secret_arn": syntheticArn("secretsmanager", "secret:synthetic-datadog-secret"),
    "ecs.datadog.enabled": datadogEnabled,
    "ecs.datadog.image": `${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/observability-agent@sha256:${"a".repeat(64)}`,
    ...ECS_HOST_SETTINGS,
    "ecs.image": "registry.example.invalid/control-plane@sha256:abcdef",
    ...ECS_TASK_SETTINGS,
    "global-settings.custom_tags": [],
    "global-settings.module_sets.default.cluster.module_id": "cluster",
    "global-settings.module_sets.default.cluster-manager.module_id": "cm",
    "global-settings.module_sets.default.directoryservice.module_id": "directoryservice",
    "global-settings.module_sets.default.ecs.module_id": "ecs",
    "global-settings.module_sets.default.identity-provider.module_id": "idp",
    "global-settings.module_sets.default.scheduler.module_id": "scheduler",
    "global-settings.module_sets.default.shared-storage.module_id": "storage",
    "global-settings.module_sets.default.virtual-desktop-controller.module_id": "vdc",
    "idp.cognito.provider_url": "https://identity.example.invalid",
    "metrics.provider": "cloudwatch",
    "scheduler.iam_role_arn": syntheticArn("iam", "role/synthetic-scheduler-role"),
    "scheduler.security_group_id": "sg-0123456789abcdef3",
    "storage.apps.efs.file_system_id": "fs-syntheticapps",
    "storage.apps.mount_dir": "/apps",
    "storage.apps.provider": "efs",
    "storage.data.efs.file_system_id": "fs-syntheticdata",
    "storage.data.mount_dir": "/data",
    "storage.data.provider": "efs",
    "vdc.controller.security_group_id": "sg-0123456789abcdef4",
    "vdc.controller_iam_role_arn": syntheticArn("iam", "role/synthetic-vdc-role"),
    "vdc.dcv_broker.security_group_id": "sg-0123456789abcdef5",
    "vdc.dcv_broker_role_arn": syntheticArn("iam", "role/synthetic-broker-role"),
    "vdc.dcv_connection_gateway.certificate.certificate_secret_arn": syntheticArn(
      "secretsmanager",
      "secret:synthetic-gateway-certificate",
    ),
    "vdc.dcv_connection_gateway.certificate.private_key_secret_arn": syntheticArn(
      "secretsmanager",
      "secret:synthetic-gateway-private-key",
    ),
    "vdc.dcv_connection_gateway.security_group_id": "sg-0123456789abcdef6",
    "vdc.dcv_connection_gateway_iam_role_arn": syntheticArn("iam", "role/synthetic-gateway-role"),
  };
  return new ClusterConfig(Object.entries({ ...values, ...overrides }).map(([key, value]) => ({ key, value })));
}

function isJson(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown, description: string): Json {
  if (!isJson(value)) throw new Error(description);
  return value;
}

function resourcesOf(template: Json): Record<string, Json> {
  const resources = record(template["Resources"], "template has Resources");
  return Object.fromEntries(Object.entries(resources).map(([id, resource]) => [id, record(resource, `${id} is a resource`)]));
}

function byType(resources: Record<string, Json>, type: string): Array<[string, Json]> {
  return Object.entries(resources).filter(([, resource]) => resource["Type"] === type);
}

function findResource(resources: Record<string, Json>, type: string, predicate: (resource: Json) => boolean): Json {
  const resource = byType(resources, type).find(([, candidate]) => predicate(candidate));
  if (resource === undefined) throw new Error(`expected ${type} resource`);
  return resource[1];
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("expected text");
  return value;
}

function synth(datadogEnabled = false, overrides: Json = {}): Json {
  const outdir = mkdtempSync(join(tmpdir(), "ideactl-ecs-"));
  workdirs.push(outdir);
  const app = new App({ context: { "aws:cdk:enable-path-metadata": true, ...vpcContext() }, outdir });
  const config = settings(datadogEnabled, overrides);
  new EcsStack({
    app,
    ctx: makeContext({
      awsRegion: REGION,
      config,
      moduleId: "ecs",
      releaseVersion: ideaVersion(),
      synthReads: SYNTH_READS,
    }),
    deploymentId: "synthetic-deployment",
    env: { account: ACCOUNT, region: REGION },
    moduleName: "ecs",
    terminationProtection: true,
  });
  return record(app.synth().getStackByName(`${CLUSTER}-ecs`).template, "synthesized template");
}

after(() => {
  for (const workdir of workdirs) rmSync(workdir, { force: true, recursive: true });
});

test("emits the shared capacity and nothing an application stack owns", () => {
  const resources = resourcesOf(synth());

  assert.equal(byType(resources, "AWS::ECS::Cluster").length, 1, "cluster");
  assert.equal(byType(resources, "AWS::ServiceDiscovery::PrivateDnsNamespace").length, 1, "service-discovery namespace");
  assert.equal(byType(resources, "AWS::EC2::LaunchTemplate").length, 1, "host launch template");
  assert.equal(byType(resources, "AWS::AutoScaling::AutoScalingGroup").length, 1, "host auto scaling group");
  assert.equal(byType(resources, "AWS::ECS::CapacityProvider").length, 1, "capacity provider");
  assert.equal(byType(resources, "Custom::ClusterSettings").length, 1, "published settings");
  assert.equal(byType(resources, "Custom::ReleaseScaleInProtection").length, 1, "host scale-in release");

  // Every application task is created by the stack that publishes the rows its process reads at
  // boot, so none of these belongs here. On a fresh install those rows do not exist yet, which is
  // what a task created here would fail on.
  assert.equal(byType(resources, "AWS::ECS::TaskDefinition").length, 0, "no application task definitions");
  assert.equal(byType(resources, "AWS::ECS::Service").length, 0, "no application services");
  assert.equal(byType(resources, "AWS::ElasticLoadBalancingV2::TargetGroup").length, 0, "no target groups");
  assert.equal(byType(resources, "AWS::EFS::FileSystem").length, 0, "no scheduler state file system");
  assert.equal(byType(resources, "Custom::EcsEndpoint").length, 0, "no routed endpoints");
  assert.equal(byType(resources, "Custom::EcsDefaultEndpoint").length, 0, "no listener default actions");

  const OWNED_CUSTOM_TYPES = [
    "Custom::ClusterSettings",
    "Custom::ReleaseScaleInProtection",
    "Custom::EnsureLogGroup",
  ];
  assert.equal(
    Object.values(resources).filter(
      (resource) => text(resource["Type"]).startsWith("Custom::") && !OWNED_CUSTOM_TYPES.includes(text(resource["Type"])),
    ).length,
    0,
    "the container stack owns no other custom resources",
  );

  // One host role and nothing that trusts the task service: the task identities belong to the
  // module stacks, and with the observability daemon off this stack creates no task role at all.
  const trusting = byType(resources, "AWS::IAM::Role").filter(([, role]) =>
    JSON.stringify(record(role["Properties"], "role properties")["AssumeRolePolicyDocument"]).includes("ecs-tasks."),
  );
  assert.equal(trusting.length, 0, "no task identity without the observability daemon");
});

test("adopts existing agent log groups with 90-day retention and preserves them on deletion", () => {
  const resources = resourcesOf(synth());
  const expectedLogGroupNames = [
    `/${CLUSTER}/bastion-host`,
    `/${CLUSTER}/cm`,
    `/${CLUSTER}/ecs/exec`,
    `/${CLUSTER}/scheduler`,
    `/${CLUSTER}/scheduler/ami-builder`,
    `/${CLUSTER}/scheduler/openpbs`,
    `/${CLUSTER}/vdc/ami-builder`,
    `/${CLUSTER}/vdc/controller`,
    `/${CLUSTER}/vdc/dcv-broker`,
    `/${CLUSTER}/vdc/dcv-connection-gateway`,
    // host groups: their retention comes from the deploy, as hosts hold no retention grant
    `/${CLUSTER}/vdc/dcv-host`,
  ];

  assert.equal(
    byType(resources, "AWS::Logs::LogGroup").length,
    0,
    "CloudFormation does not create agent-owned log groups that already exist",
  );

  const ensureResources = byType(resources, "Custom::EnsureLogGroup");
  assert.deepEqual(
    ensureResources
      .map(([, resource]) => text(record(resource["Properties"], "ensure properties")["LogGroupName"]))
      .sort(),
    expectedLogGroupNames,
    "every agent-owned group is adopted through the create-or-adopt resource",
  );
  for (const [id, resource] of ensureResources) {
    const properties = record(resource["Properties"], `${id} properties`);
    assert.equal(Number(properties["RetentionInDays"]), 90, `${id} retention in days`);
  }

  // One packaged provider serves every group: the same handler the cluster-manager stack uses,
  // whose Delete leaves the group and its history in place.
  const providers = new Set(
    ensureResources.map(([, resource]) => JSON.stringify(record(resource["Properties"], "ensure properties")["ServiceToken"])),
  );
  assert.equal(providers.size, 1, "one ensure provider serves every group");
  const handler = findResource(resources, "AWS::Lambda::Function", (resource) =>
    text(record(resource["Properties"], "Lambda properties")["FunctionName"]).endsWith("-agent-log-group-lambda"),
  );
  const handlerProperties = record(handler["Properties"], "handler properties");
  assert.equal(handlerProperties["Runtime"], "nodejs22.x", "the ensure handler is the packaged Node port");
  assert.equal(handlerProperties["Handler"], "index.handler");
  assert.equal(
    record(handlerProperties["Code"], "handler code")["ZipFile"],
    undefined,
    "the handler is an asset, not an inline copy",
  );
});

test("keeps the observability task definition for a rollback and runs the daemon on the EC2 launch type", () => {
  const resources = resourcesOf(synth(true));
  for (const [id, task] of byType(resources, "AWS::ECS::TaskDefinition")) {
    assert.equal(task["DeletionPolicy"], "Retain", `${id} retained`);
    assert.equal(task["UpdateReplacePolicy"], "Retain", `${id} retained on replacement`);
  }
  // ECS refuses a capacity provider strategy on the DAEMON scheduling strategy (sample-one-ecs
  // rolled back on exactly that, 2026-09-15); a daemon names the launch type instead.
  for (const [id, service] of byType(resources, "AWS::ECS::Service")) {
    const properties = record(service["Properties"], `${id} properties`);
    assert.equal(properties["SchedulingStrategy"], "DAEMON", `${id} is a daemon`);
    assert.equal(properties["CapacityProviderStrategy"], undefined, `${id} names no capacity provider strategy`);
    assert.equal(properties["LaunchType"], "EC2", `${id} uses the EC2 launch type`);
  }
});

test("blocks task access to host metadata", () => {
  const resources = resourcesOf(synth());
  const launchTemplate = findResource(resources, "AWS::EC2::LaunchTemplate", () => true);
  const launchData = record(record(launchTemplate["Properties"], "launch template properties")["LaunchTemplateData"], "launch data");
  assert.equal(record(launchData["MetadataOptions"], "metadata options")["HttpTokens"], "required", "IMDSv2 required");
  assert.ok(
    JSON.stringify(launchData["UserData"]).includes("ECS_AWSVPC_BLOCK_IMDS=true"),
    "host user data blocks task access to instance metadata",
  );
  // Tasks inherit the host resolver; the desktop agents advertise short hostnames.
  assert.ok(
    JSON.stringify(launchData["UserData"]).includes("resolved.conf.d/idea-search-domain.conf"),
    "the host user data does not set the VPC search domain",
  );
});

test("hosts carry the TCP SYN use-after-free network hardening", () => {
  const userData = hostUserData(resourcesOf(synth()));
  assert.match(userData, /net.mptcp.enabled = 0/);
  assert.match(userData, /net.ipv4.tcp_migrate_req = 0/);
  assert.match(userData, /sysctl -q -e -p \/etc\/sysctl.d\/90-idea-net-hardening.conf/);
  assert.match(userData, /type filter hook prerouting priority -300; policy accept;/);
  assert.match(userData, /ip hdrlength > 5 meta l4proto tcp counter drop/);
  assert.match(userData, /systemctl enable --now idea-tcp-ip-options.service/);
  const off = hostUserData(resourcesOf(synth(false, {"global-settings.kernel_hardening.drop_tcp_ip_options": false})));
  assert.match(off, /net.mptcp.enabled = 0/);
  assert.doesNotMatch(off, /idea_tcp_ip_options/);
});

test("never emits an account-level network interface trunking resource", () => {
  const resources = resourcesOf(synth());
  const accountSettingResources = Object.values(resources).filter((resource) => {
    const type = text(resource["Type"]);
    return type === "Custom::AWS" || type.includes("AccountSetting");
  });
  assert.equal(
    accountSettingResources.length,
    0,
    "the ECS stack does not emit account-setting resources",
  );
  assert.equal(
    Object.values(resources).filter((resource) => JSON.stringify(resource).includes("awsvpcTrunking")).length,
    0,
    "the ECS stack does not emit the account-wide trunking setting",
  );
});

test("creates the host observability daemon only when enabled", () => {
  const disabled = resourcesOf(synth(false));
  assert.equal(
    byType(disabled, "AWS::ECS::Service").length,
    0,
    "observability agent is omitted when disabled",
  );

  const enabled = resourcesOf(synth(true));
  const services = byType(enabled, "AWS::ECS::Service");
  assert.equal(services.length, 1, "the daemon is the only service this stack runs");
  assert.ok(
    services.some(([, service]) => record(service["Properties"], "service properties")["SchedulingStrategy"] === "DAEMON"),
    "observability service uses daemon scheduling",
  );

  // The tasks send to a socket on a host path; the agent listens on UDP unless told to open it
  // (a cluster has run a day with every module's metrics going nowhere).
  const [, task] = byType(enabled, "AWS::ECS::TaskDefinition")[0]!;
  const container = record((record(task["Properties"], "task properties")["ContainerDefinitions"] as unknown[])[0], "agent container");
  const environment = Object.fromEntries(
    (container["Environment"] as Array<{ Name: string; Value: string }>).map((entry) => [entry.Name, entry.Value]),
  );
  assert.equal(environment["DD_DOGSTATSD_SOCKET"], "/var/run/datadog/dsd.socket");
  assert.equal(environment["DD_DOGSTATSD_ORIGIN_DETECTION"], "true");
  assert.ok(
    (container["MountPoints"] as Array<{ ContainerPath: string }>).some((mount) => mount.ContainerPath === "/var/run/datadog"),
    "the socket directory is mounted from the host",
  );
  // Origin detection resolves a sender's PID to its container only through /host/proc; without it
  // the agent knows each container's first process alone (agent env.IsHostProcAvailable).
  const volumes = Object.fromEntries(
    (record(task["Properties"], "task properties")["Volumes"] as Array<{ Name: string; Host: { SourcePath: string } }>)
      .map((volume) => [volume.Name, volume.Host.SourcePath]),
  );
  const hostPaths = Object.fromEntries(
    (container["MountPoints"] as Array<{ ContainerPath: string; SourceVolume: string; ReadOnly: boolean }>)
      .map((mount) => [mount.ContainerPath, { source: volumes[mount.SourceVolume], readOnly: mount.ReadOnly }]),
  );
  assert.deepEqual(hostPaths["/host/proc"], { source: "/proc", readOnly: true });
  assert.deepEqual(hostPaths["/host/sys/fs/cgroup"], { source: "/sys/fs/cgroup", readOnly: true });
  assert.equal(hostPaths["/proc"], undefined, "host /proc over the agent's own /proc is not where it looks");
});

test("refuses an ECS deploy when effective account trunking is disabled", async () => {
  const errors: string[] = [];
  await assert.rejects(
    () => checkAwsvpcTrunking(
      {
        accountId: async () => ACCOUNT,
        ecsAccountSettings: {
          async listAccountSettings() {
            return [{ name: "awsvpcTrunking", value: "disabled" }];
          },
        },
        err: (line) => errors.push(line),
      },
      { awsProfile: "sample-profile", awsRegion: REGION },
    ),
    { name: "ExitWithCode" },
  );
  assert.deepEqual(errors, [
    "ECS awsvpcTrunking is not enabled for account 123456789012 in us-east-2. Without it, an m7g.large host of the planned size fits only two tasks, so placement silently starves.",
    "Run this once for the account, then repeat the deploy:",
    "aws ecs put-account-setting-default --name awsvpcTrunking --value enabled --region us-east-2 --profile sample-profile",
  ]);
});

test("allows an ECS deploy when effective account trunking is enabled", async () => {
  let reads = 0;
  await checkAwsvpcTrunking(
    {
      accountId: async () => ACCOUNT,
      ecsAccountSettings: {
        async listAccountSettings(input) {
          reads += 1;
          assert.deepEqual(input, {
            awsRegion: REGION,
            effectiveSettings: true,
            name: "awsvpcTrunking",
          });
          return [{ name: "awsvpcTrunking", value: "enabled" }];
        },
      },
      err: () => assert.fail("enabled trunking must not refuse"),
    },
    { awsRegion: REGION },
  );
  assert.equal(reads, 1);
});

test("records every command-execution session to a group this stack creates or adopts", () => {
  const resources = resourcesOf(synth(true));

  const execGroupName = `/${CLUSTER}/ecs/exec`;
  const cluster = findResource(resources, "AWS::ECS::Cluster", () => true);
  const execConfiguration = record(
    record(record(cluster["Properties"], "cluster properties")["Configuration"], "cluster configuration")[
      "ExecuteCommandConfiguration"
    ],
    "execute command configuration",
  );
  assert.equal(execConfiguration["Logging"], "OVERRIDE", "sessions are recorded, not left to the account default");
  assert.equal(
    record(execConfiguration["LogConfiguration"], "exec log configuration")["CloudWatchLogGroupName"],
    execGroupName,
  );

  // A destination that does not exist is a feature that silently fails to log, which is the one
  // outcome that would remove the reason to prefer this path. The named group must be one this
  // stack creates or adopts, and the cluster must wait for it.
  const ensuredGroupNames = byType(resources, "Custom::EnsureLogGroup").map(([, resource]) =>
    text(record(resource["Properties"], "ensure properties")["LogGroupName"]),
  );
  assert.ok(ensuredGroupNames.includes(execGroupName), "the session log group is created or adopted by this stack");
  const dependsOn = cluster["DependsOn"];
  const dependencies = Array.isArray(dependsOn) ? dependsOn : dependsOn === undefined ? [] : [dependsOn];
  assert.ok(
    dependencies.some((id) => typeof id === "string" && id.startsWith("execloggroup")),
    "the cluster waits for its session log group",
  );

  // The observability daemon is not an operator target, and it is the only service here.
  const datadog = byType(resources, "AWS::ECS::Service");
  assert.equal(datadog.length, 1, "the observability daemon runs as its own service");
  assert.equal(
    record(datadog[0]![1]["Properties"], "datadog properties")["EnableExecuteCommand"],
    undefined,
    "the observability daemon is not an operator shell target",
  );

  // The deployment tool never holds the caller-side permission.
  assert.ok(!JSON.stringify(resources).includes("ecs:ExecuteCommand"), "no template grants ecs:ExecuteCommand");
});

test("mounts ONTAP over NFSv4.1 by default", () => {
  const resources = resourcesOf(synth(false, {
    "storage.home.provider": "fsx_netapp_ontap",
    "storage.home.mount_dir": "/home",
    "storage.home.scope": ["cluster"],
    "storage.home.fsx_netapp_ontap.svm.nfs_dns": "svm-0123456789abcdef0.fs-0123456789abcdef0.fsx.us-east-2.amazonaws.com",
    "storage.home.fsx_netapp_ontap.volume.volume_path": "/profiles/Users/User_Home_Folders",
    "storage.zfs.provider": "fsx_openzfs",
    "storage.zfs.mount_dir": "/zfs",
    "storage.zfs.scope": ["cluster"],
    "storage.zfs.fsx_openzfs.dns": "fs-0123456789abcdef2.fsx.us-east-2.amazonaws.com",
    "storage.zfs.fsx_openzfs.volume_path": "/fsx/vol",
  }));
  const launchTemplate = findResource(resources, "AWS::EC2::LaunchTemplate", () => true);
  const launchData = record(record(launchTemplate["Properties"], "launch template properties")["LaunchTemplateData"], "launch data");
  const userData = JSON.stringify(launchData["UserData"]);
  assert.ok(
    userData.includes("svm-0123456789abcdef0.fs-0123456789abcdef0.fsx.us-east-2.amazonaws.com:/profiles/Users/User_Home_Folders /home/ nfs4 nfsvers=4.1,"),
    "ONTAP uses the NFSv4.1 default",
  );
  assert.ok(userData.includes("fs-0123456789abcdef2.fsx.us-east-2.amazonaws.com:/fsx/vol /zfs/ nfs4 nfsvers=4.1,"), "other NFS providers keep the NFSv4.1 default");
});

test("mounts the control plane's shared storage on the hosts as the host bootstrap did, before the cluster join", () => {
  const options = "nfs4 nfsvers=4.1,rsize=1048576,wsize=1048576,hard,timeo=600,retrans=2,noresvport 0 0";
  const resources = resourcesOf(synth(false, {
    "storage.home.provider": "fsx_netapp_ontap",
    "storage.home.mount_dir": "/home",
    "storage.home.mount_options": options,
    "storage.home.scope": ["cluster"],
    "storage.home.fsx_netapp_ontap.svm.nfs_dns": "svm-0123456789abcdef0.fs-0123456789abcdef0.fsx.us-east-2.amazonaws.com",
    "storage.home.fsx_netapp_ontap.volume.volume_path": "/profiles/Users/User_Home_Folders",
    "storage.scratch.provider": "fsx_lustre",
    "storage.scratch.mount_dir": "/lustre",
    "storage.scratch.mount_options": "lustre defaults,noatime,flock,_netdev 0 0",
    "storage.scratch.scope": ["cluster"],
    "storage.scratch.fsx_lustre.dns": "fs-0123456789abcdef1.fsx.us-east-2.amazonaws.com",
    "storage.scratch.fsx_lustre.mount_name": "abcdefgh",
    "storage.nodes.provider": "fsx_netapp_ontap",
    "storage.nodes.mount_dir": "/nodes",
    "storage.nodes.scope": ["module"],
    "storage.nodes.modules": ["compute-node"],
    "storage.nodes.fsx_netapp_ontap.svm.nfs_dns": "svm-0123456789abcdef0.fs-0123456789abcdef0.fsx.us-east-2.amazonaws.com",
    "storage.nodes.fsx_netapp_ontap.volume.volume_path": "/nodes",
  }));
  const launchTemplate = findResource(resources, "AWS::EC2::LaunchTemplate", () => true);
  const launchData = record(record(launchTemplate["Properties"], "launch template properties")["LaunchTemplateData"], "launch data");
  const userData = JSON.stringify(launchData["UserData"]);
  // The export path and the fstab-shaped options, exactly as the host bootstrap wrote them
  // (a production cluster mounts two ONTAP volumes this way; the first container build mounted the bare SVM).
  // ... with nodev added, as the host bootstrap now adds it unless dev or nodev is named
  assert.ok(userData.includes(`svm-0123456789abcdef0.fs-0123456789abcdef0.fsx.us-east-2.amazonaws.com:/profiles/Users/User_Home_Folders /home/ ${options.replace(" 0 0", ",nodev 0 0")}`), "ONTAP fstab entry");
  assert.ok(userData.includes("fs-0123456789abcdef1.fsx.us-east-2.amazonaws.com@tcp:/abcdefgh /lustre/ lustre defaults,noatime,flock,_netdev,nodev 0 0"), "Lustre fstab entry");
  assert.ok(userData.includes("dnf install -y lustre-client"), "the Lustre client is installed when a Lustre entry exists");
  assert.ok(userData.includes("mount -a"), "the entries are mounted");
  assert.ok(!userData.includes("/nodes"), "storage scoped to compute nodes is not mounted on the control plane hosts");
  const guard = userData.indexOf("mountpoint -q /home");
  const join = userData.indexOf("ECS_CLUSTER=");
  assert.ok(guard > 0 && join > guard, "a failed mount stops the host before it joins the cluster");
});

test("refuses to synthesize a host mount whose endpoint or path is missing", () => {
  assert.throws(
    () => synth(false, {
      "storage.home.provider": "fsx_netapp_ontap",
      "storage.home.mount_dir": "/home",
      "storage.home.fsx_netapp_ontap.svm.nfs_dns": "svm-0123456789abcdef0.fs-0123456789abcdef0.fsx.us-east-2.amazonaws.com",
    }),
    /shared-storage\.home: fsx_netapp_ontap needs its endpoint and path/,
  );
});
for (const [label, overrides] of [
  ["customer-managed", { "cluster.kms.key_type": "customer-managed", "cluster.secretsmanager.kms_key_id": "test-key" }, true],
  ["default", {}, false],
  ["AWS-managed", { "cluster.kms.key_type": "aws-managed", "cluster.secretsmanager.kms_key_id": "test-key" }, false],
  ["missing key", { "cluster.kms.key_type": "customer-managed" }, false],
] as const) {
  test(`Datadog execution role grants scoped decryption for ${label} secrets`, () => {
    const resources = resourcesOf(synth(true, overrides));
    const task = record(byType(resources, "AWS::ECS::TaskDefinition")[0]![1]["Properties"], "task");
    const role = (record(task["ExecutionRoleArn"], "execution role")["Fn::GetAtt"] as string[])[0];
    const statements = byType(resources, "AWS::IAM::Policy").flatMap(([, resource]) => {
      const props = record(resource["Properties"], "policy");
      if (!(props["Roles"] as Json[]).some((ref) => ref["Ref"] === role)) return [];
      return record(props["PolicyDocument"], "document")["Statement"] as Json[];
    }).filter((statement) => JSON.stringify(statement["Action"]).includes("kms:Decrypt"));
    assert.equal(statements.length, 1);
    assert.deepEqual(statements[0], { Action: "kms:Decrypt", Effect: "Allow", Resource: "*", Condition: { StringEquals: {
      "kms:ViaService": { "Fn::Join": ["", [`secretsmanager.${REGION}.`, { Ref: "AWS::URLSuffix" }]] },
      "kms:EncryptionContext:SecretARN": { "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, `:secretsmanager:${REGION}:`, { Ref: "AWS::AccountId" }, ":secret:synthetic-datadog-secret"]] },
    } } });
  });
}

for (const [scope, modules, expected] of [
  [["cluster"], ["compute-node"], true],
  [["module"], ["cluster-manager"], true],
  [["module"], ["compute-node"], false],
  [["module"], [], true],
  [["module", "project"], ["cluster-manager"], false],
  [["module", "scheduler:queue-profile"], ["scheduler"], true],
  [["project", "scheduler:queue-profile"], [], false],
] as const) {
  test(`storage scope ${scope} modules ${modules} agrees for hosts and task mounts`, () => {
    const overrides = {
      "storage.scoped.provider": "fsx_netapp_ontap",
      "storage.scoped.mount_dir": "/scoped",
      "storage.scoped.scope": [...scope],
      "storage.scoped.modules": [...modules],
      "storage.scoped.fsx_netapp_ontap.svm.nfs_dns": "storage.example.invalid",
      "storage.scoped.fsx_netapp_ontap.volume.volume_path": "/data",
    };
    const resources = resourcesOf(synth(false, overrides));
    const template = findResource(resources, "AWS::EC2::LaunchTemplate", () => true);
    assert.equal(JSON.stringify(template).includes("mountpoint -q /scoped"), expected);
    assert.equal(storageMounts(settings(false, overrides)).some((mount) => mount.mountPath === "/scoped"), expected);
    const group = findResource(resources, "AWS::AutoScaling::AutoScalingGroup", () => true);
    assert.equal(record(group["Properties"], "group")["NewInstancesProtectedFromScaleIn"], true);
    assert.ok(!JSON.stringify(group["UpdatePolicy"]).includes("AutoScalingRollingUpdate"));
  });
}


test("refuses a fixed pool without a spare host for distinct-instance surges", () => {
  assert.throws(() => synth(false, {"ecs.hosts.min": 3, "ecs.hosts.max": 3}), /ecs.hosts.max must exceed ecs.hosts.min.*spare host/);
});

function directoryResources(provider: string): Record<string, Json> {
  return resourcesOf(synth(false, {
    "directoryservice.provider": provider,
    "directoryservice.name": "directory.example.invalid",
    "directoryservice.ad_automation.sqs_queue_url": `https://sqs.${REGION}.amazonaws.com/${ACCOUNT}/automation.fifo`,
    "directoryservice.tls_certificate_secret_arn": syntheticArn("secretsmanager", "secret:certificate"),
  }));
}

function hostUserData(resources: Record<string, Json>): string {
  const launch = findResource(resources, "AWS::EC2::LaunchTemplate", () => true);
  const data = record(record(launch["Properties"], "properties")["LaunchTemplateData"], "launch data");
  const encoded = record(data["UserData"], "user data")["Fn::Base64"];
  if (typeof encoded === "string") return encoded;
  const parts = record(encoded, "join")["Fn::Join"] as [string, unknown[]];
  return parts[1].map(part => typeof part === "string" ? part : JSON.stringify(part)).join("");
}

for (const provider of ["activedirectory", "aws_managed_activedirectory", "openldap"]) {
  test(`joins ${provider} hosts after ECS registration without blocking cloud init`, () => {
    const userData = hostUserData(directoryResources(provider));
    assert.match(userData, /dnf install -y sssd sssd-ad sssd-ldap sssd-tools adcli realmd krb5-workstation authselect oddjob oddjob-mkhomedir jq awscli/);
    assert.match(userData, /dnf install -y nfs-utils openldap-clients openssl which/);
    assert.match(userData, /After=ecs.service network-online.target/);
    assert.match(userData, /Type=oneshot\nRemainAfterExit=yes/);
    assert.match(userData, /TimeoutStartSec=2h/);
    assert.match(userData, /systemctl start --no-block idea-directory-join.service/);
    assert.ok(userData.indexOf("ECS_CLUSTER=") < userData.indexOf("dnf install -y sssd"));
    assert.match(userData, /aws s3 cp .*idea\/bootstrap\/bootstrap-ecs-.*tar.gz/);
    assert.match(userData, /bash .*ecs-host\/directory_join.sh/);
    assert.match(userData, /SECONDS < 7200/);
    assert.match(userData, /sleep 30/);
    assert.match(userData, /nfsidmap -c/);
    assert.match(userData, /localhost:51678\/v1\/metadata/);
    assert.match(userData, /ContainerInstanceArn/);
    assert.match(userData, /aws ecs put-attributes --cluster/);
    assert.match(userData, /name=idea.directory,value=joined,targetId=/);
    assert.match(userData, /directory-joined/);
    if (provider !== "openldap") assert.match(userData, /adcli testjoin/);
  });

  test(`grants ${provider} hosts directory permissions`, () => {
    const resources = directoryResources(provider);
    const roleId = byType(resources, "AWS::IAM::Role").find(([id]) => id.startsWith("ecshostrole"))![0];
    const policy = findResource(resources, "AWS::IAM::Policy", r => JSON.stringify(r["Properties"]).includes(roleId));
    const body = JSON.stringify(policy);
    assert.match(body, /s3:GetObject/);
    assert.match(body, /idea\/bootstrap\/\*/);
    assert.match(body, /ecs:PutAttributes/);
    assert.match(body, /ecs-cluster|ecscluster/);
    assert.match(body, /:container-instance\//);
    if (provider === "openldap") {
      assert.doesNotMatch(body, /sqs:SendMessage|dynamodb:GetItem/);
      assert.equal(byType(resources, "AWS::Events::Rule").length, 0);
    } else {
      assert.match(body, /sqs:SendMessage/);
      assert.match(body, /automation.fifo/);
      assert.match(body, /dynamodb:GetItem/);
      assert.ok(body.includes(`${CLUSTER}.ad-automation`));
    }
  });
}

test("AD host termination deletes the computer through the automation queue", () => {
  const resources = directoryResources("activedirectory");
  const rule = findResource(resources, "AWS::Events::Rule", () => true);
  const props = record(rule["Properties"], "rule");
  const pattern = record(props["EventPattern"], "pattern");
  assert.deepEqual(pattern["source"], ["aws.autoscaling"]);
  assert.deepEqual(pattern["detail-type"], ["EC2 Instance Terminate Successful", "EC2 Instance-terminate Lifecycle Action"]);
  const asg = byType(resources, "AWS::AutoScaling::AutoScalingGroup")[0][0];
  assert.deepEqual(record(pattern["detail"], "detail")["AutoScalingGroupName"], [{ Ref: asg }]);
  const target = (props["Targets"] as Json[])[0];
  assert.deepEqual(target["SqsParameters"], { MessageGroupId: "ADAutomation.DeleteComputer" });
  const transformer = record(target["InputTransformer"], "transformer");
  assert.deepEqual(transformer["InputPathsMap"], { instance: "$.detail.EC2InstanceId" });
  assert.equal(transformer["InputTemplate"], '{"header":{"namespace":"ADAutomation.DeleteComputer"},"payload":{"instance_id":<instance>}}');
  assert.match(JSON.stringify(target["Arn"]), /automation.fifo/);
});

test("hosts without a directory provider have no join service or directory grants", () => {
  const resources = resourcesOf(synth());
  assert.doesNotMatch(hostUserData(resources), /idea-directory-join/);
  assert.equal(byType(resources, "AWS::Events::Rule").length, 0);
  assert.doesNotMatch(JSON.stringify(resources), /ecs:PutAttributes|sqs:SendMessage|dynamodb:GetItem/);
});

test("AD hosts can send to a queue encrypted with a configured customer key", () => {
  const resources = resourcesOf(synth(false, {
    "directoryservice.provider": "activedirectory",
    "directoryservice.name": "example.invalid",
    "directoryservice.ad_automation.sqs_queue_url": `https://sqs.${REGION}.amazonaws.com/${ACCOUNT}/automation.fifo`,
    "cluster.sqs.kms_key_id": "synthetic-key",
  }));
  const roleId = byType(resources, "AWS::IAM::Role").find(([id]) => id.startsWith("ecshostrole"))![0];
  const policy = findResource(resources, "AWS::IAM::Policy", r => JSON.stringify(r["Properties"]).includes(roleId));
  const body = JSON.stringify(policy);
  assert.match(body, /kms:GenerateDataKey/);
  assert.match(body, /kms:Decrypt/);
  assert.match(body, /key\/synthetic-key/);
  assert.match(body, /kms:ViaService/);
});


for (const logsEnabled of [true, false]) {
  test(`Datadog logs ${logsEnabled ? "on" : "off"}: daemon environment and mounts`, () => {
    const resources = resourcesOf(synth(true, logsEnabled ? {} : { "ecs.datadog.logs_enabled": false }));
    const task = record(byType(resources, "AWS::ECS::TaskDefinition")[0]![1]["Properties"], "task");
    const container = (task["ContainerDefinitions"] as Json[])[0]!;
    const environment = Object.fromEntries((container["Environment"] as Json[]).map(row => [row["Name"], row["Value"]]));
    assert.equal(environment["DD_LOGS_ENABLED"], logsEnabled ? "true" : undefined);
    assert.equal(environment["DD_LOGS_CONFIG_CONTAINER_COLLECT_ALL"], logsEnabled ? "false" : undefined);
    assert.equal(environment["DD_LOGS_CONFIG_DOCKER_CONTAINER_USE_FILE"], logsEnabled ? "false" : undefined);
    assert.equal(environment["DD_CONTAINER_EXCLUDE_LOGS"], logsEnabled ? "name:datadog-container" : undefined);
    assert.equal(environment["DD_CONTAINER_EXCLUDE"], undefined);
    const rules = environment["DD_LOGS_CONFIG_PROCESSING_RULES"];
    assert.equal(rules !== undefined, logsEnabled);
    if (logsEnabled) {
      const marker = "Marker!".repeat(3);
      const redact = (line: string) => (JSON.parse(String(rules)) as Array<{ type: string; pattern: string; replace_placeholder: string }>).reduce((text, rule) => {
        assert.equal(rule.type, "mask_sequences");
        // RE2 takes the flag inline, JavaScript apart
        return text.replace(new RegExp(rule.pattern.replace(/^\(\?i\)/, ""), rule.pattern.startsWith("(?i)") ? "gi" : "g"), rule.replace_placeholder);
      }, line);
      for (const line of [`password=${marker}`, `{"client_secret": "${marker}"}`, `x?X-Amz-Signature=${marker}&y=1`, `Bearer ${"a".repeat(20)}`, `eyJ${"h".repeat(9)}.${"p".repeat(9)}.${"s".repeat(9)}`]) {
        assert.match(redact(line), /\*{5}/);
        assert.doesNotMatch(redact(line), /Marker!|a{20}|p{9}/);
      }
      assert.equal(redact("password_last_set=17 user=x"), "password_last_set=17 user=x");
    }
    assert.equal(environment["DD_DOGSTATSD_ORIGIN_DETECTION"], "true");
    assert.equal(environment["DD_TAGS"], `idea_cluster:${CLUSTER}`);
    const mounts = container["MountPoints"] as Json[];
    assert.ok(mounts.some(m => m["ContainerPath"] === "/var/run/docker.sock"));
    assert.equal(mounts.some(m => m["ContainerPath"] === "/var/lib/docker/containers"), logsEnabled);
    if (logsEnabled) {
      assert.deepEqual(mounts.find(m => m["ContainerPath"] === "/var/lib/docker/containers"), {
        ContainerPath: "/var/lib/docker/containers", ReadOnly: true, SourceVolume: "container-logs",
      });
      assert.ok((task["Volumes"] as Json[]).some(v => v["Name"] === "container-logs"
        && record(v["Host"], "host")["SourcePath"] === "/var/lib/docker/containers"));
    }
    assert.equal(record(container["LogConfiguration"], "CloudWatch")["LogDriver"], "awslogs");
  });
}

test("Datadog disabled leaves the capacity template unchanged when logs_enabled changes", () => {
  assert.deepEqual(synth(false), synth(false, { "ecs.datadog.logs_enabled": false }));
});

for (const [enabled, logsEnabled] of [[true, true], [true, false], [false, true]] as const) {
  test(`IDEA log labels: agent=${enabled}, logs=${logsEnabled}, all six roles and file tails`, () => {
    const app = new App();
    const stack = new Stack(app, "labels", { env: { account: ACCOUNT, region: REGION } });
    const config = settings(enabled, { "ecs.datadog.logs_enabled": logsEnabled });
    const scope: ContainerScope = {
      ctx: makeContext({ awsRegion: REGION, config, moduleId: "cluster-manager", releaseVersion: ideaVersion(), synthReads: SYNTH_READS }),
      stack, vpc: new ec2.Vpc(stack, "vpc"), privateSubnets: [],
    };
    for (const role of ["cluster-manager", "scheduler", "vdc", "dcv-broker", "dcv-gateway", "bastion-host"]) {
      const task = new ecs.Ec2TaskDefinition(stack, role);
      task.addContainer(role, {
        image: ecs.ContainerImage.fromRegistry("example.invalid/idea:1"),
        dockerLabels: dockerLabels(scope, role),
        logging: ecs.LogDrivers.awsLogs({ streamPrefix: "application" }),
        memoryReservationMiB: 128,
      });
      task.addVolume({ name: "files" });
      addLogTailContainer(scope, task, {
        containerId: "files", directories: ["/logs"], logGroupName: "/idea/application",
        logGroupConstructId: `${role}-file-group`, streamPrefix: STREAM_PREFIX_APPLICATION,
        sourceVolume: "files", containerPath: "/logs", readOnly: true,
      });
      if (role === "scheduler") {
        addLogTailContainer({ ...scope, ctx: { ...scope.ctx, moduleId: "scheduler" } }, task, {
          containerId: "openpbs-files", directories: ["/pbs"], logGroupName: "/idea/openpbs",
          logGroupConstructId: "openpbs-file-group", streamPrefix: STREAM_PREFIX_OPENPBS,
          sourceVolume: "files", containerPath: "/pbs", readOnly: true,
        });
      }
    }
    const resources = Template.fromStack(stack).findResources("AWS::ECS::TaskDefinition");
    assert.equal(Object.keys(resources).length, 6);
    for (const resource of Object.values(resources)) {
      const containers = resource.Properties.ContainerDefinitions;
      for (const container of containers) {
        const label = container.DockerLabels?.["com.datadoghq.ad.logs"];
        assert.equal(label !== undefined, enabled && logsEnabled);
        if (label !== undefined) {
          const module = container.Name === "openpbs-files" ? "scheduler" : container.Name === "files" ? "cluster-manager"
            : container.Name === "vdc" ? "virtual-desktop-controller" : container.Name;
          const source = container.Name === "openpbs-files" ? "openpbs"
            : container.Name === "bastion-host" ? "sshd" : container.Name === "dcv-broker" ? "java"
            : container.Name === "dcv-gateway" ? "nginx" : "python";
          const [log] = JSON.parse(label);
          assert.equal(log.service, container.DockerLabels["com.datadoghq.tags.service"]);
          assert.equal(log.service, module === "virtual-desktop-controller" ? "vdc" : module);
          assert.equal(log.source, source);
          assert.deepEqual(log.tags, [`idea_cluster:${CLUSTER}`, `idea_module:${module}`]);
          if (source === "python") {
            assert.deepEqual(log.log_processing_rules, [{ type: "multi_line", name: "python_event_start", pattern: "^\\[\\d{4}-\\d{2}-\\d{2} " }]);
            const eventStart = new RegExp(log.log_processing_rules[0].pattern);
            assert.ok(eventStart.test("[2026-10-13 12:34:56,123] [ERROR] [app] failed"));
            assert.ok(!eventStart.test("Traceback (most recent call last):"));
            assert.ok(!eventStart.test('  File "app.py", line 10'));
          } else {
            assert.equal(log.log_processing_rules, undefined);
          }
        }
        assert.equal(container.LogConfiguration.LogDriver, "awslogs");
      }
    }
  });
}

test("Container Insights is off when Datadog collects the same series, and toggles in place", () => {
  const cluster = (datadogEnabled: boolean): [string, Json] => {
    const found = byType(resourcesOf(synth(datadogEnabled)), "AWS::ECS::Cluster");
    assert.equal(found.length, 1);
    return found[0] as [string, Json];
  };
  const insights = (properties: Json): unknown => {
    const clusterSettings = properties["ClusterSettings"];
    assert.ok(Array.isArray(clusterSettings), "cluster settings");
    return clusterSettings.find((entry) => isJson(entry) && entry["Name"] === "containerInsights")?.["Value"];
  };
  const [plainId, plain] = cluster(false);
  const [datadogId, datadog] = cluster(true);
  const plainProperties = record(plain["Properties"], "cluster properties");
  const datadogProperties = record(datadog["Properties"], "cluster properties");
  assert.equal(insights(plainProperties), "enabled");
  // Explicitly disabled, not omitted, so an existing cluster turns it off on upgrade.
  assert.equal(insights(datadogProperties), "disabled");
  // Only ClusterSettings differs. ClusterName is the one create-only property of AWS::ECS::Cluster
  // (CloudFormation resource schema); ClusterSettings is updated through ecs:UpdateClusterSettings.
  assert.equal(datadogId, plainId);
  assert.deepEqual(
    { ...datadogProperties, ClusterSettings: undefined },
    { ...plainProperties, ClusterSettings: undefined },
  );
  assert.deepEqual({ ...datadog, Properties: undefined }, { ...plain, Properties: undefined });
  // CloudFormation reports that update as a Modify without replacement, which the guard passes.
  const verdict = evaluateChangeSet({
    Changes: [{
      ResourceChange: {
        Action: "Modify",
        LogicalResourceId: datadogId,
        ResourceType: "AWS::ECS::Cluster",
        Replacement: "False",
        Details: [{ Target: { Attribute: "Properties", Name: "ClusterSettings", RequiresRecreation: "Never" } }],
      },
    }],
  });
  assert.deepEqual(verdict.refusals, []);
});

test("module-scoped storage reaches only the task of a module it names; the shared hosts mount it for any", () => {
  const overrides = {
    "storage.scoped.provider": "fsx_netapp_ontap",
    "storage.scoped.mount_dir": "/scoped",
    "storage.scoped.scope": ["module"],
    "storage.scoped.modules": ["scheduler"],
    "storage.scoped.fsx_netapp_ontap.svm.nfs_dns": "storage.example.invalid",
    "storage.scoped.fsx_netapp_ontap.volume.volume_path": "/data",
  };
  const config = settings(false, overrides);
  const has = (moduleName?: string) => storageMounts(config, moduleName).some((mount) => mount.mountPath === "/scoped");
  assert.equal(has(), true);
  assert.equal(has("scheduler"), true);
  assert.equal(has("bastion-host"), false);
  assert.equal(has("cluster-manager"), false);
});

test("an EFS share the hosts mount with tls and iam is mounted by tasks the same way", async () => {
  const { Stack } = await import("aws-cdk-lib");
  const ecs = await import("aws-cdk-lib/aws-ecs");
  const { addStorageMounts } = await import("../../src/cdk/constructs/container.ts");
  const volumes = (options: string | undefined) => {
    const config = settings(false, options === undefined ? {} : { "storage.apps.mount_options": options });
    const stack = new Stack();
    const task = new ecs.Ec2TaskDefinition(stack, "task");
    const container = task.addContainer("app", { image: ecs.ContainerImage.fromRegistry("example.invalid/app"), memoryLimitMiB: 64 });
    addStorageMounts({ ctx: { config } } as never, task, container, "scheduler");
    const resource = Object.values(Template.fromStack(stack).findResources("AWS::ECS::TaskDefinition"))[0] as any;
    const readOnly = (resource.Properties.ContainerDefinitions as any[])[0].MountPoints.find((point: any) => point.SourceVolume === "storage-apps").ReadOnly;
    return { ...(resource.Properties.Volumes as any[]).find((volume) => volume.Name === "storage-apps")!.EFSVolumeConfiguration, readOnly };
  };
  assert.deepEqual(volumes("efs _netdev,noresvport,tls,iam 0 0"), { FilesystemId: "fs-syntheticapps", TransitEncryption: "ENABLED", AuthorizationConfig: { IAM: "ENABLED" }, readOnly: false });
  assert.deepEqual(volumes("efs _netdev,noresvport,tls 0 0"), { FilesystemId: "fs-syntheticapps", TransitEncryption: "ENABLED", readOnly: false });
  assert.deepEqual(volumes(undefined), { FilesystemId: "fs-syntheticapps", readOnly: false });
  // a share the operator marked read-only is read-only in the tasks as on the hosts
  assert.deepEqual(volumes("efs _netdev,ro,tls,iam 0 0"), { FilesystemId: "fs-syntheticapps", TransitEncryption: "ENABLED", AuthorizationConfig: { IAM: "ENABLED" }, readOnly: true });
  // every control-plane module task gets TransitEncryption=ENABLED without IAM under the new-cluster EFS default
  for (const moduleName of ["bastion-host", "cluster-manager", "scheduler", "virtual-desktop-controller"] as const) {
    const config = settings(false, {
      "storage.apps.mount_options": "efs _netdev,noresvport,tls 0 0",
      "storage.data.mount_options": "efs _netdev,noresvport,tls 0 0",
    });
    const stack = new Stack();
    const task = new ecs.Ec2TaskDefinition(stack, `task-${moduleName}`);
    const container = task.addContainer("app", { image: ecs.ContainerImage.fromRegistry("example.invalid/app"), memoryLimitMiB: 64 });
    addStorageMounts({ ctx: { config } } as never, task, container, moduleName);
    const resource = Object.values(Template.fromStack(stack).findResources("AWS::ECS::TaskDefinition"))[0] as any;
    for (const share of ["apps", "data"] as const) {
      const volume = (resource.Properties.Volumes as any[]).find((entry) => entry.Name === `storage-${share}`);
      assert.ok(volume, `${moduleName} mounts storage-${share}`);
      assert.equal(volume.EFSVolumeConfiguration.TransitEncryption, "ENABLED", `${moduleName} storage-${share} enables TLS`);
      assert.equal(volume.EFSVolumeConfiguration.AuthorizationConfig, undefined, `${moduleName} storage-${share} omits IAM by default`);
    }
  }
});

for (const [what, overrides] of [
  ["a mount directory with a space", { "storage.home.mount_dir": "/data/my share" }],
  ["a mount directory with a command substitution", { "storage.home.mount_dir": "/data/$(id)" }],
  ["an endpoint with a quote", { "storage.home.fsx_netapp_ontap.svm.nfs_dns": "svm.example\"invalid" }],
  ["mount options with a semicolon", { "storage.home.mount_options": "nfs4 nfsvers=4.1;reboot 0 0" }],
] as const) {
  test(`the container hosts refuse ${what} rather than write it into root's user data`, () => {
    assert.throws(() => synth(false, {
      "storage.home.provider": "fsx_netapp_ontap",
      "storage.home.mount_dir": "/home",
      "storage.home.scope": ["cluster"],
      "storage.home.fsx_netapp_ontap.svm.nfs_dns": "svm.example.invalid",
      "storage.home.fsx_netapp_ontap.volume.volume_path": "/home",
      ...overrides,
    }), /has a character the host mount cannot take/);
  });
}

test("each container host records the mount set it was built with", async () => {
  const { hostStorageDigest } = await import("../../src/cdk/stacks/ecs.ts");
  const overrides = {
    "storage.home.provider": "fsx_netapp_ontap", "storage.home.mount_dir": "/home", "storage.home.scope": ["cluster"],
    "storage.home.fsx_netapp_ontap.svm.nfs_dns": "svm.example.invalid", "storage.home.fsx_netapp_ontap.volume.volume_path": "/home",
  };
  const resources = resourcesOf(synth(false, overrides));
  const launchTemplate = findResource(resources, "AWS::EC2::LaunchTemplate", () => true);
  const userData = JSON.stringify(record(record(launchTemplate["Properties"], "launch template properties")["LaunchTemplateData"], "launch data")["UserData"]);
  assert.ok(userData.includes("ECS_INSTANCE_ATTRIBUTES") && userData.includes(hostStorageDigest(settings(false, overrides))), "the digest is in the host's ECS agent config");
});
