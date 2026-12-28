/**
 * `constructs/directory-service.ts` and the DNS chain it builds, on the sample cluster (AWS
 * Managed AD branch).
 */

import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';

import {
  ActiveDirectory,
  DirectoryServiceCredentials,
  OAuthClientIdAndSecret,
  UserPool,
} from '../../src/cdk/constructs/directory-service.ts';
import { ExistingSocaCluster } from '../../src/cdk/constructs/existing-resources.ts';
import { CLUSTER, cleanup, configWith, harness } from '../support/construct-harness.ts';
import type { Json } from '../support/construct-harness.ts';

after(cleanup);

const AD_LOGICAL_IDS = [
  'awsmanagedactivedirectoryadminusername',
  'awsmanagedactivedirectoryadminpassword',
  'activedirectory',
  'sampleoneactivedirectory',
  'sampleonednsresolverendpoint',
  'activedirectorydnsresolverrule',
  'activedirectorydnsresolverruleassociation',
];

function buildActiveDirectory(configFile?: string): Json {
  const h = harness({ moduleId: 'directoryservice', moduleName: 'directoryservice', configFile });
  const cluster = new ExistingSocaCluster(h.ctx, h.base.stack);
  new ActiveDirectory(h.ctx, 'active-directory', h.base.stack, { cluster, enableSso: false });
  return h.template().Resources as Json;
}

const VPC_ID = 'vpc-0123456789abcdef0';
const PRIVATE_SUBNETS = ['subnet-0b000000000000000', 'subnet-0b000000000000001'];

describe('ActiveDirectory + DNS resolver', () => {
  test('every AD, secret and resolver resource is built with its logical id and shape', () => {
    const resources = buildActiveDirectory();
    for (const logicalId of AD_LOGICAL_IDS) {
      assert.ok(resources[logicalId] !== undefined, `missing logical id: ${logicalId}`);
    }

    const username = resources.awsmanagedactivedirectoryadminusername.Properties;
    assert.equal(username.Name, `${CLUSTER}-aws_managed_activedirectory-admin-username`);
    assert.equal(username.SecretString, 'Admin');
    const password = resources.awsmanagedactivedirectoryadminpassword.Properties;
    assert.equal(password.Name, `${CLUSTER}-aws_managed_activedirectory-admin-password`);
    assert.deepEqual(password.GenerateSecretString, { ExcludeCharacters: '$@;"\\\'', PasswordLength: 16 });

    const directory = resources.activedirectory.Properties;
    assert.equal(directory.Edition, 'Standard');
    assert.equal(directory.EnableSso, false);
    assert.equal(directory.Name, 'idea.local');
    assert.equal(directory.ShortName, 'IDEA');
    assert.deepEqual(directory.VpcSettings, { SubnetIds: PRIVATE_SUBNETS, VpcId: VPC_ID });
    assert.deepEqual(directory.Password, {
      'Fn::Join': [
        '',
        ['{{resolve:secretsmanager:', { Ref: 'awsmanagedactivedirectoryadminpassword' }, ':SecretString:::}}'],
      ],
    });

    const securityGroup = resources.sampleoneactivedirectory;
    assert.equal(securityGroup.Type, 'Custom::ADSecurityGroupId');
    assert.deepEqual(securityGroup.Properties.DirectoryId, { Ref: 'activedirectory' });

    // the endpoint is named after the cluster, so its Name tag carries the cluster prefix twice
    const endpoint = resources.sampleonednsresolverendpoint.Properties;
    assert.equal(endpoint.Name, CLUSTER);
    assert.deepEqual(endpoint.SecurityGroupIds, [{ 'Fn::GetAtt': ['sampleoneactivedirectory', 'SecurityGroupId'] }]);
    assert.deepEqual(endpoint.Tags, [
      { Key: 'idea:ClusterName', Value: CLUSTER },
      { Key: 'Name', Value: `${CLUSTER}-${CLUSTER}` },
    ]);

    const rule = resources.activedirectorydnsresolverrule.Properties;
    assert.equal(rule.DomainName, 'idea.local');
    assert.equal(rule.Name, 'active-directory-dns-resolver-rule');
    assert.deepEqual(rule.ResolverEndpointId, { 'Fn::GetAtt': ['sampleonednsresolverendpoint', 'ResolverEndpointId'] });
    assert.deepEqual(rule.Tags, [
      { Key: 'idea:ClusterName', Value: CLUSTER },
      { Key: 'Name', Value: `${CLUSTER}-active-directory` },
    ]);

    assert.deepEqual(resources.activedirectorydnsresolverruleassociation.Properties, {
      ResolverRuleId: { 'Fn::GetAtt': ['activedirectorydnsresolverrule', 'ResolverRuleId'] },
      VPCId: VPC_ID,
    });
  });

  test('the AD launches into the first two private subnets only', () => {
    const resources = buildActiveDirectory();
    const subnets = resources.activedirectory.Properties.VpcSettings.SubnetIds as string[];
    assert.equal(subnets.length, 2);
    assert.deepEqual(
      (resources.sampleonednsresolverendpoint.Properties.IpAddresses as Json[]).map((entry) => entry.SubnetId),
      subnets,
    );
  });

  test('the forward rule targets the first two AD DNS addresses on port "53"', () => {
    const targets = buildActiveDirectory().activedirectorydnsresolverrule.Properties.TargetIps as Json[];
    assert.deepEqual(
      targets.map((target) => target.Port),
      ['53', '53'],
    );
    assert.deepEqual(
      targets.map((target) => target.Ip['Fn::Select'][0]),
      [0, 1],
    );
  });

  test('the resolver rule association carries no tags (the L1 has no tag property)', () => {
    const association = buildActiveDirectory().activedirectorydnsresolverruleassociation;
    assert.equal(association.Properties.Tags, undefined);
  });
});

describe('DirectoryServiceCredentials branches', () => {
  test('the provider name is part of the secret construct ids', () => {
    const configFile = configWith({ 'directoryservice.provider': 'openldap' });
    const h = harness({ moduleId: 'directoryservice', moduleName: 'directoryservice', configFile });
    const credentials = new DirectoryServiceCredentials(
      h.ctx,
      'directoryservice-openldap-credentials',
      h.base.stack,
      'Admin',
    );
    const resources = h.template().Resources as Json;
    assert.equal(resources.openldapadminusername.Properties.Name, `${CLUSTER}-openldap-admin-username`);
    assert.equal(resources.openldapadminpassword.Properties.Name, `${CLUSTER}-openldap-admin-password`);
    assert.equal(resources.openldapadminusername.Properties.SecretString, 'Admin');
    assert.deepEqual(resources.openldapadminpassword.Properties.GenerateSecretString, {
      ExcludeCharacters: '$@;"\\\'',
      PasswordLength: 16,
    });
    // the secrets are tagged for IAM, and carry no deletion policy at all
    assert.deepEqual(resources.openldapadminusername.Properties.Tags, [
      { Key: 'idea:ModuleName', Value: 'directoryservice' },
    ]);
    assert.equal(resources.openldapadminusername.DeletionPolicy, undefined);
    assert.equal(credentials.credentialsProvided, false);
  });

  test('a supplied password is written verbatim instead of generated', () => {
    const h = harness({ moduleId: 'directoryservice', moduleName: 'directoryservice' });
    new DirectoryServiceCredentials(h.ctx, 'creds', h.base.stack, 'Admin', 'sample-password');
    const secret = (h.template().Resources as Json).awsmanagedactivedirectoryadminpassword;
    assert.equal(secret.Properties.SecretString, 'sample-password');
    assert.equal(secret.Properties.GenerateSecretString, undefined);
  });

  test('root_credentials_provided builds nothing and reads the ARNs from config', () => {
    const usernameArn = 'arn:aws:secretsmanager:us-east-2:123456789012:secret:sample-cluster-admin-username';
    const passwordArn = 'arn:aws:secretsmanager:us-east-2:123456789012:secret:sample-cluster-admin-password';
    const configFile = configWith({
      'directoryservice.root_credentials_provided': true,
      'directoryservice.root_username_secret_arn': usernameArn,
      'directoryservice.root_password_secret_arn': passwordArn,
    });
    const h = harness({ moduleId: 'directoryservice', moduleName: 'directoryservice', configFile });
    const credentials = new DirectoryServiceCredentials(h.ctx, 'creds', h.base.stack, 'Admin');
    assert.equal(credentials.credentialsProvided, true);
    assert.deepEqual(h.template().Resources ?? {}, {});
    assert.equal(credentials.getUsernameSecretArn(), usernameArn);
    assert.equal(credentials.getPasswordSecretArn(), passwordArn);
  });
});

describe('OAuthClientIdAndSecret', () => {
  test('both secrets are module-tagged and removable', () => {
    const h = harness({ moduleId: 'cluster-manager', moduleName: 'cluster-manager' });
    new OAuthClientIdAndSecret(
      h.ctx,
      'cluster-manager',
      'cluster-manager',
      h.base.stack,
      'sample-client-id',
      'sample-client-secret',
    );
    const resources = h.template().Resources as Json;
    const clientId = resources.clustermanagerclientid;
    const clientSecret = resources.clustermanagerclientsecret;
    assert.equal(clientId.Properties.Name, `${CLUSTER}-cluster-manager-client-id`);
    assert.equal(clientId.Properties.SecretString, 'sample-client-id');
    assert.equal(clientId.DeletionPolicy, 'Delete');
    assert.equal(clientId.UpdateReplacePolicy, 'Delete');
    assert.equal(clientSecret.Properties.Description, `cluster-manager ClientSecret, Cluster: ${CLUSTER}`);
    assert.deepEqual(clientSecret.Properties.Tags, [{ Key: 'idea:ModuleName', Value: 'cluster-manager' }]);
  });
});

describe('UserPool', () => {
  function buildUserPool(configFile?: string): Json {
    const h = harness({ moduleId: 'identity-provider', moduleName: 'identity-provider', configFile });
    new UserPool(h.ctx, `${CLUSTER}-user-pool`, h.base.stack, { removalPolicy: undefined });
    return h.template().Resources as Json;
  }

  test('the pool and both cluster groups are built with their documented settings', () => {
    const resources = buildUserPool();
    // the identity-provider stack adds the pre-token-generation trigger and may pass its own
    // invitation; this construct owns the rest, plus the invitation default
    const pool = resources.sampleoneuserpoolDA1677D2;
    assert.equal(pool.DeletionPolicy, 'Delete');
    assert.equal(pool.Properties.LambdaConfig, undefined);
    const properties = structuredClone(pool.Properties) as Json;
    const invite = properties.AdminCreateUserConfig.InviteMessageTemplate as Json;
    delete properties.AdminCreateUserConfig.InviteMessageTemplate;
    delete properties.Schema;
    const verification = 'The verification code to your new account is {####}';
    assert.deepEqual(properties, {
      AccountRecoverySetting: { RecoveryMechanisms: [{ Name: 'verified_email', Priority: 1 }] },
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
      AliasAttributes: ['email'],
      AutoVerifiedAttributes: ['email'],
      DeletionProtection: 'ACTIVE',
      EmailVerificationMessage: verification,
      EmailVerificationSubject: 'Verify your new account',
      EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
      MfaConfiguration: 'OPTIONAL',
      Policies: {
        PasswordPolicy: {
          MinimumLength: 14,
          RequireLowercase: true,
          RequireNumbers: true,
          RequireSymbols: true,
          RequireUppercase: true,
          TemporaryPasswordValidityDays: 7,
        },
      },
      SmsVerificationMessage: verification,
      UserPoolName: `${CLUSTER}-user-pool`,
      UserPoolTags: { 'idea:ClusterName': CLUSTER, Name: `${CLUSTER}-${CLUSTER}-user-pool` },
      UsernameConfiguration: { CaseSensitive: false },
      VerificationMessageTemplate: {
        DefaultEmailOption: 'CONFIRM_WITH_CODE',
        EmailMessage: verification,
        EmailSubject: 'Verify your new account',
        SmsMessage: verification,
      },
    });
    assert.equal(invite.EmailSubject, `(${CLUSTER}) Your IDEA Account`);
    assert.equal(
      invite.EmailMessage,
      '\n                Hello <b>{username}</b>,\n' +
        '                <br/><br/>\n' +
        `                You have been invited to join the ${CLUSTER} cluster.\n` +
        '                <br/>\n' +
        '                Your temporary password is <b>{####}</b>\n' +
        '                ',
    );
    const poolRef = { Ref: 'sampleoneuserpoolDA1677D2' };
    assert.deepEqual(resources.sampleoneuserpooladministratorsgroup.Properties, {
      Description: 'Administrators group (Sudo Users)',
      GroupName: 'administrators-cluster-group',
      Precedence: 1,
      UserPoolId: poolRef,
    });
    assert.deepEqual(resources.sampleoneuserpoolmanagersgroup.Properties, {
      Description: 'Managers group with limited administration access.',
      GroupName: 'managers-cluster-group',
      Precedence: 2,
      UserPoolId: poolRef,
    });
  });

  test('the custom attributes keep their declaration order and advanced security stays off', () => {
    const pool = buildUserPool().sampleoneuserpoolDA1677D2;
    assert.deepEqual(
      (pool.Properties.Schema as Json[]).map((entry) => entry.Name),
      ['email', 'cluster_name', 'aws_region', 'password_last_set', 'password_max_age'],
    );
    assert.equal(pool.Properties.UserPoolAddOns, undefined);
    assert.equal(pool.Properties.DeletionProtection, 'ACTIVE');
  });

  test('the domain prefix comes from domain_url when it is set', () => {
    const configFile = configWith({
      'identity-provider.cognito.domain_url': 'https://sample-prefix.auth.us-east-2.amazoncognito.com',
    });
    assert.deepEqual(buildUserPool(configFile).sampleoneuserpooldomainD94684BA.Properties, {
      Domain: 'sample-prefix',
      UserPoolId: { Ref: 'sampleoneuserpoolDA1677D2' },
    });
  });

  test('an empty domain_url regenerates the prefix on every synth', () => {
    const configFile = configWith({ 'identity-provider.cognito.domain_url': null });
    const first = buildUserPool(configFile).sampleoneuserpooldomainD94684BA.Properties.Domain as string;
    const second = buildUserPool(configFile).sampleoneuserpooldomainD94684BA.Properties.Domain as string;
    assert.match(first, new RegExp(`^${CLUSTER}-[0-9a-f-]{36}$`));
    assert.notEqual(first, second);
  });
});
