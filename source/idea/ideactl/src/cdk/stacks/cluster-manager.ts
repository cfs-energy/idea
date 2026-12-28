/**
 * Nothing is exported and nothing is imported through CloudFormation: every cross-stack value is
 * a literal read out of the cluster config at synth time, and the stack hands its own values back
 * through the `Custom::ClusterSettings` resource at the end. The four `AWS::IAM::Policy`
 * resources take CDK's default `PolicyName`, which is the logical id, so the construct ids are
 * load bearing twice over.
 *
 * The bedrock block (managed policy, two custom resources with their lambdas, the delivery role)
 * is gated on `cluster-manager.bedrock.enabled`.
 *
 * The stack runs the cluster-manager as a task on the container
 * stack's capacity. The task is built here because the application reads this module's own
 * settings rows at boot, so it must not start before this stack has written them.
 */

import { Aws, CustomResource, Duration, Fn } from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

import { ArnBuilder } from '../../config/arn-builder.ts';
import { REMOVE_USER_POOL_CONTEXT, hasUserPool } from '../../config/user-pool-access.ts';
import type { StackBuildProps } from '../app.ts';
import { IdeaBaseStack } from '../base-stack.ts';
import { IdeaCodeAsset } from '../code-asset.ts';
import { openSearchTaskStatement } from '../constructs/analytics.ts';
import { acknowledgeForScan, addCommonTags, addNagSuppression, kmsKeyArn } from '../constructs/base.ts';
import {
  CustomResourceProvider,
  LOG_RETENTION_DAYS,
  ManagedPolicy,
  Policy,
  Role,
  SQSQueue,
} from '../constructs/common.ts';
import {
  STREAM_PREFIX_APPLICATION,
  addStorageMounts,
  adoptedLogDriver,
  applicationContainerSettings,
  applicationTargetGroup,
  attachApplicationFileLogs,
  buildEc2Service,
  buildExecutionRole,
  buildTaskDefinition,
  commonEnvironment,
  containerImage,
  dockerLabels,
  ecsTasksPrincipal,
  grantInjectedSecret,
  healthCheckGrace,
  roleSizing,
  scratchLinuxParameters,
  serviceArn,
  taskRoleName,
  type ContainerScope,
} from '../constructs/container.ts';
import { OAuthClientIdAndSecret } from '../constructs/directory-service.ts';
import {
  ExistingSocaCluster
} from '../constructs/existing-resources.ts';
import { admitToOpenSearch, WebPortalSecurityGroup } from '../constructs/network.ts';
import { renderPolicy } from '../policy.ts';

const MODULE_CLUSTER_MANAGER = 'cluster-manager';
/** `constants.SQS_MAX_RECEIVE_COUNT_CLUSTER_TASKS` / `SQS_MAX_RECEIVE_COUNT_NOTIFICATIONS`. */
const SQS_MAX_RECEIVE_COUNT_CLUSTER_TASKS = 16;
// The SQS default, set so it cannot move unseen: cluster-manager deletes a password secret whose
// task was lost once the secret is 9 days old (STRAY_PASSWORD_SECRET_SECONDS in accounts_service.py):
// twice this, since a message moved into the password lane is sent again, plus a day. That is safe
// only while no message outlives it. Raise that bound before raising this.
const CLUSTER_TASKS_RETENTION_DAYS = 4;
const SQS_MAX_RECEIVE_COUNT_NOTIFICATIONS = 3;
/** `constants.SQS_VISIBILITY_TASKS` / `SQS_VISIBILITY_NOTIFICATIONS`. */
const SQS_VISIBILITY_SECONDS = 30;

export class ClusterManagerStack extends IdeaBaseStack {
  readonly cluster: ExistingSocaCluster;
  readonly arnBuilder: ArnBuilder;
  readonly userPool: cognito.IUserPool | undefined;

  oauth2ClientSecret: OAuthClientIdAndSecret | undefined;
  jwtSigningSecret!: secretsmanager.CfnSecret;
  terminalCA!: secretsmanager.CfnSecret;
  clusterTasksSqsQueue!: SQSQueue;
  notificationsSqsQueue!: SQSQueue;
  projectRoleBoundary: ManagedPolicy | undefined;
  bedrockInvocationLogGroupName: string | undefined;
  bedrockInvocationLogRole: Role | undefined;
  clusterManagerSecurityGroup!: WebPortalSecurityGroup;
  /** The rule that admits this service to OpenSearch, when the cluster has analytics. */
  openSearchIngress: ec2.CfnSecurityGroupIngress | undefined;
  webPortalEndpoint!: CustomResource;
  externalEndpoint!: CustomResource;
  internalEndpoint!: CustomResource;
  /** The ECS service: the cluster-manager task service and its target groups. */
  containerService: ecs.Ec2Service | undefined;
  private containerTargetGroups: elbv2.ApplicationTargetGroup[] = [];

  constructor(props: StackBuildProps) {
    super({
      scope: props.app,
      ctx: props.ctx,
      moduleName: props.moduleName,
      deploymentId: props.deploymentId,
      terminationProtection: props.terminationProtection,
      env: props.env,
    });
    this.cluster = new ExistingSocaCluster(this.context, this.stack);
    this.arnBuilder = new ArnBuilder(this.context.config);

    const removingPool = String(this.stack.node.tryGetContext(REMOVE_USER_POOL_CONTEXT) ?? '') === 'true';
    if (!removingPool && hasUserPool(this.context.config)) {
      this.userPool = this.lookupUserPool();
      this.buildOauth2Client(this.userPool);
      this.buildAccessControlGroups(this.userPool);
    }

    this.buildJwtSigningSecret();
    this.buildSqsQueues();
    this.buildTerminalCA();
    this.buildProjectRoleBoundary();
    this.buildBedrockInvocationLogging();
    this.buildSecurityGroups();

    this.buildContainerTargetGroups();
    this.buildEndpoints();
    this.buildContainerService();
    this.buildClusterSettings();
    this.containerService?.node.addDependency(this.terminalCA);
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

  /** The service name, fixed so the settings resource can publish it without a reference. */
  private get containerServiceName(): string {
    return `${this.clusterName}-${this.moduleId}`;
  }

  buildOauth2Client(userPool: cognito.IUserPool): void {
    const resourceServer = userPool.addResourceServer('resource-server', {
      identifier: this.moduleId,
      scopes: [
        new cognito.ResourceServerScope({ scopeName: 'read', scopeDescription: 'Allow Read Access' }),
        new cognito.ResourceServerScope({ scopeName: 'write', scopeDescription: 'Allow Write Access' }),
      ],
    });

    const refreshTokenValidityHours = this.context.config.getInt(
      'cluster-manager.oauth2_client.refresh_token_validity_hours',
      24,
    );
    const client = userPool.addClient(`${this.moduleId}-client`, {
      accessTokenValidity: Duration.hours(1),
      authFlows: { adminUserPassword: true },
      generateSecret: true,
      idTokenValidity: Duration.hours(1),
      oAuth: {
        flows: { clientCredentials: true },
        scopes: [
          cognito.OAuthScope.custom(`${this.moduleId}/read`),
          cognito.OAuthScope.custom(`${this.moduleId}/write`),
        ],
      },
      refreshTokenValidity: Duration.hours(refreshTokenValidityHours),
      userPoolClientName: this.moduleId,
    });
    client.node.addDependency(resourceServer);

    // the client returns its own generated secret, so nothing has to read it back
    const clientSecret = (client.node.defaultChild as cognito.CfnUserPoolClient).attrClientSecret;

    this.oauth2ClientSecret = new OAuthClientIdAndSecret(
      this.context,
      this.moduleId,
      MODULE_CLUSTER_MANAGER,
      this.stack,
      client.userPoolClientId,
      clientSecret,
    );
  }

  /**
   * Signs the temporary file-download tokens. An L1 with no removal policy: regenerating it
   * invalidates every outstanding signed download URL.
   */
  buildJwtSigningSecret(): void {
    const kmsKeyId = this.context.config.getString('cluster.secretsmanager.kms_key_id');
    this.jwtSigningSecret = new secretsmanager.CfnSecret(
      this.stack,
      `${this.moduleId}-jwt-signing-secret`,
      {
        name: `${this.clusterName}-${this.moduleId}-jwt-signing-secret`,
        description: `JWT signing secret for ${this.moduleId} secure file downloads`,
        generateSecretString: {
          secretStringTemplate: '{}',
          generateStringKey: 'secret',
          excludeCharacters: ' "\'\\/`',
          includeSpace: false,
          passwordLength: 64,
          requireEachIncludedType: false,
        },
        kmsKeyId: kmsKeyId === undefined ? undefined : kmsKeyArn(this.context, kmsKeyId),
        tags: [
          { key: 'idea:ClusterName', value: this.clusterName },
          { key: 'idea:ModuleName', value: this.moduleId },
          { key: 'idea:SecretType', value: 'jwt-signing' },
          { key: 'idea:Purpose', value: 'file-download-authentication' },
        ],
      },
    );
    // cdk-nag raises AwsSolutions-SMG4 here (no rotation schedule). No deployed template carries a
    // suppression for it and the template stays that way, so the scan alone is told why.
    acknowledgeForScan(this.jwtSigningSecret, [
      { rule_id: 'AwsSolutions-SMG4', reason: 'The signing key is rotated by redeploying the module; Secrets Manager rotation would invalidate live tokens.' },
    ]);
  }

  buildSqsQueues(): void {
    const kmsKeyId = this.context.config.getString('cluster.sqs.kms_key_id');

    const clusterTasksDlq = new SQSQueue(this.context, 'cluster-tasks-sqs-queue-dlq', this.stack, {
      queueName: `${this.clusterName}-${this.moduleId}-tasks-dlq.fifo`,
      fifo: true,
      contentBasedDeduplication: true,
      encryptionMasterKey: kmsKeyId,
      isDeadLetterQueue: true,
    });
    this.clusterTasksSqsQueue = new SQSQueue(this.context, 'cluster-tasks-sqs-queue', this.stack, {
      queueName: `${this.clusterName}-${this.moduleId}-tasks.fifo`,
      fifo: true,
      contentBasedDeduplication: true,
      encryptionMasterKey: kmsKeyId,
      visibilityTimeout: Duration.seconds(SQS_VISIBILITY_SECONDS),
      retentionPeriod: Duration.days(CLUSTER_TASKS_RETENTION_DAYS),
      deadLetterQueue: { maxReceiveCount: SQS_MAX_RECEIVE_COUNT_CLUSTER_TASKS, queue: clusterTasksDlq },
    });
    // Both queues use the module name for their `Name` tag.
    this.addCommonTags(this.clusterTasksSqsQueue);
    this.addCommonTags(clusterTasksDlq);

    const notificationsDlq = new SQSQueue(this.context, 'notifications-sqs-queue-dlq', this.stack, {
      queueName: `${this.clusterName}-${this.moduleId}-notifications-dlq.fifo`,
      fifo: true,
      contentBasedDeduplication: true,
      encryptionMasterKey: kmsKeyId,
      isDeadLetterQueue: true,
    });
    this.notificationsSqsQueue = new SQSQueue(this.context, 'notifications-sqs-queue', this.stack, {
      queueName: `${this.clusterName}-${this.moduleId}-notifications.fifo`,
      fifo: true,
      contentBasedDeduplication: true,
      encryptionMasterKey: kmsKeyId,
      visibilityTimeout: Duration.seconds(SQS_VISIBILITY_SECONDS),
      deadLetterQueue: { maxReceiveCount: SQS_MAX_RECEIVE_COUNT_NOTIFICATIONS, queue: notificationsDlq },
    });
    this.addCommonTags(this.notificationsSqsQueue);
    this.addCommonTags(notificationsDlq);
  }

  buildTerminalCA(): void {
    const kmsKeyId = this.context.config.getString('cluster.secretsmanager.kms_key_id');
    const secret = this.terminalCA = new secretsmanager.CfnSecret(this.stack, 'terminal-user-ca', {
      name: `${this.clusterName}-${this.moduleId}-terminal-ca`,
      description: 'OpenSSH user CA for browser terminals', secretString: '{"schema":1}',
      kmsKeyId: kmsKeyId ? kmsKeyArn(this.context, kmsKeyId) : undefined,
      tags: [{ key: 'idea:ClusterName', value: this.clusterName }, { key: 'idea:ModuleName', value: this.moduleId }],
    });
    const signer = this.stack.formatArn({ service: 'iam', region: '', resource: 'role', resourceName: taskRoleName(this.containerScope, `${this.moduleId}-task-role`) });
    // The synthesizer's role ARN keeps CloudFormation placeholders such as ${AWS::Partition}, which
    // only Fn::Sub resolves; as a literal it matches no principal and the policy locks CloudFormation out.
    const cfnExecRole = this.stack.synthesizer.cloudFormationExecutionRole;
    if (cfnExecRole === undefined) throw new Error('the terminal CA policy needs the CloudFormation execution role of the stack synthesizer');
    new secretsmanager.CfnResourcePolicy(this.stack, 'terminal-user-ca-access', {
      secretId: secret.ref, blockPublicPolicy: true,
      resourcePolicy: { Version: '2012-10-17', Statement: [{
        Effect: 'Deny', Principal: '*', Resource: '*',
        Action: ['secretsmanager:PutSecretValue', 'secretsmanager:UpdateSecretVersionStage', 'secretsmanager:RestoreSecret', 'secretsmanager:RotateSecret', 'secretsmanager:CancelRotateSecret'],
        Condition: { ArnNotEquals: { 'aws:PrincipalArn': signer } },
      }, {
        // CloudFormation must be able to update or remove the secret and its resource policy. Its
        // secret handlers also read the value on update; the role can already replace this policy,
        // so the read exemption grants it nothing new.
        Effect: 'Deny', Principal: '*', Resource: '*',
        Action: ['secretsmanager:GetSecretValue', 'secretsmanager:UpdateSecret', 'secretsmanager:DeleteSecret', 'secretsmanager:PutResourcePolicy', 'secretsmanager:DeleteResourcePolicy'],
        Condition: { ArnNotEquals: { 'aws:PrincipalArn': [signer, Fn.sub(cfnExecRole)] } },
      }] },
    });
    acknowledgeForScan(secret, [{ rule_id: 'AwsSolutions-SMG4', reason: 'SSH CA rotation requires coordinated trust distribution; see the terminal operator guide.' }]);
  }

  isBedrockEnabled(): boolean {
    return this.context.config.getBool(`${this.moduleId}.bedrock.enabled`, false);
  }

  /** Permissions ceiling for the per-project instance roles cluster-manager creates at runtime. */
  buildProjectRoleBoundary(): void {
    if (!this.isBedrockEnabled()) return;

    this.projectRoleBoundary = new ManagedPolicy(this.context, 'project-role-boundary', this.stack, {
      managedPolicyName: `${this.clusterName}-${this.awsRegion}-${this.moduleId}-project-boundary`,
      description: 'Permissions boundary for IDEA per-project instance roles',
      policyTemplateName: 'project-role-boundary.yml',
      moduleId: this.moduleId,
    });

    // iam will not delete the boundary while runtime-created roles still reference it, so this
    // resource depends on it, forcing cloudformation to run the lambda that clears those refs
    // before the policy goes.
    const detachBoundaries = new CustomResourceProvider(
      this.context,
      'detach-project-boundaries',
      this.stack,
      {
        ideaCodeAsset: new IdeaCodeAsset('idea_custom_resource_detach_project_boundaries'),
        lambdaTimeoutSeconds: 300,
        policyTemplateName: 'custom-resource-detach-project-boundaries.yml',
        resourceType: 'ProjectRoleBoundaries',
      },
    ).invoke('project-role-boundaries', {
      RolePath: this.arnBuilder.projectRolePath,
      BoundaryPolicyArn: this.arnBuilder.getProjectPermissionsBoundaryArn(),
    });
    detachBoundaries.node.addDependency(this.projectRoleBoundary);
  }

  /**
   * Destination for bedrock invocation logs. The log group name is fixed, so a retain-then-
   * recreate cycle would fail on "already exists": the custom resource creates it when absent,
   * adopts it when present and never deletes it.
   */
  buildBedrockInvocationLogging(): void {
    if (!this.isBedrockEnabled()) return;

    const retentionInDays = this.context.config.getInt(
      `${this.moduleId}.bedrock.invocation_logging.log_retention_in_days`,
      30,
    );
    const validRetention = retentionInDays in LOG_RETENTION_DAYS;
    if (!validRetention) {
      console.warn(
        `invalid bedrock.invocation_logging.log_retention_in_days: ${retentionInDays}. ` +
        `valid values: ${Object.keys(LOG_RETENTION_DAYS).join(', ')}. ` +
        'leaving the retention of the log group unchanged.',
      );
    }
    this.bedrockInvocationLogGroupName = this.arnBuilder.bedrockInvocationLogGroupName;
    const ensureProperties: Record<string, unknown> = {
      LogGroupName: this.bedrockInvocationLogGroupName,
    };
    // a string, not a number: the custom resource's properties are compared as written
    if (validRetention) ensureProperties['RetentionInDays'] = String(retentionInDays);

    new CustomResourceProvider(this.context, 'ensure-bedrock-log-group', this.stack, {
      ideaCodeAsset: new IdeaCodeAsset('idea_custom_resource_ensure_log_group'),
      lambdaTimeoutSeconds: 60,
      policyTemplateName: 'custom-resource-ensure-log-group.yml',
      resourceType: 'BedrockInvocationLogGroup',
    }).invoke('bedrock-invocation-log-group', ensureProperties);

    this.bedrockInvocationLogRole = new Role(this.context, 'bedrock-invocation-logging', this.stack, {
      description: 'IAM role assumed by Amazon Bedrock to deliver model invocation logs',
      assumedBy: ['bedrock'],
    });
    // confused deputy guard: only this account's bedrock may assume the role. one service
    // principal means one trust statement, at index 0. the L2 does not model the condition.
    (this.bedrockInvocationLogRole.node.defaultChild as iam.CfnRole).addOverride(
      'Properties.AssumeRolePolicyDocument.Statement.0.Condition',
      { StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } } },
    );
    this.bedrockInvocationLogRole.attachInlinePolicy(
      new Policy(this.context, 'bedrock-invocation-logging-policy', this.stack, {
        policyTemplateName: 'bedrock-invocation-logging.yml',
        moduleId: this.moduleId,
      }),
    );
  }

  buildSecurityGroups(): void {
    this.clusterManagerSecurityGroup = new WebPortalSecurityGroup(
      this.context,
      `${this.moduleId}-security-group`,
      this.stack,
      this.cluster.vpc,
      this.cluster.getSecurityGroup('bastion-host') as ec2.ISecurityGroup,
      this.cluster.getSecurityGroup('external-load-balancer') as ec2.ISecurityGroup,
    );
    // The rule exists to reach a host. It goes when the last host does, not when routing moves.
    this.removeBastionHostIngressRule(this.clusterManagerSecurityGroup);
    this.openSearchIngress = admitToOpenSearch(this.context, this.stack, this.clusterManagerSecurityGroup, 'cluster-manager');
  }

  private removeBastionHostIngressRule(securityGroup: ec2.SecurityGroup): void {
    const ingressRule = securityGroup.node.children.find(
      (child) =>
        child instanceof ec2.CfnSecurityGroupIngress &&
        child.description === "Allow SSH from Bastion Host",
    );
    if (ingressRule === undefined) {
      throw new Error("Cluster-manager security group has no bastion SSH ingress rule");
    }
    securityGroup.node.tryRemoveChild(ingressRule.node.id);
  }

  /**
   * The three IP target groups the container service registers with, created here because this is
   * the stack that owns the endpoints routing to them.
   */
  private buildContainerTargetGroups(): void {

    const scope = this.containerScope;
    this.containerTargetGroups = (["e", "i", "w"] as const).map((suffix) =>
      applicationTargetGroup(scope, {
        constructId: `cm-ecs-${suffix}-target-group`,
        targetGroupName: this.getTargetGroupName(`cm-ecs-${suffix}`),
        port: 8443,
        healthCheckPath: '/healthcheck',
      }),
    );
  }

  /** The target group one endpoint forwards to: 0 external, 1 internal, 2 web portal. */
  private containerTargetGroupArn(index: number): string {
    const targetGroup = this.containerTargetGroups[index];
    if (targetGroup === undefined) throw new Error(`cluster-manager target group ${index} was not created`);
    return targetGroup.targetGroupArn;
  }

  /**
   * Scratch cleanup and the stopped-desktop cleanup count a notice as given once SES has taken it,
   * from a receipt row the cluster manager writes (notifications_service.py RECEIPT_TABLES): only
   * rows keyed `delivered`, only in those two tables.
   */
  private receiptStatements(): iam.PolicyStatement[] {
    const config = this.context.config;
    const table = (moduleName: string, name: string) =>
      `arn:${Aws.PARTITION}:dynamodb:${Aws.REGION}:${Aws.ACCOUNT_ID}:table/${this.clusterName}.${config.moduleId(moduleName)}.${name}`;
    const resources = [
      ...(config.isModuleEnabled('scheduler') ? [table('scheduler', 'scratch-cleanup')] : []),
      ...(config.isModuleEnabled('virtual-desktop-controller') ? [table('virtual-desktop-controller', 'desktop-cleanup')] : []),
    ];
    if (resources.length === 0) return [];
    return [new iam.PolicyStatement({
      sid: 'NoticeDeliveryReceipts',
      actions: ['dynamodb:PutItem'],
      resources,
      conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['delivered'] } },
    })];
  }

  /**
   * A new password waits for its directory sync task in a secret the application makes and the
   * task deletes: `<cluster>-password-sync-<random>`. The task role may make a secret of that name
   * only with its two tags, and may set no other tag on one: with `idea:ModuleName` the policy
   * template's statement for the module's own secrets would let the role overwrite a waiting
   * password.
   *
   * The read and the delete are scoped by that name alone, with no tag condition. A condition on
   * the secret's tags cannot match a secret that is gone, so the role was told AccessDenied where
   * the task needs ResourceNotFound to tell a password that is gone from one it may not read.
   * The name is scope enough: the application only ever reads the secret its own tagged create
   * returned, and no other cluster's secrets fall under this prefix. `idea-dev-password-sync-` is
   * not a prefix of `idea-dev2-password-sync-`, and a cluster cannot be named
   * `<other>-password-sync-...`, a cluster name being at most 11 characters (cluster-config-db.ts).
   * What the name does not exclude is a secret someone else in the account makes under this prefix.
   *
   * The sweep of strays lists secrets with the health collectors' ListSecrets. Out of the policy
   * template for the same reason as theirs.
   */
  private passwordSecretStatements(): iam.PolicyStatement[] {
    const resources = [this.stack.formatArn({ service: 'secretsmanager', resource: `secret:${this.clusterName}-password-sync-*` })];
    const tagged = (key: string) => ({
      [`${key}/idea:ClusterName`]: this.clusterName,
      [`${key}/idea:Purpose`]: 'password-sync',
    });
    return [
      new iam.PolicyStatement({
        actions: ['secretsmanager:CreateSecret', 'secretsmanager:TagResource'],
        resources,
        conditions: {
          StringEquals: tagged('aws:RequestTag'),
          'ForAllValues:StringEquals': { 'aws:TagKeys': ['idea:ClusterName', 'idea:Purpose'] },
        },
      }),
      new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DeleteSecret'],
        resources,
      }),
    ];
  }

  /**
   * The cluster-manager task on the container stack's capacity.
   *
   * It starts after the three endpoints, because a service may not name a target group that has no
   * load balancer, and after this stack's settings resource, because the application reads
   * `client_id` and the rest of its own module's rows at boot. It runs in the cluster-manager host
   * security group, so the task holds the network position the host holds.
   */
  private buildContainerService(): void {

    const scope = this.containerScope;
    const sizing = roleSizing(scope, 'cluster-manager');
    const taskRole = new iam.Role(this.stack, 'cluster-manager-task-role', {
      assumedBy: ecsTasksPrincipal(scope),
      roleName: taskRoleName(scope, `${this.moduleId}-task-role`),
      description: 'IAM role assigned to the cluster-manager ECS task',
      managedPolicies: this.getEc2InstanceManagedPolicies().map((arn, index) =>
        iam.ManagedPolicy.fromManagedPolicyArn(this.stack, `cluster-manager-task-role-managed-policy-${index}`, arn),
      ),
    });
    addCommonTags(this.context, taskRole, this.moduleId);
    addNagSuppression(taskRole, [{ rule_id: 'AwsSolutions-IAM5', reason: 'CDK grants use per-resource wildcards.' }], true);
    const document = renderPolicy('cluster-manager.yml', {
      config: this.context.config,
      moduleId: this.moduleId,
      vars: { role_arn: taskRole.roleArn },
    });
    // Preserve every statement; separate the large table and project grants to stay below 6 KiB.
    const groups: Record<string, iam.PolicyStatement[]> = {
      // The health collectors: metadata only, none of it takes a resource. Kept out of the policy
      // template, which is at its size limit, and inside a group that always exists: a role takes
      // 10 managed policies, and one more of ours is one fewer cluster.iam.ec2_managed_policy_arns.
      application: [new iam.PolicyStatement({
        actions: [
          'elasticloadbalancing:DescribeListenerCertificates',
          'acm:DescribeCertificate',
          'secretsmanager:ListSecrets',
          'ds:DescribeDirectories',
          // the API server trusts the forwarded client address only from the load balancer's
          // subnets (ideasdk soca_server.py _load_balancer_networks)
          'ec2:DescribeSubnets',
        ],
        resources: ['*'],
      }),
      // The cluster manager writes no host package or deployment object in the cluster bucket
      // (hosts run those as root, deployment reads them); the template is at its size limit.
      new iam.PolicyStatement({
        sid: 'DeploymentObjectsWrittenByDeployment',
        effect: iam.Effect.DENY,
        actions: ['s3:PutObject', 's3:DeleteObject'],
        resources: ['idea/*', 'cdk/*', 'values/*'].map((prefix) => `arn:${Aws.PARTITION}:s3:::${
          this.context.config.getString('cluster.cluster_s3_bucket', undefined, { required: true })}/${prefix}`),
      }),
      ...this.receiptStatements(),
      ...this.passwordSecretStatements()],
      tables: [],
      projects: [],
    };
    for (const statement of (document as { Statement: Record<string, any>[] }).Statement) {
      const actions = [statement.Action].flat() as string[];
      const group = actions.some((action) => action.startsWith('dynamodb:')) ? 'tables'
        : actions.some((action) => /^(iam|bedrock):/.test(action)) ? 'projects' : 'application';
      groups[group]!.push(iam.PolicyStatement.fromJson(statement));
    }
    const openSearchStatement = openSearchTaskStatement(this.context.config);
    if (openSearchStatement !== undefined) groups['application']!.push(openSearchStatement);
    const taskPolicies = Object.entries(groups).filter(([, statements]) => statements.length > 0).map(([group, statements]) => {
      const policy = new iam.ManagedPolicy(this.stack, `cluster-manager-task-${group}-policy`, {
        description: `Cluster-manager task ${group} permissions`,
        statements,
      });
      taskRole.addManagedPolicy(policy);
      addNagSuppression(policy, [{ rule_id: 'AwsSolutions-IAM5', reason: 'Wild-card policies are scoped with conditions and/or applicable prefixes.' }]);
      return policy;
    });
    // The cost history backfill posts to the Datadog API with the daemon's key.
    const datadogSecretArn = this.context.config.getString('ecs.datadog.api_key_secret_arn');
    if (datadogSecretArn) {
      taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [datadogSecretArn],
      }));
      grantInjectedSecret(scope, taskRole, datadogSecretArn);
    }
    if (['activedirectory', 'aws_managed_activedirectory'].includes(
      this.context.config.getString('directoryservice.provider', '') as string,
    )) {
      taskRole.addToPolicy(new iam.PolicyStatement({
        actions: ['ecs:DescribeTasks'],
        resources: [this.stack.formatArn({ service: 'ecs', resource: 'task', resourceName: `${this.context.config.getString('ecs.cluster_name')}/*` })],
      }));
    }
    const executionRole = buildExecutionRole(
      scope,
      'cluster-manager-task-execution-role',
      `${this.moduleId}-task-execution-role`,
    );
    const taskDefinition = buildTaskDefinition(scope, 'cluster-manager-task-definition', {
      executionRole,
      taskRole,
    });
    const logGroupName = `/${this.clusterName}/${this.moduleId}`;
    const scratch = scratchLinuxParameters(this.stack, 'cluster-manager-linux-parameters', [
      { containerPath: '/tmp', sizeMiB: 128 },
      { containerPath: '/run', sizeMiB: 32 },
      { containerPath: '/root', sizeMiB: 16 },
    ]);
    const container = taskDefinition.addContainer('cluster-manager-container', {
      ...applicationContainerSettings('cluster-manager'),
      cpu: sizing.cpu,
      dockerLabels: dockerLabels(scope, 'cluster-manager'),
      environment: {
        ...commonEnvironment(scope, {
          role: 'cluster-manager',
          moduleId: this.moduleId,
          moduleName: MODULE_CLUSTER_MANAGER,
        }),
        PYTHONDONTWRITEBYTECODE: '1',
      },
      image: containerImage(scope),
      linuxParameters: scratch.linuxParameters,
      logging: adoptedLogDriver(scope, 'cluster-manager-log-group', logGroupName, STREAM_PREFIX_APPLICATION),
      memoryReservationMiB: sizing.memory,
      memoryLimitMiB: sizing.memory + scratch.totalMiB,
      readonlyRootFilesystem: true,
    });
    container.addPortMappings({ containerPort: 8443, protocol: ecs.Protocol.TCP });
    addStorageMounts(scope, taskDefinition, container, "cluster-manager");
    attachApplicationFileLogs(scope, {
      idPrefix: 'cluster-manager',
      logGroupName,
      taskDefinition,
      container,
    });

    const service = buildEc2Service(scope, {
      constructId: 'cluster-manager-service',
      serviceName: this.containerServiceName,
      taskDefinition,
      desiredCount: sizing.desired,
      securityGroups: [this.clusterManagerSecurityGroup],
      healthCheckGracePeriod: healthCheckGrace('cluster-manager'),
      dependencies: [
        taskRole,
        ...taskPolicies,
        executionRole,
        this.externalEndpoint,
        this.internalEndpoint,
        this.webPortalEndpoint,
      ],
    });
    for (const targetGroup of this.containerTargetGroups) service.attachToApplicationTargetGroup(targetGroup);
    this.containerService = service;
  }

  buildEndpoints(): void {
    const config = this.context.config;
    const clusterEndpointsLambdaArn = config.getString('cluster.cluster_endpoints_lambda_arn', undefined, {
      required: true,
    }) as string;
    const externalHttpsListenerArn = config.getString(
      'cluster.load_balancers.external_alb.https_listener_arn',
      undefined,
      { required: true },
    ) as string;

    // web portal endpoint: no conditions, it rewrites the external listener's default action
    const defaultTargetGroupArn = this.containerTargetGroupArn(2);

    this.webPortalEndpoint = new CustomResource(this.stack, 'web-portal-endpoint', {
      serviceToken: clusterEndpointsLambdaArn,
      properties: {
        endpoint_name: `${this.moduleId}-web-portal-endpoint`,
        listener_arn: externalHttpsListenerArn,
        priority: 0,
        default_action: true,
        actions: [{ Type: 'forward', TargetGroupArn: defaultTargetGroupArn }],
      },
      resourceType: 'Custom::WebPortalEndpoint',
    });

    const externalEndpointPriority = config.getInt(
      'cluster-manager.endpoints.external.priority',
      0,
      { required: true },
    );
    const externalEndpointPathPatterns = config.getList<string>(
      'cluster-manager.endpoints.external.path_patterns',
      [],
      { required: true },
    );
    const externalTargetGroupArn = this.containerTargetGroupArn(0);
    this.externalEndpoint = new CustomResource(this.stack, 'external-endpoint', {
      serviceToken: clusterEndpointsLambdaArn,
      properties: {
        endpoint_name: `${this.moduleId}-external-endpoint`,
        listener_arn: externalHttpsListenerArn,
        priority: externalEndpointPriority,
        conditions: [{ Field: 'path-pattern', Values: externalEndpointPathPatterns }],
        actions: [{ Type: 'forward', TargetGroupArn: externalTargetGroupArn }],
      },
      resourceType: 'Custom::ClusterManagerEndpointExternal',
    });

    const internalHttpsListenerArn = config.getString(
      'cluster.load_balancers.internal_alb.https_listener_arn',
      undefined,
      { required: true },
    ) as string;
    const internalEndpointPriority = config.getInt(
      'cluster-manager.endpoints.internal.priority',
      0,
      { required: true },
    );
    const internalEndpointPathPatterns = config.getList<string>(
      'cluster-manager.endpoints.internal.path_patterns',
      [],
      { required: true },
    );
    const internalTargetGroupArn = this.containerTargetGroupArn(1);
    this.internalEndpoint = new CustomResource(this.stack, 'internal-endpoint', {
      serviceToken: clusterEndpointsLambdaArn,
      properties: {
        endpoint_name: `${this.moduleId}-internal-endpoint`,
        listener_arn: internalHttpsListenerArn,
        priority: internalEndpointPriority,
        conditions: [{ Field: 'path-pattern', Values: internalEndpointPathPatterns }],
        actions: [{ Type: 'forward', TargetGroupArn: internalTargetGroupArn }],
      },
      resourceType: 'Custom::ClusterManagerEndpointInternal',
    });

    // Under the container flag these ARNs are the container target groups, which take IP targets,
    // so a retained group registers with nothing and stands idle until a rollback recreates its own.

  }

  buildClusterSettings(): void {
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
      security_group_id: this.clusterManagerSecurityGroup.securityGroupId,
      task_queue_url: this.clusterTasksSqsQueue.queueUrl,
      task_queue_arn: this.clusterTasksSqsQueue.queueArn,
      notifications_queue_url: this.notificationsSqsQueue.queueUrl,
      notifications_queue_arn: this.notificationsSqsQueue.queueArn,
      // Literals under the container flag: the service has to start after this resource, because
      // the application reads its own rows from it, so this resource must not reference the service.
      asg_name: this.containerServiceName,
      asg_arn: serviceArn(this.containerScope, this.containerServiceName),
    };

    if (this.bedrockInvocationLogGroupName !== undefined) {
      clusterSettings['bedrock.invocation_log_group_name'] = this.bedrockInvocationLogGroupName;
      clusterSettings['bedrock.invocation_log_role_arn'] = (this.bedrockInvocationLogRole as Role).roleArn;
    }

    clusterSettings['jwt_signing_secret_arn'] = this.jwtSigningSecret.ref;

    const settings = this.updateClusterSettings(clusterSettings);
    // The task reads `client_id`, `client_secret` and the rest of this module's rows at boot, so
    // it must not start before they are written.
    this.containerService?.node.addDependency(settings);
  }
}

export function buildStack(props: StackBuildProps): void {
  new ClusterManagerStack(props);
}
