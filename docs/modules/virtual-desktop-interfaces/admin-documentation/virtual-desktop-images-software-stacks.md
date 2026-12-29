# Virtual Desktop Images (Software Stacks)

The control plane runs only on ECS. Direct upgrades require 26.10.0 or newer on every deployed module. Use the 26.10.9 administrator to complete any older upgrade and ECS migration first. See the [recovery command](../../../first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster.md#recovery-with-the-26109-administrator).

A Software Stack is an Amazon Machine Image (AMI - pronounced [Ay-Em-i](https://twitter.com/Werner/status/1182530158026055681)) with your applications pre-installed and configured for your users. Users can then provision their virtual desktops easily with all the software pre-loaded and ready to be used.

<figure><img src="../../../.gitbook/assets/mods_vdi_admin_stack_list.webp" alt=""><figcaption><p>List all AMI available to the users</p></figcaption></figure>

### Prepare a virtual desktop to be used as Software Stack

#### Windows

{% hint style="danger" %}
**IMPORTANT**

A Software Stack, also known as Amazon Machine Image (AMI), is a complete snapshot of your EC2 host.

**Make sure you do not have any confidential data hosted on your Virtual Desktop before creating the image.**

Here is a non exhaustive list of recommendations you must review prior to creating the image:

* [x] It's highly recommended to start creating a new Software Stack from a brand new Virtual Desktop.
* [x] Verify you have not stored any passwords on your internet browser. It's recommended to clear the cache of all browsers.
* [x] Verify there is no confidential information on your current $HOME directory.
* [x] Verify your Document/Download/Desktops folders are empty or don't contains any confidential information.
* [x] Verify the list of local user(s) that belong to the "Administrators" group. User(s) who have Administrator permissions on the virtual desktop will inherently have the same permissions on all future desktops launched by the software stack.
* [x] As an extra step, you can completely delete your $HOME directory
{% endhint %}

First, launch your Virtual Desktop and install some applications. Once you are done, click the Search Button and right-click on "Windows PowerShell" to "Run As Administrator".

<figure><img src="../../../.gitbook/assets/mods_vdi_admin_stack_powershell.webp" alt=""><figcaption><p>Click Windows button and launch "Windows Powershell"</p></figcaption></figure>

On the PowerShell terminal, execute the following command to re-enable the execution of EC2 UserData script.

```powershell
C:\ProgramData\Amazon\EC2-Windows\Launch\Scripts\InitializeInstance.ps1 -Schedule
```

<figure><img src="../../../.gitbook/assets/mods_vdi_admin_stack_userdata.webp" alt=""><figcaption><p>Re-enable EC2 UserData Script</p></figcaption></figure>

At this point, go back to the IDEA Virtual Desktops web-interface, select your Virtual Desktop and click "**Action**" > "**Show Info**" to display detailed details about your desktop, then search for "**Instance ID**".

<figure><img src="../../../.gitbook/assets/mods_vdi_admin_stack_id.webp" alt=""><figcaption><p>Locate the instance ID of the desktop you are about to snapshot</p></figcaption></figure>

Open your EC2 console and search for your instance then click "**Actions**" > "**Image and templates**" > "**Create Image**"

<figure><img src="../../../.gitbook/assets/mods_vdi_admin_stack_createimage.webp" alt=""><figcaption><p>Create an image of your EC2 Desktop</p></figcaption></figure>

Choose a name and a description, make sure to check "**No Reboot: Enable**" then click "**Create Image**"

<figure><img src="../../../.gitbook/assets/mods_vdi_admin_stack_noreboot.webp" alt=""><figcaption><p>Make sure "No Reboot" is enabled.</p></figcaption></figure>

Navigate to the AMI tab and verify if your image status is "available" and copy your AMI ID.

<figure><img src="../../../.gitbook/assets/mods_vdi_admin_stack_available.webp" alt=""><figcaption><p>Wait until the image is fully available</p></figcaption></figure>

{% hint style="warning" %}
**My AMI is taking forever:**

You will not be able to use your image until the status is available.

Creating an AMI may take a couple of hours depending the size of the image.

To check the progress of your image, navigate to "Snapshots" section and refer to the `Progress` column for all EBS volumes created by your image

<img src="../../../.gitbook/assets/mods_vdi_admin_stack_progress.webp" alt="" data-size="original">
{% endhint %}

Once your AMI is in available state, log in to IDEA and refer to [#register-a-new-software-stack-on-idea](virtual-desktop-images-software-stacks.md#register-a-new-software-stack-on-idea "mention")

### Register a new Software Stack on IDEA

To register a new Software Stack, click "**Create Software Stack**" under the "**Software Stacks (AMIs)**" section

You will be asked to enter a name, description and other parameters specific to your image.

You will also need to specify which IDEA Projects are authorized to use this image. Refer to[projects-management.md](../../cluster-manager/projects-management.md "mention") for more information on IDEA Projects.

Set **GPU** to NVIDIA or AMD for a stack people should run on GPU instances. A stack with a GPU offers only sizes with that maker's GPU, and a stack without one offers no GPU sizes. To add a GPU version of a stack you already have, clone it and change **GPU**.

{% hint style="warning" %}
Storage Size (GB) must match the size of the EBS volumes attached at the time of the image creation
{% endhint %}

<figure><img src="../../../.gitbook/assets/mods_vdi_admin_stack_register.webp" alt=""><figcaption><p>Fill out the form to create the image</p></figcaption></figure>

### Managing Software Stacks

Once a Software Stack is created, administrators can manage the stacks from the Software Stacks table. The table now supports multi-select functionality, allowing administrators to perform actions on multiple stacks simultaneously.

#### Enable/Disable Software Stacks

Administrators can enable or disable Software Stacks to control their availability to users without deleting them. This is useful when you want to temporarily restrict access to certain stacks.

1. Select one or multiple Software Stacks from the table
2. Click "**Actions**" and select "**Enable**" or "**Disable**"

Disabled Software Stacks will not appear in the user's selection when creating a new Virtual Desktop.

#### Retiring operating systems (soft sunset)

Red Hat Enterprise Linux 8 (`rhel8`), Rocky Linux 8 (`rocky8`), Ubuntu 22.04 (`ubuntu2204`), Windows Server 2019 (`windows2019`), and Windows Server 2022 (`windows2022`) are being retired. Existing desktops on these systems keep working (start, stop, resize, reschedule, share, connect, and delete are unaffected), and existing stacks stay listed for administrators, marked **No new desktops (being retired)**, but they are hidden from the launch picker and new desktops are refused by default. The monthly image pipeline also skips them unless allowed.

To allow or stop new desktops on existing stacks:

1. Select one or more Software Stacks on a retiring OS in the Software Stacks table.
2. Click **Actions** and choose **Allow new desktops** (confirming the retiring OS and its replacement) or **Stop new desktops**.

You can also change **Allow new desktops on this older system** (`allow_sunset_os`) from **Actions > Edit stack** or the stack's detail page.

When creating a new software stack (directly, by cloning, or from an existing desktop) on a retiring OS, turn on **Allow new desktops on this older system** (`allow_sunset_os: true`) to create it.

#### Delete Software Stacks

To completely remove a Software Stack from the system:

1. Select one or multiple Software Stacks from the table
2. Click "**Actions**" and select "**Delete**"

{% hint style="danger" %}
Deleting a Software Stack is permanent and cannot be undone. Consider disabling a Software Stack instead if you might need it again in the future.
{% endhint %}

#### Setting Allowed Instance Types

Administrators can now define which instance types are allowed for each Software Stack. This provides fine-grained control over what compute resources users can select based on the software requirements of each stack.

To set allowed instance types for a Software Stack:

1. Select a Software Stack and click "**Actions**" > "**Edit Software Stack**"
2. In the "**Allowed Instance Types**" section, specify the instance types that users can select when launching a session with this Software Stack
3. Click "**Submit**" to save your changes

This setting will override the global instance type restrictions and only show the specified instance types to users when they select this Software Stack during session creation.

To grant an individual user additional instance types without changing the global or Software Stack allow list, open **Cluster Management** > **Users**, select the user, and choose **Actions** > **Set virtual desktop instance types**. These exceptions remain subject to the global deny list; save an empty selection to clear them.

#### Base stacks and the image pipeline

Stacks named `ss-base-<os>-<arch>-base` are base stacks. IDEA manages their images from **Administration → Images and applications → Images** (see [Images](../../hpc-workloads/admin-documentation/custom-amis.md)):

* A base stack moves only to an image that passed validation. A new vendor image never goes straight onto a base stack.
* A pinned base stack keeps its image when its image row switches. Setting a base stack's image yourself, through **Edit Software Stack** or the API, to an image the pipeline did not validate pins that stack automatically.
* Custom stacks, meaning any stack you registered, are never changed by the pipeline.

On the first run after upgrading to 26.10.1, before any image switches, IDEA pins every base stack that launches from an image it did not build: not a vendor image, not an image the release config names, and not one an image row recorded. This keeps an image an administrator set by hand. The controller log names each stack it pinned. To let the pipeline replace its image, set the stack's `image_pinned` to `false` through the `VirtualDesktopAdmin.UpdateSoftwareStack` API.

### Use your new Virtual Desktop Software Stack

Once created, the Software Stack will be visible to all users who belong to the associated project(s). Refer to [create-a-virtual-desktop-linux-windows.md](../user-documentation/create-a-virtual-desktop-linux-windows.md "mention") to learn how to launch your desktop with the new image

## Two images on a base stack

A base software stack (`ss-base-<os>-<arch>-base`) records `ami_id`, the image desktops launch from, and `base_ami_id`, the vendor image the next build starts from.

* **Refresh Base Stack AMIs** (the portal action and `ideactl update-base-stacks`) moves `base_ami_id` to the newest vendor image. It does not change `ami_id`, because a new vendor image has not been validated. Run **Refresh and validate** on the Images page to bake, validate and switch to it.
* `ami_id` changes only when the image pipeline switches the row to a validated image, or when you roll the row back to its previous validated image.
* A pinned stack keeps its `ami_id` in both cases.

Controller startup restores a missing base software-stack record. The **Desktop images** page lists every supported operating-system and architecture combination even when its base stack is missing or disabled, so you can build or restore it instead of losing the option from the page.

The default desktop family allow list includes `g7`, and the bootstrap recognizes both `g7` and `g7e` for NVIDIA drivers. Add `g7e` to an allow list or grant it as a user exception before users can select it. The global deny list always takes precedence.

On Red Hat Enterprise Linux and Rocky Linux desktops, bootstrap selects the kernel it installed before rebooting. If the desktop returns on the older image kernel, bootstrap records the boot-kernel mismatch and exits immediately without another retry. The session remains in provisioning until the timeout sweep marks it **ERROR** and terminates the host.

## Build a desktop image

A desktop launched from a vendor AMI spends 13 to 18 minutes installing packages, DCV and drivers on its first boot. A built image moves that work into the image, so desktops reach Ready in a few minutes.

The base stacks already launch from built, validated images that the image pipeline keeps current. See [Images](../../hpc-workloads/admin-documentation/custom-amis.md).

To build an image for your own software stack, use **Custom images** on the Images page, or run this as root on the virtual desktop controller:

```bash
ideactl build-desktop-image \
  --base-os amazonlinux2023 \
  --base-ami <current vendor AMI for your region> \
  --force
```

The build takes 20 to 30 minutes and produces `idea-dcv-host-<baseos>-v<version>`. It does not change any software stack; register a stack from the image to use it. `--update-stack` is refused, because base stacks only move to validated images.

The instance profile, security groups, subnet and key pair default to the cluster's DCV host settings and can be overridden with the corresponding options. Built images carry no session or user state. A custom build that nothing references is removed after `images.legacy_cleanup_min_age_days` (30 days by default).

The virtual desktop controller command entry point includes its table-formatting dependency. If an image-building or stack-management command still fails during import, verify that the controller is running this release before troubleshooting its arguments.
