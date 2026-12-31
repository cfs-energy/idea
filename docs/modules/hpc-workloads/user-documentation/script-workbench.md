# Write script

{% hint style="info" %}
Write script lets you edit, check, save, and submit PBS job scripts directly in the web portal without connecting over SSH or a virtual desktop.
{% endhint %}

## Accessing Write script

1. Sign in to the IDEA web portal.
2. Open **My jobs** → **Write script**.

## Starting a script

When the editor opens, choose how you want to start:

* **Start from a past job**: pick one of your recent jobs that has a saved script and load it into the editor.
* **Open from Files**: browse your cluster storage in place without leaving the editor.
* **Upload from computer**: load a script from your local machine.
* **Insert sample script**: generate a starter script using your own project, an allowed queue, and a standard x86 machine size.
* **From Files**: right-click a text script in **Files** and choose **Open in script editor**.

## Editing with the side panel

Beside the editor, **What this job needs** stays synced with the `#PBS` header in your script:

* **Project**, **Queue**, **Machine size**, **Nodes**, and **Walltime** read from the script and edit only the matching `#PBS` line when you change them.
* The rest of the script stays unchanged, including comments, indentation, and line endings.
* Machine sizes show vCPUs, memory, GPUs when present, and hourly price first, with the EC2 type in parentheses. ARM / Graviton sizes are marked as needing ARM software and are never auto-selected.
* Directives using complex forms (such as `-l select=...`, fallback instance lists joined with `+`, or duplicate directives) are shown as **Set in the script** and are never overwritten by the panel.

## Live check and submitting

As you edit the script (once a `#PBS -P` project line is present), IDEA checks the script automatically after a short pause:

* **Will it run**: verifies project access, queue access, machine size, node limits, and service quotas, showing every refusal reason together if the job cannot queue.
* **Estimated cost**: shows the estimated total cost for the requested walltime, plus project budget impact when configured. Unknown prices display as **Price not available** rather than `$0`.

Click **Submit job** at any time. If the script has changed since the last check, IDEA checks it first and submits only when the check passes. Submitted scripts are saved in your home directory under `~/jobs`.

## Saving and draft recovery

* Use **Save** or **Save as** to write scripts back to your cluster storage without leaving the editor.
* Unsaved edits are preserved in your browser per account and can be restored if you leave or reload the page.

## Related documentation

* [Submit a job](submit-a-job.md)
* [Control my jobs](control-my-jobs.md)
* [Supported EC2 parameters](supported-ec2-parameters.md)
* [Job storage](job-storage.md)
