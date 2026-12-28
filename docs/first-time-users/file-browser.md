---
description: Files lets you browse, organize, clean up, and transfer files on cluster storage in a web browser.
---

# Files

To open Files, select **Files** in the left sidebar.

<figure><img src="../.gitbook/assets/ftu_filebrowser_menu.webp" alt=""><figcaption></figcaption></figure>

<figure><img src="../.gitbook/assets/ftu_filebrowser_interface.webp" alt=""><figcaption><p>Files</p></figcaption></figure>

{% hint style="info" %}
Files runs as you and honors filesystem permissions. System directories such as `/etc`, `/tmp`, `/usr` and `/var` are refused, whatever their permissions, and so is any path containing `..`.
{% endhint %}

## Shared storage

Shared storage (EFS and FSx for Lustre) is available on Linux nodes. FSx for NetApp ONTAP is available on Linux and Windows nodes.

Changes made in Files are immediate and identical to changes made from a virtual desktop or terminal.

On wide screens, file system tiles above the listing show each mounted file system you can use, along with your quota when available. On phones, those tiles collapse into a single **File system** picker so your files stay on the first screen.

## Move around

The path above the listing is a clickable trail of ancestor folders. Inside your home folder it starts at **Home**; outside your home folder it starts at **root**. Click any segment to jump there.

To jump directly to a path, click the empty space to the right of the trail, type an absolute path starting with `/`, and press Enter. Press Escape to cancel. The current folder stays in the page URL so you can bookmark or share it.

**Search** filters the current folder by name as you type. It does not search subfolders.

## Read the listing

Three columns: **Name**, **Last modified**, and **Size**. Click a column header to sort by it, and click again to reverse. Folders stay above files in every sort.

Folder sizes load in the background after the rows appear, so opening a folder never waits on measurement. An estimated size from storage analytics starts with `~`, a partial scan reads **At least**, unreadable folders read **No access**, and folders without a measurement yet show `–`. You can sort by **Size** to bring the largest folders to the top.

Folders list 100 rows per page. If there are more, a pager appears below the table.

Dotfiles are hidden by default. Turn them on with **Show hidden files** under **Actions** or in the right-click menu. The setting resets when you reload the page.

## Select files

* Click a row to select it.
* Ctrl-click (Cmd-click on macOS) to add or remove a row.
* Shift-click to select a range from the last clicked row.
* Double-click to open a folder or open a text file in the editor.
* Right-click for a context menu of actions for the current selection.

Selecting the header checkbox selects every item in the current view, across all pages. On phones, selection actions appear in a bottom bar.

## Free up space

Open the **Free up space** tab in Files (or follow the **Free up space** link from [My costs](my-costs.md#storage) or a near-full quota banner) to reclaim storage without hunting through folders:

* Your current home quota usage and progress bar appear at the top alongside your Trash total and **Empty now**.
* One folder list sorted biggest first shows each folder's total size, how much of it has been unchanged for 90 days, and when it last changed.
* Filter with **Unchanged for 90 days** to focus on older data.
* Select folders to see the running total of space they hold, then select **Move to trash**.

## Move to trash and delete permanently

Select any combination of files and folders and choose **Move to trash** from the selection bar, **Actions**, or the right-click menu.

* Items on the same file system move into **Trash** immediately, with an **Undo** button in the notification.
* Items stay in **Trash** for 7 days before they empty automatically.
* Moving items to **Trash** does not free quota until the trash is emptied. When your quota is near full, the notification notes this and offers **Empty now**.
* If selected items live on another file system where trash cannot hold them, Files opens a **Delete permanently** confirmation explaining why they cannot go to trash, showing what will be removed, and starting a background delete in **Activity**. Deleting a folder permanently requires typing the folder name (or `DELETE` for multiple folders) to confirm.

## Trash

Open the **Trash** tab to review items waiting to be emptied. Each row shows the item name, its original folder, its size (or **Not measured**), and when it empties automatically.

* Select **Restore** on a row, or select multiple rows and choose **Restore**, to put items back in their original location.
* Select **Empty now** to permanently delete everything in Trash. The confirmation shows the item count and known size, and runs in the background so you do not have to wait.

## Move and copy

Select one or more files or folders and choose **Move** or **Copy** from the selection bar, **Actions**, or the right-click menu.

In the folder picker you can type an absolute destination path, jump to a mounted file system, pick a favorite folder or recent destination, or browse subfolders. If a matching name already exists at the destination, choose **Skip existing** or **Keep both** before starting. Move and copy run in the background and report progress in **Activity**.

## Activity

When a background operation (move, copy, permanent delete, empty trash, archive download) or an upload is running or recently finished, a quiet **Activity** button appears in the top header.

Open **Activity** to see plain progress (running item counts or totals when available), cancel a running operation, inspect any failed paths and reasons, download a finished zip archive, retry an individual failed upload, or dismiss finished items. Server operations continue if you leave the page or reload the browser, and the current folder refreshes when work finishes. Browser uploads continue while you move around the portal as long as the tab stays open.

## Upload files

Select **Upload files** to drop files or folders or pick them from your device.

<figure><img src="../.gitbook/assets/ftu_filebrowser_uploladfiles.webp" alt=""><figcaption><p>Upload files</p></figcaption></figure>

Files upload one request per file and continue in **Activity** if you hide the dialog or navigate to another page in the portal. If one file fails, you can retry that file on its own without resending the rest. Closing or reloading the browser tab while an upload is active prompts for confirmation.

## Download files

Select one file and choose **Download** to download it directly.

Selecting a folder or multiple files starts a background archive operation in **Activity**. When the zip is ready, select **Download** in **Activity**.

## Create a folder

Select **Create folder** and enter a name to create a new folder in the current directory.

## Rename files

Select one or more entries and choose **Actions** > **Rename** (or **Rename** from the right-click menu). Entries you cannot rename, and protected entries, appear with their fields disabled.

## Copy a path

Select an entry and choose **Copy path** to copy its absolute path to your clipboard for a terminal or job script.

## Manage your Favorites

Select a file or folder and choose **Actions** > **Add to favorites** (or use the right-click menu).

<figure><img src="../.gitbook/assets/ftu_filebrowser_favorites.webp" alt=""><figcaption><p>Add a location to favorites</p></figcaption></figure>

Open the **Favorites** tab to jump back to pinned files and folders.

<figure><img src="../.gitbook/assets/ftu_filebrowser_favorites2.webp" alt=""><figcaption><p>Favorites tab</p></figcaption></figure>

{% hint style="info" %}
Favorites are stored in your local browser, per cluster and per user. Re-pin favorites if you switch browsers or clear browser storage.
{% endhint %}

## Preview and edit files

Selecting a text file opens the preview pane:

* Small files up to 64 KiB load automatically.
* Larger text files up to 1 MiB wait until you select **Preview**, so clicking through a folder does not trigger slow reads.
* If a read takes more than a couple of seconds, the pane notes that the file may be on slower storage and offers **Cancel**.
* Files over 1 MiB are not fetched for preview; select **Watch end of file** or **Download** instead.

Double-click a text file, or select **Edit** in the preview pane (or **Actions** > **Open**), to open it in the built-in editor and save changes.

<figure><img src="../.gitbook/assets/ftu_filebrowser_editor.webp" alt=""><figcaption><p>Edit a file using the built-in editor</p></figcaption></figure>

{% hint style="info" %}
The editor opens text files up to 5 MB. Larger or binary files offer **Watch end of file** or **Download**.
{% endhint %}

**Actions** > **Open in script editor** opens the file in [Script Workbench](../modules/hpc-workloads/user-documentation/script-workbench.md "mention") under the same 5 MB limit.

## Watch end of file

Select a text file and choose **Watch end of file** (from the right-click menu, **Actions**, or the preview pane) to follow the end of a growing log in a new tab, similar to `tail -f`.

![](../.gitbook/assets/ftu\_filebrowser\_tail.webp)

<figure><img src="../.gitbook/assets/ftu_filebrowser_tail2.webp" alt=""><figcaption><p>Watch end of file in real time.</p></figcaption></figure>

The tab polls every ten seconds and stops once the file stays quiet. Reopen it to resume.

## Submit a job

When a scheduler is deployed on the cluster, select a file and choose **Submit job** (under **Actions**, in the right-click menu, or from the preview pane for job scripts) to pre-fill it as the input file for [HPC workloads](../modules/hpc-workloads/ "mention").

## File transfer

When a bastion host is deployed, the **File transfer** tab gives connection details and key download buttons for **FileZilla** and **WinSCP** over SFTP.

## Administrator file transfer

Cluster administrators who want managed SFTP access to shared EFS storage without routing traffic through the bastion host can configure an AWS Transfer Family server backed by EFS:

1. Open the AWS Transfer Family console in the cluster region and create an SFTP server with **Service managed** users.
2. Choose **Publicly accessible** (or **VPC hosted** if users connect over VPN or Direct Connect) and select **Amazon EFS** as the storage domain.
3. Create an IAM role with a trust policy for `transfer.amazonaws.com` and permissions to mount and access the cluster EFS file system (`elasticfilesystem:ClientMount`, `elasticfilesystem:ClientWrite`, `elasticfilesystem:ClientRootAccess`).
4. Add users with their POSIX UID, GID, home directory on EFS, IAM role, and SSH public key.
5. Verify SFTP connectivity with `sftp -i <key-file> <username>@<transfer-endpoint>`.
