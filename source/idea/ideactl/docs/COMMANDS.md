# ideactl command reference

This page describes what the `ideactl` binary does today. Option spellings in the tables match `ideactl <command> --help`.

Every command also accepts `-h, --help` (`display help for command`). That flag is omitted from the tables below. With no arguments, `ideactl` prints the root help and exits 0.

`--aws-profile` is optional wherever it appears. When it is set, that action uses the named profile. `--cluster-name` and `--aws-region` are required by the parser wherever the table says yes, even when `--help` does not print the word required.

Local cluster files live under `$IDEA_USER_HOME/clusters/<cluster>/<region>/` (`IDEA_USER_HOME` defaults to `~/.idea`): `values.yml`, `config/`, `_cdk/`, `deployments/`, `logs/`, `support/`.

## Exit codes

These apply to every command unless a command section names a more specific code.

| Code | When |
| --- | --- |
| 0 | Success, `--help`, or the operator declined a confirmation prompt. |
| 1 | Missing required flags or arguments, invalid values, cluster configuration errors, a refused change set, a missing AWS profile, configuration tables that do not exist, or `ExitWithCode(1)`. |
| other | A spawned `cdk` process returned that code. |
| 1 plus a traceback | Any other thrown error, including a failed integration-test run and an aborted cluster deletion. The process prints `Command failed with error: ...` and then the stack. |

A configuration table that has not been created prints one red line ending in `Is the cluster configuration synced?` and exits 1.

## `ideactl`

IDEA cluster administration.

**Usage:** `ideactl [options] [command]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `-V, --version` | no | none | no |

**Reads:** `IDEA_VERSION.txt` for `-V`. **Changes:** nothing. **Example:** `ideactl -h`

## `about`

Print the release version.

**Usage:** `ideactl about [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--no-banner` | no | none | no |

**Reads:** `IDEA_VERSION.txt` (or `IDEA_VERSION`). **Changes:** nothing. **Exit codes:** 0. **Example:** `ideactl about`

`--no-banner` is accepted and ignored. The command always prints `ideactl <version>` and never prints a banner.

## `quick-setup-help`

Print the packaged `values.yml` template.

**Usage:** `ideactl quick-setup-help [options]`

No command-specific options.

**Reads:** the packaged `resources/config/values.yml`. **Changes:** nothing. **Example:** `ideactl quick-setup-help`

## `quick-setup`

Install a new cluster: generate and update configuration, bootstrap CDK, deploy modules in priority order, then wait for health checks.

**Usage:** `ideactl quick-setup [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--values-file <values-file>` | yes | none | no |
| `--existing-resources` | no | none | no |
| `--termination-protection <termination-protection>` | yes | `"true"` | no |
| `--deployment-id <deployment-id>` | yes | none | no |
| `--optimize-deployment` | no | none | no |
| `--force` | no | none | no |
| `--skip-config` | no | none | no |
| `--rollback` | no | `true` | no |
| `--no-rollback` | no | none | no |
| `--module-set <module-set>` | yes | `"default"` | no |
| `--allow-replacement <logical-id>` | yes, repeatable | none | no |

**Reads:** `--values-file` or an interactive installer; DynamoDB cluster tables after update. **Changes:** local `values.yml` and `config/`, DynamoDB modules and settings tables, the `<cluster>-bootstrap` stack, module CloudFormation stacks, bootstrap packages in the cluster bucket. **Exit codes:** 1 if `--skip-config` is set without `--values-file`; 0 if the operator aborts the deploy prompt.

**Example:** `ideactl quick-setup --values-file ./values.yml --force --module-set default`

`--termination-protection` is a string. Values `true`, `yes`, `y`, `1`, and `on` (any case) count as true. `--skip-config` skips generate and update and still prints the settings table, modules table, bootstrap, and deploy.

## `config`

Configuration options. A group; it prints its subcommand list.

**Usage:** `ideactl config [options] [command]`

No command-specific options.

**Example:** `ideactl config -h`

## `config generate`

Render `values.yml` and the local `config/` tree from templates.

**Usage:** `ideactl config generate [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--values-file <values-file>` | yes | none | no |
| `--config-dir <config-dir>` | yes | none | no |
| `--force` | no | none | no |
| `--existing-resources` | no | none | no |
| `--regenerate` | no | none | no |

**Reads:** `--values-file` if given, otherwise an interactive installer (STS for the account id). **Changes:** writes `values.yml` and `config/` under `--config-dir` or `~/.idea/clusters/<cluster>/<region>/`. **Exit codes:** 1 if `--config-dir` does not exist, or cluster name or region is missing; 0 if the overwrite prompt is declined.

**Example:** `ideactl config generate --values-file ./values.yml --force`

With `--values-file`, `--existing-resources` and `--regenerate` are not used. Without `--force`, a non-empty target directory is prompted and then cleared. With `--force`, that cleanup is skipped.

## `config update`

Push the local `config/` tree into the cluster settings and modules tables.

**Usage:** `ideactl config update [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--aws-region <aws-region>` | yes | none | yes |
| `--force` | no | none | no |
| `--overwrite` | no | none | no |
| `--key-prefix <key-prefix>` | yes | none | no |
| `--config-dir <config-dir>` | yes | none | no |
| `--module-set <module-set>` | yes | `"default"` | no |

**Reads:** `<config-dir>/config` or `~/.idea/clusters/<cluster>/<region>/config`. **Changes:** creates the DynamoDB tables if needed, then syncs modules and settings. Existing keys are skipped unless `--overwrite` is set. **Exit codes:** 1 if the config directory is missing or the local cluster name or region does not match; 0 if the operator chooses Exit.

**Example:** `ideactl config update --cluster-name sample-cluster --aws-region us-east-2 --force`

Without `--force`, the prompt is `Yes` / `Reload Changes` / `Exit`.

## `config set`

Write one or more typed settings keys.

**Usage:** `ideactl config set [options] <entries...>`

| Argument | Required | Help text |
| --- | --- | --- |
| `entries` | yes, variadic | `Key=KEY_NAME,Type=[str|int|float|bool|list<str>|list<int>|list<float>|list<bool>],Value=VALUE` |

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--aws-region <aws-region>` | yes | none | yes |
| `--force` | no | none | no |

**Reads:** nothing local. **Changes:** DynamoDB settings rows via `setConfigEntry`. **Exit codes:** 1 on a malformed entry; 0 if the confirm prompt is declined.

An exact `Value=` on a `str` key writes an empty string. Any other type, and a blank `Value= `, is refused.

**Example:** `ideactl config set --cluster-name sample-cluster --aws-region us-east-2 --force 'Key=cluster.locale,Type=str,Value=en_US'`

`list<bool>` is accepted and stored as a list of strings. Keys may not contain `,` or `:`.

## `config show`

Print cluster settings. The help summary says yaml. The default output is a table.

**Usage:** `ideactl config show [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--aws-region <aws-region>` | yes | none | yes |
| `-q, --query <query>` | yes | none | no |
| `--format <format>` | yes | none (omitted means table; choices `table`, `yaml`, `raw`) | no |

**Reads:** DynamoDB `<cluster>.cluster-settings`. `--aws-region` is required by the parser and is not used to name the table. **Changes:** nothing.

**Example:** `ideactl config show --cluster-name sample-cluster --aws-region us-east-2 --format yaml`

`--query` is a regular expression matched from the start of the key, not a search anywhere in the key.

## `config export`

Write the DynamoDB settings back to a `config/` tree. Refuses a non-empty target directory.

**Usage:** `ideactl config export [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--aws-region <aws-region>` | yes | none | yes |
| `--export-dir <export-dir>` | yes | cluster `config/` directory | no |

**Reads:** `<cluster>.cluster-settings` and `<cluster>.modules`. **Changes:** writes `idea.yml` and `<module-id>/settings.yml` under the export directory.

**Example:** `ideactl config export --cluster-name sample-cluster --aws-region us-east-2 --export-dir /tmp/sample-cluster-config`

## `config delete`

Delete every settings key under each given prefix. There is no confirmation prompt.

**Usage:** `ideactl config delete [options] <config-key-prefixes...>`

| Argument | Required | Help text |
| --- | --- | --- |
| `config-key-prefixes` | yes, variadic | config key prefixes |

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--aws-region <aws-region>` | yes | none | yes |

**Reads:** nothing local. **Changes:** DynamoDB settings rows matching each prefix. **Example:** `ideactl config delete --cluster-name sample-cluster --aws-region us-east-2 global-settings.custom_tags`

## `config diff`

Compare local `config/` files to the settings table as MODIFIED, DELETED, or ADDED.

**Usage:** `ideactl config diff [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--aws-region <aws-region>` | yes | none | yes |
| `--config-dir <config-dir>` | yes | cluster `config/` directory | no |

**Reads:** local `config/` and DynamoDB `<cluster>.cluster-settings`. **Changes:** nothing. **Example:** `ideactl config diff --cluster-name sample-cluster --aws-region us-east-2`

## `config preview-upgrade`

Print the configuration drift an upgrade would apply, without writing it. Missing or unverifiable release images appear as blocking findings; the complete preview is printed before exiting with code 1. `--skip-release-image-check` skips the registry lookup, logs that the image was not verified, and keeps the proposed image move, except on GovCloud when `ecs.image_repositories.aws-us-gov` is unset: the public fallback is always resolved to a manifest digest and written as `tag@sha256:...`.

**Usage:** `ideactl config preview-upgrade [options] [modules...]`

| Argument | Required | Help text |
| --- | --- | --- |
| `modules` | no, variadic | module ids |

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--aws-region <aws-region>` | yes | none | yes |
| `--base-os <base-os>` | yes | none | no |
| `--values-file <values-file>` | yes | cluster `values.yml` | no |
| `--skip-release-image-check` | no | none | no |
| `--skip-global-settings-update` | no | none | no |

**Reads:** cluster tables, local or supplied `values.yml`, AMI maps. **Changes:** nothing. **Example:** `ideactl config preview-upgrade --cluster-name sample-cluster --aws-region us-east-2 --base-os amazonlinux2023`

## `config save-values`

Upload `values.yml` to the cluster bucket at `values/values.yml`.

**Usage:** `ideactl config save-values [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--aws-region <aws-region>` | yes | none | yes |
| `--values-file <values-file>` | yes | cluster `values.yml` | no |

**Reads:** the values file; DynamoDB `cluster.cluster_s3_bucket` or STS plus the conventional bucket name. **Changes:** S3 object `values/values.yml`. **Example:** `ideactl config save-values --cluster-name sample-cluster --aws-region us-east-2`

## `config download-values`

Download `values/values.yml` from the cluster bucket.

**Usage:** `ideactl config download-values [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--aws-region <aws-region>` | yes | none | yes |
| `--values-dir <values-dir>` | yes | none | no |

**Reads:** S3 `values/values.yml`. **Changes:** writes `values.yml` to `--values-dir` or the cluster directory. Reloads the body through YAML so the file is a dump of the parsed document, not the raw object bytes. **Exit codes:** 1 if the object is missing.

**Example:** `ideactl config download-values --cluster-name sample-cluster --aws-region us-east-2 --values-dir /tmp/sample-cluster`

## `cdk`

CDK options. A group.

**Usage:** `ideactl cdk [options] [command]`

No command-specific options. **Example:** `ideactl cdk -h`

## `cdk synth`

Synthesize the CloudFormation template for one module.

**Usage:** `ideactl cdk synth [options] <module>`

| Argument | Required | Help text |
| --- | --- | --- |
| `module` | yes | module id |

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--deployment-id <deployment-id>` | yes | none | no |
| `--module-set <module-set>` | yes | `"default"` | no |

**Reads:** DynamoDB cluster config. **Changes:** writes under the cluster `_cdk/` directory and runs `cdk synth`. **Example:** `ideactl cdk synth --cluster-name sample-cluster --aws-region us-east-2 metrics`

## `cdk diff`

Compare one module template to the deployed stack.

**Usage:** `ideactl cdk diff [options] <module>`

| Argument | Required | Help text |
| --- | --- | --- |
| `module` | yes | module id |

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--deployment-id <deployment-id>` | yes | none | no |
| `--module-set <module-set>` | yes | `"default"` | no |

**Reads:** DynamoDB cluster config and the live stack. **Changes:** none besides local CDK output. **Example:** `ideactl cdk diff --cluster-name sample-cluster --aws-region us-east-2 metrics`

## `cdk cdk-app`

Build exactly one stack and synthesize it. This is the `--app` re-entry the CDK CLI runs, not an operator command.

**Usage:** `ideactl cdk cdk-app [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--aws-region <aws-region>` | yes | none | yes |
| `--module-name <module-name>` | yes | none | yes |
| `--module-id <module-id>` | yes | none | yes |
| `--deployment-id <deployment-id>` | yes | none | no |
| `--termination-protection <termination-protection>` | yes | `"true"` | no |
| `--config-file <config-file>` | yes | none | no |
| `--synth-reads <synth-reads>` | yes | none | no |

**Reads:** DynamoDB, or `--config-file` and `--synth-reads` replay files. **Changes:** writes a CDK assembly under the process working directory. **Example:** `ideactl cdk cdk-app --cluster-name sample-cluster --aws-region us-east-2 --module-name metrics --module-id metrics`

## `bootstrap`

Render the CDK toolkit template and run `cdk bootstrap` for the cluster.

**Usage:** `ideactl bootstrap [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--aws-region <aws-region>` | yes | none | yes |
| `--termination-protection <termination-protection>` | yes | `"true"` | no |
| `--custom-permissions-boundary <name>` | yes | `""` | no |
| `--cloudformation-execution-policies <policies>` | yes | `""` | no |
| `--public-access-block-configuration <public-access-block-configuration>` | yes | `"true"` | no |
| `--module-set <module-set>` | yes | `"default"` | no |

**Reads:** DynamoDB `cluster.cluster_s3_bucket` and custom tags. **Changes:** writes `_cdk/cdk_toolkit_stack.yml`, then creates or updates `<cluster>-bootstrap` and uses the cluster bucket as the CDK staging bucket. Empty permissions-boundary and execution-policy strings are omitted from the CDK argv. **Exit codes:** the `cdk` process code.

**Example:** `ideactl bootstrap --cluster-name sample-cluster --aws-region us-east-2`

## `deploy`

Host control-plane deployments and upgrades were removed in 26.11. Complete the ECS migration with the 26.10.9 administrator first. See the [recovery command](../../../../docs/first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster.md#recovery-with-the-26109-administrator).

Deploy module stacks. `all` may be the only module id and means every undeployed module (or every module with `--upgrade`).

After the ECS stack deploys, a configured directory provider checks the host pool: hosts on an old launch template that have not published `idea.directory=joined` stop the command with a rerun command. `--refresh-hosts` opts into an instance refresh of the host group when a host is outdated (every host is replaced, new hosts first; hosts protected by managed termination are replaced after managed draining moves their tasks); operators may instead refresh the host group themselves and rerun. Refresh progress prints every minute and times out after 90 minutes. Right before the bastion-host module, every host must carry `idea.directory=joined`: joins are checked every 30 seconds, pending hosts print every two minutes, and the wait fails after 45 minutes with `idea-directory-join.service` diagnostics. An API rejection of `MaxHealthyPercentage` is reported before retrying without it and retaining `MinHealthyPercentage: 100`.

**Usage:** `ideactl deploy [options] <modules...>`

| Argument | Required | Help text |
| --- | --- | --- |
| `modules` | yes, variadic | module ids, or `all` |

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--termination-protection <termination-protection>` | yes | `"true"` | no |
| `--deployment-id <deployment-id>` | yes | none | no |
| `--refresh-hosts` | no | none | no |
| `--upgrade` | no | none | no |
| `--force-build-bootstrap` | no | none | no |
| `--rollback` | no | `true` | no |
| `--no-rollback` | no | none | no |
| `--optimize-deployment` | no | none | no |
| `--module-set <module-set>` | yes | `"default"` | no |
| `--allow-replacement <logical-id>` | yes, repeatable | none | no |

**Reads:** DynamoDB modules and settings. If the deployment includes `ecs`, also reads the account `awsvpcTrunking` setting. **Changes:** bootstrap packages in the cluster bucket, CloudFormation stacks via a change set that is inspected before execute, `deployments/<id>/<module>-outputs.json`. After the `cluster` module deploys, any `cluster.network.client_ip` address the cluster prefix list does not already hold is added to it; nothing is ever removed. Using `all` with any other module id exits 1 (`fatal error - use of "all" deployment must be the only requested module`). If `awsvpcTrunking` is not enabled, the command prints the exact `aws ecs put-account-setting-default` command and exits 1 without deploying.

If all requested modules are already deployed, the command keeps the already-deployed message and exits 1. Pass `--upgrade` to re-deploy them.

**Example:** `ideactl deploy --cluster-name sample-cluster --aws-region us-east-2 metrics`

A change set that would replace or remove a stateful resource is refused unless that logical id is passed to `--allow-replacement`.

## `replace`

Replace one stateful component, deliberately. An upgrade and a migration never replace one: the change-set guard refuses it, and the synthesized templates carry `UpdateReplacePolicy: Retain` on the resources an upgrade has never replaced, so an accidental replacement stops rather than proceeding. This is the path for the case where it is intended.

**Usage:** `ideactl replace [options] <component>`

| Argument | Required | Help text |
| --- | --- | --- |
| `component` | yes | one of: search-domain, directory, user-pool, shared-file-system, backup-vault |

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--module-set <module-set>` | yes | `"default"` | no |
| `--deployment-id <deployment-id>` | yes | none | no |
| `--confirm <component>` | yes | none | no |

The command always prints what is lost before anything else happens, then stops unless `--confirm` repeats the component name exactly. No other value proceeds, including `yes` or `true`. `shared-file-system` and `backup-vault` print their consequence and refuse: moving to a new file system is a copy while both exist, and a replacement backup vault is empty with no way to move the old recovery points into it.

It does not create a replacement by itself. CloudFormation replaces a resource when a property that cannot be changed in place changes, so the order is: change the setting, then run this. The printed warning names the properties that force it for that component. If the change set holds no replacement of that component, the deploy runs and nothing is replaced.

**Reads:** DynamoDB modules and settings. **Changes:** the one module stack that owns the component, through the same inspected change set as `deploy`, with the replacement permitted for that one resource type only. A removal is never permitted by this command.

**Example:** `ideactl replace search-domain --cluster-name sample-cluster --aws-region us-east-2 --confirm search-domain`

## `check-cluster-status`

GET each app module `/healthcheck` and the analytics dashboards URL. TLS is not verified.

**Usage:** `ideactl check-cluster-status [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--wait` | no | none | no |
| `--wait-timeout <seconds>` | yes | `900` | no |
| `--debug` | no | none | no |
| `--module-set <module-set>` | yes | `"default"` | no |

**Reads:** DynamoDB cluster config, then HTTPS GET. **Changes:** nothing. **Exit codes:** 1 if any endpoint is not HTTP 200 after the last pass.

**Example:** `ideactl check-cluster-status --cluster-name sample-cluster --aws-region us-east-2 --wait --wait-timeout 120`

Without `--wait`, `--wait-timeout` does not change the single pass. With `--wait`, the loop sleeps 60 seconds between passes until every endpoint succeeds or the timeout is reached.

## `list-modules`

Print Title, Name, Module ID, Type, Stack Name, Version, and Status.

**Usage:** `ideactl list-modules [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |

**Reads:** DynamoDB `<cluster>.modules`. **Changes:** nothing. **Example:** `ideactl list-modules --cluster-name sample-cluster --aws-region us-east-2`

## `show-connection-info`

Print portal, bastion SSH, Session Manager, and analytics URLs for deployed modules. A container bastion keeps the `ec2-user` key-pair login, uses its fixed public IP or internal NLB DNS name, and omits the instance Session Manager URL. Directory accounts also keep their shared-home SSH keys.

**Usage:** `ideactl show-connection-info [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--module-set <module-set>` | yes | `"default"` | no |

**Reads:** DynamoDB cluster config. **Changes:** nothing. **Example:** `ideactl show-connection-info --cluster-name sample-cluster --aws-region us-east-2`

If nothing is deployed, the command prints an error to stderr and still exits 0.

## `return-hosts`

Drain and remove a container host the host group holds beyond its minimum. Managed scaling only removes an empty host and nothing moves tasks off one, so an upgrade that borrowed a host leaves it in service. The newest extra host is drained, its tasks move under the services' deployment rules, its scale-in protection is cleared and the group shrinks by one. `upgrade-cluster` runs the same step at its end unless `--keep-borrowed-hosts` is set.

**Usage:** `ideactl return-hosts [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |

**Reads:** DynamoDB cluster config, the capacity provider, the host group and the container instances. **Changes:** one container instance to DRAINING, its scale-in protection, and the host group's desired capacity. **Exit codes:** 1 on an error before the drain; a host that does not empty within 15 minutes stays in service, draining, and the command prints a warning.

**Example:** `ideactl return-hosts --cluster-name sample-cluster --aws-region us-east-2`

## `upgrade-cluster`

Upgrade an ECS cluster: refuse any deployed module below 26.10.0 or with an unreadable version, refuse host-mode and incomplete host-migration settings, check end-of-life OS references, preview drift, then run phases 1 to 4 (values base OS, global settings backup and rewrite, optional full config sync, compute and directory AMIs, then module deployment). Empty `modules` means every module. Settings and deployed module versions are read back before success. A values upload failure after deployment is a warning with a recovery command.

After the ECS stack deploys, a configured directory provider checks the host pool: hosts on an old launch template that have not published `idea.directory=joined` stop the command with a rerun command. `--refresh-hosts` opts into an instance refresh of the host group when a host is outdated (every host is replaced, new hosts first; hosts protected by managed termination are replaced after managed draining moves their tasks); operators may instead refresh the host group themselves and rerun. Refresh progress prints every minute and times out after 90 minutes. Right before the bastion-host module, every host must carry `idea.directory=joined`: joins are checked every 30 seconds, pending hosts print every two minutes, and the wait fails after 45 minutes with `idea-directory-join.service` diagnostics. An API rejection of `MaxHealthyPercentage` is reported before retrying without it and retaining `MinHealthyPercentage: 100`.

**Usage:** `ideactl upgrade-cluster [options] [modules...]`

| Argument | Required | Help text |
| --- | --- | --- |
| `modules` | no, variadic | module ids |

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--termination-protection <termination-protection>` | yes | `"true"` | no |
| `--refresh-hosts` | no | none | no |
| `--keep-borrowed-hosts` | no | none | no |
| `--deployment-id <deployment-id>` | yes | none | no |
| `--base-os <base-os>` | yes | none | no |
| `--force-build-bootstrap` | no | none | no |
| `--rollback` | no | `true` | no |
| `--no-rollback` | no | none | no |
| `--optimize-deployment` | no | `true` | no |
| `--no-optimize-deployment` | no | none | no |
| `--serial` | no | none | no |
| `--max-parallel <count>` | yes | `"4"` | no |
| `--module-set <module-set>` | yes | `"default"` | no |
| `--force` | no | none | no |
| `--accept-config-drift` | no | none | no |
| `--allow-replacement <logical-id>` | yes, repeatable | none | no |
| `--skip-release-image-check` | no | none | no |
| `--skip-global-settings-update` | no | none | no |
| `--disable-eol-stacks-in-use` | no | none | no |
| `--migration-mode` | no | none | no |

Module stacks of one deployment priority deploy together (the scheduler beside the desktop stack, the four settings-only stacks after `cluster` together); groups still run in priority order. On an upgrade, a deployed bastion deploys with the scheduler and desktop stacks, after the cluster manager, and a deployed analytics module deploys with the settings-only stacks once every deployed cluster manager, scheduler and desktop controller publishes its own OpenSearch rule (otherwise it follows them). `--max-parallel` bounds the stacks of one group in flight. When a stack fails, the others of its group finish, nothing else starts, values.yml is saved to the cluster bucket, and the error names every failed stack. Lines from stacks deploying together are prefixed with the stack name. `--serial` keeps the earlier groups (analytics and the bastion each on their own). `--no-optimize-deployment` deploys one stack at a time. Each phase and stack prints a timestamp and its elapsed time, and the run ends with a timing table.

Before any write, the upgrade refuses a missing or unverifiable release image. `--skip-release-image-check` skips that lookup, logs that the image was not verified, and keeps the image move, except on GovCloud when `ecs.image_repositories.aws-us-gov` is unset: the public fallback is always resolved to a manifest digest and written as `tag@sha256:...`.

A leftover `*.maintenance.upgrade_baseline` or `cluster.upgrade_historical_pending` row stops the upgrade. Recover and complete the previous upgrade with the 26.10.9 administrator first. See the [recovery command](../../../../docs/first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster.md#recovery-with-the-26109-administrator).

**Example:** `ideactl upgrade-cluster --cluster-name sample-cluster --aws-region us-east-2 --base-os amazonlinux2023 --force`

`awsvpcTrunking` is checked whenever the run reaches the `ecs` module, which includes an all-module upgrade of a cluster that has it. `--disable-eol-stacks-in-use` disables in-use EOL eVDI stacks instead of refusing. The drift preview asks before overwriting differing operator or unknown-source rows; `--force` skips other confirmations, while `--accept-config-drift` accepts these reviewed overwrites. An older release tag in this partition's release repository moves to the tool's release tag automatically and is reported without drift acceptance. Private images remain unchanged and visible in the preview. Global rows stamped `source=template` by settings sync are listed as "Template defaults updated" and rewritten without acceptance. CLI and API edits stamp `cli` and `api`; stack writes stamp `stack`. The 26.09.4 sync set no marker and retained existing markers, so differing legacy defaults still require review on the first upgrade. Once rewritten and stamped `template`, later template default changes need no drift acceptance.

## `verify-cluster`

Read-only check of a cluster's deployed state, printed as one table with one exit status. `upgrade-cluster` runs it after its last deploy (and after a failed deploy). It reads AWS APIs only, never the cluster's own endpoints, so it works when the VPN has dropped, and it changes nothing, so it is safe to re-run.

**Usage:** `ideactl verify-cluster [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--since-minutes <minutes>` | yes | `"60"` | no |

Lines: the CloudFormation status of every deployed module's stack; every ECS service of the cluster with running and desired counts, the primary deployment's rollout state, and whether each container from the release repository runs `ecs.image` (sidecars from other repositories are not held to it); target health of every target group tagged with the cluster name (`unhealthy` or `initial` fails; `draining` and `unused` do not); the container health of the scheduler and bastion tasks; and AccessDenied-class CloudTrail management events from roles whose name starts with `<cluster-name>-`, from `--since-minutes` ago (the upgrade passes its own start), reading at most the newest 500 events. CloudTrail delivers events up to about 15 minutes late. A lookup the credentials may not make, or that fails, reads `not checked` and never fails the check.

**Reads:** DynamoDB cluster config and modules, CloudFormation stacks, ECS services, task definitions and tasks, the tagging API and target health, CloudTrail `LookupEvents`. **Changes:** nothing. **Exit codes:** 1 when any line is `FAIL`.

**Example:** `ideactl verify-cluster --cluster-name sample-cluster --aws-region us-east-2`

## `delete-cluster`

Delete a cluster. Bootstrap, databases, backups, and log groups stay unless their flags (or `--delete-all`) are set. The bootstrap bucket is retained unless `--delete-bootstrap` or `--delete-all` is set.

**Usage:** `ideactl delete-cluster [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--delete-bootstrap` | no | none | no |
| `--delete-databases` | no | none | no |
| `--delete-backups` | no | none | no |
| `--delete-cloudwatch-logs` | no | none | no |
| `--delete-all` | no | none | no |
| `--force` | no | none | no |

**Reads:** tagged EC2 instances and CloudFormation stacks, Cognito user pools, backup vault, DynamoDB table names, log groups. **Changes:** terminates instances, deletes stacks (module stacks, then the container capacity stack, then identity-provider, then the record sets services left in the private hosted zone, then the cluster stack), optionally recovery points, tables, log groups, the bootstrap stack, and the cluster bucket. **Exit codes:** unhandled abort errors exit 1 with a traceback. Declining the first prompt returns 0.

**Example:** `ideactl delete-cluster --cluster-name sample-cluster --aws-region us-east-2 --force`

## `delete-backups`

Delete completed or expired recovery points in `<cluster>-cluster-backup-vault`. Set `cluster.backups.backup_vault.allow_manual_delete` to `true` (`Type=bool`) and deploy the `cluster` module first to lift the default vault protection policy.

**Usage:** `ideactl delete-backups [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--force` | no | none | no |

**Reads:** the backup vault. **Changes:** recovery points. Declining the prompt returns without deleting. **Example:** `ideactl delete-backups --cluster-name sample-cluster --aws-region us-east-2 --force`

## `sso`

Single sign-on configuration. A group.

**Usage:** `ideactl sso [options] [command]`

No command-specific options. **Example:** `ideactl sso -h`

## `sso show-idp-info`

Print the redirect URL to register at the identity provider, and for SAML the entity id. With `identity-provider.cognito.block_public_access` on, OIDC prints the portal's own redirect URL too, and on a cluster without the public sign-in domain only that one.

**Usage:** `ideactl sso show-idp-info [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--provider-type <provider-type>` | yes | none | yes |

**Reads:** DynamoDB identity-provider keys. **Changes:** nothing. **Example:** `ideactl sso show-idp-info --cluster-name sample-cluster --aws-region us-east-2 --provider-type OIDC`

`--provider-type` must be `SAML` or `OIDC` (case is folded for the check, then compared as given for the URL path). Help has no description text for this command or its flags.

## `sso confirm-callback`

Confirm that the OIDC identity provider accepts the portal's own redirect URL. The portal then runs single sign-on itself; the user pool's public sign-in domain stays until `sso remove-domain`.

**Usage:** `ideactl sso confirm-callback [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--undo` | no | off | no |

**Reads:** cluster config, Cognito users. **Changes:** `cognito.sso_callback_confirmed`. It cannot check the identity provider: register the URL there first. It refuses when the cluster is not on this release, does not use OIDC, or has two enabled accounts, other than the administrator, with one email address. `--undo` goes back to the public sign-in domain while it still exists.

**Example:** `ideactl sso confirm-callback --cluster-name sample-cluster --aws-region us-east-2`

## `sso remove-domain`

Remove the user pool's public sign-in domain once nothing uses it. `upgrade-cluster` does the same at its end.

**Usage:** `ideactl sso remove-domain [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |

**Reads:** cluster config, and the checks of `verify-cluster`. **Changes:** deploys the identity-provider stack without the domain. If anything still needs the domain it changes nothing, prints what is left to do, and exits 0.

**Example:** `ideactl sso remove-domain --cluster-name sample-cluster --aws-region us-east-2`

## `sso remove-user-pool`

Remove the Cognito user pool and its per-module Cognito clients after migration run 2 is verified.

**Usage:** `ideactl sso remove-user-pool [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--force` | no | none | no |

**Reads:** cluster config, and the checks of `verify-cluster`. **Changes:** deploys module stacks without Cognito clients, deploys `identity-provider` without the user pool, and clears retired Cognito setting rows.

**Example:** `ideactl sso remove-user-pool --cluster-name sample-cluster --aws-region us-east-2`

## `local-sign-in`

Open, close, or check the cluster administrator local sign-in window. Subcommands: `open`, `close`, `status`.

**Usage:** `ideactl local-sign-in [options] [command]`

No command-specific options.

## `local-sign-in open`

Open the cluster administrator local sign-in window by running `accounts open-local-sign-in` inside the running cluster-manager container through ECS Exec. The new password is encrypted to a key made for this run and shown only here, because sessions in the container are recorded.

**Usage:** `ideactl local-sign-in open [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--hours <hours>` | yes | none | yes |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--module-set <module-set>` | yes | `"default"` | no |

**Example:** `ideactl local-sign-in open --hours 2 --cluster-name sample-cluster --aws-region us-east-2`

## `local-sign-in close`

Close the cluster administrator local sign-in window immediately by running `accounts close-local-sign-in` inside the running cluster-manager container through ECS Exec.

**Usage:** `ideactl local-sign-in close [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--module-set <module-set>` | yes | `"default"` | no |

**Example:** `ideactl local-sign-in close --cluster-name sample-cluster --aws-region us-east-2`

## `local-sign-in status`

Read `identity-provider.local_sign_in.open_until` and print whether the local sign-in window is open.

**Usage:** `ideactl local-sign-in status [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--module-set <module-set>` | yes | `"default"` | no |

**Example:** `ideactl local-sign-in status --cluster-name sample-cluster --aws-region us-east-2`

## `sso configure`

Create or update the Cognito identity provider and app client, store the client secret, link existing users, then set `cognito.sso_enabled` to true.

**Usage:** `ideactl sso configure [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--provider-name <provider-name>` | yes | none | yes |
| `--provider-type <provider-type>` | yes | none | yes |
| `--provider-email-attribute <provider-email-attribute>` | yes | none | yes |
| `--refresh-token-validity-hours <hours>` | yes | none (code uses 12 when omitted or `<= 0`) | no |
| `--oidc-client-id <id>` | yes | none | no |
| `--oidc-client-secret <secret>` | yes | none | no |
| `--oidc-issuer <issuer>` | yes | none | no |
| `--oidc-attributes-request-method <method>` | yes | none (code uses `GET`) | no |
| `--oidc-authorize-scopes <scopes>` | yes | none (code uses `openid`) | no |
| `--oidc-authorize-url <url>` | yes | none | no |
| `--oidc-token-url <url>` | yes | none | no |
| `--oidc-attributes-url <url>` | yes | none | no |
| `--oidc-jwks-uri <uri>` | yes | none | no |
| `--saml-metadata-url <url>` | yes | none | no |
| `--saml-metadata-file <file>` | yes | none | no |

**Reads:** cluster config, optional SAML metadata file. **Changes:** Cognito IdP and user pool client, Secrets Manager secret `<cluster>-sso-client-secret`, identity-provider settings keys. OIDC requires client id, secret, and issuer. SAML requires metadata URL or file. Invalid SSO input is printed to stdout and the command still exits 0. SAML is refused on a cluster without the user pool's public sign-in domain.

**Example:** `ideactl sso configure --cluster-name sample-cluster --aws-region us-east-2 --provider-name ExampleIdp --provider-type OIDC --provider-email-attribute email --oidc-client-id example-client --oidc-client-secret example-secret --oidc-issuer https://idp.example.invalid`

## `directoryservice`

Directory service commands. A group.

**Usage:** `ideactl directoryservice [options] [command]`

No command-specific options. **Example:** `ideactl directoryservice -h`

## `directoryservice create-service-account-secrets`

Create username and password secrets. This command does not read cluster configuration.

**Usage:** `ideactl directoryservice create-service-account-secrets [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--username <username>` | yes | none | no |
| `--password <password>` | yes | none | no |
| `--kms-key-id <kms-key-id>` | yes | none | no |
| `--purpose <purpose>` | yes | none | no |

**Reads:** nothing from the cluster tables. Prompts for username and password when either is missing. **Changes:** Secrets Manager secrets named `<cluster>-directoryservice-<purpose>-username` and `<cluster>-directoryservice-<purpose>-password`. If credentials are supplied and `--purpose` is omitted, the name uses the literal `None`. **Example:** `ideactl directoryservice create-service-account-secrets --cluster-name sample-cluster --aws-region us-east-2 --username svc --password "example-pass" --purpose service-account`

## `shared-storage`

Shared storage commands. A group.

**Usage:** `ideactl shared-storage [options] [command]`

No command-specific options. **Example:** `ideactl shared-storage -h`

## `shared-storage add-file-system`

This command is not available in `ideactl`: its adapters were not carried over. It fails with an error and changes nothing. Write the same `shared-storage.<NAME>.*` rows with `config set` instead; see [storage management](../../../../docs/modules/storage/storage-management.md).

**Usage:** `ideactl shared-storage add-file-system [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | no |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--kms-key-id <kms-key-id>` | yes | none | no |


## `shared-storage attach-file-system`

This command is not available in `ideactl`: its adapters were not carried over. It fails with an error and changes nothing. Write the same `shared-storage.<NAME>.*` rows with `config set` instead; see [storage management](../../../../docs/modules/storage/storage-management.md).

**Usage:** `ideactl shared-storage attach-file-system [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | no |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--kms-key-id <kms-key-id>` | yes | none | no |


## `utils`

Utility commands. A group.

**Usage:** `ideactl utils [options] [command]`

No command-specific options. **Example:** `ideactl utils -h`

## `utils aws-services`

Print the static required/optional AWS service matrix. No AWS calls.

**Usage:** `ideactl utils aws-services [options]`

No command-specific options. **Example:** `ideactl utils aws-services`

## `utils check-aws-services`

Print which of those services exist in each requested region (SSM global-infrastructure parameters).

**Usage:** `ideactl utils check-aws-services [options] <aws-regions...>`

| Argument | Required | Help text |
| --- | --- | --- |
| `aws-regions` | yes, variadic | (none) |

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--aws-profile <aws-profile>` | yes | none | no |

**Reads:** SSM `/aws/service/global-infrastructure/regions/<region>/services`. The first region is also used to build the AWS client. **Changes:** nothing. **Example:** `ideactl utils check-aws-services us-east-2 us-west-2`

## `utils vpc-endpoints`

VPC endpoint commands. A group.

**Usage:** `ideactl utils vpc-endpoints [options] [command]`

No command-specific options. **Example:** `ideactl utils vpc-endpoints -h`

## `utils vpc-endpoints service-info`

Print whether each IDEA gateway and interface endpoint is available in the region.

**Usage:** `ideactl utils vpc-endpoints service-info [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |

**Reads:** EC2 `DescribeVpcEndpointServices`. **Changes:** nothing. **Example:** `ideactl utils vpc-endpoints service-info --aws-region us-east-2`

## `utils cluster-prefix-list`

Cluster prefix list commands. A group.

**Usage:** `ideactl utils cluster-prefix-list [options] [command]`

No command-specific options. **Example:** `ideactl utils cluster-prefix-list -h`

## `utils cluster-prefix-list show`

Print CIDR entries from the cluster managed prefix list.

**Usage:** `ideactl utils cluster-prefix-list show [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |

**Reads:** DynamoDB `cluster.network.cluster_prefix_list_id`, then EC2 prefix-list entries. **Changes:** nothing. **Example:** `ideactl utils cluster-prefix-list show --cluster-name sample-cluster --aws-region us-east-2`

## `utils cluster-prefix-list add-entry`

Add a CIDR to the cluster prefix list.

**Usage:** `ideactl utils cluster-prefix-list add-entry [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--cidr <cidr>` | yes | none | yes |
| `--description <description>` | yes | none | yes |

**Reads:** the prefix list id and current version. **Changes:** EC2 managed prefix list. Refuses a CIDR that is already present. **Example:** `ideactl utils cluster-prefix-list add-entry --cluster-name sample-cluster --aws-region us-east-2 --cidr 192.0.2.0/24 --description office`

## `utils cluster-prefix-list remove-entry`

Remove a CIDR from the cluster prefix list.

**Usage:** `ideactl utils cluster-prefix-list remove-entry [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--cidr <cidr>` | yes | none | yes |

**Reads:** the prefix list id and current version. **Changes:** EC2 managed prefix list. **Example:** `ideactl utils cluster-prefix-list remove-entry --cluster-name sample-cluster --aws-region us-east-2 --cidr 192.0.2.0/24`

## `backup-update-global-settings`

Copy local `config/` to `config.golden.<MMDDYYYY_HHMMSS>/`, regenerate from `values.yml`, and replace only `global-settings` keys in DynamoDB.

**Usage:** `ideactl backup-update-global-settings [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--force` | no | none | no |
| `--module-set <module-set>` | yes | none (help text says default; the parser has no default, ClusterConfig still uses `default`) | no |

**Reads:** cluster config export, `values.yml`. **Changes:** local `config/`, golden backup directory, DynamoDB `global-settings.*`. Without `--force`, a confirmation prompt can abort with a message and exit 0. **Example:** `ideactl backup-update-global-settings --cluster-name sample-cluster --aws-region us-east-2 --force`

Help has no command description.

## `support`

Support options. A group.

**Usage:** `ideactl support [options] [command]`

No command-specific options. **Example:** `ideactl support -h`

## `support deployment`

Build a deployment debug archive.

**Usage:** `ideactl support deployment [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--module-set <module-set>` | yes | `"default"` | no |

**Reads:** local `logs/`, `values.yml`, `config/`, and a DynamoDB dump when those package contents are selected. The default contents (when nothing is chosen) are deployment logs, `values.yml`, the database dump, and local config. CDK config and the deployments directory are included only if chosen. **Changes:** writes `support/idea-deployment-debug-pkg-<timestamp>/` and a `.tar.gz` next to it. **Example:** `ideactl support deployment --cluster-name sample-cluster --aws-region us-east-2`

## `run-integration-tests`

Run shipped module integration-test cases.

**Usage:** `ideactl run-integration-tests [options] <modules...>`

| Argument | Required | Help text |
| --- | --- | --- |
| `modules` | yes, variadic | (none) |

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--cluster-name <cluster-name>` | yes | none | yes |
| `--aws-region <aws-region>` | yes | none | yes |
| `--aws-profile <aws-profile>` | yes | none | no |
| `--admin-username <username>` | yes | none | yes |
| `--admin-password <password>` | yes | none | yes |
| `--test-case-id <test-case-id>` | yes | none | no |
| `--debug` | no | none | no |
| `-p, --param <key=value>` | yes, repeatable | none | no |
| `--module-set <module-set>` | yes | none (help text says default; the parser has no default, ClusterConfig still uses `default`) | no |

**Reads:** cluster modules table; each test case may call cluster APIs. **Changes:** whatever the selected tests change. Duplicate module ids are dropped. `--test-case-id` is a comma-separated list. `-p` keeps the last value for a duplicate key and ignores tokens without `=`. A module that is not deployed, or a failed case, ends the run. Failed cases throw after printing `[FAIL]`; that error is not mapped to a quiet exit, so the process prints a traceback.

**Example:** `ideactl run-integration-tests --cluster-name sample-cluster --aws-region us-east-2 --admin-username clusteradmin --admin-password "example-pass" cluster-manager`

Help has no command description.

## `help`

Commander built-in. Prints help for the program or for a named command.

**Usage:** `ideactl help [command]`

**Example:** `ideactl help deploy`

## `cost-collector`

Deploy or remove account spend collection without a cluster. A group.

**Usage:** `ideactl cost-collector [options] [command]`

No command-specific options. **Example:** `ideactl cost-collector -h`

## `cost-collector deploy`

Deploy standalone account spend collection in a commercial billing account, without cluster settings tables.

**Usage:** `ideactl cost-collector deploy [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--aws-region <region>` | yes | none | yes |
| `--aws-profile <profile>` | yes | none | no |
| `--stack-name <name>` | yes | none | yes |
| `--cluster-name <name>` | yes | none | yes |
| `--control-plane-image <image>` | yes | none | yes |
| `--agent-image <image>` | yes | the release's Datadog agent image, digest-pinned, from Datadog's public ECR | no |
| `--datadog-api-key-secret-arn <arn>` | yes | none | yes |
| `--subnet-ids <ids...>` | yes | none | yes |
| `--interval-hours <hours>` | yes | `6` | no |
| `--lookback-days <days>` | yes | `7` | no |
| `--module-tag <key>` | yes | `"idea:ModuleId"` | no |
| `--project-tag <key>` | yes | `"idea:Project"` | no |
| `--owner-tag <key>` | yes | `"idea:JobOwner"` | no |
| `--by-account` | no | `false` | no |
| `--allow-replacement <logical-id>` | yes, repeatable | `[]` | no |

**Reads:** caller identity, subnet route tables and CloudFormation change sets. **Changes:** one stack containing a log group, ECS cluster, Fargate service, two-container task, security group and IAM roles. Deploy prepares a change set and applies the existing guard before execution; task definition revisions are allowed. It waits for stack completion.

The agent image defaults to Datadog's official public ECR image at the version the release pins; any override must be a digest-pinned reference, never a tag, because the agent runs with the host's Docker socket. Both images must support Linux arm64; the task runs on Graviton like the control-plane image. The secret must contain the raw Datadog API key, reside in the deployment region, and permit the execution role to decrypt it if a custom KMS key policy restricts access. Subnets must share a VPC and be all public or all private. Public IPs are assigned when the effective route tables have an internet gateway route; private subnets need NAT access. The service stops its old task before starting a replacement to prevent duplicate collection. The cluster name is only the `idea_cluster` metric tag, not a spend filter. Historical ingestion for `idea.cost` must be enabled in Datadog. The standard agent uses US1 (`datadoghq.com`); the deployment does not configure `DD_SITE`. Follow the [image preparation and cost verification runbook](../../../../docs/first-time-users/cluster-operations/update-idea-cluster/ecs-control-plane.md#spend-and-storage), using the multi-architecture index digest from the `datadog/agent` repository.

**Example:**

```bash
ideactl cost-collector deploy --aws-profile <BILLING_PROFILE> --aws-region us-east-1 --stack-name gov-spend \
  --cluster-name gov-cluster --control-plane-image <CONTROL_PLANE_IMAGE> \
  --datadog-api-key-secret-arn <SECRET_ARN> --subnet-ids <SUBNET_ID>
```

## `cost-collector destroy`

Remove only the named collector stack. No image, secret or subnet flags are needed.

**Usage:** `ideactl cost-collector destroy [options]`

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--aws-region <region>` | yes | none | yes |
| `--aws-profile <profile>` | yes | none | no |
| `--stack-name <name>` | yes | none | yes |
| `--force` | no | none | no |

**Reads:** caller identity and the named stack. **Changes:** deletes the collector stack and its logs after confirmation; `--force` skips the prompt. The supplied secret and image repositories remain. **Example:** `ideactl cost-collector destroy --aws-region us-east-1 --stack-name gov-spend`

Existing ECS hosts created before the storage mount correction must follow [manual host replacement](ECS-HOST-REPLACEMENT.md) before application deployment. Collector retry and retention behavior is described in [collector delivery](COLLECTOR-DELIVERY.md).
