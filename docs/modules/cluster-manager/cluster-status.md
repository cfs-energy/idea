# Cluster Status

Check the version of each modules installed as well as their relevant module sets

<figure><img src="../../.gitbook/assets/mods_cm_status_modules.webp" alt=""><figcaption><p>List of modules installed on the IDEA cluster</p></figcaption></figure>

Review the EC2 instances where the infrastructure is hosted. Each EC2 machine is configured with AWS Session Manager, meaning administrator with AWS account permission can 1-Click connect to the EC2 instance. On container clusters the Infrastructure hosts section is hidden when the cluster has no hosts; use **Operations > Desktop services** or **Job service** for the live control-plane services.

<figure><img src="../../.gitbook/assets/mods_cm_status_infra.webp" alt=""><figcaption><p>Infrastructure hosts</p></figcaption></figure>
