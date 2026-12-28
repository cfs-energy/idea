# Sign-in and single sign-on

IDEA signs its own tokens with an asymmetric AWS KMS key and checks passwords against the cluster directory. New clusters do not create an Amazon Cognito user pool.

## Single sign-on

OpenID Connect (OIDC) single sign-on is the supported setup for a running cluster. Running without single sign-on is only for setting a new cluster up; while it is off, administrators see a notice in the portal. SAML single sign-on is not supported once a cluster issues IDEA tokens.

Configure OIDC after at least one enabled administrator account other than `clusteradmin` has an email address:

```bash
./idea-admin.sh sso configure \
  --cluster-name <cluster-name> --aws-region <aws-region> \
  --provider-name <provider-name> --provider-type OIDC \
  --provider-email-attribute email \
  --oidc-client-id <client-id> --oidc-client-secret <client-secret> \
  --oidc-issuer <issuer-url>
```

`sso configure` prints the portal redirect URL to register at your identity provider before writing settings.

## First sign-in and break glass

When single sign-on is on, password sign-in is refused for every account, including `clusteradmin`, unless the local sign-in window (`identity-provider.local_sign_in.open_until`) is open. The same command opens first sign-in on a new cluster and break-glass access when your identity provider is down:

```bash
./idea-admin.sh local-sign-in open --hours 2 --cluster-name <cluster-name> --aws-region <aws-region>
./idea-admin.sh local-sign-in status --cluster-name <cluster-name> --aws-region <aws-region>
./idea-admin.sh local-sign-in close --cluster-name <cluster-name> --aws-region <aws-region>
```

On a writable directory this sets a new random password for `clusteradmin` and prints it once, with the address to sign in at (`https://<portal address>/#/auth/administrator`). The normal sign-in page does not link there. On a directory IDEA cannot write to, it opens the window and the directory's own password applies. Sessions created this way end when the window closes.

### Manual ECS Exec steps

If you need to run the command directly through ECS Exec (requires `ecs:ListTasks`, `ecs:DescribeTasks`, `ecs:ExecuteCommand`, and `ssm:StartSession`):

1. Find the cluster-manager service and a running task:

```bash
aws ecs list-tasks --cluster <cluster-name>-ecs --service-name <cluster-name>-cluster-manager \
  --desired-status RUNNING --region <aws-region>
```

2. Open a shell in the container:

```bash
aws ecs execute-command --cluster <cluster-name>-ecs --task <task-arn> \
  --container cluster-manager-container --command /bin/bash --interactive --region <aws-region>
```

3. Run the sign-in window command inside the container:

```bash
ideactl accounts open-local-sign-in --hours 2
```

4. Close the window as soon as you finish, then exit the shell:

```bash
ideactl accounts close-local-sign-in
exit
```

## Two-run upgrade from Cognito

Upgrading an older cluster that still has a Cognito user pool takes two runs. Interrupted runs resume when you run the same command again.

1. Run 1 deploys the KMS signing key and makes every service (and the DCV broker) accept both Cognito and IDEA tokens while Cognito still signs people in. SAML is allowed with a warning during run 1:

```bash
./idea-admin.sh upgrade-cluster --migration-mode --cluster-name <cluster-name> --aws-region <aws-region>
```

2. Move SAML single sign-on to OIDC if the cluster still uses SAML.
3. With OIDC single sign-on, print the portal's redirect URL, register it at the identity provider beside the existing one, confirm it, then sign in to the portal once. Run 2 stops before it changes anything until this is done:

```bash
./idea-admin.sh sso show-idp-info --provider-type OIDC --cluster-name <cluster-name> --aws-region <aws-region>
./idea-admin.sh sso confirm-callback --cluster-name <cluster-name> --aws-region <aws-region>
```

4. Run 2 copies the provider's settings out of the user pool, then sets `identity-provider.token_issuer` to `idea` so cluster-manager issues new tokens. Everyone signs in again. The Cognito user pool stays in place, unused, so setting `identity-provider.token_issuer` back to `cognito` restores the earlier sign-in:

```bash
./idea-admin.sh upgrade-cluster --cluster-name <cluster-name> --aws-region <aws-region>
```

5. After run 2 is verified and you no longer need a fallback, remove the Cognito user pool and its module clients:

```bash
./idea-admin.sh sso remove-user-pool --cluster-name <cluster-name> --aws-region <aws-region>
```

## Passwords

A password is checked by signing in to the directory with it, so people use their user name, not their email address, and an OpenLDAP directory of your own should accept TLS (`ldaps://`). There is no "forgot password" email: an administrator sets a new password, or the person changes it in the directory.
