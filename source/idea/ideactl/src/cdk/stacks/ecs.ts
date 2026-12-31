/**
 * Container control-plane stack.
 *
 * This stack supplies the shared ECS capacity: the cluster, the container hosts and their capacity
 * provider, the service-discovery namespace, the optional host observability daemon, and the
 * create-or-adopt provider for every agent-era log group.
 *
 * The application services are not here. Each one is created by the module stack that publishes
 * the settings its application reads, so a task starts only after its own module has written
 * `client_id` and the rest. That is the boot order the applications are written for, and it is the
 * only order a fresh install can satisfy: those rows do not exist until the module stack runs.
 */

import { createHash } from "node:crypto";
import type { ClusterConfig } from "../../config/cluster-config.ts";
import { Aws, CustomResource, Duration, RemovalPolicy } from "aws-cdk-lib";
import type { StackBuildProps } from "../app.ts";
import { IdeaBaseStack } from "../base-stack.ts";
import { kmsKeyArn } from "../constructs/base.ts";
import { CustomResourceProvider, LOG_RETENTION_DAYS } from "../constructs/common.ts";
import {
  DOGSTATSD_SOCKET,
  requireDigestPinnedImage,
  buildExecutionRole,
  grantInjectedSecret,
  ecsTasksPrincipal,
  storageMounts,
  type ContainerScope,
} from "../constructs/container.ts";
import { IdeaCodeAsset } from "../code-asset.ts";
import { ExistingSocaCluster } from "../constructs/existing-resources.ts";
import * as autoscaling from "aws-cdk-lib/aws-autoscaling";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as events from "aws-cdk-lib/aws-events";
import { directoryJoinCommands } from "../directory-join.ts";
import * as logs from "aws-cdk-lib/aws-logs";
import * as servicediscovery from "aws-cdk-lib/aws-servicediscovery";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";

/** Stream family for the optional host daemon. */
const STREAM_PREFIX_DATADOG = "datadog";

/**
 * Applied by the Datadog agent to every container's log lines before they leave the cluster. The
 * Python services redact their own lines first (`ideasdk/logging/redaction.py`); this also covers
 * the desktop broker, the gateway and the scheduler daemons. The agent reads RE2 patterns.
 */
export const LOG_REDACTION_RULES = [
  { name: "idea_jwt", pattern: String.raw`\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*`, replace_placeholder: "*****" },
  { name: "idea_authorization", pattern: String.raw`\b(Bearer|Basic|SSWS)\s+[A-Za-z0-9._~+/=-]{8,}`, replace_placeholder: "$1 *****" },
  { name: "idea_signed_url", pattern: String.raw`(?i)(X-Amz-(?:Signature|Credential|Security-Token)=)[^&\s"']+`, replace_placeholder: "$1*****" },
  {
    name: "idea_named_secret",
    pattern: String.raw`(?i)((?:password|passwd|passphrase|secret|secret_?access_?key|token|api_?key|private_?key)["']?\s*[=:]\s*["'])[^"']+`,
    replace_placeholder: "$1*****",
  },
  {
    name: "idea_named_secret_plain",
    pattern: String.raw`(?i)((?:password|passwd|passphrase|secret|secret_?access_?key|token|api_?key|private_?key)=)[^\s,;&"']+`,
    replace_placeholder: "$1*****",
  },
].map((rule) => ({ type: "mask_sequences", ...rule }));
const NFS_MOUNT_OPTIONS = "nfs4 nfsvers=4.1,rsize=1048576,wsize=1048576,hard,timeo=600,retrans=2,noresvport 0 0";
const LUSTRE_MOUNT_OPTIONS = "lustre defaults,noatime,flock,_netdev 0 0";
/** Agent-created groups use `cluster.cloudwatch_logs.retention_in_days`, which defaults to 90. */
const DEFAULT_AGENT_LOG_RETENTION_DAYS = 90;

/**
 * The container-optimised host image, resolved at launch. The x86_64 image has no architecture
 * segment in its parameter path and the arm64 one does, which is why this is a function of the
 * architecture rather than a string with a slot in it.
 */
function hostImageParameter(architecture: ec2.InstanceArchitecture): string {
  const prefix = "/aws/service/ecs/optimized-ami/amazon-linux-2023";
  return architecture === ec2.InstanceArchitecture.ARM_64
    ? `${prefix}/arm64/recommended/image_id`
    : `${prefix}/recommended/image_id`;
}

/** The task definition value for one host architecture. */
function cpuArchitecture(architecture: ec2.InstanceArchitecture): string {
  return architecture === ec2.InstanceArchitecture.ARM_64 ? "ARM64" : "X86_64";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The shared file systems a container host mounts: the control-plane-scoped FSx shares, as fstab
 * lines. The hosts mount them from user data; the deploy compares a host's recorded digest with
 * the current one (host-pool.ts), so a host that predates a new or moved share is not used.
 */
export function hostStorageEntries(config: ClusterConfig): { entries: Array<{ directory: string; line: string }>; lustre: boolean } {
  const entries: Array<{ directory: string; line: string }> = [];
  let lustre = false;
  for (const mount of storageMounts(config)) {
    if (mount.hostPath === undefined) continue;
    const storage = config.getConfig(`shared-storage.${mount.name}`, {});
    if (!isRecord(storage)) continue;
    const provider = storage["provider"];
    const configured = storage["mount_options"];
    const options = typeof configured === "string" && configured.trim() !== "" ? configured.trim() : undefined;
    let source: string | undefined;
    let fallback = NFS_MOUNT_OPTIONS;
    if (provider === "fsx_lustre") {
      const lustreConfig = storage["fsx_lustre"];
      if (isRecord(lustreConfig) && typeof lustreConfig["dns"] === "string" && typeof lustreConfig["mount_name"] === "string") {
        source = `${lustreConfig["dns"]}@tcp:/${lustreConfig["mount_name"]}`;
        fallback = LUSTRE_MOUNT_OPTIONS;
        lustre = true;
      }
    } else if (provider === "fsx_netapp_ontap") {
      const ontap = storage["fsx_netapp_ontap"];
      const svm = isRecord(ontap) ? ontap["svm"] : undefined;
      const volume = isRecord(ontap) ? ontap["volume"] : undefined;
      if (isRecord(svm) && typeof svm["nfs_dns"] === "string" && isRecord(volume) && typeof volume["volume_path"] === "string") {
        source = `${svm["nfs_dns"]}:${volume["volume_path"]}`;
      }
    } else if (provider === "fsx_openzfs") {
      const openzfs = storage["fsx_openzfs"];
      if (isRecord(openzfs) && typeof openzfs["dns"] === "string" && typeof openzfs["volume_path"] === "string") {
        source = `${openzfs["dns"]}:${openzfs["volume_path"]}`;
      }
    }
    if (source === undefined) {
      throw new Error(
        `shared-storage.${mount.name}: ${String(provider)} needs its endpoint and path before the container hosts can mount it`,
      );
    }
    // These go into root's user data, so a value the shell or fstab would split is refused rather
    // than quoted (fstab has no quoting either). The rule the portal applies on save.
    const fields = (options ?? fallback).split(/\s+/);
    for (const [what, value] of [["mount_dir", mount.hostPath], ["endpoint", source], ...fields.map((field) => ["mount_options", field])] as const) {
      if (!/^[A-Za-z0-9_.,:=@/+-]+$/.test(value)) {
        throw new Error(`shared-storage.${mount.name}: ${what} ${JSON.stringify(value)} has a character the host mount cannot take`);
      }
    }
    if (fields.length !== 4) throw new Error(`shared-storage.${mount.name}: mount_options needs the four fstab fields: type, options, dump, pass`);
    // a shared file system carries no device files a host needs: nodev unless the operator named dev
    const flags = fields[1]!.split(",");
    if (!flags.includes("dev") && !flags.includes("nodev")) fields[1] = `${fields[1]},nodev`;
    entries.push({ directory: mount.hostPath, line: `${source} ${mount.hostPath}/ ${fields.join(" ")}` });
  }
  return { entries, lustre };
}

/** A short digest of the host mount set, recorded on each host as the `idea.storage` attribute. */
export function hostStorageDigest(config: ClusterConfig): string {
  const { entries } = hostStorageEntries(config);
  return createHash("sha256").update(entries.map((entry) => entry.line).sort().join("\n")).digest("hex").slice(0, 16);
}

export class EcsStack extends IdeaBaseStack {
  readonly cluster: ExistingSocaCluster;
  readonly ecsCluster: ecs.Cluster;
  readonly namespace: servicediscovery.PrivateDnsNamespace;
  readonly hostSecurityGroup: ec2.SecurityGroup;
  readonly hostRole: iam.Role;
  readonly hostAutoScalingGroup: autoscaling.AutoScalingGroup;
  readonly capacityProvider: ecs.AsgCapacityProvider;
  /** Clears the host group's scale-in protection when the group is deleted. */
  private scaleInRelease!: CustomResource;

  /** Resolved once from the configured host family: the host image and every task follow it. */
  private readonly hostArchitecture: ec2.InstanceArchitecture;
  private readonly ensuredLogGroups = new Map<string, CustomResource>();
  private logGroupEnsureProvider: CustomResourceProvider | undefined;

  constructor(props: StackBuildProps) {
    super({
      scope: props.app,
      ctx: props.ctx,
      moduleName: props.moduleName,
      deploymentId: props.deploymentId,
      terminationProtection: props.terminationProtection,
      env: props.env,
    });

    const minHosts = this.context.config.getInt("ecs.hosts.min", 4);
    const maxHosts = this.context.config.getInt("ecs.hosts.max", 5);
    const surgeRoles = ["cluster-manager", "vdc", "dcv-broker", "dcv-gateway", "bastion-host"];
    if (maxHosts <= minHosts && surgeRoles.some(role => this.context.config.getInt(`ecs.tasks.${role}.desired`, 2) > 0)) {
      throw new Error("ecs.hosts.max must exceed ecs.hosts.min: distinct-instance service surges require a spare host (defaults: min 4, max 5).");
    }

    this.cluster = new ExistingSocaCluster(this.context, this.stack);
    const execLogGroupName = this.execCommandLogGroupName();
    const execLogGroup = this.ensureAgentLogGroup("exec-log-group-ensure", execLogGroupName);
    this.ecsCluster = new ecs.Cluster(this.stack, "ecs-cluster", {
      clusterName: `${this.clusterName}-ecs`,
      // The Datadog agent already collects per-task CPU and memory; Container Insights would bill
      // the same series again as CloudWatch custom metrics. ClusterSettings updates in place.
      containerInsightsV2: this.context.config.getBool("ecs.datadog.enabled", false)
        ? ecs.ContainerInsights.DISABLED
        : ecs.ContainerInsights.ENABLED,
      executeCommandConfiguration: {
        logConfiguration: {
          cloudWatchLogGroup: logs.LogGroup.fromLogGroupName(this.stack, "exec-log-group-ref", execLogGroupName),
        },
        logging: ecs.ExecuteCommandLogging.OVERRIDE,
      },
      vpc: this.cluster.vpc,
    });
    // The group has to exist before a session opens: a cluster naming a group that is not there
    // runs sessions that are simply never recorded, and being attributable is the whole reason
    // this path is preferred to reaching a container host and using the runtime directly.
    this.ecsCluster.node.addDependency(execLogGroup);
    this.namespace = new servicediscovery.PrivateDnsNamespace(this.stack, "service-discovery-namespace", {
      name: `${this.clusterName}.ecs.local`,
      vpc: this.cluster.vpc,
    });
    this.hostArchitecture = this.hostInstanceType().architecture;

    this.hostSecurityGroup = this.buildHostSecurityGroup();
    this.hostRole = this.buildHostRole();
    this.hostAutoScalingGroup = this.buildHostAutoScalingGroup();
    this.capacityProvider = new ecs.AsgCapacityProvider(this.stack, "host-capacity-provider", {
      autoScalingGroup: this.hostAutoScalingGroup,
      capacityProviderName: `${this.clusterName}-ecs-capacity`,
      enableManagedScaling: true,
      enableManagedTerminationProtection: true,
      targetCapacityPercent: 100,
      enableManagedDraining: true,
    });
    this.ecsCluster.addAsgCapacityProvider(this.capacityProvider);
    this.releaseScaleInProtectionOnDelete();
    this.buildDirectoryCleanup();

    this.ensureApplicationLogGroups();
    this.buildDatadogService();
    this.buildClusterSettings();
  }

  /** The input the shared container helpers take. */
  private get containerScope(): ContainerScope {
    return {
      ctx: this.context,
      stack: this.stack,
      vpc: this.cluster.vpc,
      privateSubnets: this.cluster.privateSubnets,
    };
  }

  /** Returns a required string setting under the ECS module. */
  private requiredString(key: string): string {
    return this.context.config.getString(key, undefined, { required: true }) as string;
  }

  /**
   * Where command-execution sessions are recorded. Sits under the same `/{cluster}` prefix the
   * adopted agent groups use, so it is covered by the ensure provider's policy and by the cluster
   * retention, and is never deleted by a rollback.
   */
  private execCommandLogGroupName(): string {
    return `/${this.clusterName}/${this.moduleId}/exec`;
  }

  /** Retention copied from the CloudWatch agent setting. Invalid values leave an adopted group unchanged. */
  private agentLogRetentionDays(): number | undefined {
    const retentionInDays = this.context.config.getInt(
      "cluster.cloudwatch_logs.retention_in_days",
      DEFAULT_AGENT_LOG_RETENTION_DAYS,
    );
    return retentionInDays in LOG_RETENTION_DAYS ? retentionInDays : undefined;
  }

  /**
   * Provider that creates a missing group, adopts an existing one, sets retention,
   * and never deletes. CloudFormation does not own the group, so an upgrade cannot
   * fail with already-exists and a rollback cannot wipe history.
   *
   * The packaged policy template is scoped to the groups the cluster-manager stack ensures, so
   * this one carries its own statement over the cluster's own log-group tree.
   */
  private agentLogGroupProvider(): CustomResourceProvider {
    if (this.logGroupEnsureProvider !== undefined) return this.logGroupEnsureProvider;
    this.logGroupEnsureProvider = new CustomResourceProvider(this.context, "agent-log-group", this.stack, {
      ideaCodeAsset: new IdeaCodeAsset("idea_custom_resource_ensure_log_group"),
      resourceType: "EnsureLogGroup",
      policyStatements: [
        new iam.PolicyStatement({
          actions: ["logs:CreateLogGroup", "logs:PutRetentionPolicy"],
          resources: [
            `arn:${Aws.PARTITION}:logs:${Aws.REGION}:${Aws.ACCOUNT_ID}:log-group:/${this.clusterName}`,
            `arn:${Aws.PARTITION}:logs:${Aws.REGION}:${Aws.ACCOUNT_ID}:log-group:/${this.clusterName}/*`,
          ],
        }),
      ],
    });
    return this.logGroupEnsureProvider;
  }

  /** Ensures one agent log group exists with the cluster retention, then returns it. */
  private ensureAgentLogGroup(constructId: string, logGroupName: string): CustomResource {
    const existing = this.ensuredLogGroups.get(logGroupName);
    if (existing !== undefined) return existing;

    const properties: Record<string, string> = { LogGroupName: logGroupName };
    const retentionInDays = this.agentLogRetentionDays();
    // a string, not a number: the handler parses it the way the packaged contract states
    if (retentionInDays !== undefined) properties["RetentionInDays"] = String(retentionInDays);

    const resource = this.agentLogGroupProvider().invoke(constructId, properties);
    this.ensuredLogGroups.set(logGroupName, resource);
    return resource;
  }

  /**
   * Creates or adopts every group the module tasks write to.
   *
   * The groups are agent-created on any cluster that has ever run hosts, and none of the module
   * stacks carries a create-or-adopt provider. This stack deploys before all of them and owns the
   * provider, so it ensures them by name and the module stacks write to them by name.
   */
  private ensureApplicationLogGroups(): void {
    const config = this.context.config;
    const clusterManagerId = config.moduleId("cluster-manager");
    const schedulerId = config.moduleId("scheduler");
    const vdcId = config.moduleId("virtual-desktop-controller");
    const groups: Array<[string, string]> = [
      ["bastion-logs-ensure", `/${this.clusterName}/${config.getString(`global-settings.module_sets.${config.moduleSet}.bastion-host.module_id`, "bastion-host")}`],
      ["cluster-manager-logs-ensure", `/${this.clusterName}/${clusterManagerId}`],
      ["scheduler-logs-ensure", `/${this.clusterName}/${schedulerId}`],
      ["scheduler-openpbs-logs-ensure", `/${this.clusterName}/${schedulerId}/openpbs`],
      ["vdc-controller-logs-ensure", `/${this.clusterName}/${vdcId}/controller`],
      ["dcv-broker-logs-ensure", `/${this.clusterName}/${vdcId}/dcv-broker`],
      ["dcv-gateway-logs-ensure", `/${this.clusterName}/${vdcId}/dcv-connection-gateway`],
      // Host groups get their retention here, from the deploy, so hosts hold no retention grant: a
      // host role cannot tell its own group from another host's. Job groups (one per job) get
      // theirs from the scheduler when it provisions the job.
      ["dcv-host-logs-ensure", `/${this.clusterName}/${vdcId}/dcv-host`],
      ["dcv-host-ami-builder-logs-ensure", `/${this.clusterName}/${vdcId}/ami-builder`],
      ["compute-ami-builder-logs-ensure", `/${this.clusterName}/${schedulerId}/ami-builder`],
    ];
    const directoryId = config.getString(`global-settings.module_sets.${config.moduleSet}.directoryservice.module_id`);
    if (directoryId && config.getString("directoryservice.provider") === "openldap") {
      groups.push(["openldap-server-logs-ensure", `/${this.clusterName}/${directoryId}/openldap-server`]);
    }
    for (const [constructId, logGroupName] of groups) this.ensureAgentLogGroup(constructId, logGroupName);
  }

  /**
   * Writes to a preserved group without emitting AWS::Logs::LogGroup.
   * Stream names become `{prefix}/{container}/{task-id}`.
   */
  private adoptedLogDriver(constructId: string, logGroupName: string, streamPrefix: string): ecs.LogDriver {
    this.ensureAgentLogGroup(`${constructId}-ensure`, logGroupName);
    const logGroup = logs.LogGroup.fromLogGroupName(this.stack, `${constructId}-ref`, logGroupName);
    return ecs.LogDrivers.awsLogs({ logGroup, streamPrefix });
  }

  /** Keeps the task from starting before its log group has been created or adopted. */
  private bindContainerToLogGroup(container: ecs.ContainerDefinition, logGroupName: string): void {
    const resource = this.ensuredLogGroups.get(logGroupName);
    if (resource !== undefined) container.node.addDependency(resource);
  }

  /** Builds the egress-only group attached to container-instance ENIs. */
  private buildHostSecurityGroup(): ec2.SecurityGroup {
    const securityGroup = new ec2.SecurityGroup(this.stack, "ecs-host-security-group", {
      allowAllOutbound: true,
      description: "Security group for ECS container hosts",
      securityGroupName: this.buildResourceName("ecs-host-security-group"),
      vpc: this.cluster.vpc,
    });
    this.addCommonTags(securityGroup);
    return securityGroup;
  }

  /** Builds the role used by ECS container instances. */
  private buildHostRole(): iam.Role {
    const role = new iam.Role(this.stack, "ecs-host-role", {
      assumedBy: new iam.ServicePrincipal("ec2.amazonaws.com"),
      roleName: this.buildResourceName("ecs-host-role", true),
    });
    role.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName("service-role/AmazonEC2ContainerServiceforEC2Role"),
    );
    for (const policyArn of this.getEc2InstanceManagedPolicies()) {
      role.addManagedPolicy(iam.ManagedPolicy.fromManagedPolicyArn(this.stack, `ecs-host-policy-${policyArn}`, policyArn));
    }
    if (this.directoryProvider() !== undefined) {
      role.addToPolicy(new iam.PolicyStatement({
        actions: ["s3:GetObject"],
        resources: [`arn:${Aws.PARTITION}:s3:::${this.requiredString("cluster.cluster_s3_bucket")}/idea/bootstrap/*`],
      }));
      // PutAttributes acts on the container instance, not the cluster.
      role.addToPolicy(new iam.PolicyStatement({
        actions: ["ecs:PutAttributes"],
        resources: [`arn:${Aws.PARTITION}:ecs:${Aws.REGION}:${Aws.ACCOUNT_ID}:container-instance/${this.ecsCluster.clusterName}/*`],
        conditions: { ArnEquals: { "ecs:cluster": this.ecsCluster.clusterArn } },
      }));
      if (this.directoryProvider() === "openldap") {
        const certificateArn = this.requiredString("directoryservice.tls_certificate_secret_arn");
        role.addToPolicy(new iam.PolicyStatement({ actions: ["secretsmanager:GetSecretValue"], resources: [certificateArn] }));
        grantInjectedSecret(this.containerScope, role, certificateArn);
      } else {
        role.addToPolicy(new iam.PolicyStatement({ actions: ["sqs:SendMessage"], resources: [this.automationQueueArn()] }));
        const queueKey = this.context.config.getString("cluster.sqs.kms_key_id");
        if (queueKey) {
          role.addToPolicy(new iam.PolicyStatement({
            actions: ["kms:Decrypt", "kms:GenerateDataKey"],
            resources: [kmsKeyArn(this.context, queueKey)],
            conditions: { StringEquals: { "kms:ViaService": `sqs.${this.stack.region}.${this.stack.urlSuffix}` } },
          }));
        }
        role.addToPolicy(new iam.PolicyStatement({
          actions: ["dynamodb:GetItem"],
          resources: [this.stack.formatArn({ service: "dynamodb", resource: "table", resourceName: `${this.clusterName}.ad-automation` })],
        }));
      }
    }
    return role;
  }

  private directoryProvider(): string | undefined {
    const provider = this.context.config.getString("directoryservice.provider");
    return ["openldap", "activedirectory", "aws_managed_activedirectory"].includes(provider ?? "") ? provider : undefined;
  }

  private automationQueueArn(): string {
    const url = new URL(this.requiredString("directoryservice.ad_automation.sqs_queue_url"));
    const [account, name] = url.pathname.slice(1).split("/");
    return this.stack.formatArn({ service: "sqs", region: url.hostname.split(".")[1], account, resource: name });
  }

  private buildDirectoryCleanup(): void {
    const provider = this.directoryProvider();
    if (provider === undefined || provider === "openldap") return;
    new events.CfnRule(this.stack, "directory-computer-cleanup", {
      eventPattern: {
        source: ["aws.autoscaling"],
        "detail-type": ["EC2 Instance Terminate Successful", "EC2 Instance-terminate Lifecycle Action"],
        detail: { AutoScalingGroupName: [this.hostAutoScalingGroup.autoScalingGroupName] },
      },
      targets: [{
        id: "delete-computer",
        arn: this.automationQueueArn(),
        sqsParameters: { messageGroupId: "ADAutomation.DeleteComputer" },
        inputTransformer: {
          inputPathsMap: { instance: "$.detail.EC2InstanceId" },
          inputTemplate: '{"header":{"namespace":"ADAutomation.DeleteComputer"},"payload":{"instance_id":<instance>}}',
        },
      }],
    });
  }

  /**
   * The configured host family. Its architecture selects the host image and the processor
   * architecture of every task definition, so the two cannot disagree by configuration. A family
   * this code cannot resolve is refused here: the alternative is a launch template with an image for
   * the wrong architecture, whose hosts boot and never register, and tasks that are never placed.
   *
   * The release `ecs.image` is arm64-only. An x86 host family needs an operator-built image
   * supporting x86 (or both architectures); synthesis cannot check the image manifest.
   */
  private hostInstanceType(): ec2.InstanceType {
    const configured = this.requiredString("ecs.hosts.instance_type");
    const instanceType = new ec2.InstanceType(configured);
    try {
      instanceType.architecture;
    } catch (cause) {
      throw new Error(
        `ecs.hosts.instance_type ${configured} is not an instance type whose architecture this stack can resolve. Set a family with a size, for example m7g.large.`,
        { cause },
      );
    }
    return instanceType;
  }

  /**
   * Makes the host group deletable by the platform on its own.
   *
   * This depends on the group, so CloudFormation creates it straight after the group and deletes
   * it straight before, which is the ordering that matters: on a rollback nothing of ours is
   * running, and this is the last thing to execute while the group still exists. Without it a
   * container stack that fails for any reason cannot roll back, because the group cannot remove
   * instances that are protected from scale-in and no code clears the flag.
   */
  private releaseScaleInProtectionOnDelete(): void {
    // Managed termination protection is what stops a scale-in killing a task mid-flight, and
    // enabling it requires scale-in protection on the group. Nothing removes that protection when
    // the group is meant to go away, so the group sits at desired zero with every instance still
    // in service and CloudFormation waits out its own timeout. The handler runs on Delete, the
    // only moment our code is in the loop during a rollback, and clears both the group default
    // and the instances that carry the flag already.
    const provider = new CustomResourceProvider(this.context, "host-scale-in-release", this.stack, {
      ideaCodeAsset: new IdeaCodeAsset("idea_custom_resource_release_scale_in_protection"),
      lambdaTimeoutSeconds: 300,
      policyStatements: [
        new iam.PolicyStatement({
          actions: ["autoscaling:DescribeAutoScalingGroups"],
          resources: ["*"],
        }),
        new iam.PolicyStatement({
          actions: ["autoscaling:SetInstanceProtection", "autoscaling:UpdateAutoScalingGroup"],
          resources: [
            `arn:${Aws.PARTITION}:autoscaling:${Aws.REGION}:${Aws.ACCOUNT_ID}:autoScalingGroup:*:autoScalingGroupName/${this.hostAutoScalingGroup.autoScalingGroupName}`,
          ],
        }),
      ],
      resourceType: "ReleaseScaleInProtection",
    });
    this.scaleInRelease = provider.invoke("host-scale-in-release", {
      AutoScalingGroupName: this.hostAutoScalingGroup.autoScalingGroupName,
    });
    this.scaleInRelease.node.addDependency(this.hostAutoScalingGroup);
  }

  /**
   * The interim TCP SYN use-after-free mitigations the desktop and compute bootstrap apply
   * (_templates/linux/kernel_net_hardening.jinja2): no MPTCP or request migration, and an
   * nftables table dropping IPv4 TCP packets with IP options. Both act on the host's network
   * namespace only; an awsvpc task (the bastion) has its own. A fixed kernel needs a host
   * replacement (docs/ECS-HOST-REPLACEMENT.md) once the recommended image carries one.
   */
  private hostNetworkHardeningCommands(): string[] {
    const commands = [
      "printf 'net.mptcp.enabled = 0\\nnet.ipv4.tcp_migrate_req = 0\\n' > /etc/sysctl.d/90-idea-net-hardening.conf",
      "sysctl -q -e -p /etc/sysctl.d/90-idea-net-hardening.conf || true",
    ];
    if (!this.context.config.getBool("global-settings.kernel_hardening.drop_tcp_ip_options", true)) return commands;
    return [
      ...commands,
      "command -v nft >/dev/null 2>&1 || dnf install -y nftables || true",
      "mkdir -p /etc/idea",
      "cat > /etc/idea/idea-tcp-ip-options.nft << 'IDEA_NFT_EOF'",
      "table inet idea_tcp_ip_options",
      "delete table inet idea_tcp_ip_options",
      "table inet idea_tcp_ip_options {",
      "  chain prerouting {",
      "    type filter hook prerouting priority -300; policy accept;",
      "    ip hdrlength > 5 meta l4proto tcp counter drop",
      "  }",
      "}",
      "IDEA_NFT_EOF",
      "cat > /etc/systemd/system/idea-tcp-ip-options.service << 'IDEA_UNIT_EOF'",
      "[Unit]",
      "Description=IDEA: drop IPv4 TCP packets carrying IP options (interim SYN use-after-free mitigation)",
      "Wants=network-pre.target",
      "Before=network-pre.target",
      "After=nftables.service",
      "",
      "[Service]",
      "Type=oneshot",
      "RemainAfterExit=yes",
      "ExecStart=/usr/sbin/nft -f /etc/idea/idea-tcp-ip-options.nft",
      "ExecStop=-/usr/sbin/nft delete table inet idea_tcp_ip_options",
      "",
      "[Install]",
      "WantedBy=multi-user.target",
      "IDEA_UNIT_EOF",
      "systemctl daemon-reload",
      "systemctl enable --now idea-tcp-ip-options.service || true",
    ];
  }

  /** Builds the ECS host group and its metadata-isolating launch template. */
  private buildHostAutoScalingGroup(): autoscaling.AutoScalingGroup {
    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      // Shared storage first: the cluster name is written last, so a host whose mounts failed
      // never registers and never receives a task.
      ...this.hostStorageCommands(),
      "sysctl -w net.core.rmem_max=16777216 net.core.wmem_max=16777216 net.core.netdev_max_backlog=5000",
      ...this.hostNetworkHardeningCommands(),
      "mkdir -p /etc/ecs",
      `echo ECS_CLUSTER=${this.ecsCluster.clusterName} >> /etc/ecs/ecs.config`,
      "echo ECS_AWSVPC_BLOCK_IMDS=true >> /etc/ecs/ecs.config",
      // the mount set this host was built with, which the deploy checks before it places tasks
      `echo 'ECS_INSTANCE_ATTRIBUTES={"idea.storage":"${hostStorageDigest(this.context.config)}"}' >> /etc/ecs/ecs.config`,
      "install -d -o root -g root -m 0755 /var/run/datadog",
      // Tasks inherit the host's resolver file, and the container-optimised image's
      // systemd-resolved stub carries no search domain. The desktop agents advertise their hosts by
      // short name, which the gateway then cannot resolve, so the VPC's domain is made a search
      // domain here. (An IDEA host gets it from DHCP; this image does not apply it.)
      "mkdir -p /etc/systemd/resolved.conf.d",
      // us-east-1's VPC domain is ec2.internal; every other region's is <region>.compute.internal
      `printf '[Resolve]\\nDomains=%s\\n' "${this.stack.region === "us-east-1" ? "ec2.internal" : `${this.stack.region}.compute.internal`}" > /etc/systemd/resolved.conf.d/idea-search-domain.conf`,
      "systemctl restart systemd-resolved",
    );
    const provider = this.directoryProvider();
    if (provider !== undefined) {
      const packageUri = this.stack.node.tryGetContext("bootstrap_package_uri") as string | undefined
        ?? `s3://${this.requiredString("cluster.cluster_s3_bucket")}/idea/bootstrap/bootstrap-${this.moduleId}-${this.deploymentId}.tar.gz`;
      userData.addCommands(...directoryJoinCommands({
        packageUri, provider, clusterName: this.clusterName, ecsClusterName: this.ecsCluster.clusterName,
        region: this.stack.region, domain: this.context.config.getString("directoryservice.name"),
      }));
    }
    const launchTemplate = new ec2.LaunchTemplate(this.stack, "ecs-host-launch-template", {
      blockDevices: [
        {
          deviceName: "/dev/xvda",
          volume: ec2.BlockDeviceVolume.ebs(this.context.config.getInt("ecs.hosts.volume_size", 60), {
            encrypted: true,
            volumeType: ec2.EbsDeviceVolumeType.GP3,
          }),
        },
      ],
      instanceType: this.hostInstanceType(),
      machineImage: ec2.MachineImage.resolveSsmParameterAtLaunch(hostImageParameter(this.hostArchitecture)),
      httpPutResponseHopLimit: 1,
      requireImdsv2: true,
      role: this.hostRole,
      securityGroup: this.hostSecurityGroup,
      userData,
    });
    // Host replacement needs scheduler draining and remote mount checks before retirement.
    // Keep termination protection; follow docs/ECS-HOST-REPLACEMENT.md for existing hosts.
    const autoScalingGroup = new autoscaling.AutoScalingGroup(this.stack, "ecs-host-auto-scaling-group", {
      autoScalingGroupName: this.buildResourceName("ecs-hosts"),
      launchTemplate,
      maxCapacity: this.context.config.getInt("ecs.hosts.max", 5),
      minCapacity: this.context.config.getInt("ecs.hosts.min", 4),
      newInstancesProtectedFromScaleIn: true,
      vpc: this.cluster.vpc,
      vpcSubnets: { subnets: this.cluster.privateSubnets },
    });
    this.addCommonTags(autoScalingGroup);
    return autoScalingGroup;
  }

  /**
   * What the host mounts for the tasks to bind in: ONTAP and OpenZFS over NFS, Lustre with its
   * client. Each entry mirrors the retired host bootstrap's fstab line, so `mount_options` keeps
   * its fstab shape ("<type> <options> 0 0") and the source carries the export path. A mount that
   * fails stops the host before it joins the cluster: a task placed on it would otherwise write
   * into an empty local directory that dies with the host.
   */
  private hostStorageCommands(): string[] {
    const { entries, lustre } = hostStorageEntries(this.context.config);
    if (entries.length === 0) return [];
    return [
      ...(lustre ? ["dnf install -y lustre-client"] : []),
      "dnf install -y nfs-utils",
      ...entries.flatMap((entry) => [
        `mkdir -p ${entry.directory}`,
        `grep -qF "${entry.line}" /etc/fstab || echo "${entry.line}" >> /etc/fstab`,
      ]),
      "mount -a",
      ...entries.map(
        (entry) =>
          `mountpoint -q ${entry.directory} || { echo "idea: ${entry.directory} is not mounted; this host does not join the cluster" >&2; exit 1; }`,
      ),
    ];
  }

  /** Returns the agent image, which must be digest-pinned: the daemon holds the host's Docker socket. */
  private datadogImage(): string {
    return requireDigestPinnedImage(this.requiredString("ecs.datadog.image"), "ecs.datadog.image");
  }

  /** Creates the optional host-network observability daemon. */
  private buildDatadogService(): void {
    if (!this.context.config.getBool("ecs.datadog.enabled", false)) return;

    const logsEnabled = this.context.config.getBool("ecs.datadog.logs_enabled", true);
    const scope = this.containerScope;
    const executionRole = buildExecutionRole(scope, "datadog-task-execution-role");
    // The agent needs no API calls of its own, so this role carries no policies. It exists because
    // a task definition without one gets a generated role whose trust has no account condition.
    const taskRole = new iam.Role(this.stack, "datadog-task-role", {
      assumedBy: ecsTasksPrincipal(scope),
      roleName: this.buildResourceName("datadog-task-role", true),
    });
    const taskDefinition = new ecs.Ec2TaskDefinition(this.stack, "datadog-task-definition", {
      executionRole,
      networkMode: ecs.NetworkMode.HOST,
      pidMode: ecs.PidMode.HOST,
      taskRole,
    });
    // Keeps the previous revision ACTIVE, so an agent image bump that fails has something to roll
    // back to.
    taskDefinition.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const apiKey = secretsmanager.Secret.fromSecretCompleteArn(
      this.stack,
      "datadog-api-key-secret",
      this.requiredString("ecs.datadog.api_key_secret_arn"),
    );
    grantInjectedSecret(scope, executionRole, apiKey.secretArn);
    // The module's own id, not the module-set row: an upgrade announces this module in the
    // module set only after every stack has deployed.
    const datadogLogGroupName = `/${this.clusterName}/${this.moduleId}/datadog`;
    const container = taskDefinition.addContainer("datadog-container", {
      // The agent listens on UDP by default; the tasks send to the socket they mount, so the
      // agent has to open it, and origin detection tags each point with its sending container.
      environment: {
        DD_DOGSTATSD_ORIGIN_DETECTION: "true",
        DD_DOGSTATSD_SOCKET: DOGSTATSD_SOCKET,
        DD_TAGS: `idea_cluster:${this.clusterName}`,
        ...(logsEnabled ? {
          DD_LOGS_ENABLED: "true",
          DD_LOGS_CONFIG_CONTAINER_COLLECT_ALL: "false",
          // awslogs uses Docker's local cache; it does not write json-file logs.
          DD_LOGS_CONFIG_DOCKER_CONTAINER_USE_FILE: "false",
          DD_CONTAINER_EXCLUDE_LOGS: "name:datadog-container",
          DD_LOGS_CONFIG_PROCESSING_RULES: JSON.stringify(LOG_REDACTION_RULES),
        } : {}),
      },
      image: ecs.ContainerImage.fromRegistry(this.datadogImage()),
      logging: this.adoptedLogDriver("datadog-logs", datadogLogGroupName, STREAM_PREFIX_DATADOG),
      memoryReservationMiB: 512,
      healthCheck: {
        command: ["CMD", "agent", "health"], interval: Duration.seconds(5),
        timeout: Duration.seconds(5), retries: 3, startPeriod: Duration.seconds(120),
      },
      stopTimeout: Duration.seconds(30),
      secrets: { DD_API_KEY: ecs.Secret.fromSecretsManager(apiKey) },
    });
    this.bindContainerToLogGroup(container, datadogLogGroupName);
    // The agent maps a socket sender's PID to its container through /host/proc. Without that
    // path it falls back to Docker's record of each container's first process, so only modules
    // that exec their app as PID 1 get container tags; the scheduler's app is a child of its role
    // script and got none.
    const mounts: Array<{ name: string; path: string; containerPath?: string; readOnly: boolean }> = [
      { name: "docker-socket", path: "/var/run/docker.sock", readOnly: false },
      { name: "proc", path: "/proc", containerPath: "/host/proc", readOnly: true },
      { name: "cgroup", path: "/sys/fs/cgroup", containerPath: "/host/sys/fs/cgroup", readOnly: true },
      { name: "datadog", path: "/var/run/datadog", readOnly: false },
    ];
    if (logsEnabled) mounts.push({ name: "container-logs", path: "/var/lib/docker/containers", readOnly: true });
    for (const mount of mounts) {
      taskDefinition.addVolume({ host: { sourcePath: mount.path }, name: mount.name });
      container.addMountPoints({
        containerPath: mount.containerPath ?? mount.path,
        readOnly: mount.readOnly,
        sourceVolume: mount.name,
      });
    }
    // A daemon runs on every host, so it names no capacity provider: ECS refuses a strategy on
    // the DAEMON scheduling strategy, and without one CDK sets the plain EC2 launch type.
    const service = new ecs.Ec2Service(this.stack, "datadog-service", {
      cluster: this.ecsCluster,
      daemon: true,
      // One agent owns the host socket. Replacing it requires a local collection gap.
      minHealthyPercent: 50,
      maxHealthyPercent: 100,
      circuitBreaker: { rollback: true },
      taskDefinition,
    });
    // The daemon is the likeliest thing in this stack to fail, and the release has to already
    // exist when it does. Depending on the host group alone is not enough: the two are created in
    // parallel, and a failing service cancels the release before it finishes, so the rollback has
    // nothing to clear the protection with.
    service.node.addDependency(this.scaleInRelease);
  }

  /**
   * Publishes the shared capacity every module stack needs to run a task on it. Nothing here names
   * a service: the module stacks own those.
   */
  private buildClusterSettings(): void {
    this.updateClusterSettings({
      deployment_id: this.deploymentId,
      image: this.requiredString("ecs.image"),
      cluster_arn: this.ecsCluster.clusterArn,
      cluster_name: this.ecsCluster.clusterName,
      capacity_provider: this.capacityProvider.capacityProviderName,
      cpu_architecture: cpuArchitecture(this.hostArchitecture),
      host_security_group_id: this.hostSecurityGroup.securityGroupId,
      namespace_id: this.namespace.namespaceId,
      namespace_name: this.namespace.namespaceName,
    });
  }
}

export function buildStack(props: StackBuildProps): void {
  new EcsStack(props);
}
