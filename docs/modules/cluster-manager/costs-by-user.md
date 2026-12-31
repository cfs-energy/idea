# Costs by user

Open **Administration > Costs and usage > By user**. The table shows recorded AI, shared-storage, desktop, and job measurements. Select a user to open the five personal-cost facets, daily charts, and project AI use.

Every column covers the same last 30 days. Jobs, desktops, and storage use cluster time zone days, as Reporting does; AI usage rows are kept on UTC days. With Cost Explorer collection on, job and desktop rows are on-demand estimates scaled to the billed spend, and storage is the FSx bill, backups and Lustre scratch included.

Values are estimates from stored records. **Not available**, **Partial**, and totals that exclude storage do not mean zero. See [My costs](../../first-time-users/my-costs.md) for the calculation and history rules.

## Enable shared-storage costs

EFS uses the existing measured-storage path. To collect ONTAP quota shares and estimate ONTAP costs:

1. Open **Administration > Settings > Costs > Storage cost collection**.
2. Enable storage collection. The metrics provider must be CloudWatch or DogStatsD.
3. For each ONTAP attachment, enter a read-only ONTAP account name. Attachments on the same SVM are read through one login, so one of them is enough.
4. Store its password in Secrets Manager and enter the secret ARN. Do not enter the password in Settings.
5. Save the settings, deploy any required secret or KMS permissions, and restart cluster-manager.
6. Wait for storage collection and the personal-cost refresh. Storage collection normally runs hourly. Personal-cost collection runs every 15 minutes and checks refresh requests each minute.

The account must reach the SVM HTTPS endpoint and read quota and volume data. Keep TLS verification enabled when the application image trusts the SVM certificate chain.

Storage cost is each day's FSx bill from Cost Explorer (amortized) multiplied by the user's share of that day's measured ONTAP use: the user's quota bytes over the used bytes of every complete ONTAP report for the day. It does not require storage cost-allocation tags. A day Cost Explorer has not billed yet is pending. Without Cost Explorer collection, or for a period with no billed day, storage is the price-list estimate (commercial partition only), labelled "Estimate: Cost Explorer data unavailable".

Users missing from a complete ONTAP quota report count as zero only when a default user quota rule exists. Historical days without a dated share remain missing. Complete quota shares and storage-tier footprints are retained so later billing revisions can be recalculated.
