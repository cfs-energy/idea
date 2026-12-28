/**
 * ECS services for the controller, DCV broker, and connection gateway, the external network
 * load balancer the gateway sits behind, the DCV host (VDI) identity used by session instances,
 * the SQS/SNS plumbing the controller listens on, and the scheduled-event transformer Lambda.
 *
 * This stack runs the controller, the broker and the gateway as
 * tasks on the container stack's capacity. They are built here because each one reads this
 * module's own settings rows at boot, so it must not start before this stack has written them,
 * and because the gateway's target group needs the load balancer this stack owns.
 *
 * Build order is load-bearing: it fixes the statement order in
 * the controller role's CDK-generated `DefaultPolicy` and the order of the security-group rules.
 *
 * Load-bearing behaviour:
 *
 * - the DCV broker *agent* endpoint registers itself as `broker-client-endpoint`; the name is the
 *   custom resource's physical identity, so correcting it would re-register the ALB rule;
 * - `cluster.backups.enabled` is read with `getString`, so a boolean `false` arrives as the
 *   non-empty string `false` and passes the guard. The second guard on
 *   `vdi_host_backup.enabled` is what actually decides;
 * - target groups are attached by overwriting `targetGroupArns` on the L1. The array order is
 *   part of the deployed template.
 */

import { checkSiteHookSettings, HOST_SITE_HOOK_KEYS } from '../site-hook.ts';
import { Aws, CustomResource, Duration, RemovalPolicy } from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventsTargets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';

import { ArnBuilder } from '../../config/arn-builder.ts';
import type { ClusterConfig } from '../../config/cluster-config.ts';
import { isEmpty } from '../../config/cluster-config.ts';
import {
  IDEA_ISSUER_KEY,
  IDEA_SIGNING_KEY_ARN_KEY,
  REMOVE_USER_POOL_CONTEXT,
  hasUserPool,
} from '../../config/user-pool-access.ts';
import type { StackBuildProps } from '../app.ts';
import { IdeaBaseStack } from '../base-stack.ts';
import { IdeaCodeAsset } from '../code-asset.ts';
import { openSearchTaskStatement } from '../constructs/analytics.ts';
import { BackupPlan } from '../constructs/backup.ts';
import {
  instanceProfileArn
} from '../constructs/base.ts';
import {
  InstanceProfile,
  LambdaFunction,
  ManagedPolicy,
  Policy,
  Role,
  SNSTopic,
  SQSQueue,
} from '../constructs/common.ts';
import {
  addLogTailContainer,
  addStorageMounts,
  adoptedLogDriver,
  applicationContainerSettings,
  applicationTargetGroup,
  attachApplicationFileLogs,
  buildEc2Service,
  buildExecutionRole,
  buildTaskDefinition,
  buildManagedOnlyTaskRole,
  buildTaskRole,
  commonEnvironment,
  CONTAINER_STOP_SECONDS,
  containerImage,
  dockerLabels,
  grantInjectedSecret,
  healthCheckGrace,
  requiredInt as requiredEcsInt,
  roleSizing,
  scratchLinuxParameters,
  serviceArn,
  STOP_SIGNAL_ENVIRONMENT,
  STREAM_PREFIX_APPLICATION,
  STREAM_PREFIX_BROKER,
  STREAM_PREFIX_GATEWAY,
  type ContainerScope,
} from '../constructs/container.ts';
import {
  buildLocalServiceClient,
  buildServiceTokenClient,
  OAuthClientIdAndSecret,
  serviceTokenApi,
  serviceTokenSettings,
} from '../constructs/directory-service.ts';
import {
  ExistingSocaCluster,
  lookupBackupRole,
  lookupClusterBackupVault,
  lookupClusterS3Bucket,
  lookupEc2StateChangeTopic
} from '../constructs/existing-resources.ts';
import {
  admitToOpenSearch,
  VirtualDesktopBastionAccessSecurityGroup,
  VirtualDesktopBrokerSecurityGroup,
  VirtualDesktopPublicLoadBalancerAccessSecurityGroup,
  type SecurityGroup,
} from '../constructs/network.ts';

/** `constants.MODULE_VIRTUAL_DESKTOP_CONTROLLER`. */
const MODULE_VIRTUAL_DESKTOP_CONTROLLER = 'virtual-desktop-controller';
/** `constants.MODULE_CLUSTER_MANAGER`. */
const MODULE_CLUSTER_MANAGER = 'cluster-manager';
/** `constants.IDEA_TAG_MODULE_ID`, with `:` replaced by `_` for the SNS filter policy key. */
const IDEA_TAG_MODULE_ID = 'idea:ModuleId';
/** `constants.SQS_MAX_RECEIVE_COUNT_DEFAULT` and `SQS_VISIBILITY_TIMEOUT_DEFAULT`. */
const SQS_MAX_RECEIVE_COUNT_DEFAULT = 16;
const SQS_VISIBILITY_TIMEOUT_DEFAULT = 30;
/** GovCloud does not accept `Tags` on `AWS::Events::Rule`. */
const AWS_PARTITION_GOVCLOUD = 'aws-us-gov';

const COMPONENT_CONTROLLER = 'controller';
const COMPONENT_DCV_BROKER = 'broker';
const COMPONENT_DCV_CONNECTION_GATEWAY = 'gateway';
const COMPONENT_DCV_HOST = 'host';

/** The gateway writes its log files here; a sidecar tails them into the agent-created group. */
const GATEWAY_LOG_DIRECTORY = '/var/log/dcv-connection-gateway';
/** The broker writes its log files here; a sidecar tails them into the agent-created group. */
const BROKER_LOG_DIRECTORY = '/var/log/dcv-session-manager-broker';

/**
 * `get_bool(key, required=True)`, `get_int(...)` and `get_list(...)`. Unlike `getString`, these
 * getters have no overload for an undefined default, so the call is typed here instead.
 */
type RequiredGet<T> = (key: string, defaultValue?: T, options?: { required?: boolean }) => T;

function requiredBool(config: ClusterConfig, key: string): boolean {
  return (config.getBool as RequiredGet<boolean>)(key, undefined, { required: true });
}

function requiredInt(config: ClusterConfig, key: string): number {
  return (config.getInt as RequiredGet<number>)(key, undefined, { required: true });
}

function requiredList(config: ClusterConfig, key: string): string[] {
  return (config.getList as RequiredGet<string[]>)(key, undefined, { required: true });
}

export class VirtualDesktopControllerStack extends IdeaBaseStack {
  readonly cluster: ExistingSocaCluster;
  readonly arnBuilder: ArnBuilder;
  readonly userPool: cognito.IUserPool | undefined;

  readonly brokerClientCommunicationPort: number;
  readonly brokerAgentCommunicationPort: number;
  readonly brokerGatewayCommunicationPort: number;
  readonly clusterEndpointsLambdaArn: string;

  oauth2ClientSecret: OAuthClientIdAndSecret | undefined;
  serviceTokenClient: { readonly clientId: secretsmanager.CfnSecret; readonly clientSecret: secretsmanager.CfnSecret } | undefined;
  private serviceTokenScopes: string[] | undefined;
  /** Service tokens come from the Cognito API, not the user pool domain. */
  private readonly tokenApi: boolean;

  dcvHostRole!: Role;
  /** Task role identities used to authenticate controller queue messages. */
  private controllerTaskRole!: Role;
  private dcvBrokerTaskRole!: Role;
  scheduledEventTransformerLambdaRole!: Role;
  dcvHostInstanceProfile!: InstanceProfile;
  dcvHostPolicy!: ManagedPolicy;

  dcvHostSecurityGroup!: VirtualDesktopBastionAccessSecurityGroup;
  controllerSecurityGroup!: VirtualDesktopPublicLoadBalancerAccessSecurityGroup;
  /** The rule that admits the controller to OpenSearch, when the cluster has analytics. */
  openSearchIngress: ec2.CfnSecurityGroupIngress | undefined;
  dcvConnectionGatewaySecurityGroup!: VirtualDesktopPublicLoadBalancerAccessSecurityGroup;
  /** The broker listener rules for the controller and the gateway, built with the gateway. */
  brokerListenerRules: ec2.CfnSecurityGroupIngress[] = [];
  dcvBrokerSecurityGroup!: VirtualDesktopBrokerSecurityGroup;

  dcvConnectionGatewaySelfSignedCert: CustomResource | undefined;
  externalNlb!: elbv2.NetworkLoadBalancer;
  /** The ECS service: the three task services on the container stack's capacity. */
  controllerService: ecs.Ec2Service | undefined;
  dcvBrokerService: ecs.Ec2Service | undefined;
  dcvConnectionGatewayService: ecs.Ec2Service | undefined;
  private controllerTargetGroups: elbv2.ApplicationTargetGroup[] = [];
  private brokerTargetGroups: elbv2.ApplicationTargetGroup[] = [];
  /** The broker port each entry of `brokerTargetGroups` fronts, in the same order. */
  private brokerTargetGroupPorts: number[] = [];
  private controllerEndpoints: CustomResource[] = [];
  private brokerEndpoints: CustomResource[] = [];

  eventSqsQueue!: SQSQueue;
  eventSqsQueueDlq!: SQSQueue;
  controllerSqsQueue!: SQSQueue;
  controllerSqsQueueDlq!: SQSQueue;
  ssmCommandsSnsTopic!: SNSTopic;
  ssmCommandPassRole!: Role;

  backupPlan: BackupPlan | undefined;

  constructor(props: StackBuildProps, tokenApi = false) {
    super({
      scope: props.app,
      ctx: props.ctx,
      moduleName: props.moduleName,
      deploymentId: props.deploymentId,
      terminationProtection: props.terminationProtection,
      env: props.env,
    });
    this.tokenApi = tokenApi;

    const config = this.context.config;
    // the host hooks' checksums are read by the desktop and bake bootstraps; refuse a bad one here
    checkSiteHookSettings(config, this.stack, HOST_SITE_HOOK_KEYS['virtual-desktop-controller']);
    this.brokerClientCommunicationPort = requiredInt(
      config,
      'virtual-desktop-controller.dcv_broker.client_communication_port',
    );
    this.brokerAgentCommunicationPort = requiredInt(
      config,
      'virtual-desktop-controller.dcv_broker.agent_communication_port',
    );
    this.brokerGatewayCommunicationPort = requiredInt(
      config,
      'virtual-desktop-controller.dcv_broker.gateway_communication_port',
    );
    this.clusterEndpointsLambdaArn = config.getString('cluster.cluster_endpoints_lambda_arn', undefined, {
      required: true,
    }) as string;

    this.cluster = new ExistingSocaCluster(this.context, this.stack);
    this.arnBuilder = new ArnBuilder(config);

    const removingPool = String(this.stack.node.tryGetContext(REMOVE_USER_POOL_CONTEXT) ?? '') === 'true';
    if (!removingPool && hasUserPool(config)) {
      this.userPool = this.lookupUserPool();
    }

    this.buildOauth2Client();
    if (this.userPool !== undefined) {
      this.buildAccessControlGroups(this.userPool);
    }

    this.buildSqsQueues();
    this.buildScheduledEventNotificationInfra();
    this.subscribeToEc2NotificationEvents();

    this.buildVirtualDesktopController();
    this.buildDcvBroker();
    this.buildDcvConnectionGateway();
    this.buildContainerServices();
    this.buildDcvHostInfra();

    this.buildControllerSsmCommandsNotificationInfra();
    this.buildBackups();

    this.setupEgressRulesForQuic();
    this.buildClusterSettings();
  }

  // --- helpers ----------------------------------------------------------------------------------

  private requiredString(key: string): string {
    return this.context.config.getString(key, undefined, { required: true }) as string;
  }

  /** A cluster security group by name; `undefined` here is a cluster-config error. */
  private clusterSecurityGroup(name: string): ec2.ISecurityGroup {
    const securityGroup = this.cluster.getSecurityGroup(name);
    if (securityGroup === undefined) {
      throw new Error(`cluster.network.security_groups.${name} not found`);
    }
    return securityGroup;
  }

  private removeBastionHostIngressRule(securityGroup: SecurityGroup): void {
    const ingressRule = securityGroup.node.children.find(
      (child) =>
        child instanceof ec2.CfnSecurityGroupIngress &&
        child.description === "Allow SSH from Bastion Host",
    );
    if (ingressRule === undefined) {
      throw new Error("VDC security group has no bastion SSH ingress rule");
    }
    securityGroup.node.tryRemoveChild(ingressRule.node.id);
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

  /**
   * Service names, fixed so the settings resource can publish them without a reference. This stack
   * runs three services, so each carries its component.
   */
  private componentServiceName(component: string): string {
    return `${this.clusterName}-${this.moduleId}-${component}`;
  }

  /** The controller's two IP target groups, created beside the endpoints that route to them. */
  private buildControllerTargetGroups(): void {

    const scope = this.containerScope;
    this.controllerTargetGroups = (['e', 'i'] as const).map((suffix) =>
      applicationTargetGroup(scope, {
        constructId: `vdc-ecs-${suffix}-target-group`,
        targetGroupName: this.getTargetGroupName(`vdc-ecs-${suffix}`),
        port: 8443,
        healthCheckPath: '/healthcheck',
      }),
    );
  }

  /** The broker's three IP target groups, one per broker listener on the internal load balancer. */
  private buildBrokerTargetGroups(): void {

    const scope = this.containerScope;
    const ports: Array<[string, number]> = [
      ['c', this.brokerClientCommunicationPort],
      ['a', this.brokerAgentCommunicationPort],
      ['g', this.brokerGatewayCommunicationPort],
    ];
    this.brokerTargetGroupPorts = ports.map(([, port]) => port);
    this.brokerTargetGroups = ports.map(([suffix, port]) =>
      applicationTargetGroup(scope, {
        constructId: `brk-ecs-${suffix}-target-group`,
        targetGroupName: this.getTargetGroupName(`brk-ecs-${suffix}`),
        port,
        healthCheckPath: '/health',
      }),
    );
  }

  /**
   * The controller and broker tasks on the container stack's capacity.
   *
   * Both start after the endpoints that give their target groups a load balancer, and after this
   * stack's settings resource, because each application reads its own module's rows at boot. Each
   * runs in the host security group of the component it replaces, so the task holds the network
   * position the host holds.
   */
  private buildContainerServices(): void {

    this.controllerService = this.buildControllerService();
    this.dcvBrokerService = this.buildDcvBrokerService();
  }

  /**
   * An administrator's project move (VirtualDesktopAdmin.MoveSessionToProject): the desktop's
   * instance profile becomes its new project's, and the instance and its volumes get the
   * project's tags. Granted whether or not Bedrock is on. A managed policy, because the
   * controller's inline policies are at IAM's size limit.
   */
  private desktopMovePolicy(): iam.ManagedPolicy {
    const instances = `arn:${Aws.PARTITION}:ec2:${Aws.REGION}:${Aws.ACCOUNT_ID}:instance/*`;
    const policy = new iam.ManagedPolicy(this.stack, 'controller-desktop-move-policy', {
      description: 'Desktop controller: move a desktop to another project',
      statements: [
        new iam.PolicyStatement({ sid: 'ReadInstanceProfileAssociations', actions: ['ec2:DescribeIamInstanceProfileAssociations'], resources: ['*'] }),
        new iam.PolicyStatement({
          sid: 'ChangeDesktopInstanceProfile',
          actions: ['ec2:AssociateIamInstanceProfile', 'ec2:ReplaceIamInstanceProfileAssociation', 'ec2:DisassociateIamInstanceProfile'],
          resources: [instances],
          conditions: { StringEquals: { 'aws:ResourceTag/idea:ClusterName': this.clusterName, 'aws:ResourceTag/idea:NodeType': 'virtual-desktop-dcv-host' } },
        }),
        // project roles of this cluster only, passed only to ec2 (the shared host role is granted with the role)
        new iam.PolicyStatement({
          sid: 'PassProjectRoles',
          actions: ['iam:PassRole'],
          resources: [this.arnBuilder.getProjectRoleArn()],
          conditions: { StringEquals: { 'iam:PassedToService': `ec2.${Aws.URL_SUFFIX}` } },
        }),
        // volumes carry this cluster's name from the host's own tagging (tag_ebs_volumes); project
        // tags only, the identity tags stay launch-only
        new iam.PolicyStatement({
          sid: 'TagMovedDesktopVolumes',
          actions: ['ec2:CreateTags', 'ec2:DeleteTags'],
          resources: [`arn:${Aws.PARTITION}:ec2:${Aws.REGION}:${Aws.ACCOUNT_ID}:volume/*`],
          conditions: {
            StringEquals: { 'aws:ResourceTag/idea:ClusterName': this.clusterName },
            'ForAllValues:StringNotEquals': { 'aws:TagKeys': ['idea:ClusterName', 'idea:NodeType', 'idea:ModuleId', 'idea:BackupPlan'] },
            // ForAllValues holds for a request with no keys, which for DeleteTags removes every tag
            Null: { 'aws:TagKeys': 'false' },
          },
        }),
      ],
    });
    this.addNagSuppression([{ rule_id: "AwsSolutions-IAM5", reason: "Instance and volume wildcards are scoped by the cluster tag conditions." }], policy);
    return policy;
  }

  private buildControllerService(): ecs.Ec2Service {
    const scope = this.containerScope;
    const sizing = roleSizing(scope, 'vdc');
    const { role: taskRole, policy: taskPolicy } = buildTaskRole(scope, {
      constructId: 'controller-task-role',
      name: `${this.moduleId}-${COMPONENT_CONTROLLER}-task-role`,
      description: `IAM role assigned to the virtual-desktop-${COMPONENT_CONTROLLER} task`,
      managedPolicyArns: this.getEc2InstanceManagedPolicies(),
      policyConstructId: `${this.clusterName}-${this.moduleId}-${COMPONENT_CONTROLLER}-task-policy`,
      policyTemplateName: 'virtual-desktop-controller.yml',
    });
    this.controllerTaskRole = taskRole;
    taskRole.addManagedPolicy(this.desktopMovePolicy());
    const openSearchStatement = openSearchTaskStatement(this.context.config);
    if (openSearchStatement !== undefined) taskRole.addToPrincipalPolicy(openSearchStatement);
    const executionRole = buildExecutionRole(
      scope,
      'controller-task-execution-role',
      `${this.moduleId}-${COMPONENT_CONTROLLER}-task-execution-role`,
    );
    const taskDefinition = buildTaskDefinition(scope, 'controller-task-definition', {
      executionRole,
      taskRole,
    });
    const logGroupName = `/${this.clusterName}/${this.moduleId}/controller`;
    const internalCertificate = this.internalAlbCertificate(executionRole, 'controller');
    const scratch = scratchLinuxParameters(this.stack, 'controller-linux-parameters', [
      { containerPath: '/tmp', sizeMiB: 256 },
      { containerPath: '/run', sizeMiB: 32 },
      { containerPath: '/root', sizeMiB: 16 },
    ]);
    const container = taskDefinition.addContainer('controller-container', {
      secrets: { IDEA_INTERNAL_ALB_CERTIFICATE_PEM: internalCertificate },
      ...applicationContainerSettings('vdc'),
      cpu: sizing.cpu,
      dockerLabels: dockerLabels(scope, 'vdc'),
      environment: {
        ...commonEnvironment(scope, {
          role: 'vdc',
          moduleId: this.moduleId,
          moduleName: MODULE_VIRTUAL_DESKTOP_CONTROLLER,
        }),
        PYTHONDONTWRITEBYTECODE: '1',
      },
      image: containerImage(scope),
      linuxParameters: scratch.linuxParameters,
      logging: adoptedLogDriver(scope, 'controller-log-group', logGroupName, STREAM_PREFIX_APPLICATION),
      memoryReservationMiB: sizing.memory,
      memoryLimitMiB: sizing.memory + scratch.totalMiB,
      readonlyRootFilesystem: true,
    });
    container.addPortMappings({ containerPort: 8443, protocol: ecs.Protocol.TCP });
    addStorageMounts(scope, taskDefinition, container, "virtual-desktop-controller");
    attachApplicationFileLogs(scope, { idPrefix: 'controller', logGroupName, taskDefinition, container });

    const service = buildEc2Service(scope, {
      constructId: 'controller-service',
      serviceName: this.componentServiceName(COMPONENT_CONTROLLER),
      taskDefinition,
      desiredCount: sizing.desired,
      securityGroups: [this.controllerSecurityGroup],
      healthCheckGracePeriod: healthCheckGrace('vdc'),
      dependencies: [taskRole, taskPolicy, executionRole, ...this.controllerEndpoints],
    });
    for (const targetGroup of this.controllerTargetGroups) service.attachToApplicationTargetGroup(targetGroup);
    return service;
  }

  private buildDcvBrokerService(): ecs.Ec2Service {
    const scope = this.containerScope;
    const sizing = roleSizing(scope, 'dcv-broker');
    const { role: taskRole, policy: taskPolicy } = buildTaskRole(scope, {
      constructId: 'dcv-broker-task-role',
      name: `${this.moduleId}-${COMPONENT_DCV_BROKER}-task-role`,
      description: `IAM role assigned to the virtual-desktop-${COMPONENT_DCV_BROKER} task`,
      managedPolicyArns: this.getEc2InstanceManagedPolicies(),
      policyConstructId: `${this.clusterName}-${this.moduleId}-${COMPONENT_DCV_BROKER}-task-policy`,
      policyTemplateName: 'virtual-desktop-dcv-broker.yml',
    });
    this.dcvBrokerTaskRole = taskRole;
    // The broker role script reads its ports from cluster-settings; the host bootstrap rendered
    // them into the configuration file, so the shared policy template never granted the table.
    taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:GetItem'],
        resources: [this.arnBuilder.getDdbTableArn('cluster-settings')],
      }),
    );
    const executionRole = buildExecutionRole(
      scope,
      'dcv-broker-task-execution-role',
      `${this.moduleId}-${COMPONENT_DCV_BROKER}-task-execution-role`,
    );
    const taskDefinition = buildTaskDefinition(scope, 'dcv-broker-task-definition', {
      executionRole,
      taskRole,
    });
    const logGroupName = `/${this.clusterName}/${this.moduleId}/dcv-broker`;
    const namespaceName = this.requiredString('ecs.namespace_name');
    const scratch = scratchLinuxParameters(
      this.stack,
      'dcv-broker-linux-parameters',
      [
        { containerPath: '/tmp', sizeMiB: 256 },
        { containerPath: '/run', sizeMiB: 16 },
      ],
      true,
    );
    const internalCertificate = this.internalAlbCertificate(executionRole, 'dcv-broker');
    const cognitoProviderUrl = this.context.config.getString('identity-provider.cognito.provider_url');
    const ideaIssuer = this.context.config.getString(IDEA_ISSUER_KEY);
    const brokerEnvironment: Record<string, string> = {
      ...commonEnvironment(scope, {
        role: 'dcv-broker',
        moduleId: this.moduleId,
        moduleName: MODULE_VIRTUAL_DESKTOP_CONTROLLER,
      }),
      ...(isEmpty(cognitoProviderUrl) ? {} : { IDEA_COGNITO_PROVIDER_URL: cognitoProviderUrl as string }),
      ...(isEmpty(ideaIssuer) ? {} : { IDEA_ISSUER: ideaIssuer as string }),
      IDEA_SERVICE_DISCOVERY_NAME: `vdc-broker.${namespaceName}`,
      // The task network namespace has no second address family, so a dual-stack JVM fails to
      // create its sockets. The virtual machine reads this variable itself at startup, which is
      // why it is this name and not one the vendor launcher would have to pass on.
      JAVA_TOOL_OPTIONS: '-Djava.net.preferIPv4Stack=true',
      // The vendor launcher is a bash script that runs Java as its child.
      ...STOP_SIGNAL_ENVIRONMENT,
    };
    const container = taskDefinition.addContainer('dcv-broker-container', {
      secrets: { IDEA_INTERNAL_ALB_CERTIFICATE_PEM: internalCertificate },
      ...applicationContainerSettings('dcv-broker', this.brokerTargetGroupPorts),
      cpu: sizing.cpu,
      dockerLabels: dockerLabels(scope, 'dcv-broker'),
      environment: brokerEnvironment,
      linuxParameters: scratch.linuxParameters,
      image: containerImage(scope),
      logging: adoptedLogDriver(scope, 'dcv-broker-log-group', logGroupName, STREAM_PREFIX_BROKER),
      memoryReservationMiB: sizing.memory,
      memoryLimitMiB: sizing.memory + scratch.totalMiB,
      readonlyRootFilesystem: true,
    });
    for (const port of [
      this.brokerClientCommunicationPort,
      this.brokerAgentCommunicationPort,
      this.brokerGatewayCommunicationPort,
    ]) {
      container.addPortMappings({ containerPort: port, protocol: ecs.Protocol.TCP });
    }
    taskDefinition.addVolume({ name: 'broker-logs' });
    taskDefinition.addVolume({ name: 'broker-config' });
    taskDefinition.addVolume({ name: 'broker-state' });
    container.addMountPoints(
      {
        containerPath: BROKER_LOG_DIRECTORY,
        readOnly: false,
        sourceVolume: 'broker-logs',
      },
      {
        containerPath: '/etc/dcv-session-manager-broker',
        readOnly: false,
        sourceVolume: 'broker-config',
      },
      {
        containerPath: '/var/lib/dcvsmbroker',
        readOnly: false,
        sourceVolume: 'broker-state',
      },
    );
    addStorageMounts(scope, taskDefinition, container, "virtual-desktop-controller");
    addLogTailContainer(scope, taskDefinition, {
      containerId: 'dcv-broker-file-logs',
      directories: [BROKER_LOG_DIRECTORY],
      logGroupName,
      logGroupConstructId: 'dcv-broker-file-log-group',
      streamPrefix: STREAM_PREFIX_BROKER,
      sourceVolume: 'broker-logs',
      containerPath: BROKER_LOG_DIRECTORY,
      readOnly: true,
    });

    const namespace = servicediscovery.PrivateDnsNamespace.fromPrivateDnsNamespaceAttributes(
      this.stack,
      'ecs-service-discovery-namespace',
      {
        namespaceArn: `arn:${Aws.PARTITION}:servicediscovery:${Aws.REGION}:${Aws.ACCOUNT_ID}:namespace/${this.requiredString('ecs.namespace_id')}`,
        namespaceId: this.requiredString('ecs.namespace_id'),
        namespaceName,
      },
    );
    const service = buildEc2Service(scope, {
      constructId: 'dcv-broker-service',
      serviceName: this.componentServiceName(COMPONENT_DCV_BROKER),
      taskDefinition,
      desiredCount: sizing.desired,
      securityGroups: [this.dcvBrokerSecurityGroup],
      healthCheckGracePeriod: healthCheckGrace('dcv-broker'),
      cloudMapOptions: {
        cloudMapNamespace: namespace,
        dnsRecordType: servicediscovery.DnsRecordType.A,
        dnsTtl: Duration.seconds(10),
        failureThreshold: 1,
        name: 'vdc-broker',
      },
      dependencies: [taskRole, taskPolicy, executionRole, ...this.brokerEndpoints],
    });
    // Each target group fronts one broker port. `attachToApplicationTargetGroup` registers every
    // group on the container's first mapping, the client port, and the session-manager agent and
    // the gateway are then answered on the wrong port: the agent logs "JSON Error: EOF" and no
    // desktop ever reaches READY.
    this.brokerTargetGroups.forEach((targetGroup, index) => {
      targetGroup.addTarget(
        service.loadBalancerTarget({
          containerName: 'dcv-broker-container',
          containerPort: this.brokerTargetGroupPorts[index] as number,
        }),
      );
    });
    return service;
  }

  // --- QUIC -------------------------------------------------------------------------------------

  setupEgressRulesForQuic(): void {
    const quicSupported = requiredBool(
      this.context.config,
      'virtual-desktop-controller.dcv_session.quic_support',
    );
    if (!quicSupported) return;

    this.dcvHostSecurityGroup.addEgressRule(
      ec2.Peer.ipv4('0.0.0.0/0'),
      ec2.Port.udpRange(0, 65535),
      'Allow all egress for UDP for QUIC Support on DCV Host',
    );
    this.dcvHostSecurityGroup.addEgressRule(
      ec2.Peer.ipv6('::/0'),
      ec2.Port.udpRange(0, 65535),
      'Allow all egress for UDP for QUIC Support on DCV Host',
    );

    this.dcvConnectionGatewaySecurityGroup.addEgressRule(
      ec2.Peer.ipv4('0.0.0.0/0'),
      ec2.Port.udpRange(0, 65535),
      'Allow all egress for UDP for QUIC Support on DCV Connection Gateway',
    );
    this.dcvConnectionGatewaySecurityGroup.addEgressRule(
      ec2.Peer.ipv6('::/0'),
      ec2.Port.udpRange(0, 65535),
      'Allow all egress for UDP for QUIC Support on DCV Connection Gateway',
    );
  }

  // --- messaging --------------------------------------------------------------------------------

  buildSqsQueues(): void {
    const config = this.context.config;

    this.eventSqsQueueDlq = new SQSQueue(
      this.context,
      'virtual-desktop-controller-events-queue-dlq',
      this.stack,
      {
        queueName: `${this.clusterName}-${this.moduleId}-events-dlq.fifo`,
        fifo: true,
        fifoThroughputLimit: sqs.FifoThroughputLimit.PER_MESSAGE_GROUP_ID,
        deduplicationScope: sqs.DeduplicationScope.MESSAGE_GROUP,
        contentBasedDeduplication: true,
        encryptionMasterKey: config.getString('cluster.sqs.kms_key_id'),
        isDeadLetterQueue: true,
      },
    );
    this.eventSqsQueue = new SQSQueue(this.context, 'virtual-desktop-controller-events-queue', this.stack, {
      queueName: `${this.clusterName}-${this.moduleId}-events.fifo`,
      fifo: true,
      fifoThroughputLimit: sqs.FifoThroughputLimit.PER_MESSAGE_GROUP_ID,
      deduplicationScope: sqs.DeduplicationScope.MESSAGE_GROUP,
      contentBasedDeduplication: true,
      encryptionMasterKey: config.getString('cluster.sqs.kms_key_id'),
      deadLetterQueue: { maxReceiveCount: SQS_MAX_RECEIVE_COUNT_DEFAULT, queue: this.eventSqsQueueDlq },
    });
    this.addCommonTags(this.eventSqsQueue);
    this.addCommonTags(this.eventSqsQueueDlq);

    const kmsKey = config.getString('cluster.sqs.kms_key_id');
    // without a configured key: SNS cannot send to a queue under the AWS managed SQS key

    this.controllerSqsQueueDlq = new SQSQueue(
      this.context,
      'virtual-desktop-controller-queue-dlq',
      this.stack,
      {
        queueName: `${this.clusterName}-${this.moduleId}-controller-dlq`,
        encryption: sqs.QueueEncryption.SQS_MANAGED,
        encryptionMasterKey: kmsKey,
        isDeadLetterQueue: true,
      },
    );
    this.controllerSqsQueue = new SQSQueue(this.context, 'virtual-desktop-controller-queue', this.stack, {
      queueName: `${this.clusterName}-${this.moduleId}-controller`,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      encryptionMasterKey: kmsKey,
      visibilityTimeout: Duration.seconds(SQS_VISIBILITY_TIMEOUT_DEFAULT),
      deadLetterQueue: {
        maxReceiveCount: SQS_MAX_RECEIVE_COUNT_DEFAULT,
        queue: this.controllerSqsQueueDlq,
      },
    });
    this.addCommonTags(this.controllerSqsQueue);
    this.addCommonTags(this.controllerSqsQueueDlq);
  }

  buildControllerSsmCommandsNotificationInfra(): void {
    this.ssmCommandPassRole = new Role(
      this.context,
      `${this.moduleId}-ssm-commands-sns-topic-role`,
      this.stack,
      {
        assumedBy: ['ssm'],
        description: 'IAM role for SSM Commands to send notifications via SNS',
      },
    );

    this.ssmCommandPassRole.attachInlinePolicy(
      new Policy(
        this.context,
        `${this.clusterName}-${this.moduleId}-ssm-commands-sns-topic-role-policy`,
        this.stack,
        { policyTemplateName: 'controller-ssm-command-pass-role.yml' },
      ),
    );
    // The controller task passes the same roles the controller host did; only the bedrock
    // project roles come through the policy template.
    this.ssmCommandPassRole.grantPassRole(this.controllerTaskRole);

    this.ssmCommandsSnsTopic = new SNSTopic(
      this.context,
      'virtual-desktop-controller-sns-topic',
      this.stack,
      {
        topicName: `${this.clusterName}-${this.moduleId}-ssm-commands-sns-topic`,
        displayName: `${this.clusterName}-${this.moduleId}-ssm-commands-topic`,
        masterKey: this.context.config.getString('cluster.sns.kms_key_id'),
      },
    );
    this.addCommonTags(this.ssmCommandsSnsTopic);
    this.ssmCommandsSnsTopic.addSubscription(
      new snsSubscriptions.SqsSubscription(this.controllerSqsQueue, {
        deadLetterQueue: this.controllerSqsQueueDlq,
      }),
    );
  }

  subscribeToEc2NotificationEvents(): void {
    const ec2EventSnsTopic = lookupEc2StateChangeTopic(this.context, this.stack);

    ec2EventSnsTopic.addSubscription(
      new snsSubscriptions.SqsSubscription(this.controllerSqsQueue, {
        deadLetterQueue: this.controllerSqsQueueDlq,
        filterPolicy: {
          [IDEA_TAG_MODULE_ID.replace(':', '_')]: sns.SubscriptionFilter.stringFilter({
            allowlist: [this.moduleId],
          }),
        },
      }),
    );
  }

  // --- scheduled events -------------------------------------------------------------------------

  buildScheduledEventNotificationInfra(): void {
    const lambdaName = `${this.moduleId}-scheduled-event-transformer`;
    this.scheduledEventTransformerLambdaRole = new Role(this.context, `${lambdaName}-role`, this.stack, {
      assumedBy: ['lambda'],
      description: `${lambdaName}-role`,
    });

    this.scheduledEventTransformerLambdaRole.attachInlinePolicy(
      new Policy(this.context, `${lambdaName}-policy`, this.stack, {
        policyTemplateName: 'controller-scheduled-event-transformer-lambda.yml',
      }),
    );

    const scheduledEventTransformerLambda = new LambdaFunction(this.context, lambdaName, this.stack, {
      description: `${this.moduleId} lambda to intercept all scheduled events and transform to the required event object.`,
      environment: { IDEA_CONTROLLER_EVENTS_QUEUE_URL: this.eventSqsQueue.queueUrl },
      timeoutSeconds: 180,
      role: this.scheduledEventTransformerLambdaRole,
      ideaCodeAsset: new IdeaCodeAsset('idea_controller_scheduled_event_transformer'),
    });

    const scheduleTriggerRule = new events.Rule(
      this.stack,
      `${this.clusterName}-${this.moduleId}-schedule-rule`,
      {
        enabled: true,
        ruleName: `${this.clusterName}-${this.moduleId}-schedule-rule`,
        description: 'Event Rule to Trigger schedule check EVERY 30 minutes on VDC Controller',
        schedule: events.Schedule.cron({ minute: '0/30' }),
      },
    );

    scheduleTriggerRule.addTarget(new eventsTargets.LambdaFunction(scheduledEventTransformerLambda));

    // CloudFormation does not support tags on EventBridge rules in GovCloud.
    if (this.requiredString('cluster.aws.partition') !== AWS_PARTITION_GOVCLOUD) {
      this.addCommonTags(scheduleTriggerRule);
    }
  }

  // --- OAuth ------------------------------------------------------------------------------------

  buildOauth2Client(): void {
    const scopes = [
      `${this.moduleId}/read`,
      `${this.moduleId}/write`,
      `${this.context.config.moduleId(MODULE_CLUSTER_MANAGER)}/read`,
      // image validation creates its service user and hidden project (Accounts.CreateUser,
      // Projects.CreateProject); the cluster manager has no narrower scope for that
      `${this.context.config.moduleId(MODULE_CLUSTER_MANAGER)}/write`,
      'dcv-session-manager/sm_scope',
    ];
    const hasIdeaSigningKey = !isEmpty(this.context.config.getString(IDEA_SIGNING_KEY_ARN_KEY));

    if (this.userPool === undefined) {
      this.serviceTokenClient = buildLocalServiceClient(this.context, this.stack, {
        moduleId: this.moduleId,
        moduleName: MODULE_VIRTUAL_DESKTOP_CONTROLLER,
      });
      this.serviceTokenScopes = scopes;
      return;
    }

    const resourceServer = this.userPool.addResourceServer('resource-server', {
      identifier: this.moduleId,
      scopes: [
        new cognito.ResourceServerScope({ scopeName: 'read', scopeDescription: 'Allow Read Access' }),
        new cognito.ResourceServerScope({ scopeName: 'write', scopeDescription: 'Allow Write Access' }),
      ],
    });

    // DCV session manager external authentication.
    const sessionManagerResourceServer = this.userPool.addResourceServer(
      'dcv-session-manager-resource-server',
      {
        identifier: 'dcv-session-manager',
        scopes: [new cognito.ResourceServerScope({ scopeName: 'sm_scope', scopeDescription: 'sm_scope' })],
      },
    );

    const client = this.userPool.addClient(`${this.moduleId}-client`, {
      accessTokenValidity: Duration.hours(1),
      generateSecret: true,
      idTokenValidity: Duration.hours(1),
      oAuth: {
        flows: { clientCredentials: true },
        scopes: scopes.map((scope) => cognito.OAuthScope.custom(scope)),
      },
      refreshTokenValidity: Duration.days(30),
      userPoolClientName: this.moduleId,
    });
    client.node.addDependency(sessionManagerResourceServer);
    client.node.addDependency(resourceServer);

    // the client returns its own generated secret, so nothing has to read it back
    const clientSecret = (client.node.defaultChild as cognito.CfnUserPoolClient).attrClientSecret;

    this.oauth2ClientSecret = new OAuthClientIdAndSecret(
      this.context,
      this.moduleId,
      MODULE_VIRTUAL_DESKTOP_CONTROLLER,
      this.stack,
      client.userPoolClientId,
      clientSecret,
    );
    this.serviceTokenClient = buildServiceTokenClient(this.context, this.stack, {
      userPoolId: this.userPool.userPoolId,
      moduleId: this.moduleId,
      moduleName: MODULE_VIRTUAL_DESKTOP_CONTROLLER,
      scopes,
      resourceServers: [resourceServer, sessionManagerResourceServer],
      tokenApi: this.tokenApi,
    });
    if (this.serviceTokenClient === undefined && hasIdeaSigningKey) {
      this.serviceTokenClient = buildLocalServiceClient(this.context, this.stack, {
        moduleId: this.moduleId,
        moduleName: MODULE_VIRTUAL_DESKTOP_CONTROLLER,
      });
    }
    if (hasIdeaSigningKey) {
      this.serviceTokenScopes = scopes;
    }
  }

  // --- DCV host (VDI) ---------------------------------------------------------------------------

  buildDcvHostInfra(): void {
    // A customer-managed policy so the same base permissions can be attached to project roles.
    this.dcvHostPolicy = new ManagedPolicy(
      this.context,
      `${this.moduleId}-${COMPONENT_DCV_HOST}-policy`,
      this.stack,
      {
        managedPolicyName: `${this.clusterName}-${this.awsRegion}-${this.moduleId}-${COMPONENT_DCV_HOST}`,
        description: `Permissions assigned to virtual-desktop-${COMPONENT_DCV_HOST}`,
        policyTemplateName: 'virtual-desktop-dcv-host.yml',
      },
    );
    this.dcvHostRole = this.buildIamRole(
      `IAM role assigned to virtual-desktop-${COMPONENT_DCV_HOST}`,
      COMPONENT_DCV_HOST,
    );
    this.dcvHostRole.addManagedPolicy(this.dcvHostPolicy);
    this.dcvHostRole.grantPassRole(this.controllerTaskRole);

    this.dcvHostInstanceProfile = new InstanceProfile(
      this.context,
      `${this.moduleId}-${COMPONENT_DCV_HOST}-instance-profile`,
      this.stack,
      [this.dcvHostRole],
    );

    this.dcvHostSecurityGroup = new VirtualDesktopBastionAccessSecurityGroup(
      this.context,
      `${this.moduleId}-dcv-host-security-group`,
      this.stack,
      this.cluster.vpc,
      {
        bastionHostSecurityGroup: this.clusterSecurityGroup('bastion-host'),
        description: 'Security Group for DCV Host',
        directoryServiceAccess: true,
        componentName: 'DCV Host',
      },
    );
    this.dcvHostSecurityGroup.addIngressRule(ec2.SecurityGroup.fromSecurityGroupId(this.stack, 'terminal-cluster-manager-sg', this.context.config.getString('cluster-manager.security_group_id', undefined, { required: true }) as string), ec2.Port.tcp(22), 'Browser terminals from cluster-manager');
  }

  // --- DCV broker -------------------------------------------------------------------------------

  buildDcvBroker(): void {
    this.buildBrokerTargetGroups();
    const clientTargetGroupArn = (this.brokerTargetGroups[0] as elbv2.ApplicationTargetGroup).targetGroupArn;

    this.brokerEndpoints.push(new CustomResource(this.stack, 'dcv-broker-client-endpoint', {
      serviceToken: this.clusterEndpointsLambdaArn,
      properties: {
        endpoint_name: 'broker-client-endpoint',
        listener_arn: this.requiredString(
          'cluster.load_balancers.internal_alb.dcv_broker_client_listener_arn',
        ),
        priority: 0,
        default_action: true,
        actions: [{ Type: 'forward', TargetGroupArn: clientTargetGroupArn }],
      },
      resourceType: 'Custom::DcvBrokerClientEndpointInternal',
    }));

    const agentTargetGroupArn = (this.brokerTargetGroups[1] as elbv2.ApplicationTargetGroup).targetGroupArn;

    this.brokerEndpoints.push(new CustomResource(this.stack, 'dcv-broker-agent-endpoint', {
      serviceToken: this.clusterEndpointsLambdaArn,
      properties: {
        // The agent endpoint registers under the client endpoint's name; the name is the custom
        // resource's physical identity, so it stays as deployed.
        endpoint_name: 'broker-client-endpoint',
        listener_arn: this.requiredString(
          'cluster.load_balancers.internal_alb.dcv_broker_agent_listener_arn',
        ),
        priority: 0,
        default_action: true,
        actions: [{ Type: 'forward', TargetGroupArn: agentTargetGroupArn }],
      },
      resourceType: 'Custom::DcvBrokerAgentEndpointInternal',
    }));

    const gatewayTargetGroupArn = (this.brokerTargetGroups[2] as elbv2.ApplicationTargetGroup).targetGroupArn;

    this.brokerEndpoints.push(new CustomResource(this.stack, 'dcv-broker-gateway-endpoint', {
      serviceToken: this.clusterEndpointsLambdaArn,
      properties: {
        endpoint_name: 'broker-gateway-endpoint',
        listener_arn: this.requiredString(
          'cluster.load_balancers.internal_alb.dcv_broker_gateway_listener_arn',
        ),
        priority: 0,
        default_action: true,
        actions: [{ Type: 'forward', TargetGroupArn: gatewayTargetGroupArn }],
      },
      resourceType: 'Custom::DcvBrokerGatewayEndpointInternal',
    }));

    this.dcvBrokerSecurityGroup = new VirtualDesktopBrokerSecurityGroup(
      this.context,
      `${this.moduleId}-${COMPONENT_DCV_BROKER}-security-group`,
      this.stack,
      this.cluster.vpc,
      {
        bastionHostSecurityGroup: this.clusterSecurityGroup('bastion-host'),
        internalLoadBalancerSecurityGroup: this.clusterSecurityGroup('internal-load-balancer'),
        publicLoadbalancerSecurityGroup: this.clusterSecurityGroup('external-load-balancer'),
        description: 'Security Group for Virtual Desktop DCV Broker',
        componentName: 'DCV Broker',
      },
    );
    // The rule exists to reach a host. It goes when the last host does, not when routing moves.
    this.removeBastionHostIngressRule(this.dcvBrokerSecurityGroup);
  }

  // --- IAM --------------------------------------------------------------------------------------

  private buildIamRole(roleDescription: string, componentName: string, componentJinja?: string): Role {
    const ec2ManagedPolicies = this.getEc2InstanceManagedPolicies();

    const role = new Role(this.context, `${this.moduleId}-${componentName}-role`, this.stack, {
      description: roleDescription,
      assumedBy: ['ssm', 'ec2'],
      managedPolicies: ec2ManagedPolicies,
    });
    if (componentJinja === undefined) return role;
    role.attachInlinePolicy(
      new Policy(
        this.context,
        `${this.clusterName}-${this.moduleId}-${componentName}-policy`,
        this.stack,
        { policyTemplateName: componentJinja, vars: { role_arn: role.roleArn } },
      ),
    );
    return role;
  }

  // --- controller -------------------------------------------------------------------------------

  buildVirtualDesktopController(): void {
    const config = this.context.config;
    this.controllerSecurityGroup = new VirtualDesktopPublicLoadBalancerAccessSecurityGroup(
      this.context,
      `${this.moduleId}-${COMPONENT_CONTROLLER}-security-group`,
      this.stack,
      this.cluster.vpc,
      {
        bastionHostSecurityGroup: this.clusterSecurityGroup('bastion-host'),
        publicLoadbalancerSecurityGroup: this.clusterSecurityGroup('external-load-balancer'),
        description: 'Security Group for Virtual Desktop Controller',
        directoryServiceAccess: true,
        componentName: 'Virtual Desktop Controller',
      },
    );
    // The rule exists to reach a host. It goes when the last host does, not when routing moves.
    this.removeBastionHostIngressRule(this.controllerSecurityGroup);
    this.openSearchIngress = admitToOpenSearch(this.context, this.stack, this.controllerSecurityGroup, 'the desktop controller');

    this.buildControllerTargetGroups();
    const externalTargetGroupArn = (this.controllerTargetGroups[0] as elbv2.ApplicationTargetGroup).targetGroupArn;

    this.controllerEndpoints.push(new CustomResource(this.stack, 'controller-endpoint-ext', {
      serviceToken: this.clusterEndpointsLambdaArn,
      properties: {
        endpoint_name: `${this.moduleId}-controller-endpoint-ext`,
        listener_arn: this.requiredString('cluster.load_balancers.external_alb.https_listener_arn'),
        priority: requiredInt(config, 'virtual-desktop-controller.controller.endpoints.external.priority'),
        conditions: [
          {
            Field: 'path-pattern',
            Values: requiredList(
              this.context.config,
              'virtual-desktop-controller.controller.endpoints.external.path_patterns',
            ),
          },
        ],
        actions: [{ Type: 'forward', TargetGroupArn: externalTargetGroupArn }],
      },
      resourceType: 'Custom::ControllerEndpointExternal',
    }));

    const internalTargetGroupArn = (this.controllerTargetGroups[1] as elbv2.ApplicationTargetGroup).targetGroupArn;

    this.controllerEndpoints.push(new CustomResource(this.stack, 'controller-endpoint-int', {
      serviceToken: this.clusterEndpointsLambdaArn,
      properties: {
        endpoint_name: `${this.moduleId}-controller-endpoint-int`,
        listener_arn: this.requiredString('cluster.load_balancers.internal_alb.https_listener_arn'),
        priority: requiredInt(config, 'virtual-desktop-controller.controller.endpoints.internal.priority'),
        conditions: [
          {
            Field: 'path-pattern',
            Values: requiredList(
              this.context.config,
              'virtual-desktop-controller.controller.endpoints.internal.path_patterns',
            ),
          },
        ],
        actions: [{ Type: 'forward', TargetGroupArn: internalTargetGroupArn }],
      },
      resourceType: 'Custom::ControllerEndpointInternal',
    }));

    // Under the container flag these ARNs are the container target groups, which take IP targets,
    // so a retained group registers with nothing and stands idle until a rollback recreates its own.

  }

  // --- DCV connection gateway -------------------------------------------------------------------

  private buildDcvConnectionGatewayIdentity(): void {
    this.dcvConnectionGatewaySecurityGroup = new VirtualDesktopPublicLoadBalancerAccessSecurityGroup(
      this.context,
      `${this.moduleId}-${COMPONENT_DCV_CONNECTION_GATEWAY}-security-group`,
      this.stack,
      this.cluster.vpc,
      {
        bastionHostSecurityGroup: this.clusterSecurityGroup('bastion-host'),
        publicLoadbalancerSecurityGroup: this.clusterSecurityGroup('external-load-balancer'),
        description: 'Security Group for Virtual Desktop DCV Connection Gateway',
        directoryServiceAccess: false,
        componentName: 'DCV Connection Gateway',
      },
    );
    // The rule exists to reach a host. It goes when the last host does, not when routing moves.
    this.removeBastionHostIngressRule(this.dcvConnectionGatewaySecurityGroup);
  }

  private buildDcvConnectionGatewayNetworkInfrastructure(): void {
    const config = this.context.config;
    const isPublic = config.getBool('cluster.load_balancers.external_alb.public', true);
    const externalNlbSubnets = isPublic ? this.cluster.publicSubnets : this.cluster.privateSubnets;
    this.externalNlb = new elbv2.NetworkLoadBalancer(
      this.stack,
      `${this.clusterName}-${this.moduleId}-external-nlb`,
      {
        loadBalancerName: `${this.clusterName}-${this.moduleId}-external-nlb`,
        vpc: this.cluster.vpc,
        internetFacing: isPublic,
        crossZoneEnabled: true,
        vpcSubnets: { subnets: externalNlbSubnets },
      },
    );

    if (config.getBool('virtual-desktop-controller.external_nlb.access_logs', false)) {
      const accessLogDestination = lookupClusterS3Bucket(this.context, this.stack);
      this.externalNlb.logAccessLogs(
        accessLogDestination,
        `logs/${this.moduleId}/external-nlb-access-logs`,
      );
    }

    const quicSupported = requiredBool(config, 'virtual-desktop-controller.dcv_session.quic_support');
    const protocol = quicSupported ? elbv2.Protocol.TCP_UDP : elbv2.Protocol.TCP;
    // TN: TCP network. TUN: TCP + UDP network.
    const tgSuffix = quicSupported ? 'TUN' : 'TN';

    let dcvConnectionGatewayTargetGroup: elbv2.NetworkTargetGroup;

    // The task is an IP target, so it cannot share the host group's target group, whose target
    // type is fixed at creation. The name differs as well: the two groups exist together for the
    // moment the change set creates one before it deletes the other.
    dcvConnectionGatewayTargetGroup = new elbv2.NetworkTargetGroup(
      this.stack,
      'dcv-connection-gateway-ecs-target-group-nlb',
      {
        port: 8443,
        protocol,
        targetType: elbv2.TargetType.IP,
        // The gateway group admits internet clients by the cluster prefix lists, so it has to see
        // their address rather than the load balancer's, which the VPC rule admits.
        // shortcut: TCP only; a TCP_UDP group is left at the load balancer default, prove on a QUIC cluster before setting it there.
        ...(protocol === elbv2.Protocol.TCP ? { preserveClientIp: true } : {}),
        vpc: this.cluster.vpc,
        targetGroupName: this.getTargetGroupName(`gw-ecs-${tgSuffix}`),
        healthCheck: { port: '8989', protocol: elbv2.Protocol.TCP, interval: Duration.seconds(5), timeout: Duration.seconds(4), healthyThresholdCount: 2, unhealthyThresholdCount: 2 },
        // The NLB resets a draining DCV connection at the end of the drain, so a longer drain
        // only delays the client's reconnect to a gateway that is already healthy.
        deregistrationDelay: Duration.seconds(CONTAINER_STOP_SECONDS),
        connectionTermination: true,
      },
    );
    dcvConnectionGatewayTargetGroup.setAttribute('stickiness.enabled', 'true');
    dcvConnectionGatewayTargetGroup.setAttribute('stickiness.type', 'source_ip');

    new elbv2.NetworkListener(this.externalNlb, 'dcv-connection-gateway-nlb-listener', {
      loadBalancer: this.externalNlb,
      protocol,
      port: 443,
      defaultAction: elbv2.NetworkListenerAction.forward([dcvConnectionGatewayTargetGroup]),
    });

    this.dcvConnectionGatewaySecurityGroup.addIngressRule(
      ec2.Peer.ipv4(this.cluster.vpc.vpcCidrBlock),
      ec2.Port.tcp(8989),
      'Allow TCP traffic access for HealthCheck to DCV Connection Gateway',
    );

    const clusterPrefixListId = this.requiredString('cluster.network.cluster_prefix_list_id');
    this.dcvConnectionGatewaySecurityGroup.addIngressRule(
      ec2.Peer.prefixList(clusterPrefixListId),
      ec2.Port.allTraffic(),
      'Allow all Traffic access from Cluster Prefix List to DCV Connection Gateway',
    );

    // The target group sees client addresses, so a desktop or host in a private subnet that opens
    // a session through the public load balancer arrives from a NAT gateway's address. The portal's
    // public load balancer admits the same addresses (ExternalLoadBalancerSecurityGroup).
    // shortcut: an existing VPC publishes no NAT addresses, as for the portal; add them to a prefix list there.
    for (const address of config.getList<string>('cluster.network.nat_gateway_ips', [])) {
      if (isEmpty(address)) continue;
      for (const port of quicSupported ? [ec2.Port.tcp(8443), ec2.Port.udp(8443)] : [ec2.Port.tcp(8443)]) {
        this.dcvConnectionGatewaySecurityGroup.addIngressRule(
          ec2.Peer.ipv4(`${address}/32`),
          port,
          'Allow the cluster NAT gateways to DCV Connection Gateway',
        );
      }
    }

    for (const prefixListId of config.getList<string>('cluster.network.prefix_list_ids', [])) {
      this.dcvConnectionGatewaySecurityGroup.addIngressRule(
        ec2.Peer.prefixList(prefixListId),
        ec2.Port.allTraffic(),
        'Allow all traffic access from Prefix List to DCV Connection Gateway',
      );
    }

    this.brokerListenerRules = this.admitToBrokerListeners();
    this.buildDcvConnectionGatewayService(dcvConnectionGatewayTargetGroup);

  }

  /**
   * The internal load balancer's broker client and gateway listeners admit only the controller and
   * the gateway. The rules live here, with the groups they name. Their ids are published as
   * `dcv_broker.listener_ingress_rules`, which the cluster stack waits for before it drops its
   * VPC-wide rule (`brokerListenerRulesDeployed` in cluster.ts).
   */
  private admitToBrokerListeners(): ec2.CfnSecurityGroupIngress[] {
    const internalLoadBalancerGroupId = this.clusterSecurityGroup('internal-load-balancer').securityGroupId;
    return ([
      ['broker-client-listener-ingress', this.controllerSecurityGroup, this.brokerClientCommunicationPort, 'the desktop controller'],
      ['broker-gateway-listener-ingress', this.dcvConnectionGatewaySecurityGroup, this.brokerGatewayCommunicationPort, 'the DCV connection gateway'],
    ] as const).map(([id, source, port, who]) => new ec2.CfnSecurityGroupIngress(this.stack, id, {
      groupId: internalLoadBalancerGroupId,
      sourceSecurityGroupId: source.securityGroupId,
      ipProtocol: 'tcp',
      fromPort: port,
      toPort: port,
      description: `Allow HTTPS from ${who} to the DCV broker listener`,
    }));
  }

  /**
   * The internal load balancer's certificate (the self-signed one the cluster stack issues, or the
   * operator's), handed to a task as `IDEA_INTERNAL_ALB_CERTIFICATE_PEM` so its clients can verify
   * the broker endpoint instead of skipping verification (the controller's broker client, the
   * gateway's resolver). The public part only; the key stays with the load balancer.
   */
  private internalAlbCertificate(executionRole: iam.IRole, component: string): ecs.Secret {
    const arn = this.requiredString('cluster.load_balancers.internal_alb.certificates.certificate_secret_arn');
    grantInjectedSecret(this.containerScope, executionRole, arn);
    return ecs.Secret.fromSecretsManager(
      secretsmanager.Secret.fromSecretCompleteArn(this.stack, `${component}-internal-alb-certificate-secret`, arn),
    );
  }

  /**
   * The certificate pair the gateway serves. The rows hold the operator's certificate when one is
   * provided and the pair the deploy tool generated or adopted when not, so both cases read the
   * same two keys.
   */
  private dcvConnectionGatewayCertificateSecretArns(): { certificate: string; privateKey: string } {
    const prefix = 'virtual-desktop-controller.dcv_connection_gateway.certificate';
    return {
      certificate: this.requiredString(`${prefix}.certificate_secret_arn`),
      privateKey: this.requiredString(`${prefix}.private_key_secret_arn`),
    };
  }

  /**
   * The gateway container service.
   *
   * A service may not name a target group that has no load balancer, and the load balancer is
   * created here, so the service is too. What it needs from the container stack it reads from the
   * settings that stack published: the cluster, the capacity provider, the image and the processor
   * architecture. It runs in the gateway host security group, so it holds the network position the
   * host holds, and it reads the certificate pair the host reads at boot.
   *
   * The gateway is a proxy. It mounts no shared storage and reads no application settings, so the
   * task carries only what its role script consumes.
   */
  private buildDcvConnectionGatewayService(targetGroup: elbv2.NetworkTargetGroup): void {
    const scope = this.containerScope;
    // The role script and the gateway binary call no AWS API: the certificate pair is injected by
    // the execution role, which also writes the logs.
    const taskRole = buildManagedOnlyTaskRole(scope, {
      constructId: 'dcv-connection-gateway-task-role',
      name: `${this.moduleId}-${COMPONENT_DCV_CONNECTION_GATEWAY}-task-role`,
      description: `IAM role assigned to the virtual-desktop-${COMPONENT_DCV_CONNECTION_GATEWAY} task`,
      // no instance managed policies: command sessions use the policy CDK writes for them
      managedPolicyArns: [],
    });
    const executionRole = buildExecutionRole(
      scope,
      'dcv-connection-gateway-task-execution-role',
      `${this.moduleId}-${COMPONENT_DCV_CONNECTION_GATEWAY}-task-execution-role`,
    );
    const taskDefinition = buildTaskDefinition(scope, 'dcv-connection-gateway-task-definition', {
      executionRole,
      taskRole,
    });

    // Agent-created on every cluster with hosts, and adopted by the container stack before this
    // stack deploys, so it is written to by name.
    const logGroupName = `/${this.clusterName}/${this.moduleId}/dcv-connection-gateway`;
    const certificateSecrets = this.dcvConnectionGatewayCertificateSecretArns();
    grantInjectedSecret(scope, executionRole, certificateSecrets.certificate);
    grantInjectedSecret(scope, executionRole, certificateSecrets.privateKey);
    const internalCertificate = this.internalAlbCertificate(executionRole, 'dcv-connection-gateway');
    const gatewayMemory = requiredEcsInt(scope, 'ecs.tasks.dcv-gateway.memory');
    const scratch = scratchLinuxParameters(
      this.stack,
      'dcv-connection-gateway-linux-parameters',
      [
        { containerPath: '/tmp', sizeMiB: 64 },
        { containerPath: '/run', sizeMiB: 16 },
        { containerPath: '/etc/dcv-connection-gateway', sizeMiB: 16 },
        { containerPath: '/var/log/nginx', sizeMiB: 64 },
        { containerPath: '/var/lib/nginx/tmp', sizeMiB: 64 },
      ],
      true,
    );
    const container = taskDefinition.addContainer('dcv-connection-gateway-container', {
      ...applicationContainerSettings('dcv-gateway'),
      cpu: requiredEcsInt(scope, 'ecs.tasks.dcv-gateway.cpu'),
      dockerLabels: dockerLabels(scope, 'dcv-gateway'),
      environment: {
        AWS_DEFAULT_REGION: this.awsRegion,
        IDEA_CLUSTER_NAME: this.clusterName,
        IDEA_CONTAINER_ROLE: 'dcv-gateway',
        // The gateway binary runs by exec and installs no SIGTERM handler.
        ...STOP_SIGNAL_ENVIRONMENT,
        IDEA_INTERNAL_ALB_ENDPOINT: `https://${this.requiredString(
          'cluster.load_balancers.internal_alb.load_balancer_dns_name',
        )}`,
      },
      linuxParameters: scratch.linuxParameters,
      image: containerImage(scope),
      logging: adoptedLogDriver(scope, 'dcv-connection-gateway-log-group', logGroupName, STREAM_PREFIX_GATEWAY),
      memoryReservationMiB: gatewayMemory,
      memoryLimitMiB: gatewayMemory + scratch.totalMiB,
      readonlyRootFilesystem: true,
      secrets: {
        DCV_GATEWAY_CERT_PEM: ecs.Secret.fromSecretsManager(
          secretsmanager.Secret.fromSecretCompleteArn(
            this.stack,
            'dcv-connection-gateway-certificate-secret',
            certificateSecrets.certificate,
          ),
        ),
        IDEA_INTERNAL_ALB_CERTIFICATE_PEM: internalCertificate,
        DCV_GATEWAY_KEY_PEM: ecs.Secret.fromSecretsManager(
          secretsmanager.Secret.fromSecretCompleteArn(
            this.stack,
            'dcv-connection-gateway-private-key-secret',
            certificateSecrets.privateKey,
          ),
        ),
      },
    });
    // The gateway serves both stream protocols on 8443, but a container port may appear in only
    // one mapping. Under `awsvpc` the task owns its network interface and the mapping does not
    // filter traffic, so one mapping publishes the port and the security group admits each
    // protocol. The health port 8989 is separate and unaffected.
    container.addPortMappings({ containerPort: 8443, protocol: ecs.Protocol.TCP });
    taskDefinition.addVolume({ name: 'gateway-logs' });
    container.addMountPoints({
      containerPath: GATEWAY_LOG_DIRECTORY,
      readOnly: false,
      sourceVolume: 'gateway-logs',
    });
    // The awslogs driver carries stdout only; the sidecar follows the gateway's files.
    addLogTailContainer(scope, taskDefinition, {
      containerId: 'dcv-connection-gateway-file-logs',
      directories: [GATEWAY_LOG_DIRECTORY],
      logGroupName,
      logGroupConstructId: 'dcv-connection-gateway-file-log-group',
      streamPrefix: STREAM_PREFIX_GATEWAY,
      sourceVolume: 'gateway-logs',
      containerPath: GATEWAY_LOG_DIRECTORY,
      readOnly: true,
    });

    const service = buildEc2Service(scope, {
      constructId: 'dcv-connection-gateway-service',
      serviceName: this.componentServiceName(COMPONENT_DCV_CONNECTION_GATEWAY),
      taskDefinition,
      desiredCount: requiredEcsInt(scope, 'ecs.tasks.dcv-gateway.desired'),
      securityGroups: [this.dcvConnectionGatewaySecurityGroup],
      healthCheckGracePeriod: healthCheckGrace('dcv-gateway'),
      dependencies: [taskRole, executionRole],
    });
    // Attaching also makes the service depend on the listener, which is what gives the target
    // group its load balancer: a service may not name a target group that has none.
    service.attachToNetworkTargetGroup(targetGroup);
    this.dcvConnectionGatewayService = service;
  }

  /**
   * The deploy tool generates this pair now (`src/cli/certificates.ts`) and publishes the two ARNs
   * as settings rows. The resource stays for one release so a cluster that has it can update it in
   * place to the Node handler, and it carries `Retain` so nothing here can destroy the pair the
   * running gateway is serving. Remove it in the release after this one, once every cluster has
   * deployed this one.
   */
  private buildSelfSignedCertForDcvConnectionGateway(): void {
    const selfSignedCertificateLambdaArn = this.requiredString(
      'cluster.self_signed_certificate_lambda_arn',
    );
    this.dcvConnectionGatewaySelfSignedCert = new CustomResource(
      this.stack,
      `${this.clusterName}-${this.moduleId}-external-cert-${COMPONENT_DCV_CONNECTION_GATEWAY}`,
      {
        serviceToken: selfSignedCertificateLambdaArn,
        properties: {
          domain_name: `${this.moduleId}.${this.clusterName}.idea.default`,
          certificate_name: `${this.clusterName}-${this.moduleId}-${COMPONENT_DCV_CONNECTION_GATEWAY}-certificate`,
          create_acm_certificate: false,
          kms_key_id: this.context.config.getString('cluster.secretsmanager.kms_key_id'),
          tags: {
            Name: `${this.clusterName}-${this.moduleId}-${COMPONENT_DCV_CONNECTION_GATEWAY} Self Signed Certificate`,
            'idea:ClusterName': this.clusterName,
            'idea:ModuleName': MODULE_VIRTUAL_DESKTOP_CONTROLLER,
          },
        },
        removalPolicy: RemovalPolicy.RETAIN,
        resourceType: 'Custom::SelfSignedCertificateConnectionGateway',
      },
    );
  }

  buildDcvConnectionGateway(): void {
    const externalCertificateProvided = requiredBool(
      this.context.config,
      'virtual-desktop-controller.dcv_connection_gateway.certificate.provided',
    );
    if (!externalCertificateProvided) {
      this.buildSelfSignedCertForDcvConnectionGateway();
    }

    this.buildDcvConnectionGatewayIdentity();
    this.buildDcvConnectionGatewayNetworkInfrastructure();
  }

  // --- backups ----------------------------------------------------------------------------------

  buildBackups(): void {
    // A boolean `false` renders as `False`, a non-empty string that passes this guard.
    const clusterBackupsEnabled = this.context.config.getString('cluster.backups.enabled');
    if (!clusterBackupsEnabled) return;

    const vdiHostBackupEnabled = this.context.config.getBool(
      'virtual-desktop-controller.vdi_host_backup.enabled',
      false,
    );
    if (!vdiHostBackupEnabled) return;

    const backupRole = lookupBackupRole(this.context, this.stack);
    const backupVault = lookupClusterBackupVault(this.context, this.stack);

    const backupPlanConfig = this.context.config.getConfig(
      'virtual-desktop-controller.vdi_host_backup.backup_plan',
    );

    this.backupPlan = new BackupPlan(this.stack, {
      backupPlanName: `${this.clusterName}-${this.moduleId}`,
      backupPlanConfig,
      backupVault,
      backupRole,
    });
  }

  // --- cluster settings -------------------------------------------------------------------------

  buildClusterSettings(): void {
    const config = this.context.config;
    const clusterSettings: Record<string, unknown> = {
      // The service's own OpenSearch rule, written once the rule exists: an analytics upgrade that
      // drops the VPC-wide rule checks for it (deployment-helper refuseAnalyticsAheadOfServices).
      ...(this.openSearchIngress === undefined ? {} : { opensearch_ingress_rule: this.openSearchIngress.ref }),
      deployment_id: this.deploymentId,
      ...(this.oauth2ClientSecret === undefined
        ? {}
        : {
            client_id: this.oauth2ClientSecret.clientId.ref,
            client_secret: this.oauth2ClientSecret.clientSecret.ref,
          }),
      ...serviceTokenSettings(
        this.serviceTokenClient,
        this.userPool === undefined ? undefined : this.tokenApi,
        this.serviceTokenScopes,
      ),
      dcv_host_security_group_id: this.dcvHostSecurityGroup.securityGroupId,
      dcv_host_role_arn: this.dcvHostRole.roleArn,
      dcv_host_role_name: this.dcvHostRole.roleName,
      dcv_host_role_id: this.dcvHostRole.roleId,
      dcv_host_policy_arn: this.dcvHostPolicy.managedPolicyArn,
      // The controller authenticates queue messages by the sender's role id, including its own
      // and the broker's. Under containers those senders are the task roles.
      dcv_broker_role_id: this.dcvBrokerTaskRole.roleId,
      scheduled_event_transformer_lambda_role_arn: this.scheduledEventTransformerLambdaRole.roleArn,
      scheduled_event_transformer_lambda_role_name: this.scheduledEventTransformerLambdaRole.roleName,
      scheduled_event_transformer_lambda_role_id: this.scheduledEventTransformerLambdaRole.roleId,
      dcv_host_instance_profile_arn: instanceProfileArn(this.context, this.dcvHostInstanceProfile.ref),
      ssm_commands_sns_topic_arn: this.ssmCommandsSnsTopic.topicArn,
      ssm_commands_sns_topic_name: this.ssmCommandsSnsTopic.topicName,
      ssm_commands_pass_role_arn: this.ssmCommandPassRole.roleArn,
      ssm_commands_pass_role_id: this.ssmCommandPassRole.roleId,
      ssm_commands_pass_role_name: this.ssmCommandPassRole.roleName,
      controller_iam_role_id: this.controllerTaskRole.roleId,
      events_sqs_queue_url: this.eventSqsQueue.queueUrl,
      events_sqs_queue_arn: this.eventSqsQueue.queueArn,
      controller_sqs_queue_url: this.controllerSqsQueue.queueUrl,
      controller_sqs_queue_arn: this.controllerSqsQueue.queueArn,
      'external_nlb.load_balancer_dns_name': this.externalNlb.loadBalancerDnsName,
      // Written once the rules exist (the references order it after them) and removed again by a
      // rollback, whose update carries the old settings: the cluster stack reads it as the proof
      // that the controller and gateway hold their own way to the broker.
      'dcv_broker.listener_ingress_rules': this.brokerListenerRules.map((rule) => rule.ref),
      // Literals under the container flag: each service has to start after this resource, because
      // its application reads its own rows from it, so this resource must not reference a service.
      'controller.asg_name': this.componentServiceName(COMPONENT_CONTROLLER),
      'controller.asg_arn': serviceArn(this.containerScope, this.componentServiceName(COMPONENT_CONTROLLER)),
      'dcv_broker.asg_name': this.componentServiceName(COMPONENT_DCV_BROKER),
      'dcv_broker.asg_arn': serviceArn(this.containerScope, this.componentServiceName(COMPONENT_DCV_BROKER)),
      'dcv_connection_gateway.asg_name': this.componentServiceName(COMPONENT_DCV_CONNECTION_GATEWAY),
      'dcv_connection_gateway.asg_arn': serviceArn(this.containerScope, this.componentServiceName(COMPONENT_DCV_CONNECTION_GATEWAY)),
    };

    if (
      !config.getBool('virtual-desktop-controller.dcv_connection_gateway.certificate.provided', false)
    ) {
      const certificateSecrets = this.dcvConnectionGatewayCertificateSecretArns();
      clusterSettings['dcv_connection_gateway.certificate.certificate_secret_arn'] = certificateSecrets.certificate;
      clusterSettings['dcv_connection_gateway.certificate.private_key_secret_arn'] = certificateSecrets.privateKey;
    } else {
      clusterSettings['dcv_connection_gateway.certificate.provided'] = this.requiredString(
        'virtual-desktop-controller.dcv_connection_gateway.certificate.provided',
      );
      clusterSettings['dcv_connection_gateway.certificate.certificate_secret_arn'] =
        this.requiredString(
          'virtual-desktop-controller.dcv_connection_gateway.certificate.certificate_secret_arn',
        );
      clusterSettings['dcv_connection_gateway.certificate.private_key_secret_arn'] =
        this.requiredString(
          'virtual-desktop-controller.dcv_connection_gateway.certificate.private_key_secret_arn',
        );
      clusterSettings['dcv_connection_gateway.certificate.custom_dns_name'] = this.requiredString(
        'virtual-desktop-controller.dcv_connection_gateway.certificate.custom_dns_name',
      );
    }

    if (this.backupPlan !== undefined) {
      clusterSettings['vdi_host_backup.backup_plan.arn'] = this.backupPlan.getBackupPlanArn();
    }

    // The AD automation agent verifies a controller task's delete requests by the task role
    // session and the service the task belongs to, as the bastion's join is verified.
    if (this.controllerTaskRole !== undefined) {
      clusterSettings['task_role_id'] = (this.controllerTaskRole.node.defaultChild as iam.CfnRole).attrRoleId;
      clusterSettings['service_name'] = this.componentServiceName(COMPONENT_CONTROLLER);
    }

    // The controller's iam:PassRole for project roles is granted at deploy time when bedrock is
    // enabled, so the setting is written under the same gate and the web portal can tell a
    // redeploy is owed.
    const clusterManagerModuleId = config.moduleId(MODULE_CLUSTER_MANAGER);
    if (config.getBool(`${clusterManagerModuleId}.bedrock.enabled`, false)) {
      clusterSettings['bedrock.project_pass_role_arn'] = this.arnBuilder.getProjectRoleArn();
    }

    const settings = this.updateClusterSettings(clusterSettings);
    // Each task reads `client_id`, `client_secret` and the rest of this module's rows at boot, so
    // none of them may start before they are written.
    for (const service of [this.controllerService, this.dcvBrokerService, this.dcvConnectionGatewayService]) {
      service?.node.addDependency(settings);
    }
  }
}

export async function buildStack(props: StackBuildProps): Promise<void> {
  const removingPool = String(props.app.node.tryGetContext(REMOVE_USER_POOL_CONTEXT) ?? '') === 'true';
  const tokenApi = !removingPool && hasUserPool(props.ctx.config)
    ? await serviceTokenApi(props.ctx, props.app)
    : false;
  new VirtualDesktopControllerStack(props, tokenApi);
}
