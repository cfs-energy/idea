import type { Construct } from 'constructs';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';

import type { IdeaContext } from './base.ts';

/**
 * The user pool domain's paths a sign-in redirect or a token request uses. Browsers and the
 * identity provider's redirect reach them from anywhere, so they stay open while the domain exists.
 */
export const HOSTED_SIGN_IN_PATHS = [
  '/authorize',
  '/oauth2/authorize',
  '/oauth2/idpresponse',
  '/saml2/idpresponse',
  '/oauth2/token',
] as const;

/**
 * The web ACL on the user pool: blocks everything except the cluster's own egress addresses and,
 * with `hostedSignIn`, the domain's sign-in paths. A user pool web ACL sees the domain's pages and
 * the API operations that take no AWS credentials (`InitiateAuth`, `ForgotPassword`,
 * `ChangePassword`, `GetClientToken` and the rest). IAM-signed `Admin*` calls do not pass through it.
 */
export class UserPoolWebAcl {
  readonly webAcl: wafv2.CfnWebACL;

  constructor(ctx: IdeaContext, scope: Construct, props: { userPoolArn: string; egressCidrs: string[]; hostedSignIn: boolean }) {
    const name = `${ctx.clusterName}-user-pool`;
    const tags = [
      { key: 'Name', value: name },
      { key: 'idea:ClusterName', value: ctx.clusterName },
      { key: 'idea:Module', value: 'identity-provider' },
    ];
    const visibility = (metricName: string): wafv2.CfnWebACL.VisibilityConfigProperty => ({
      cloudWatchMetricsEnabled: true,
      metricName,
      sampledRequestsEnabled: true,
    });
    const egress = new wafv2.CfnIPSet(scope, `${name}-egress`, {
      name: `${name}-egress`,
      description: `Addresses ${ctx.clusterName} calls its user pool from`,
      scope: 'REGIONAL',
      ipAddressVersion: 'IPV4',
      addresses: props.egressCidrs,
      tags,
    });
    const rules: wafv2.CfnWebACL.RuleProperty[] = [
      {
        name: 'cluster-egress',
        priority: 0,
        action: { allow: {} },
        statement: { ipSetReferenceStatement: { arn: egress.attrArn } },
        visibilityConfig: visibility(`${name}-cluster-egress`),
      },
    ];
    if (props.hostedSignIn) {
      rules.push({
        name: 'hosted-sign-in',
        priority: 1,
        action: { allow: {} },
        statement: {
          orStatement: {
            statements: HOSTED_SIGN_IN_PATHS.map((path) => ({
              byteMatchStatement: {
                searchString: path,
                positionalConstraint: 'EXACTLY',
                fieldToMatch: { uriPath: {} },
                textTransformations: [{ priority: 0, type: 'NONE' }],
              },
            })),
          },
        },
        visibilityConfig: visibility(`${name}-hosted-sign-in`),
      });
    }
    this.webAcl = new wafv2.CfnWebACL(scope, `${name}-web-acl`, {
      name,
      scope: 'REGIONAL',
      description: `Only ${ctx.clusterName} itself may call its user pool`,
      defaultAction: { block: {} },
      rules,
      visibilityConfig: visibility(name),
      // Client secrets, cookies and one-time codes never reach the sampled requests.
      dataProtectionConfig: {
        dataProtections: [
          ...['authorization', 'cookie'].map((header) => ({
            action: 'SUBSTITUTION',
            field: { fieldType: 'SINGLE_HEADER', fieldKeys: [header] },
          })),
          { action: 'SUBSTITUTION', field: { fieldType: 'QUERY_STRING' } },
        ],
      },
      tags,
    });
    new wafv2.CfnWebACLAssociation(scope, `${name}-web-acl-association`, {
      resourceArn: props.userPoolArn,
      webAclArn: this.webAcl.attrArn,
    });
  }
}
