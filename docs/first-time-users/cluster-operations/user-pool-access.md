# User pool access and single sign-on

IDEA keeps its accounts in an Amazon Cognito user pool. From 26.12.2 nothing outside the cluster can use that user pool by default. One setting controls it:

| Setting | Default | What it does |
| --- | --- | --- |
| `identity-provider.cognito.block_public_access` | on, also when the setting is missing | The user pool has no public sign-in domain, and a web ACL admits only the addresses the cluster calls Cognito from. `false` keeps the domain and attaches no web ACL. |
| `identity-provider.cognito.allowed_egress_cidrs` | `[]` | Public IPv4 ranges the cluster calls Cognito from. Set it only when traffic does not leave through NAT gateways of the cluster's own VPC, for example through a proxy, a transit gateway or a firewall. |

People sign in to the portal as before. The local administrator's password sign-in never uses the domain and is not affected by the web ACL. A script outside the cluster that calls the user pool directly, for a token or for its signing keys, stops working; use the portal's API tokens instead.

{% hint style="warning" %}
The next release stops using Cognito. SAML sign-in and passwords for ordinary accounts depend on it, so plan to move to OIDC single sign-on. Upgrade to 26.12.2 first, and do not skip it: its services are the first that can take sign-ins from somewhere other than Cognito.
{% endhint %}

## What an upgrade does

| Cluster | During `upgrade-cluster` | Left for you |
| --- | --- | --- |
| New | Created without the domain | Nothing |
| No single sign-on | Removes the domain at the end of the run, after every module verified without it | Nothing |
| OIDC single sign-on | Keeps the domain and signs in as before, and prints the steps below | [Move OIDC sign-in to the portal](#move-oidc-sign-in-to-the-portal) |
| SAML single sign-on | Keeps the domain, because Cognito receives SAML responses only there | Nothing |

While a cluster has the domain, the web ACL also lets anyone reach the domain's sign-in and token addresses, which single sign-on needs. Everything else is blocked.

If the upgrade cannot tell which addresses the cluster calls Cognito from, it attaches no web ACL and says why: a wrong list would block the cluster itself. Set `allowed_egress_cidrs` and deploy `identity-provider` again. If the user pool already has a web ACL of yours, it is left in place and the cluster's own is not attached. Deploy `identity-provider` again after a change to the VPC's NAT gateways, and before the old addresses go.

The role that runs the upgrade needs `wafv2` create, update, tag and associate permissions, `wafv2:GetWebACLForResource`, `ec2:DescribeRouteTables`, `ec2:DescribeNatGateways` and `ec2:DescribeVpcEndpoints`.

## Move OIDC sign-in to the portal

With the domain gone, the portal talks to the identity provider itself, so the provider has to accept the portal's own redirect URL. IDEA cannot check that, so nothing changes until you confirm it.

1. Print the portal's redirect URL, and add it to the application at the identity provider. Keep the one that is there. The application must be a web application with a client secret, and must send the email address (the `email` scope).

    ```bash
    ./idea-admin.sh sso show-idp-info --cluster-name <CLUSTER_NAME> --aws-region <REGION> --provider-type OIDC
    ```

2. Confirm it. New sign-ins now go through the portal.

    ```bash
    ./idea-admin.sh sso confirm-callback --cluster-name <CLUSTER_NAME> --aws-region <REGION>
    ```

3. Sign in with single sign-on in a new private window. If it fails, `sso confirm-callback --undo` with the same options goes back at once, and the cluster manager log says why.

4. Remove the domain.

    ```bash
    ./idea-admin.sh sso remove-domain --cluster-name <CLUSTER_NAME> --aws-region <REGION>
    ```

At a person's first sign-in, the portal finds their account by email address and saves the provider's permanent ID for them. Later sign-ins go by that ID, so an address given to someone else does not open the account. If a person's account at the provider was deleted and made again, disable their IDEA account and enable it, and the next sign-in links it again. A first sign-in is refused when no enabled account, or more than one, has the address, or when the provider says the address is not verified. The cluster administrator cannot sign in through single sign-on; someone who shares the administrator's address gets their own account.

On a cluster without the domain, set up OIDC with `sso show-idp-info` and `sso configure`; there is nothing to confirm. `sso configure` refuses SAML there: turn the setting off first, as below.

## Turn it off

Turning it off creates the same domain again and removes the web ACL. Do this before going back to a release older than 26.12.2, and keep the domain's redirect URL at the identity provider until you are sure you will not need it.

```bash
./idea-admin.sh config set --cluster-name <CLUSTER_NAME> --aws-region <REGION> \
  'Key=identity-provider.cognito.block_public_access,Type=bool,Value=false'
./idea-admin.sh deploy identity-provider --upgrade --cluster-name <CLUSTER_NAME> --aws-region <REGION>
./idea-admin.sh deploy cluster-manager scheduler vdc --upgrade --cluster-name <CLUSTER_NAME> --aws-region <REGION>
```

A deploy from an older release does not know the resources this release added (the portal's sign-in key and the second client of the scheduler and the desktop controller), so its change-set guard refuses to remove them and names each one. Nothing uses them once the setting is off: pass `--allow-replacement <LOGICAL_ID>` for those names only.

To keep a cluster as it is through an upgrade, run only the first command before the upgrade.
