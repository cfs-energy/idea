/**
 * Identity provider stack.
 *
 * Every cluster gets an asymmetric KMS signing key (`RSA_2048`, `SIGN_VERIFY`) and a custom
 * resource that publishes its public key as a JSON Web Key Set (`identity-provider.idea.*`).
 * Only the cluster manager's task role may call `kms:Sign` on that key, with
 * `RSASSA_PKCS1_V1_5_SHA_256`.
 *
 * A new cluster starts with `identity-provider.token_issuer = idea` and no user pool, clients,
 * domain, web ACL or Cognito triggers. An upgraded cluster keeps its user pool in the template
 * through both upgrade runs until the separate removal command sets `REMOVE_USER_POOL_CONTEXT`.
 */

import { Aws, CustomResource, RemovalPolicy, Tags } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

import type { StackBuildProps } from '../app.ts';
import { IdeaBaseStack } from '../base-stack.ts';
import { IdeaCodeAsset } from '../code-asset.ts';
import { isEmpty } from '../../config/cluster-config.ts';
import {
  ALLOWED_EGRESS_CIDRS_KEY,
  IDEA_ISSUER_KEY,
  IDEA_PUBLIC_KEYS_KEY,
  REMOVE_DOMAIN_CONTEXT,
  REMOVE_USER_POOL_CONTEXT,
  RETIRED_DOMAIN_URL_KEY,
  SSO_CHALLENGE_SECRET_KEY,
  WEB_ACL_ARN_KEY,
  allowedEgressCidrs,
  blocksPublicAccess,
  clusterEgress,
  hasUserPool,
  usesIdeaTokens,
  type Egress,
} from '../../config/user-pool-access.ts';
import { IDEA_TAG_MODULE_NAME, addNagSuppression, removalPolicyByName, resourceName } from '../constructs/base.ts';
import { LambdaFunction, Policy, Role } from '../constructs/common.ts';
import { UserPool, serviceTokenApi, synthWarning } from '../constructs/directory-service.ts';
import { UserPoolWebAcl } from '../constructs/user-pool-web-acl.ts';
import { ExistingSocaCluster } from '../constructs/existing-resources.ts';
import type { UserPool as UserPoolDescription } from '../synth-reads.ts';
import { buildResourceName, buildTrimmedResourceName } from '../../util/names.ts';

/** `constants.IDENTITY_PROVIDER_COGNITO_IDP` / `..._KEYCLOAK`. */
export const IDENTITY_PROVIDER_COGNITO_IDP = 'cognito-idp';
export const IDENTITY_PROVIDER_KEYCLOAK = 'keycloak';

/** `app_constants.LOG_RETENTION_ROLE_NAME`. */
const LOG_RETENTION_ROLE_NAME = 'log-retention';

/** `constants.CAVEATS['COGNITO_REQUIRE_FIPS_ENDPOINT_REGION_LIST']`. */
export const COGNITO_REQUIRE_FIPS_ENDPOINT_REGION_LIST = ['us-gov-east-1', 'us-gov-west-1'];

/** The invitation email for a cluster that has no user pool yet, `os.linesep`-joined. */
export function generatedInvitationEmailBody(clusterName: string, externalEndpoint: string): string {
  return [
    '<p>Hello <b>{username},</b></p>',
    `<p>You have been invited to join the <b>${clusterName}</b> cluster.</p>`,
    '<p>Your temporary password is:</p>',
    '<h3>{####}</h3>',
    '<p>You can sign in to your account using the link below: <br/>',
    `<a href="${externalEndpoint}">${externalEndpoint}</a></p>`,
    '<p>---<br/>',
    '<b>IDEA Cluster Admin</b></p>',
  ].join('\n');
}

/** Whether the identity-provider stack should include the Cognito user pool and its resources. */
export function shouldBuildUserPool(
  config: Pick<StackBuildProps['ctx']['config'], 'getString'>,
  removingPool: boolean,
): boolean {
  if (removingPool) return false;
  if (hasUserPool(config)) return true;
  return !usesIdeaTokens(config);
}

/** What `buildStack` read before the tree is built. */
export interface IdentityProviderReads {
  /** `cognito-idp:DescribeUserPool` of the deployed pool. */
  describedUserPool?: UserPoolDescription;
  /** The region's Cognito API issues service tokens, so nothing needs the domain for them. */
  tokenApi: boolean;
  egress: Egress;
  /** The web ACL on the deployed pool now, or why it could not be read. */
  attachedWebAcl: { arn?: string; unreadable?: string };
}

const NOTHING_READ: IdentityProviderReads = { tokenApi: false, egress: { unknown: 'it was not read' }, attachedWebAcl: {} };

export class IdentityProviderStack extends IdeaBaseStack {
  readonly cluster: ExistingSocaCluster;
  idTokenClaimLambda: LambdaFunction | undefined;
  userPool: UserPool | undefined;
  readonly signingKey: kms.CfnKey;
  readonly signingKeyJwks: CustomResource;
  readonly ideaIssuer: string;
  private readonly reads: IdentityProviderReads;
  private readonly blocksPublicAccess: boolean;
  private readonly includesUserPool: boolean;
  private challengeSecret: secretsmanager.CfnSecret | undefined;
  private webAcl: UserPoolWebAcl | undefined;

  constructor(props: StackBuildProps, reads: IdentityProviderReads = NOTHING_READ) {
    super({
      scope: props.app,
      ctx: props.ctx,
      moduleName: props.moduleName,
      deploymentId: props.deploymentId,
      terminationProtection: props.terminationProtection,
      env: props.env,
    });

    this.reads = reads;
    this.blocksPublicAccess = blocksPublicAccess(this.context.config);
    this.cluster = new ExistingSocaCluster(this.context, this.stack);

    const provider = this.context.config.getString('identity-provider.provider', undefined, {
      required: true,
    }) as string;
    if (provider === IDENTITY_PROVIDER_KEYCLOAK) {
      throw new Error(`identity provider: ${provider} not supported (yet).`);
    }
    if (provider !== IDENTITY_PROVIDER_COGNITO_IDP) {
      throw new Error(`identity provider: ${provider} not supported`);
    }

    const removingPool = String(this.stack.node.tryGetContext(REMOVE_USER_POOL_CONTEXT) ?? '') === 'true';
    this.includesUserPool = shouldBuildUserPool(this.context.config, removingPool);

    const signing = this.buildSigningKey();
    this.signingKey = signing.signingKey;
    this.signingKeyJwks = signing.signingKeyJwks;
    this.ideaIssuer = signing.ideaIssuer;
    if (this.includesUserPool) {
      this.buildCognitoIdp();
      this.buildWebAcl();
    }
    this.buildIdentityProviderClusterSettings();
  }

  /** Module id of cluster-manager, falling back to `cluster-manager` for minimal fixtures. */
  private clusterManagerModuleId(): string {
    try {
      return this.context.config.moduleId('cluster-manager');
    } catch {
      return 'cluster-manager';
    }
  }

  /** Deterministic ARN of the cluster-manager task role, which may exist only after this stack deploys. */
  private clusterManagerTaskRoleArn(): string {
    const cmModuleId = this.clusterManagerModuleId();
    const name = `${cmModuleId}-task-role`;
    const fullName = buildResourceName(this.clusterName, name, this.awsRegion);
    const roleName = fullName.length <= 64
      ? fullName
      : buildTrimmedResourceName(this.clusterName, name, this.awsRegion, 64);
    return this.stack.formatArn({
      service: 'iam',
      region: '',
      resource: 'role',
      resourceName: roleName,
    });
  }

  /**
   * KMS asymmetric 2048-bit RSA signing key and the custom resource that exports its public key as a
   * JWKS JSON string. The key policy restricts `kms:Sign` to the cluster-manager task role with
   * `RSASSA_PKCS1_V1_5_SHA_256` while keeping root able to administer and verify the key.
   */
  private buildSigningKey(): {
    signingKey: kms.CfnKey;
    signingKeyJwks: CustomResource;
    ideaIssuer: string;
  } {
    const config = this.context.config;
    const accountRoot = this.stack.formatArn({
      service: 'iam',
      region: '',
      resource: 'root',
    });
    const signerArn = this.clusterManagerTaskRoleArn();

    const signingKey = new kms.CfnKey(this.stack, 'idea-token-signing-key', {
      description: `IDEA token signing key for Cluster: ${this.clusterName}`,
      keySpec: 'RSA_2048',
      keyUsage: 'SIGN_VERIFY',
      enabled: true,
      pendingWindowInDays: 30,
      keyPolicy: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'AllowKeyAdministration',
            Effect: 'Allow',
            Principal: { AWS: accountRoot },
            Action: [
              'kms:Create*',
              'kms:Describe*',
              'kms:Enable*',
              'kms:List*',
              'kms:Put*',
              'kms:Update*',
              'kms:Revoke*',
              'kms:Disable*',
              'kms:Get*',
              'kms:Delete*',
              'kms:TagResource',
              'kms:UntagResource',
              'kms:ScheduleKeyDeletion',
              'kms:CancelKeyDeletion',
              'kms:Verify',
            ],
            Resource: '*',
          },
          {
            Sid: 'AllowClusterManagerSign',
            Effect: 'Allow',
            Principal: { AWS: accountRoot },
            Action: 'kms:Sign',
            Resource: '*',
            Condition: {
              ArnEquals: { 'aws:PrincipalArn': signerArn },
              StringEquals: { 'kms:SigningAlgorithm': 'RSASSA_PKCS1_V1_5_SHA_256' },
            },
          },
        ],
      },
    });
    signingKey.applyRemovalPolicy(RemovalPolicy.RETAIN);
    addNagSuppression(signingKey, [
      { rule_id: 'AwsSolutions-KMS5', reason: 'Asymmetric KMS signing keys do not support automatic key rotation.' },
    ]);

    const jwksName = 'signing-key-jwks';
    const jwksRole = new Role(this.context, `${jwksName}-role`, this.stack, {
      description: `Role for signing key JWKS custom resource Lambda for Cluster: ${this.clusterName}`,
      assumedBy: ['lambda'],
    });
    const jwksPolicy = new iam.Policy(this.stack, `${jwksName}-policy`, {
      policyName: resourceName(this.context, `${jwksName}-policy`),
      statements: [
        new iam.PolicyStatement({
          actions: ['kms:GetPublicKey'],
          resources: [signingKey.attrArn],
        }),
        new iam.PolicyStatement({
          actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
          resources: ['*'],
        }),
      ],
    });
    jwksRole.attachInlinePolicy(jwksPolicy);
    addNagSuppression(jwksPolicy, [
      { rule_id: 'AwsSolutions-IAM5', reason: 'Lambda log stream writing requires wildcard log resource.' },
    ]);

    const jwksLambda = new LambdaFunction(this.context, jwksName, this.stack, {
      ideaCodeAsset: new IdeaCodeAsset('idea_custom_resource_signing_key_jwks'),
      description: 'Export the IDEA KMS token signing public key as a JSON Web Key Set',
      timeoutSeconds: 60,
      role: jwksRole,
      logRetentionRole: this.cluster.getRole(LOG_RETENTION_ROLE_NAME),
    });
    jwksLambda.node.addDependency(jwksRole, jwksPolicy);

    const existingPublicKeys = config.getString(IDEA_PUBLIC_KEYS_KEY);
    const properties: Record<string, unknown> = {
      KeyId: signingKey.attrArn,
      Region: Aws.REGION,
      UrlSuffix: Aws.URL_SUFFIX,
    };
    if (!isEmpty(existingPublicKeys)) {
      properties.ExistingPublicKeys = existingPublicKeys;
    }

    const signingKeyJwks = new CustomResource(this.stack, 'idea-token-signing-key-jwks', {
      resourceType: 'Custom::SigningKeyJwks',
      serviceToken: jwksLambda.functionArn,
      properties,
    });
    signingKeyJwks.node.addDependency(signingKey, jwksLambda);

    const existingIssuer = config.getString(IDEA_ISSUER_KEY);
    let ideaIssuer: string;
    if (!isEmpty(existingIssuer)) {
      ideaIssuer = existingIssuer as string;
    } else {
      const cmModuleId = this.clusterManagerModuleId();
      let endpoint: string;
      try {
        endpoint = config.getClusterInternalEndpoint();
      } catch {
        try {
          endpoint = config.getClusterExternalEndpoint();
        } catch {
          const albDns =
            config.getString('cluster.load_balancers.internal_alb.load_balancer_dns_name') ??
            config.getString('cluster.load_balancers.external_alb.load_balancer_dns_name', undefined, { required: true });
          endpoint = `https://${albDns as string}`;
        }
      }
      ideaIssuer = `${endpoint}/${cmModuleId}`;
    }
    return { signingKey, signingKeyJwks, ideaIssuer };
  }

  /** The invitation email is generated for a new pool and read from an existing pool. */
  userInvitation(): { emailSubject: string; emailBody: string } {
    const config = this.context.config;
    // Not the custom dns name: it may not be configured yet when the cluster is first created.
    const externalAlbDns = config.getString(
      'cluster.load_balancers.external_alb.load_balancer_dns_name',
      undefined,
      { required: true },
    ) as string;
    const userPoolId = config.getString('identity-provider.cognito.user_pool_id');

    if (isEmpty(userPoolId)) {
      return {
        emailSubject: `Invitation to Join IDEA Cluster: ${this.clusterName}`,
        emailBody: generatedInvitationEmailBody(this.clusterName, `https://${externalAlbDns}`),
      };
    }

    if (this.reads.describedUserPool === undefined) {
      throw new Error(
        `identity-provider: cognito-idp:DescribeUserPool for user pool ${userPoolId as string} is required at ` +
          'synth time and was not read. Build this stack through buildStack(): synthesizing without the read ' +
          "would rewrite the user pool's invitation email.",
      );
    }
    const template = this.reads.describedUserPool.AdminCreateUserConfig?.InviteMessageTemplate;
    if (template?.EmailSubject === undefined || template.EmailMessage === undefined) {
      throw new Error(
        `identity-provider: user pool ${userPoolId as string} has no AdminCreateUserConfig.InviteMessageTemplate`,
      );
    }
    return { emailSubject: template.EmailSubject, emailBody: template.EmailMessage };
  }

  buildCognitoIdp(): void {
    const config = this.context.config;
    const removalPolicy = removalPolicyByName(
      config.getString('identity-provider.cognito.removal_policy', undefined, { required: true }) as string,
    );

    const userInvitation = this.userInvitation();

    // Adds the custom claims to the Cognito ID token when SSO is enabled.
    const claimLambdaName = 'id-token-claim';
    const idTokenClaimLambdaRole = new Role(this.context, `${claimLambdaName}-role`, this.stack, {
      description: `Role for id token claim Lambda function for Cluster: ${this.clusterName}`,
      assumedBy: ['lambda', 'cognito-idp'],
    });
    idTokenClaimLambdaRole.attachInlinePolicy(
      new Policy(this.context, `${claimLambdaName}-policy`, this.stack, {
        policyTemplateName: 'custom_resource_sso_claim_modifier.yml',
      }),
    );
    this.idTokenClaimLambda = new LambdaFunction(this.context, claimLambdaName, this.stack, {
      ideaCodeAsset: new IdeaCodeAsset('idea_custom_resource_sso_claim_modifier'),
      description: 'Modify Cognito ID Token for SSO Enabled Clusters',
      timeoutSeconds: 180,
      role: idTokenClaimLambdaRole,
      logRetentionRole: this.cluster.getRole(LOG_RETENTION_ROLE_NAME),
    });
    this.idTokenClaimLambda.node.addDependency(idTokenClaimLambdaRole);

    this.userPool = new UserPool(this.context, `${this.clusterName}-user-pool`, this.stack, {
      removalPolicy,
      userInvitation,
      lambdaTriggers: { preTokenGeneration: this.idTokenClaimLambda, ...this.buildSignInChallenge() },
    }, { domain: this.hasDomain() });
  }

  /**
   * Whether this deploy's template holds the user pool domain. Removing a deployed one takes an
   * explicit request, made only once every module has stopped using it.
   */
  private hasDomain(): boolean {
    if (!this.blocksPublicAccess || !this.reads.tokenApi) return true;
    const removing = String(this.stack.node.tryGetContext(REMOVE_DOMAIN_CONTEXT) ?? '') === 'true';
    return !removing && !isEmpty(this.context.config.getString('identity-provider.cognito.domain_url'));
  }

  /**
   * The function behind the pool's custom authentication triggers and the key it shares with the
   * portal. The key stays in the template with the setting off, because a later deploy may not
   * remove a stateful resource.
   */
  private buildSignInChallenge(): Record<string, LambdaFunction> {
    const config = this.context.config;
    if (!this.blocksPublicAccess && isEmpty(config.getString(SSO_CHALLENGE_SECRET_KEY))) return {};

    const name = 'sso-challenge';
    this.challengeSecret = new secretsmanager.CfnSecret(this.stack, `${name}-key`, {
      description: `Single sign-on challenge key, Cluster: ${this.clusterName}`,
      kmsKeyId: config.getString('cluster.secretsmanager.kms_key_id'),
      name: resourceName(this.context, `${name}-key`),
      generateSecretString: { passwordLength: 64, excludePunctuation: true },
    });
    // the cluster manager reads secrets by this tag
    Tags.of(this.challengeSecret).add(IDEA_TAG_MODULE_NAME, 'cluster-manager');
    addNagSuppression(this.challengeSecret, [
      { rule_id: 'AwsSolutions-SMG4', reason: 'Secret rotation not applicable for the sign-in challenge key.' },
    ]);
    if (!this.blocksPublicAccess) return {};

    const role = new Role(this.context, `${name}-role`, this.stack, {
      description: `Role for the single sign-on challenge Lambda function for Cluster: ${this.clusterName}`,
      assumedBy: ['lambda'],
    });
    const policy = new Policy(this.context, `${name}-policy`, this.stack, {
      policyTemplateName: 'sso-challenge-lambda.yml',
      vars: { challenge_secret_arn: this.challengeSecret.ref },
    });
    role.attachInlinePolicy(policy);
    const challenge = new LambdaFunction(this.context, name, this.stack, {
      ideaCodeAsset: new IdeaCodeAsset('idea_sso_challenge'),
      description: 'Check the portal\'s proof of a completed single sign-on',
      timeoutSeconds: 5,
      memorySize: 256,
      environment: { CHALLENGE_SECRET_ARN: this.challengeSecret.ref },
      role,
      logRetentionRole: this.cluster.getRole(LOG_RETENTION_ROLE_NAME),
    });
    challenge.node.addDependency(role, policy);
    return { defineAuthChallenge: challenge, createAuthChallenge: challenge, verifyAuthChallengeResponse: challenge };
  }

  /**
   * The web ACL that admits only the cluster. It is attached only when the cluster's addresses are
   * known and the pool has no web ACL of the operator's: a pool has one, and attaching replaces it.
   */
  private buildWebAcl(): void {
    const config = this.context.config;
    const warn = (message: string): void => synthWarning(this.stack, 'idea:userPoolWebAcl', message);
    const recorded = config.getString(WEB_ACL_ARN_KEY);
    const { arn: attached, unreadable } = this.reads.attachedWebAcl;
    const operators = attached !== undefined && attached !== recorded;
    const listed = allowedEgressCidrs(config);
    const detected = 'cidrs' in this.reads.egress ? this.reads.egress.cidrs : [];
    const egressCidrs = [...new Set([...listed, ...detected])].sort();

    if (operators && !isEmpty(recorded)) {
      // Taking ours out of the template detaches whatever ACL the pool has now, so it stays.
      warn(`The user pool's web ACL was changed to ${attached}, which this cluster did not create. It is left in place; check that it admits the cluster.`);
    } else {
      if (!this.blocksPublicAccess) return;
      if (operators) {
        warn(`The user pool already has the web ACL ${attached}. It is left in place, and the cluster's own is not attached: add the cluster's addresses to it and block the rest, or detach it and deploy identity-provider again.`);
        return;
      }
      if (unreadable !== undefined) {
        const message = `Whether the user pool has a web ACL could not be read (${unreadable}).`;
        if (!isEmpty(recorded)) throw new Error(`identity-provider: ${message} Deploy with a role that may call wafv2:GetWebACLForResource.`);
        warn(`${message} None was attached, so the user pool's public operations are still reachable from the internet.`);
        return;
      }
      if (egressCidrs.length === 0) {
        const why = 'unknown' in this.reads.egress ? this.reads.egress.unknown : 'none were found';
        warn(`No web ACL is attached to the user pool, because the addresses the cluster calls it from are not known: ${why}. ` +
          `Its public operations are still reachable from the internet. Set ${ALLOWED_EGRESS_CIDRS_KEY} to those addresses and deploy identity-provider again.`);
        return;
      }
    }
    const userPool = this.userPool as UserPool;
    this.webAcl = new UserPoolWebAcl(this.context, this.stack, {
      userPoolArn: userPool.userPool.userPoolArn,
      egressCidrs,
      hostedSignIn: userPool.domain !== undefined,
    });
  }

  private buildIdentityProviderClusterSettings(): void {
    const config = this.context.config;
    const settings: Record<string, unknown> = {
      deployment_id: this.deploymentId,
      'idea.signing_key_arn': this.signingKey.attrArn,
      'idea.issuer': this.ideaIssuer,
      'idea.public_keys': this.signingKeyJwks.getAttString('PublicKeys'),
    };
    if (this.userPool !== undefined) {
      const userPool = this.userPool;
      settings['cognito.user_pool_id'] = userPool.userPool.userPoolId;
      settings['cognito.provider_url'] = userPool.userPool.userPoolProviderUrl;
      if (userPool.domain !== undefined) {
        settings['cognito.domain_url'] = userPool.domain.baseUrl({
          fips: COGNITO_REQUIRE_FIPS_ENDPOINT_REGION_LIST.includes(this.awsRegion),
        });
      } else {
        const retired = config.getString('identity-provider.cognito.domain_url') ?? config.getString(RETIRED_DOMAIN_URL_KEY);
        if (retired !== undefined) settings['cognito.retired_domain_url'] = retired;
      }
      if (this.challengeSecret !== undefined) settings['cognito.sso_challenge_secret_arn'] = this.challengeSecret.ref;
      if (this.webAcl !== undefined) settings['cognito.web_acl_arn'] = this.webAcl.webAcl.attrArn;
    } else {
      settings.token_issuer = 'idea';
    }
    this.updateClusterSettings(settings);
  }
}

/** AWS refused the read: the caller decides what a deploy without it may do. */
function isAccessDenied(error: unknown): boolean {
  return /AccessDenied|UnauthorizedOperation|NotAuthorized/.test((error as { name?: string })?.name ?? '');
}

/**
 * Makes the stack's synth-time reads before the tree is built: `SynthReads` is asynchronous and a
 * stack constructor is not. A cluster with no user pool skips Cognito, egress and web ACL reads.
 */
export async function buildStack(props: StackBuildProps): Promise<void> {
  const { config, synthReads } = props.ctx;
  const removingPool = String(props.app.node.tryGetContext(REMOVE_USER_POOL_CONTEXT) ?? '') === 'true';
  if (!shouldBuildUserPool(config, removingPool)) {
    new IdentityProviderStack(props, NOTHING_READ);
    return;
  }
  const userPoolId = config.getString('identity-provider.cognito.user_pool_id');
  const reads: IdentityProviderReads = {
    ...NOTHING_READ,
    describedUserPool: isEmpty(userPoolId) ? undefined : await synthReads.describeUserPool(userPoolId as string),
  };
  const blocks = blocksPublicAccess(config);
  if (blocks) {
    reads.tokenApi = await serviceTokenApi(props.ctx, props.app);
    try {
      reads.egress = clusterEgress(
        await synthReads.egressNetwork(config.getString('cluster.network.vpc_id', undefined, { required: true }) as string),
        config.getList<string>('cluster.network.private_subnets', []),
        config.getString('cluster.network.https_proxy'),
      );
    } catch (error) {
      if (!isAccessDenied(error)) throw error;
      if (!isEmpty(config.getString(WEB_ACL_ARN_KEY))) {
        throw new Error('identity-provider: the VPC routes could not be read. Deploy with a role that may call ec2:DescribeRouteTables, ec2:DescribeNatGateways and ec2:DescribeVpcEndpoints.');
      }
      reads.egress = { unknown: `the VPC routes could not be read (${(error as Error).name})` };
    }
  }
  const userPoolArn = reads.describedUserPool?.Arn;
  if (userPoolArn !== undefined && (blocks || !isEmpty(config.getString(WEB_ACL_ARN_KEY)))) {
    try {
      reads.attachedWebAcl = await synthReads.userPoolWebAcl(userPoolArn);
    } catch (error) {
      if (!isAccessDenied(error)) throw error;
      reads.attachedWebAcl = { unreadable: (error as Error).name };
    }
  }
  new IdentityProviderStack(props, reads);
}
