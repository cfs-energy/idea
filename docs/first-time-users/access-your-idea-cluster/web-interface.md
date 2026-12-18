# Web Interface

IDEA includes a web-interface designed to simplify user-experience for your end-users.

The header contains the customizable cluster logo and name, the user menu, notifications, and the help toggle. Use the user menu to view account information, change preferences, or reset your password.

The sidebar starts with personal tasks: **Home**, **My desktops**, **My jobs**, **Files**, **SSH access**, **Costs**, and **Dashboards**. Items appear only when the corresponding module or report is available to you. **My account** remains in the header menu. Its **Landing page** setting chooses the page opened after sign-in and at the portal root; **Cluster default** follows the administrator's portal setting. The preference changes only your account and is not shown on the administrator Users page.

Administrators have one collapsible **Administration** section. It groups tasks under **Manage desktops**, **Manage jobs**, **Images and applications**, **Projects**, **People and access**, **Costs and usage**, **Operations**, and **Settings**. The available tasks depend on your administrative access and installed modules.

**Home** shows what you have running and what it costs. **Connect** lists your desktops: it opens a running desktop in a new tab, and **Manage** opens **My desktops** for a desktop that is stopped or starting. **Shell on the login host** opens a terminal at the bottom of the page when the cluster has a login host; the spend charts fold away while it is open. **Your jobs** lists up to eight of your running and queued jobs with their estimated cost, including jobs submitted with `qsub`. The spend panel shows this month's total, the day AWS has billed through, the forecast at the current pace and the split between jobs, desktops, storage and AI. **Month so far** and **Each day** have a table view and a CSV download, and **Full breakdown** opens **My costs**.

| Destination | Tabs |
| --- | --- |
| My desktops | Owned, Shared |
| My jobs | Active, Completed |
| Manage desktops | Overview, Sessions, Diagnostics |
| Manage jobs | Active, Completed, Queues, Licenses, Nodes |
| Images and applications | Desktop images, Images, Submission forms |
| People and access | Users, Groups, Desktop permissions, Reconciliation runs |
| Costs and usage | By user, AI |
| Operations | Health, Desktop services, Job service |

Breadcrumbs start with the destination, followed by the selected tab where applicable. Detail pages add their own final breadcrumb. **Settings** keeps a single breadcrumb and groups its content on one searchable page. See [Settings](../cluster-operations/settings.md) for the groups and save controls.

Images, at `/soca/custom-amis`, shows the managed desktop and compute images, which switch over only after they pass validation, and the custom images you build yourself. Desktop images manages the desktop catalog and project access.

For status reasons, completion dispositions, and cost details in **My jobs**, see [Job status and costs](../jobs.md).
