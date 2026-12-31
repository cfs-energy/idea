# Reporting

Open **Reporting** to review recorded cost and activity without changing cluster resources. The section is read-only.

Cluster administrators and cluster managers can open Reporting. Membership in the configured operations-lead group also grants Reporting access. It does not grant module or cluster administration. Module-only administrators do not receive Reporting automatically. Group changes take effect when the user's authentication is refreshed.

Set the group under **Administration > Settings > Users and sign-in > Sign-in**. The operations-lead group must be distinct from administrator, manager, and module groups. Add users to that group through **People and access** or the authoritative directory.

## Choose a period

Select **This month**, **Last month**, **Last 30 days**, or **Custom** in **Reporting period**. Dates use the cluster timezone. Custom ranges include the end date and can cover at most 366 days. Future dates are unavailable.

Every Reporting reader can choose one user in the **User** picker. The selection applies to every tab and its CSV exports. Choose **All users** or **Clear filter** to remove it. The URL keeps the period, user, tab, Breakdown grouping, and Breakdown sort settings.

The current day is provisional. Open the information buttons for definitions, missing data, and source dates. Unavailable sources and missing history are not treated as zero.

## Review the tables

Use **Overview**, **Jobs**, **Desktops**, **Storage**, and **Breakdown**.

**Overview** shows **Total spend** and the recorded costs for jobs, desktops, desktop disks, shared storage, and AI. The service amounts add up to the total. Service tiles with zero or unavailable amounts are hidden. The coaching sentence and unused-core tiles estimate costs from jobs that finished in the period; Job spend uses recorded job costs for the period. The page also shows CPU efficiency, unused core-hours, daily job costs by project, and available project budgets. Budgets use each project's current budget period.

**Jobs** shows efficiency measures and job costs by queue, project, and instance family. One **Top jobs** table combines up to 50 highest-cost jobs with up to 25 jobs with the most unused core-hours. Choose **Highest cost** or **Most unused cores** to sort it. Job names link to completed-job records only with scheduler administration access; other Reporting readers see the names as text. Use **Find rows** to search the table. **Table preferences** controls visible columns and their order.

Desktop costs come from stored daily costs; desktop hours are estimated from sessions overlapping the period.

**Desktops** shows recorded desktop spend, estimated desktop hours, daily costs, and costs by project, and idle desktop time with its cost. Idle hours count the time a desktop ran with nobody connected and CPU under the idle stop threshold, using the same rules as the idle stop. They come from the checks the idle stop makes every 30 minutes, so desktops without an idle stop in their schedule, and hours outside a schedule's stop window, are left out rather than counted as in use. Idle cost is idle hours multiplied by each desktop's on-demand hourly price. The **Idle desktops** table hints at a shorter idle time before stopping when a desktop was idle for at least half of 2 or more checked hours. **Storage** shows recorded shared-storage spend and the most recent measured storage use in the period. With **All users** selected, these tabs also show comparisons by user. Storage also shows measured SSD and capacity-pool use by date when available. Dates missing a measurement for a displayed storage tier are omitted from that chart.

**Breakdown** switches between **User** and **Project** when **All users** is selected. Choosing one user shows only that user's row and hides the grouping switch. Sort any column and use **Reporting preferences** to choose the page size, visible columns, and column order.

Breakdown includes recorded service costs, job counts, estimated node-hours, requested and elapsed walltime, walltime efficiency, and estimated desktop hours. Its project totals assign job-compute spend to projects. Desktop, disk, shared-storage, and AI spend remain under **No project** in this table. **Unassigned** means a stored job record has no project.

Reporting uses stored cost, completed-job, desktop, and storage records. It does not reconstruct missing history.

## Where the amounts come from

With Cost Explorer collection on (**Costs > Cost collection**, commercial AWS, dogstatsd metrics provider), the cost metrics run keeps the cluster's Cost Explorer amortized cost per day: `storage-bill:<day>` by FSx usage type and `compute-bill:<day>` by module, project and owner tag. The first run keeps 12 months of storage and 1 month of compute history.

* **Jobs and desktops**: totals are the EC2 spend tagged with the scheduler or desktop module. Spend tagged with an owner counts toward that user; spend with no owner (module hosts) counts toward neither users nor projects. Job and desktop rows are on-demand estimates, multiplied by the cluster's billed spend over estimate for the same billed days, so a job has one cost on every page. For the cluster the rows add up to the total; for one person, an **Adjustment to billed** line takes their rows to what they were billed. Project job totals use the project tag.
* **Storage**: each day's FSx bill is split into SSD, capacity pool, throughput, backups, scratch (Lustre), transfer and other. A user's share is their quota bytes over the used bytes of every complete ONTAP report for that day. Data no user owns stays unassigned. The **Storage** tab shows spend by category and by day.
* **Billed through**: Cost Explorer runs about a day behind. Totals run to the last billed day; a day it has not billed yet is pending and never settles.
* **Desktop disks** stay an on-demand estimate: desktop volumes carry no owner or module tag.
* **Datadog**: the same storage allocation is published as `idea.storage.cost` tagged with `user` and `category`. The first run sends 12 months of history, so historical metrics ingestion must be on for `idea.storage.cost` in Datadog first, or those points are dropped.

Cost Explorer days are UTC, and storage shares and job days are keyed by UTC date to pair with them. Without Cost Explorer collection (GovCloud), or for a period with no billed day, figures are list-price estimates, labelled "Estimate: Cost Explorer data unavailable": compute at the on-demand rate times **Costs > Compute rate**, and storage at the price-list rate where the price list can be read (not in GovCloud).

## Understand job efficiency

Efficiency measures use jobs that finished in the selected period. Each percentage tile averages the jobs with the measurements needed for that measure. The CPU information button also gives the average weighted by requested core-hours.

| Measure | Calculation |
| --- | --- |
| CPU efficiency | CPU time used divided by (requested cores multiplied by elapsed time). |
| Memory efficiency | Peak memory used divided by requested memory. Without a memory request, it uses the memory on the instances reserved for that job alone. |
| Walltime efficiency | Elapsed time divided by requested time. |
| Unused core-hours | Requested cores multiplied by elapsed hours, minus CPU hours used. |
| Cost of unused core-hours | Each measured job's cost multiplied by its unused share of requested core time. |

Unused core-hours and their cost are measured against the cores requested. They are not measured against all vCPUs on an instance. The memory fallback requires single-job capacity that is not kept running for reuse. It also requires one known instance memory size. For multiple nodes, that size is multiplied by the node count. Missing measurements leave the measure unavailable.

| Efficiency | 70% to 100% | 40% to below 70% | Below 40% |
| --- | --- | --- | --- |
| CPU | Well sized | Some cores sat idle | Most cores sat idle |
| Memory | Well sized | Some memory unused | Most memory unused |
| Walltime | Close to requested | Finished well early | Finished far earlier than requested |

Per-job hints suggest fewer requested cores when less than half were used. The suggested core count is per node for multi-node jobs. Memory hints compare the request with peak use. Without a memory request, low use of the job's own instance memory can prompt a smaller instance type.

Breakdown calculates walltime efficiency from total elapsed time divided by total requested time. That percentage can exceed 100%.

## Export CSV

On **Breakdown**, choose **Export CSV** to download the selected table from the loaded report. The export uses the current user selection, sort, and visible-column order. It includes rows across all pages. **Find on this page** only filters the displayed page and does not limit this export.

Tables such as **Top jobs** also have **Export CSV**. These exports include all rows matching the table's search in the current sort and visible-column order.

Each row starts with `Period`, `Start date`, `End date`, `Currency`, `Costs as of` and `Complete`, then the table's columns under the titles shown on the page. `Complete` is `Complete`, `Partial`, `Partial: missing at least N days`, or `Unavailable` when the row has no amount, and describes the row's **Total spend** (a project's job spend). N is the most days any one facet or user of the row is missing; they can miss different days, so the row can be missing more. Before 26.11.2 these were `period`, `start_date`, `end_date`, `currency`, `source_as_of` and `coverage`, with the column names of the API: a script that reads an export by column name has to change with the upgrade. `coverage` was a JSON object with each facet's status and missing days; `Complete` is plain text in the same position, and the per-facet detail is only in `Reporting.ListRows`.

An expired report reloads once automatically. Use **Reload** to request the report again. Use **Try again** after a loading error. A reload can change values when newer records are available. If an export fails, wait for the report to load and choose **Export CSV** again.

The **User** picker includes all users with recorded activity in the period, including users outside the top spenders and users with unpriced jobs. It includes finished jobs, overlapping desktops, measured storage use, and positive recorded costs; inactive accounts and system identities are excluded. The list comes from the Reporting-gated **GetSummary** response, without an additional unfiltered insights request. **ListRows** applies the selected username on the server before pagination. Missing sources show **No users found in available records** rather than claiming there were no users.

Memory above 100% shows **Used more than requested**; walltime above 100% shows **Ran longer than requested**. Both use a warning status. CPU efficiency remains capped at 100%. For jobs without a retained select expression, the CPU request is the job-wide **Resource_List.ncpus** total and is not multiplied by node count again. My costs retains its personal completed-job links and uses recorded calendar-month costs in its spend tiles.
