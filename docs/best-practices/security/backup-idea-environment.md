# Backup IDEA environment

The control plane runs only on ECS. Direct upgrades require 26.10.0 or newer on every deployed module. Use the 26.10.9 administrator to complete any older upgrade and ECS migration first. See the [recovery command](../../first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster.md#recovery-with-the-26109-administrator).

By default, IDEA **automatically backs up tagged EFS filesystems, DynamoDB tables and virtual desktops every day and keeps the backups for 7 days** using AWS Backup.

The cluster S3 bucket is not backed up. It holds bootstrap packages, load balancer access logs and the scheduler log archive, which deployment and the services write again. Backing up S3 needs AWS Backup's S3 opt-in for the account and versioning on the bucket; add the bucket to your own plan if you need it.

During the installation, IDEA creates a new [#backup-vault](backup-idea-environment.md#backup-vault "mention") and one [#backup-plan](backup-idea-environment.md#backup-plan "mention") per module

{% hint style="success" %}
You can change the default AWS Backup parameters created by IDEA to match your own company requirements (what resources to backup, backup lifecycle policies, when to trigger a backup etc ...)
{% endhint %}

#### What is AWS Backups? <a href="#what-is-aws-backups" id="what-is-aws-backups"></a>

[AWS Backup](https://aws.amazon.com/backup/) is a fully managed backup service that makes it easy to centralize and automate the back up of data across AWS services in the cloud. Using AWS Backup, you can centrally configure backup policies and monitor backup activity for AWS resources, such as Amazon EBS volumes, Amazon RDS databases, Amazon DynamoDB tables, Amazon EFS file systems.

#### Backup Vault <a href="#backup-vault" id="backup-vault"></a>

A "Backup Vault" is where all your backups are stored. Your vault is automatically encrypted using your [Key Management Service (KMS)](https://aws.amazon.com/kms/) key and reference to your IDEA cluster ID

<figure><img src="../../.gitbook/assets/bp_sec_backup_vaultex.webp" alt=""><figcaption><p>List of AWS Backup vault as well as count of the number of protected resources (recovery points)</p></figcaption></figure>

#### Backup Plan <a href="#backup-plan" id="backup-plan"></a>

A "Backup Plan" is where you define all your backup strategy such as backup frequency, data retention or resource assignments. IDEA creates separate backup plan for each modules (e.g: one for cluster, one for eVDI etc ..). By default, both backup plans use the same backup vaults created by IDEA.

<figure><img src="../../.gitbook/assets/bp_sec_backup_planex.webp" alt=""><figcaption><p>List of AWS Backup plans created by IDEA</p></figcaption></figure>

Click on any Backup plan to get more details about it.

<figure><img src="../../.gitbook/assets/bp_sec_backup_plandetails.webp" alt=""><figcaption><p>Details of a AWS Backup plan</p></figcaption></figure>

**Backup rules (red section)**

By default, IDEA creates one backup rule with the following parameters:

* Backup will start every day at 5AM UTC (blue section)
* Backup will expire after 1 week (orange section)
* Backup is stored on the encrypted vault created by IDEA (purple section)

<figure><img src="../../.gitbook/assets/bp_sec_backup_ruleex.webp" alt=""><figcaption><p>Example of AWS Backup rule</p></figcaption></figure>

{% hint style="info" %}
If needed, you can edit this rule (or create a new one) to match your company backup strategy.
{% endhint %}

#### **Resource Assignments (green section)**

By default, IDEA backup all data using the combination of Tags listed under the "Tags" section of the "Resource Assignment" section. In the example below, AWS Backup will backup all [#supported-resources](backup-idea-environment.md#supported-resources "mention") that match the combination of both `idea:BackupPlan = cluster` and `idea:ClusterName = idea-beta` tags.

<figure><img src="../../.gitbook/assets/bp_sec_backup_resassignment.webp" alt=""><figcaption><p>Resource Assignment will let you configure what resource(s) you want to backup</p></figcaption></figure>

#### Supported Resources

AWS Backup integration on IDEA supports the following resources:

* EC2 instances
* EBS disks
* EFS filesystems
* DynamoDB

#### How to add/remove resources to the backup plan <a href="#how-to-addremove-resources-to-the-backup-plan" id="how-to-addremove-resources-to-the-backup-plan"></a>

Remove the tags listed on the [#resource-assignments-green-section](backup-idea-environment.md#resource-assignments-green-section "mention") If you want to exclude specific resources from the backup plan without deleting the entire plan.

#### How to restore a backup? <a href="#how-to-restore-a-backup" id="how-to-restore-a-backup"></a>

On the left sidebar, click "Protected Resources" then choose the resource you want to restore

![Access the Backup Restore menu from the left sidebar](../../.gitbook/assets/bp\_sec\_backup\_restore1.webp)

This will open a new window with additional information about this resource (either EFS or EC2). Select the latest entry you want to restore from the "Backups" section then click "Restore"

![Click restore button to restore an EC2 instance from a AMI created by AWS Backup](../../.gitbook/assets/bp\_sec\_backup\_restore2.webp)

This will open a regular EC2 launch instance or EFS wizard. Specify the parameters (VPC, Subnet, Security Group, IAM role ...) you want to use and click "Restore Backup"

#### How to delete a backup? <a href="#how-to-delete-a-backup" id="how-to-delete-a-backup"></a>

By default, the backup vault carries an access policy that denies manual recovery point deletion (`backup:DeleteRecoveryPoint`, `backup:UpdateRecoveryPointLifecycle`, `backup:DisassociateRecoveryPoint`) and vault modification. Scheduled lifecycle expiration from the backup plan still runs.

To allow manual deletion before tearing down a cluster, set `cluster.backups.backup_vault.allow_manual_delete` to `true` and deploy the `cluster` module:

```bash
ideactl config set --cluster-name <cluster-name> --aws-region <aws-region> \
  'Key=cluster.backups.backup_vault.allow_manual_delete,Type=bool,Value=true'
ideactl deploy cluster --cluster-name <cluster-name> --aws-region <aws-region>
```

Once the vault policy is lifted, run `ideactl delete-backups` (or `ideactl delete-cluster --delete-backups`), or remove recovery points from the AWS Backup console under the vault's **Backups** section.

![Delete a AWS backup](../../.gitbook/assets/bp\_sec\_backup\_delete.webp)

#### Check the status of the backup jobs <a href="#check-the-status-of-the-backup-jobs" id="check-the-status-of-the-backup-jobs"></a>

On the left sidebar, check "Jobs" to verify if your backup jobs are running correctly

![Check Backup restoration job](../../.gitbook/assets/bp\_sec\_backup\_restorestatus.webp)

#### What happen if you delete your CloudFormation stack? <a href="#what-happen-if-you-delete-your-cloudformation-stack" id="what-happen-if-you-delete-your-cloudformation-stack"></a>

Your backup vault will not be deleted while it holds recovery points. In case of accidental termination of your primary CloudFormation stack, you can still recover data by restoring EFS, DynamoDB, or EC2 backups. To delete the vault during teardown, first set `cluster.backups.backup_vault.allow_manual_delete` to `true`, deploy the `cluster` module, and delete the recovery points.
