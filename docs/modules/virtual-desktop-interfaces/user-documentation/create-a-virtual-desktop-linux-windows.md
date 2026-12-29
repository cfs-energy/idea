---
description: Create a powerful Linux or Windows virtual desktop in a single click
---

# Create a virtual desktop (Linux/Windows)

To access the Virtual Desktop section, click "**My desktops**" on the left sidebar:

<figure><img src="../../../.gitbook/assets/mods_vdi_user_create_menu.webp" alt=""><figcaption></figcaption></figure>

To launch your virtual desktop click "**Launch new Virtual Desktop"** button. You will be prompted with a new modal asking you a couple of questions:

* **Desktop name**: Filled in from your username, the operating system and the size, and updated as you choose. Type to use your own
* **Project**: The project your session will get created. Refer to "Projects Management" section under [cluster-manager](../../cluster-manager/ "mention") to learn more about projects.
* **Operating System**: The operating system you want to use from:
  * **Linux**:
    * Amazon Linux 2023
    * Red Hat Enterprise Linux 10 (virtual sessions only)
    * Red Hat Enterprise Linux 9
    * Red Hat Enterprise Linux 8 (being retired)
    * Rocky Linux 10 (virtual sessions only)
    * Rocky Linux 9
    * Rocky Linux 8 (being retired)
    * Ubuntu 26.04 (virtual sessions only)
    * Ubuntu 24.04
    * Ubuntu 22.04 (being retired)
  * **Windows**:
    * Windows Server 2025
    * Windows Server 2022 (being retired)
    * Windows Server 2019 (being retired)
  * A system marked **being retired** is not offered for a new desktop unless an administrator allows it. Existing desktops on it keep working.
* **Software Stack**: A software stack is an EC2 AMI with pre-installed and pre-configured applications defined by your cluster administrator. Refer to [virtual-desktop-images-software-stacks.md](../admin-documentation/virtual-desktop-images-software-stacks.md "mention") to learn how to create custom software stack for your team.
* **Hibernation**: Select whether or not you want to enable hibernation for your session. You must be verify if your EC2 instance supports hibernation first
* **Virtual Desktop Size:** Instance type to provision. Select of EC2 instance types is based on the list of instances safe-listed by your cluster administrator and the project selected. You can change this value later without having to re-create a new desktop (see [modify-a-virtual-desktop.md](modify-a-virtual-desktop.md "mention"))
* **Storage Size**: Size of the main EBS partition
* **Advanced Options**: Advanced option such as enforcing a subnet ID or choose the DCV sessions type. RHEL 10, Rocky Linux 10 and Ubuntu 26.04 desktops run on Wayland, where Amazon DCV offers virtual sessions only, so the session type is fixed to Virtual for them

<figure><img src="../../../.gitbook/assets/mods_vdi_user_create_launch.webp" alt=""><figcaption></figcaption></figure>

{% hint style="info" %}
The Create Session form has been improved to dynamically show only the options you have permission to use based on your project membership and administrator-defined settings. This makes it easier to select compatible options without encountering permission errors.
{% endhint %}

Click "**Submit**" button to launch your virtual desktop creation. You will instantly see a new card with your desktop information. Your virtual desktop will be ready within 10-15 minutes. Startup time is based on the image selected, the operating system as well as the instance type.

Red Hat Enterprise Linux, Rocky Linux and Amazon Linux 2023 desktops skip the first-boot package update by default, while Ubuntu desktops always run one. An administrator can turn it on for the other three with `virtual-desktop-controller.dcv_session.first_boot_dnf_update`, which runs `dnf -y update` before the desktop is marked ready. It is off by default because it adds to the time a desktop takes to become available on its first launch.

<figure><img src="../../../.gitbook/assets/mods_vdi_user_create_starting.webp" alt=""><figcaption><p>Desktop being started</p></figcaption></figure>

Wait a couple of minutes until your desktop is ready.

{% hint style="success" %}
To get a GPU, choose a software stack that has one: stacks without a GPU offer no GPU sizes. IDEA automatically detects GPU instances and install the relevant drivers (NVIDIA GRID, NVIDIA Tesla, AMD) automatically
{% endhint %}

{% hint style="info" %}
By default, your desktop stops itself when it has been idle: no one connected and CPU use below the cluster threshold for `virtual-desktop-controller.dcv_session.idle_autostop_delay`, 60 minutes out of the box. You can set your own delay per session, up to `virtual-desktop-controller.dcv_session.idle_autostop_delay_max`, 240 minutes out of the box. See [virtual-desktop-scheduling.md](virtual-desktop-scheduling.md "mention") to review or change it.
{% endhint %}

## How to access your Windows or Linux desktop

Once your virtual desktop is up and running, you can click the card and connect it either via web or DCV client.

<details>

<summary>Easiest: Access your desktop from within your web browser</summary>

Click "**Connect**" button or click the thumbnail to access your Windows or Linux desktop directly via your browser.

</details>

<details>

<summary>Best Performance: Use DCV Client</summary>

Click "**DCV Session File**" button to download your `.dcv` file. To open this file, you will need to have the DCV Client installed on your system. Click the "**?**" icon to access to the download link and installation instructions.

</details>

<figure><img src="../../../.gitbook/assets/mods_vdi_user_create_ready.webp" alt=""><figcaption><p>Virtual Desktop ready to be used</p></figcaption></figure>

## Retrieve Session Information

Click **Actions** then **Show Infos** to retrieve your session information such as instance type, subnet id, operating system etc ...

<figure><img src="../../../.gitbook/assets/mods_vdi_user_create_info.webp" alt=""><figcaption><p>Get detailed information about your virtual desktop</p></figcaption></figure>

## If your desktop does not start

Large sizes are the ones most likely to be refused, because there are fewer of them and
administrators limit which ones can be used. IDEA tells you which of these happened.

**The Submit button returns an error straight away.** The message says what to change. The
common ones are:

* The size you picked is not one your administrator makes available. Pick another size from the
  list.
* The size does not have enough memory, the right processor, or the graphics card the desktop
  image needs. Pick a size that does.
* You already have as many desktops as you are allowed. Delete one you no longer need.
* AWS has no capacity for that size right now. Pick a smaller size, or try again in a few
  minutes.

**The card sits in Provisioning.** While a session is Provisioning, Initializing, Creating or
Resuming, the card shows how long it has been waiting. Large sizes and Windows images take longer.
If it has been waiting far longer than that, delete the session and either try again or ask your
administrator.
