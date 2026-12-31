# Control my jobs

Once your job is submitted ([submit-a-job.md](submit-a-job.md "mention")), open **My jobs** and switch between **Active** and **Completed** to check status, inspect logs, cancel a run, or run a job again.

The status cell and job details show the scheduler's `status_reason`, including capacity waits, provisioning errors, and the attempt count and last error when a job is held.

## Active jobs

**My jobs** → **Active** lists all jobs currently queued, provisioning, running, or held.

* Your active jobs list refreshes automatically while the tab is open and pauses when the tab is hidden. You can turn auto-refresh off in the table toolbar.
* Filter the list by search text (name, ID, queue, or project) combined with **State**, **Queue**, and **Project** filters.
* Click any row (or press `Enter` / `Space` on a focused row) to open its details panel.
* To cancel a job, open its details and choose **Delete job**, or use **Actions** → **Delete job** on desktop. If the job is running, stopping it ends its compute capacity and unsaved output is lost.

{% hint style="info" %}
Regular users see only their own jobs. Administrators can view all users' jobs under **Admin** → **Active jobs**.
{% endhint %}

<figure><img src="../../../.gitbook/assets/mods_hpc_control_view.webp" alt=""><figcaption><p>Active jobs view</p></figcaption></figure>

## Completed jobs

**My jobs** → **Completed** lists finished jobs from the last month by default. Widen the date range to inspect older jobs, and filter by **Outcome** (Finished, Failed, Held, Deleted), **Queue**, **Project**, or search text.

{% hint style="info" %}
Regular users see only their own jobs. Administrators can view all users' jobs under **Admin** → **Completed jobs**.
{% endhint %}

<figure><img src="../../../.gitbook/assets/mods_hpc_control_completed.webp" alt=""><figcaption><p>Completed jobs view</p></figcaption></figure>

## Job details, logs, and Run again

Selecting any job opens its details panel with **Job info**, **Compute stack**, **Execution hosts**, **Cost**, and (when available) **Budget impact**.

* **Failed jobs**: **Job info** explains the likely cause in plain words (such as out of memory on exit 137 or a walltime stop) and loads the last 40 lines of the job's error log right in the panel, with links to view the **Full log** or **Open in Files**.
* **Other jobs**: open the last 40 lines of the output or error log on demand from **Job info**, or jump straight to the working folder in **Files**.
* **Run again**: on any active or completed job that you own with a recorded script path, choose **Run again** to open the script in **Write script**, make changes, and submit again. When a job ran out of memory or hit its walltime limit, **Write script** offers to raise that limit and asks you to confirm before editing the script. Older jobs submitted before script paths were recorded show a note instead.
* **Cost and disposition**: completed jobs retain a **Finished**, **Failed**, **Held**, or **Deleted** disposition. Missing pricing reads **Price not available** rather than `$0`. See [Job status and costs](../../../first-time-users/jobs.md).
