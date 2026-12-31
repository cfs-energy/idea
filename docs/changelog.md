# Change Log

All notable changes to this project will be documented in this file.
Each release starts with **Highlights for users**: what changed for people using the cluster and what to do, in plain language. The bullets that follow are for operators and developers.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Calendar Versioning](https://calver.org/).

## [26.12.2] - Unreleased

### Highlights for users

* The web portal has a new interface and a Home page. Home lists your desktops and your running and queued jobs next to this month's spend. The portal opens Home after sign-in unless you or your administrator chose another landing page.
* Launching a desktop starts with one question: does your software run on ARM (usually cheaper), need x64, or need a GPU? You then see only the systems and sizes that fit, with what each costs per hour. Nothing is picked for you, and every size is one click away. While it launches you see each AWS zone being tried, so when AWS has none of that size you know straight away.
* **Files** has a Trash. What you delete there can be restored for 7 days, then it is removed. It counts toward your quota until then, and **Empty now** gives the space back. Files on another file system than your home folder cannot go to Trash: the portal says so, and deletes them for good only after you confirm.
* Moving, copying, zipping and deleting in **Files** run in the background. **Activity** in the header shows progress, and you can leave the page or close the browser. Uploads show there too, but need the tab to stay open. **Free up space** lists your largest folders and what has not changed in 90 days.
* **Write script** shows a job's project, queue, size, nodes and time next to the script, and checks the cost, quotas and budget before you submit. A failed job says what went wrong and shows its error log, and **Run again** opens its script.
* Cost pages now show what AWS billed. Job, desktop and shared-storage totals come from Cost Explorer amortized cost, so savings plans and reserved instances are counted, and storage now includes FSx backups, Lustre scratch and data transfer. AWS bills about a day behind, so the newest day shows as pending until it is billed. Each job and desktop row is still an estimate, scaled so the rows add up to the billed total. On a cluster without Cost Explorer collection, such as GovCloud, cost pages show list-price estimates as before, labelled "Estimate: Cost Explorer data unavailable".
* A job that could not get its compute nodes after every attempt has a **Delete** button on its row in Active jobs. If it is left held, it is deleted after 14 days (your administrator can change this). Resubmit it with changes, or ask an administrator.
* Signing in is better protected. The sign-in system behind the portal can no longer be reached from the internet, repeated wrong passwords are refused for a while, and an account signed out or disabled anywhere is signed out everywhere within seconds. On a cluster with single sign-on, that is the only way to sign in.
* Red Hat Enterprise Linux 8, Rocky Linux 8, Ubuntu 22.04, Windows Server 2019 and Windows Server 2022 are being retired. Desktops you already have on them keep working, but they are no longer offered for a new one. Pick a newer system, or ask your administrator to allow new desktops on a stack you still need.

### Breaking changes

* **Soft sunset for older operating systems (`rhel8`, `rocky8`, `ubuntu2204`, `windows2019`, `windows2022`)**: existing desktops and HPC queue profiles keep working, and jobs are unaffected, but new desktops, new software stacks (directly or from a desktop), and new or switched queue profiles on these systems are refused unless an administrator explicitly allows them (`allow_sunset_os: true`). New clusters do not seed base software stacks for them, the installer stops offering `rhel8` and `rocky8` interactively (existing values files still work), and the monthly desktop image pipeline skips them until allowed. Use **Software stacks > Actions > Allow new desktops** (or edit the stack) to re-enable new desktops on any existing stack.
* **IDEA no longer uses Amazon Cognito.** The cluster signs its own access tokens with an AWS KMS key and checks passwords against its own directory. A new cluster creates no user pool. Read this before you upgrade.
  * **The upgrade is two runs** on a cluster that has a user pool: `upgrade-cluster --migration-mode`, then `upgrade-cluster`. The first makes every service accept both kinds of token, and the second changes who issues them. Without the flag, the first run stops before it changes anything. The user pool stays, unused, until you run `sso remove-user-pool`. Steps are in [Two-run upgrade from Cognito](first-time-users/cluster-operations/user-pool-access.md#two-run-upgrade-from-cognito).
  * **OIDC is the only single sign-on.** The second run refuses a cluster on SAML. On OIDC, register the portal's own redirect URL and run `sso confirm-callback` between the runs.
  * **Run clusters with single sign-on.** Running without it is for setting a cluster up, and administrators see a notice until it is on.
  * **Password sign-in is closed while single sign-on is on**, for `clusteradmin` too. `idea-admin.sh local-sign-in open --hours <n>` opens it for first sign-in or when the identity provider is down, and prints the password and the address to use it at, `#/auth/administrator`.
  * **Passwords**: there is no "forgot password" email. An administrator sets a new password, or the person changes it in the directory. People sign in with their user name, not their email address.
  * **Everyone signs in again** after the second run.
* **OpenSearch requests are signed.** The services sign each request with their role. After the second run the domain accepts signed requests only, so OpenSearch Dashboards no longer opens in a browser through the cluster.
* **Backups cannot be deleted by hand.** The backup vault refuses to delete recovery points; they still expire on schedule. Set `cluster.backups.backup_vault.allow_manual_delete` to `true` and deploy `cluster` to allow it.
* **The portal needs TLS 1.3.** The external load balancer refuses TLS 1.2, so a browser or script without TLS 1.3 cannot connect; current browsers all have it. `upgrade-cluster` moves `cluster.load_balancers.external_alb.ssl_policy` to `ELBSecurityPolicy-TLS13-1-3-PQ-2025-09` when it still holds an IDEA default. To keep TLS 1.2, set `ELBSecurityPolicy-TLS13-1-2-PQ-2025-09`. Hosts inside the cluster are not affected.
* **The desktop gateway needs TLS 1.3.** Current browsers and Amazon DCV clients from 2021.2 have it; an older DCV client can no longer connect.
* **Read-only containers**: the cluster manager, desktop controller, desktop broker and desktop gateway run with a read-only root file system. Anything you add inside one of these containers must write to its mounted volumes.

### Changed

* **Post-quantum key exchange inside the cluster**: the services behind the load balancers now accept ML-KEM key exchange, so that hop matches the public one.
* **Logs hide secrets by default**: every service replaces passwords, tokens, keys, `Authorization` values and signed URL parameters with `*****` before it writes a line, tracebacks included. The Datadog agent does the same for every container before logs leave the cluster.
* **Stronger token signing key**: IDEA signs its tokens with a 3072-bit RSA key in AWS KMS.
* **Post-quantum key exchange for OpenSearch**: the domain IDEA creates moves to a TLS policy that offers ML-KEM, as the load balancers already do. The upgrade changes it in place, with no blue/green deployment. A client of your own that connects to the domain needs TLS 1.2 or later.
* **New clusters encrypt EFS traffic**: Amazon EFS shares mount over TLS on Linux hosts and in the containers. A host that cannot install the mount helper now stops instead of coming up without its shares. An existing cluster keeps its stored `mount_options`; [Storage management](modules/storage/storage-management.md) explains how to change them.
* **Commands inside the containers**: `accounts create-user` and `ldap create-service-account` ask for a password without showing it. `ldap show-credentials` is removed: read the directory's secrets in AWS Secrets Manager.
* **Accounts made on the command line can sign in and work**: `accounts create-user` and `accounts batch-create-users` give a person who is not an administrator the portal, desktops and jobs, as the portal's form does. Before, the account could sign in and open nothing. Someone whose account has no access now reads that, with a way to sign out.
* **Every new account can open the portal**: an account created any way, the API included, joins the portal users group unless it is an administrator or that group is disabled.
* **Encrypted directory login**: on Active Directory without LDAPS, the cluster manager signs in to the directory with Kerberos and encrypts the connection. Nothing to configure. A cluster on `ldaps://` works as before.
* **Newest sizes first**: every list of desktop sizes puts what can start now first, then the newest generation, then the lowest price. **All types** is grouped by family.
* **Rename or resize** opens beside the desktop list with the same size picker as New desktop, starting from the current size, with prices. It says why ARM, GPU or blocked sizes are not offered for that desktop, also when you search for one, and opens New desktop with the project and system filled in. `ListAllowedInstanceTypes` and `ListAllowedInstanceTypesForSession` return the cluster's blocked types as `denied`.
* **Finish setup**: on a cluster that issues its own tokens and has no single sign-on yet, administrators see a notice on Home that opens a three-step page: create an administrator account with an email address, set up the identity provider (redirect URL and command filled in), and sign in with it. **Set password** in People and access works while single sign-on is off.
* **Until you remove it, an upgraded cluster's Cognito user pool is closed to the internet, on by default.** `identity-provider.cognito.block_public_access` is on for every upgraded cluster that does not set it to `false`. The user pool then has no public sign-in domain, and a web ACL on it blocks every caller but the cluster's own NAT gateway addresses, in commercial and GovCloud Regions alike. The scheduler and the desktop controller get their service tokens from the Cognito API instead of the domain. The local administrator's password sign-in is not affected. Details are in [User pool access and single sign-on](first-time-users/cluster-operations/user-pool-access.md).
  * **No single sign-on**: the upgrade removes the domain as its last step, once the cluster has verified without it. Nothing to do.
  * **OIDC single sign-on**: sign-in keeps working as before through the domain until you confirm the portal's redirect URL between the two upgrade runs. The portal then signs people in with the provider itself and finds their account by email address, so each enabled account needs an address of its own.
  * **SAML single sign-on**: the domain stays after the first run, because Cognito receives SAML responses only there. The web ACL blocks everything but the sign-in paths. Move to OIDC before the second run.
  * **Other egress**: a cluster whose traffic leaves through a proxy, a transit gateway or anything but its own VPC's NAT gateways gets no web ACL until `identity-provider.cognito.allowed_egress_cidrs` lists its public addresses. A web ACL you attached to the user pool yourself is left in place. The deploy output says when either applies.
  * **Your own scripts**: anything outside the cluster that calls the user pool directly, for a token or for its signing keys, stops working. Use the portal's API tokens instead.
  * **Upgrade role**: needs `wafv2:GetWebACLForResource` and permission to create and associate a web ACL, and `ec2:DescribeRouteTables`, `ec2:DescribeNatGateways` and `ec2:DescribeVpcEndpoints`.
  * **To turn it off**: set `identity-provider.cognito.block_public_access` to `false` with `config set`, before the upgrade to change nothing, or later followed by a deploy of `identity-provider`, then `cluster-manager`, `scheduler` and `vdc`, which creates the same domain again. Do that before going back to an earlier release.

* **Costs from Cost Explorer**: with `cluster-manager.metrics.cost.enabled` on (commercial partition, dogstatsd provider), the cost metrics run keeps the cluster's Cost Explorer amortized cost per day as `storage-bill:<day>` (FSx usage types) and `compute-bill:<day>` (module, project, owner) records, 400 days. The first run keeps 12 months of storage and 1 month of compute history.
* **Storage cost**: each day's FSx bill is split by category (`ssd`, `capacity_pool`, `throughput`, `backups`, `scratch`, `transfer`, `other`) and allocated to users by quota bytes over the used bytes of the day's complete ONTAP reports. My costs, Costs and usage and Reporting use the same allocation. Reporting's storage now carries `by_category` and `daily_by_category`, and insights carry `billed_through`. Share records are keyed by the UTC date of the measurement, as the bill is.
* **Job and desktop cost**: totals are the EC2 spend tagged with the scheduler or desktop module and the owner; spend with no owner (module hosts) counts toward no user or project. Job and desktop rows stay on-demand estimates, multiplied by the cluster's billed over estimated for the same billed UTC days. Rows on days after the last billed day keep their estimate and are not in any total. Project job totals in Breakdown use the project tag. Days Cost Explorer has not billed are `pending` and do not settle. Desktop disks stay a list-price estimate: their volumes carry no owner tag.
* **Estimates where the bill is missing**: the list-price estimates from before 26.12.2 are used, and marked `fallback_estimate` in the My costs, summary and insights payloads (the portal labels them "Estimate: Cost Explorer data unavailable"), in two cases only. (1) Every period on a cluster where the cost metrics run does not keep the bill: `cluster-manager.metrics.cost.enabled` off, a metrics provider other than `dogstatsd`, or a partition other than `aws` (GovCloud). There jobs and desktops are priced at `cluster.costs.compute_rate_multiplier` when written, as in 26.12.1, and storage is the price-list rate times the quota share; the price list is read only in the `aws` partition, so GovCloud storage stays unavailable, as before. (2) On a cluster that keeps the bill, a month, trailing window or report period with no billed day at all (a new month before its first bill, or days before collection started). Job and desktop estimates there are multiplied by `cluster.costs.compute_rate_multiplier` when read, and such days are not stored as settled, so the bill replaces them when it arrives. Where the period has a billed day, the bill is used and the estimate is not.
* **One cost per job**: a job shows the same cost on My costs, All costs and in a person's summary, because rows in every scope use the cluster-wide ratio, not the person's own. A person's job and desktop totals stay what they were billed; the gap to their rows is an "Adjustment to billed" line, `billed_adjustment` on the insights `jobs` and `desktops`. The leader rebuilds the cluster ratios of this month, last month and the last 30 days every 10 minutes and keeps them in the cost store for every replica. A page that finds none waits at most 2 seconds, then shows rows at list price with a notice and is not cached.
* **Datadog**: `idea.storage.cost` per `user` and `category`, from the same allocation. Turn on historical metrics ingestion for it before upgrading, or the 12 months of history are dropped.

* **Web portal**: rebuilt on components kept in the repository (`webapp/src/ui`) with a CodeMirror editor, in place of Cloudscape, Font Awesome, ace, moment and react-toastify. The portal ships 2.2 MB of JavaScript in 10 files, down from 16.6 MB in 498. `#/home` is a page of its own, first in the navigation, and a stored `home` landing preference opens it. The cluster setting `cluster-manager.web_portal.default_landing_page` offers `home` and defaults to it on new clusters; the upgrade moves a cluster still on `my-costs` to `home` and leaves any other value.
* **Reporting sign-in**: `#/reporting/...` opened signed out now goes to sign-in and returns to the same report. The route had no sign-in check of its own before.
* **Web portal build**: npm with `package-lock.json` replaces Yarn and `yarn.lock`. `mise run test:web-portal` and `mise run build` run `npm ci --strict-allow-scripts`; `npm:yarn` is out of `mise.toml`.
* **Help**: each page's **Help** link opens its page on docs.idea-hpc.com in a new tab, in place of the in-portal help panel.
* **Manage desktops > Overview**: session counts, a session state bar and ranked lists by instance type, base OS, project, availability zone and software stack, each linking to the filtered Sessions list, in place of five pie charts. Sessions reads `state`, `base_os`, `instance_type`, `stack_id` and `q` from the URL.
* **Phones**: below 640px a one-row header with search behind an icon, job and node lists as cards, the launch panel as a full-screen sheet, a scrolling period control and quota strip, and 44px tap targets. My desktops docks the launch panel as a 420px column from 1000px; stopped desktops show a state line instead of an empty preview, and Terminate is in the card menu.
* **Dependencies**: Node 26.15.1 (ideactl, the image and CI; it fixes CVE-2026-143945), Python 3.13.18 (developer and CI toolchain), uv 0.14.0, nvim 0.13.0 on the login node, cryptography 51, aws-cdk-lib 2.279.0 with CDK CLI 2.1151, AWS SDK 3.1194, TypeScript 7.1, React 19.3, Vite 8.4.4, and the Amazon Linux 2023 base image of 2026-12-15. Every update is at least three days old, matching the Renovate release-age rule.
* **Launch progress by zone**: while a desktop launches, the panel lists the availability zones in the order they are tried and shows each answer from AWS as it arrives. When every zone is out of capacity it says so, says that an administrator cannot fix it, and offers a size like the one asked for with its price, or the list of sizes. The portal sends a `launch_id` with `CreateSession` and reads the new `VirtualDesktopUtils.GetLaunchProgress`, which returns only the caller's own launch. The desktop controller creates the table `<cluster>.<vdc module id>.launch-progress` when it starts; rows expire after an hour. A launch does not depend on it.
* **New desktop panel**: the panel asks for the project, then what the work needs (**Can run on ARM**, **Needs x64**, **Needs a GPU**), the software, the machine, and a name and storage. All the steps show in one outline from the start. A step with one possible answer settles itself, a settled step folds to its answer, and selecting it opens it again. The GPU choice shows the lowest price for a GPU size, and the card is chosen with the machine. An administrator launching for someone else can enter any EC2 instance type when a stack allows no sizes. The first question compares the price of the same size on ARM and x64 when both rates are known. Software lists only the stacks that match, and a stack name's trailing processor suffix is left out where that is not ambiguous; no stack needs changing. Machine suggests up to four sizes with vCPU, memory, hourly price and instance type, and selects none. A minimum for vCPU, memory or GPU lists what fits, and selects the first that can start. **All types** lists every allowed instance type. Prices come from the new `MyCosts.GetInstanceTypeRates`, the list rate My costs prices a desktop hour with, so a size nobody has run yet has a price.
* **GPU sizes follow the software stack**: a stack without a GPU no longer offers or accepts GPU sizes; before, any Linux or Windows stack did. A GPU stack offers only sizes with its maker's GPU, and says so in the stack list. If people launch GPU desktops from stacks without one, clone those stacks with **GPU** set right after you upgrade: **Create software stack** and **Clone** now have that field, and before, every stack made in the portal was saved without a GPU. Existing GPU desktops keep starting and can move to another size with the same maker's GPU. An administrator's custom instance type is not checked.
* **Desktop names**: a new desktop is named for its owner, system and size, such as `alex-rhel10-m8g.4xlarge`, and the name follows each pick until the person types their own. A number is added when they already have a desktop with that name. Before, the panel suggested `MyDesktop1`.
* **Faster desktop sizes**: the launch panel reads sizes and prices when it opens and when an operating system is chosen, before a stack is picked, and reads each price once. Every desktop controller replica reads the EC2 instance types at startup and again when its cache expires, so no request waits for them.
* **Start and Launch from Home**: a stopped desktop's card on Home has **Start** beside **Manage**, and Home follows it until it is running. **Launch desktop** on Home opens My desktops with the New desktop panel open (`#/home/virtual-desktops?launch=1`). Start is copper on Home, My desktops and the desktop's own page.
* **Shell on every desktop**: **Shell** sits beside Connect, Start and Stop on a person's own Linux desktops: Home, My desktops, the administrator's session list and session page. It is disabled with its reason while the desktop is stopped, and one line stands in for Connect and Shell while it starts, and was named Terminal on desktop cards before. A desktop's shell still opens for its owner only.
* **One desktop card**: Home and My desktops draw the same card, with the same words, order and buttons; Home's is shorter and keeps **Manage**. Every state keeps the 16:9 screen. A running desktop shows its screen, and a stopped one shows how long ago it stopped and starts on a click. On a wide card the addresses, cost and actions stand beside the screen, which grows with the card.
* **Wide windows**: every page fills the window, from a phone to 4K. Home stands the month's spend beside the desktops, and Settings goes to two columns.
* **Hibernate** shows only for operating systems that can hibernate.
* **Prices for every size**: the portal reads a region's EC2 prices in one paged listing at start and once a day, in place of one Pricing API call per size, which was throttled and left some sizes without a price.
* **Windows desktop prices**: Windows desktops are priced at the license-included Windows on-demand rate, with the same list rate multiplier, in the launch panel, My costs and All costs. Before, every desktop was priced at the Linux rate, which undercounted Windows hours. A size with no published Windows rate shows as unpriced, never at the Linux rate or as free.
* **Prices without billing data yet**: desktops, jobs and nodes with no recorded cost show the list rate the launch panel uses, on Home, My desktops, Manage desktops, Jobs and Nodes. A desktop running for less than a day with nothing recorded shows its spend as age times that rate. Spot jobs keep a dash, since the list rate is not what they pay.
* **Failed desktops**: the card offers **Launch again**, which opens the New desktop panel, and **Reboot** is off with the reason once the instance is gone.
* **Desktop cards**: the name, state, operating system, size and project lead the card, then the instance ID and IP with copy buttons beside the month's cost. Connect or Start is copper, with Shell beside it at half the width (not shown on Windows desktops). Stop, the DCV client file and the actions menu follow, on the same row where they fit.
* **Settings** opens on the few settings admins change most, each a switch or number with one line on what it does, saved in place: the maintenance notice, desktops per person, idle desktop stop, blocking desktops over budget, AI budget limits, email notifications and spend in the header. Every group follows as one line, with network, storage, backup, monitoring and deployment under Advanced. Search, group pages and `?key=` links are unchanged. Group pages read in plain words: durations as "30 minutes" or "8 hours", the compute rate as a share of list price, backup schedules as "Daily at 05:00 UTC" with the expression underneath, account sync as Sync now, and engineering-only fields such as the compute node image, EFA, SES region and Cognito details under each card's Advanced. No setting keys, types or defaults changed.
* **List date ranges** (Jobs, Nodes, Sessions): preset periods in one segmented control, with dates only for Custom. Buttons and sign-in pages use sentence case.
* **Files in the background**: `FileBrowser.StartOperation` runs delete, empty trash, move, copy and archive as the signed-in person in a separate process, at most two at a time per person and four per cluster-manager replica. `ListOperations`, `CancelOperation` and `DismissOperation` follow them. Operations are kept in a new DynamoDB table, `<cluster>.cluster-manager.file-operations`. Another replica continues one whose replica stops. Operations of one person that touch the same folders run one after another, in order. A move between file systems removes an original only after its copy is on disk and the original has not changed, and nothing is overwritten: an item that already exists at the destination is skipped or gets a new name. Such a move is a copy, so access control lists beyond the file mode are not carried over.
* **Trash** is `~/.idea-trash`, on the home file system and owned by its user. `FileBrowser.TrashFiles`, `ListTrash` and `RestoreTrash` move items by rename, so a large folder moves at once. The leader queues removal of items older than 7 days, and does nothing when the host, database and file system clocks disagree. Home folders, mount points, `.ssh` and the standard home folders cannot be moved or deleted.
* **Write script and Submit job**: the script and the fields beside it stay in step. A change is checked with a dry run after 3 seconds. An unsaved script is kept in the browser until it is restored or discarded, and saving over a file that exists or has changed asks first. Jobs record the paths of their script, output and error files, taken from what PBS reports, for jobs submitted after the upgrade. The jobs index template goes to version 2.
* **Active jobs** refreshes every 30 seconds while the page is visible. The **Queued** and **Provisioning** states are separate filters.
* **Ended sessions**: disabling or deleting an account, resetting its password or signing it out everywhere now takes effect in every service within 10 seconds, and the portal goes to sign-in.
* **Password sign-in** is refused for 15 minutes after 5 wrong passwords from one address. Wrong passwords sent from other addresses do not count against a person.
* **Longer passwords**: a new password needs at least 14 characters, up from 8. Passwords people already have keep working until they change them.
* **Sign-in tokens** that wait in the `<cluster>.accounts.sso-state` table for the browser to collect them are encrypted with a key only that browser has. During the upgrade a single sign-on that starts on one release and ends on the other can fail once; signing in again works.
* **Single sign-on links an account to one person**: where the portal signs people in with an OIDC provider itself, the first sign-in finds the account by email and saves the provider's permanent ID for the person. Later sign-ins need that ID, so an email address given to someone else does not open the account. If a person's account at the provider was deleted and made again, disable their IDEA account and enable it, or change its email address, and the next sign-in links it again.
* **One email per account**: with single sign-on on, creating, changing or enabling an account is refused when another enabled account has the same email address. The cluster administrator may share one.
* **Payload tracing** (`cluster.logging.audit_logs.enable_payload_tracing`) no longer writes the bodies of `Auth` requests and responses, and masks key material in every other one.
* **Login node site hook needs a checksum.** Check this before you upgrade: if `/apps/<cluster>/bastion-host/userdata_customizations.sh` exists, set `bastion-host.site_hook_sha256` to its `sha256sum`. Without a matching checksum the login node starts and skips the hook, and its log prints the value to set. The compute node, desktop and image bake hooks do not change.
* **Service certificates**: each cluster-manager, scheduler and desktop controller container makes its own TLS key at start and keeps it inside the container, in place of one key shared on `/apps`. Certificate files you named yourself in the `server.tls_certificate_file` settings are still used. `/apps/<cluster>/certs` is no longer read; keep it until you no longer need to go back to an earlier release.
* **Administrator accounts**: only an administrator can enable, disable, delete, reset or sign out an administrator or a person with sudo.
* **Browser security headers**: the portal sends a content security policy, and every service sends `nosniff`, a same-origin referrer policy and HSTS. Pages on other origins can no longer read the API from a browser. A custom logo must load from the address set in `cluster-manager.web_portal.logo`, without a redirect to another host.
* **Desktop overview query**: `Analytics.OpenSearchQuery` accepts `index` and `body` only.
* **Bastion**: a person can run at most 4096 processes at once. SSH no longer offers SHA-1 or 64-bit message checks, so a very old SSH client may need an update. `/tmp` and `/var/tmp` hold up to 1 GB each, shared by everyone on that login node, and empty when it restarts. Keep larger files in your home folder.
* **Container hosts**: `--refresh-hosts` also replaces hosts that run an older system image than the current ECS one. Without it, an upgrade says how many do. Pass it on this upgrade to pick up kernel fixes.
* **Copied files** no longer keep the set-user-ID and set-group-ID bits. Copied folders keep the set-group-ID and sticky bits.
* **File requests**: one request names at most 25,000 items. A disabled account's Trash no longer delays emptying anyone else's.
* **Job edits**: `job_uid` and `stack_id` cannot be changed with `qalter`, and a node named in a submission is not used: the scheduler chooses it.
* **Password reset and sign-out** by an administrator take a username that has an account.
* **Desktop controller queue** is encrypted at rest when no KMS key is configured.
* **Datadog agent** moves to 7.86.3.
* **Copyright line**: the portal footer and sign-in page name Commonwealth Fusion Systems, with Amazon's notice for the original code. A footer text set in `cluster-manager.web_portal.copyright_text` is kept; the former Amazon default is read as unset. The control plane image now carries `LICENSE.txt`, `NOTICE.txt` and `THIRD_PARTY_LICENSES.txt` in `/opt/idea/licenses`.
* **Password hashes** for directory accounts are SHA-512 crypt (`$6$rounds=10000$`) from the standard library; existing hashes verify unchanged.
* **Distributed locks** are kept by `ideasdk.distributed_lock.dynamodb_lock`, on the same table, item attributes and lease rules, so nodes on either side of the upgrade honour each other's locks.
* **Upgrades** move Ubuntu DCV rows still on the 26.11 pin (DCV 25174) to the current pin; other values are still left and named.
* **ideactl tests** run in CI against a committed sample cluster (`test/fixtures/sample-cluster`), so the stack, policy and config tests no longer skip on a public checkout. 36 test files that never ran in CI now run; their stale expectations were updated to what ideactl does today. `tools/day-zero/rehearse.ts --emit-inputs` also writes the cluster's settings after the last stack. Nothing changes for operators.
* **Held jobs**: a job held after its last provisioning attempt shows **Delete** on its Active jobs row and phone card, beside the next step, and opens the usual delete confirmation. Other holds get no row button. The node housekeeper deletes such a job, never releases it, once it has been held `scheduler.job_provisioning.held_job_expiry_days` (default 14, 0 keeps it), logging the job id and age; upgrades add the setting with its default, and it is under **Job limits and placement** in settings. A job held before the upgrade counts from the first housekeeping cycle after it.

### Fixed

* **Links to a portal page survive single sign-on**: opening a link while signed out now lands on that page after sign-in. The automatic redirect to the identity provider used to lose it and open Home.
* **Directory accounts require a password**: Active Directory marks an account added over a connection without TLS as needing no password. IDEA now clears that mark when it sets the account's password, and on the next change to an account that already has it.
* **Moving to an existing directory**: a cluster moved from a directory IDEA created to an existing one (`directoryservice.use_existing`) keeps `directory_id` and the administrator secret settings when its `directoryservice` module is next deployed. Before, that deploy deleted them.
* **sudo settings file on Linux desktops** is written with mode `0440`, which `visudo -c` expects.
* Settings comments said Cognito has no VPC endpoint. It has one in commercial Regions, and IDEA does not use it.
* **Image bakes**: a RHEL desktop bake no longer fails when a new base image boots a kernel whose development package the repositories don't carry yet (USB redirection is skipped for that image, as desktops already do at boot), and Ubuntu bakes retry a package the mirror lists before it can serve it.
* **NVIDIA drivers on Red Hat Enterprise Linux and Rocky Linux**: GPU desktops, compute nodes and image bakes failed to install the driver, or finished with no GPU, on some current base images. The matching kernel development package now also comes from Red Hat's Extended Update Support repositories when the standard ones lack it. The open-source nouveau driver is turned off on the boot entries the host uses, which regenerating the GRUB configuration did not change. The NVIDIA modules stay out of the initramfs, where they loaded without their firmware.
* **GPU image bakes**: the test launch of an NVIDIA or AMD image uses a stack with that GPU. Before, it copied the base stack without one, and every such bake failed after building.
* **Terminal scroll**: in tmux with mouse mode on, or another full-screen program that asks for mouse events, the wheel and trackpad scroll it instead of typing up and down arrows.
* **Bastion prefix lists**: an empty entry in `cluster.network.prefix_list_ids` no longer adds a bastion SSH rule with no source, which CloudFormation rejects. The external load balancer already skipped empty entries.
* **Analytics domain name**: the OpenSearch domain name read from its endpoint keeps every hyphenated part of the name.
* **Operations leads**: cluster-manager creates the operations leads group in the Cognito user pool at start-up. Adding a user to a pool group no longer leaves a partial membership when Cognito refuses.
* **Sign-out** clears page messages and toasts shown to the previous user.
* **Uploads**: a file added twice (same name, size and modified time) is listed once.
* **Custom date ranges** on Jobs, Nodes and Sessions are read in the viewer's time zone, not as UTC.
* **Group membership**: adding someone who is already a member no longer removes them when the write fails.
* **Costs pages**: the overview lists every budget its count names, the AI tab's total matches the overview's AI figure, a past month reads "Billed through" its last day in place of "Fully billed" (disks, storage shares and AI stay estimates), and storage tiers and desktop disks get colours of their own. On a phone the six views fit without a sideways strip, job and desktop cards keep labels on one line with the full hint, and the budget crossing date moves from the chart into its legend. Wide tables drop their least-needed columns before scrolling, and the breakdown switch becomes a menu when it does not fit. Daily spend stacks the steady spend (storage, the same every day) at the bottom and the spiky spend above it, with the legend in the same order.
* **Portal after an upgrade**: an open tab shows "A new version of the portal is available" with a Reload link within 10 minutes of a release, or when it is next focused, in every session mode. The page, `service-worker.js` and `manifest.json` are sent `Cache-Control: no-cache`, and the hashed files under `static/` are kept for a year, so a reload always gets the new release.
* Pub/sub listeners are held weakly, so a dropped subscriber is collected.
* A desktop that fails while starting stops adding cost when its instance is released. Before, its recorded run stayed open until someone deleted the failed desktop, which overstated that desktop's hours and cost and pushed every other desktop's cost below its real share of the bill.
* An API request that fails unexpectedly now always returns an error code.
* Starting a stopped desktop is faster. The portal waited a fixed three minutes after creating the desktop's session before it looked whether the session was ready; it now checks right away.

### Removed

* `nc` (`nmap-ncat`) and the compiler and LDAP headers from the control-plane image. The login node keeps `vi`, `vim` and `nano`; python-ldap is built in a separate stage.
* `VirtualDesktopAdmin.GetSessionScreenshot`. Nothing called it: the portal and ideactl take screenshots with `VirtualDesktop.GetSessionScreenshot`, and application tokens could never call it.
* The in-portal help pages (`webapp/src/docs`) and the `rehype-raw` and `remark-gfm` dependencies. Their facts are in docs/.
* `passlib` and `python-dynamodb-lock` dependencies.
* ideactl's template-comparison tooling: `tools/parity`, `npm run parity`, the private capture job in CI, and the tests that compared ideactl's output with the Python administrator's. Every cluster runs on ideactl's own templates now, so there is no reference left to compare against. `ideactl` commands are unchanged.

## [26.12.1] - 2026-12-04

### Highlights for users

* More desktop instance types to pick from when one is short on capacity, such as `g7e` (NVIDIA RTX PRO 6000) next to `g6e`. Desktop sizes show whether AWS has capacity for them right now (Available, Limited or Unavailable). A stopped desktop whose size is Unavailable in its zone offers a similar size that has capacity, and one on a previous-generation or withdrawn type offers the current size of the same kind; either keeps its disk, files and address, with Switch back. Image bakes for Rocky Linux and RHEL 8 compute nodes and desktops work again, and a bake that fails early now says why within minutes.

### Changed

* **Desktop instance types**: `upgrade-cluster` adds the release's desktop instance families (`g4dn g5 g6 g6e g7e gr6 m7i m7g m8a c6i c7i c8g r8g z1d hpc6a hpc6id hpc7a`) that the region offers to `vdc.dcv_session.instance_types.allow`, and never removes an entry. A family with any entry in `vdc.dcv_session.instance_types.deny` is not added, so a type an administrator disabled stays off. A list that names exact sizes in a class gets the same sizes of the new families in that class, and a list made only of sizes gets nothing in classes it does not use. Entries the region does not offer are named in the upgrade output and kept. Software stacks with their own allow list are not changed. New clusters start from the same families.
* **Instance availability**: desktop sizes and queue instance types show whether AWS has capacity for them right now: Available, Likely available, Limited or Unavailable, from the best zone the instance can launch in, in the new `<cluster>.scheduler.instance-availability` table (7 days kept). Two sources: every desktop launch and start and every compute node launch records whether it came up or AWS refused it for capacity, per type and zone, and that result is the reading for 6 hours; GPU types also get EC2 Spot placement scores (1 to 10; 7 to 10 Available, 4 to 6 Limited, 1 to 3 Unavailable) every 30 minutes. A Spot score stands in for On-Demand and can be wrong: g4dn.2xlarge read 1 in every zone while an On-Demand g4dn.2xlarge launched, which is why a real launch outranks the score, and why the portal says Likely available until a real launch has come up in the last 6 hours. CPU types get no Spot score: c7i read 1 while On-Demand c7i launched fine, so a CPU type reads only its own launches. The scheduler is the cluster's only poller. EC2 refuses new score request shapes past an undocumented cap per account per day (`MaxConfigLimitExceeded`, about 50 on our accounts), so each GPU family is scored in bands of three adjacent sizes, only bands holding a size someone can pick, desktop sizes first, at most 40 a pass (`scheduler.instance_availability.max_bands`); shapes refused past the cap are named in the scheduler log while the rest keep refreshing, and a Spot reading older than 2 hours is not shown. A reading is a hint and never blocks a launch or hides a size. The Launch desktop form gains a GPU required box: unticked it lists the sizes without a GPU, ticked the ones with one (software that only runs on a GPU lists GPU sizes either way); sizes are sorted Available, Limited, not checked, Unavailable. The Desktop size list shows each size's level and marks previous-generation types, and an Unavailable pick names a size with the same architecture and GPU maker, at least its CPUs and memory, that reads Available. Off with `scheduler.instance_availability.enabled`. The scheduler role gains `ec2:GetSpotPlacementScores`, `ec2:DescribeAvailabilityZones` and the new table; the desktop controller role gains `ec2:DescribeInstanceTypeOfferings` and read and write on that table, at upgrade.
* **Job instance availability**: the HPC families (`hpc6a`, `hpc6id`, `hpc7a`, `hpc8a`, ...) have no Spot market, so they read their launches by family. The job submission form shows each instance-type choice's level (or the queue's default types' levels under a free-text field), and the queue page shows them beside each queue's instance types. New `Scheduler.ListInstanceAvailability`.
* **Desktop size changes**: a size change now needs a stopped desktop (it was refused by EC2 with a raw error) and the same GPU maker as before, since the desktop's graphics driver stays as installed. The size it replaced is kept, and a stopped desktop offers Switch back. A stopped desktop whose size is Unavailable in its own zone says so on its card and offers a like-for-like size that reads Available there. A stopped desktop on a previous-generation type, or one an administrator no longer offers, is offered the newest current size of the same kind (m for m, c for c) with at least its CPUs and memory, moved without starting it. The capacity failure on Start now suggests any allowed size with the same kind of GPU, not only the same family.
* **Desktop instance types card** (Settings, Desktops): every allow and deny entry with the desktops on it, its current level and 7 days of daily levels, sorted worst first, and a note naming offered types that read Unavailable on 5 or more of the last 7 days. Disable adds the entry to the deny list after a confirmation that says what happens to desktops on it; Enable takes it off the deny list and onto the allow list.
* **Post-quantum TLS on the load balancers**: the external, internal and desktop broker listeners move from `ELBSecurityPolicy-FS-1-2-Res-2020-10` to `ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09`: TLS 1.3 with hybrid post-quantum key exchange (X25519MLKEM768) for clients that offer it, and the same four TLS 1.2 ECDHE-GCM ciphers as before for clients that do not. `upgrade-cluster` moves every `*.ssl_policy` row that still holds the old policy and leaves any other value (a FIPS or CNSA 2.0 policy, for example) as set, naming it in the output. SSH (hosts and bastion) and DCV desktop streams already negotiate post-quantum key exchange.
* **SSH key exchange**: the bastion and Linux hosts whose sshd offers `mlkem768x25519-sha256` no longer offer `ecdh-sha2-nistp256`. The client picks, and macOS's ssh lists `ecdh-sha2-nistp256` ahead of the post-quantum exchange, so every Mac connected without it. Clients without post-quantum support keep `curve25519`, `ecdh-sha2-nistp384`/`521` and the DH groups.
* **Capacity outcome log**: every desktop launch and start also logs `capacity_outcome` with the instance type, zone, result and the level shown for that zone, to check the levels against On-Demand results.

### Fixed

* FSx for Lustre client on EL8, EL9 and EL10: the bootstrap installs the newest client build made for the kernel the host boots, checks that it has a Lustre module for that kernel, and falls back to an older build when it does not, up to three builds. An EL8 host no longer picks a client built only for a newer kernel and fails at mount. A host where no build works stops with `lustre-module-missing` and lists the builds it tried. The client repository is read through the same retries as the install, so a brief S3 or DNS error does not stop a host. A host where the builds still cannot be listed, or a build without a module cannot be removed, stops with `lustre-client-install-failed` instead of keeping a client that cannot mount.
* Image builders that fail in user data before the AWS CLI is installed are reported instead of waiting out the 60-minute builder limit. The host tags the failure through the EC2 API itself, with the last lines the failing step printed. When the host cannot reach the EC2 API, the scheduler and desktop controller read the builder's console and fail the build from there, and a builder that was terminated fails on the next check.
* User data retries a failing download step for up to about 4 minutes before giving up (was about 2).
* Ubuntu desktop images: a Snap Store outage no longer fails the bake after 2.5 minutes. The Firefox snap install retries for about 7.5 minutes, and the desktop package install retries on its own after that.
* `idea-admin.sh` and `ideactl`: a confirmation prompt with no terminal attached (stdin closed, for example under `nohup`) now fails with exit 1 and says to pass `--force`. It used to exit 0 without upgrading anything.
* Login node: the sshd log filter could miss that its awk is mawk on a busy host and then hold log lines back until more arrived. It now reads the awk version without a pipe.

## [26.11.3] - 2026-11-30

### Highlights for users

* The login node no longer offers an RSA host key. SSH clients connect with the ed25519 or ECDSA key they already prefer. A client that saved only the login node's RSA key asks once to accept the ed25519 key.

### Changed

* Bastion: `sshd` loads only the ECDSA and ed25519 host keys. The RSA host key stays in the stored host key secret, so an older image still starts with the same identity after a rollback.
* Dependency updates from Renovate.

## [26.11.2] - 2026-11-19

> **Upgrade behaviour to check.** Before and after upgrading to 26.11.2. The read-only checks are in [Before you upgrade](first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster.md#before-you-upgrade); [What changes after the upgrade](first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster.md#what-changes-after-the-upgrade) lists the rest in order.
>
> **Can stop new hosts, hold jobs or stop the upgrade (check first):**
>
> * **Download locations need a pin.** A Prometheus, node_exporter, efs-utils, CloudWatch agent or OpenPBS location you changed from the shipped default must have its checksum, commit or signature available, or new hosts stop with `download-unverified`.
> * **Shared storage must mount.** A host stops when a share in its scope does not mount. A share scoped by two or more of module, project and queue profile now needs every one of them to match, so it mounts on fewer hosts.
> * **Module-scoped shares.** A share scoped to modules is mounted only in the tasks of the modules its `modules` list names, so it can disappear from the login node (`bastion-host`) or the portal file browser (`cluster-manager`). Add the module to the list to keep the mount.
> * **Queue limits now hold jobs.** `max_provisioned_instances` counts every instance, and batch queue profiles hold a whole batch to it and to `max_running_jobs`. A stored limit that never held can start holding jobs.
> * **Queue order.** Within a queue profile, every job of an earlier queue is provisioned before any job of a later one.
> * **Queue default existing FSx for Lustre.** A stored default now mounts on every new job of the queue that names no file system. If it cannot mount, the node stops and the job is held.
> * **License checks** run as the `ideaserviceaccount` system account, and only cluster administrators can create, change or delete license resources. A check command that account cannot run reads as no free licenses, and licensed jobs wait.
> * **Queues stored in two queue profiles.** A built-in profile whose queue another profile already lists is not re-created at start.
> * **Job templates.** Jinja2 job script templates render with a fixed set of filters, tests and methods. A stored template that uses anything else fails to render in the submission form.
> * **`directoryservice.ldap_options`.** Each entry must be a plain dictionary literal. Any other stored entry stops the cluster manager at start.
> * **Desktop controller role.** It carries one more managed policy. A role already at IAM's limit fails the controller stack update.
> * **Lustre apps or data storage.** A stored `shared-storage.apps` or `shared-storage.data` entry on FSx for Lustre with no `dns` and `mount_name` is refused before a deploy or upgrade changes anything.
> * **Site hook checksums.** Until you set one a hook runs as before, with one difference: it runs from a private copy, so `$0` inside the hook is the copy's path and not its path under the cluster home. Once set, a hook that no longer matches stops new compute nodes, desktops and image bakes; the login node skips the hook and starts.
>
> **Access, jobs and tools that behave differently:**
>
> * **Access recomputed at every start.** Project membership follows enabled groups only, and disabled accounts have their SSH keys set aside.
> * **Desktops whose owner left the project** cannot be started or connected to until an administrator moves them or the owner is added back.
> * **Job submission limits.** At most half the scheduler's request workers (8 by default) take portal and API submissions at once; the next is told to try again. A job cannot ask for a `terminate_when_idle` above its queue's.
> * **Jobs queued before the upgrade.** A `job_uid` may hold letters, digits, underscores and dashes, up to 64 characters. A job queued before the upgrade is held with the reason, not provisioned, only if its stored `job_uid` or `job_group` fails the submission rule. Delete it and submit it again.
> * **Keep-forever pools.** The instance profile check also applies to pools built before the upgrade: a pool whose recorded instance profile differs from what its queue's jobs resolve to now refuses those jobs. Rebuild such a pool.
> * **`DeleteFiles` API.** A folder is removed only when the request sets `include_folders: true`. An API client that deletes folders must add it.
> * **Desktop connection files.** Where you provided the gateway certificate, a downloaded `.dcv` file no longer tells the native client to accept an untrusted certificate. The gateway must serve a certificate the client trusts, with its chain.
> * **Portal sessions.** In a browser that cannot start the portal's service worker (a private window, an untrusted certificate), the session lives in the page only, and reloading the page asks the person to sign in again.
> * **Login node.** `su`, `newgrp`, `sg`, `passwd`, `gpasswd`, `mount`, `umount`, `write`, `wall`, `at` and `crontab` no longer run with raised rights. Passwords are changed in the portal.
>
> **Also to check:**
>
> * **Report CSV columns renamed.** `period`, `start_date`, `end_date`, `currency`, `source_as_of` and `coverage` are now `Period`, `Start date`, `End date`, `Currency`, `Costs as of` and `Complete`; other columns use the titles shown on the page. Update scripts that read an export by column name.
> * **`Complete` is plain text.** It was a JSON object of facet statuses and missing days and is now `Complete`, `Partial`, `Partial: missing at least N days` or `Unavailable` (no amount), so a script that parses it as JSON fails. Per-facet detail is only in `Reporting.ListRows`.
> * **Old scheduler log archives are deleted.** The first `ideactl bootstrap` deletes scheduler log archives older than 400 days; `upgrade-cluster` and `ideactl deploy` do not.
> * **A pinned `ecs.image` must be 26.11.2 or later.** An `ecs.image` the upgrade leaves in place (an image outside the configured repository, an operator digest or a build tag) must name a 26.11.2 or later build before the upgrade. An operator digest on the release repository at an older release tag stops the upgrade before it changes anything. A bare digest, another repository or a build tag is not checked: with an older build the bastion deployment rolls back and the upgrade stops.
> * **Going back to 26.11.1.** Follow [going back to 26.11.1](first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster.md#going-back-to-26111): set `ecs.image` to the 26.11.1 image and run the 26.11.1 administrator, both, or passwords cannot be set or the bastion deployment rolls back. Return within 3 days, or desktop disk costs stored meanwhile stay low until the next month close. A password still queued is lost (set it again), and its `<cluster>-password-sync-*` secret holds that user's current password: delete those secrets after going back.
> * **`kernel-boot-mismatch`.** A kernel with no initramfs or initrd now fails a bootstrap with `kernel-boot-mismatch` on a kernel series change and on an Ubuntu bake, where the host used to reboot and not come back.
> * **Personal costs head index.** On a large table it seeds over several collector runs, and readers keep scanning until it finishes.
> * **Dead-letter queue alarms.** A cluster-manager account task that keeps failing no longer goes to the tasks dead-letter queue. Alarm on `last_task_failure` or the task-manager log instead of queue depth.
> * **Passwords during the rollout.** A password set while only 26.11.1 cluster-manager tasks take the queue for 25 minutes (10 tries, 150 s apart) fails visibly and must be set again.
> * **Desktop names.** A new desktop or a rename needs 1 to 64 letters, digits, spaces, dots, underscores or hyphens. Existing names stay.
> * **SSH to desktops and job nodes** is limited to the owner and administrators. Running Linux desktops take the rule through the desktop refresh, when each next becomes ready or from the six-hourly check (five desktops per check); compute nodes keep open SSH until replaced. No setting turns it off.
> * **Job projects and queue options.** A job's project must be one the queue lists, and `keep_forever` and `terminate_when_idle` work only on queues set up for them. Jobs that relied on the old behaviour are refused with a message.
> * **`fsx_lustre`** must be the file system's DNS name.
> * **Jobs folder.** `~/jobs` must be a folder, or a link to a folder, that the user owns.
> * **Request size.** API requests over 10 MiB are refused. File uploads are not affected.
> * **Desktop connection details.** `VirtualDesktop.GetSessionConnectionInfo` needs the desktop's `idea_session_id`; a `dcv_session_id` alone is refused.
> * **Analytics.** The search domain is reachable only from the control plane, unless `analytics.opensearch.endpoints.external.enabled` is set (default off), and an upgrade redeploys analytics last. An upgrade of analytics alone is refused until every deployed service holds its own access to search: upgrade the services in the same run.
> * **Narrower roles.** The desktop controller, broker, gateway, desktop host, compute node and project boundary roles hold less. A missing grant shows as `UnauthorizedOperation` or `AccessDenied` in that module's log, a desktop stuck in PROVISIONING or STOPPING, or an S3 403 in a host's bootstrap log; to go back, follow [Going Back to 26.11.1](first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster.md#going-back-to-26111), which restores the administrator and the image together. Redeploying only the desktop module from the previous release removes its broker rules and cuts the controller and gateway off from the broker.
> * **Rocky 10 on Lustre.** A Rocky 10 image whose kernel is newer than the newest FSx for Lustre client moves to the last kernel the client supports, from Rocky's vault, and reboots before the client installs. Those hosts stay on that kernel, which Rocky no longer updates, until FSx publishes a client for Rocky 10.3. Builders need access to `dl.rockylinux.org`.
>
> **Known issues in this release:**
>
> * **A user's `qalter` is not checked against the instance type's CPUs.** An edit to an instance type too small for the job, or to a `select` asking for more CPUs than the job's type has, is accepted. Instances launch and stay idle, one for each chunk the type cannot hold, and the job stays queued with `Can Never Run: Insufficient amount of resource: ncpus`. Edit `select` to a request that fits (`qalter -l select=1:ncpus=<n> <job_id>`) or delete the job. `qalter` as root is not affected.
> * **`qalter -l nodes=<n>` alone changes nothing.** It returns success and the job keeps its node request. Edit `select` instead.
> * **`qsub -l ncpus=<n>` without `select` is refused by the batch system.** Use `-l select=1:ncpus=<n>`.
> * **`select=2:ncpus=1` on a multi-core instance type** launches two instances and the batch system places both chunks on one. Ask for a type with one core per chunk, or one chunk.
> * **A job can wait a few minutes with its own node free.** It starts when another node of the cluster is added or removed. The cause is not yet known; the batch system version and node registration are those of 26.11.1.

**Highlights for users**

* My costs, **Storage usage** lists every top-level folder of your home, largest first, and lets you look inside folders. **Refresh** runs a longer study and shows its progress. Your total also shows at least how much of your storage is outside your home folder.
* Scratch cleanup, once an administrator turns it on, removes numbered job folders on Lustre scratch 30 days after a job succeeds or 60 after it fails, after two weekly digest emails, never while you have a job active. To keep one, copy it home or rename it to anything not just a number.
* When a desktop or image build fails, the portal can now name the likely cause in plain words, such as a full disk or a failed network lookup.
* Portal pages say so when a list fails to load and offer a retry, a cost that is not fully counted yet shows its amount with a short note under it, desktops and files show progress and real reasons, and job lists sort and search across all rows. A refused `qsub` says what to do next.
* A terminal bookmark to a desktop that has gone now says so.
* Array jobs (`qsub -J`) now start. Before, they could not get compute nodes and were held.
* Jobs you submit from the portal keep their generated script in your `jobs` folder again, and **Open in Script Workbench** opens it.
* You can share a desktop with a group. Anyone in the group when they connect can open it until the share expires.
* Uploading a folder in Files keeps its subfolders, and names every file that could not be saved. A folder with more than 10,000 items says it is shown in part.
* Saving a file when the disk is full or your quota is used up is refused with the reason, and the file keeps its old content.
* If you are no longer a member of a desktop's project, the desktop says so and cannot be started or connected to. Ask an administrator to move it to one of your projects or to add you back. You can still delete it.
* On Windows desktops with a local account, set your own password from the **Set my Windows password** shortcut on the desktop.
* Software stacks can carry an expiry date, which the new desktop form warns about and names what to use instead. Older stacks show nothing unless your administrator sets a policy date. Desktops you already have keep working.

* **Security**: this release tightens who can reach what. The upgrade callout lists what can now be refused.
  * Sign-in: single sign-on finishes only in the browser that started it, each sign-in code works once, and unused sign-in records expire after 10 minutes.
  * Passwords: forgot-password requests are bounded, and the reset and new-password screens answer a locked-out username as they answer an unknown one. An administrator reset lets the emailed code work at once.
  * Tokens: an API token can do anything its user can do through the API, including fetching the user's SSH key, but cannot open the web terminal or make tokens; keep one as safe as a password.
  * Files: downloads, uploads and home ownership repair are hardened against files that change while they are handled. Upload and download links follow the same access rule as the file browser.
  * Logs and search: control-plane service logs are readable only by the service, and `Analytics.OpenSearchQuery` is limited to administrators and managers.
  * Desktops: names are limited to plain characters, and a new desktop's security groups and key pair always come from cluster configuration. Connection details go only to the owner, a user it is shared with, or an administrator, and only the configured administrator username skips desktop group and project checks.
  * Sharing: an entry must name an existing user or group, shows the desktop's stored details, and only the owner can remove it. Software stacks are listed only for your own projects.
  * Desktop hosts: session restart commands, reboot reports and the session storage folder are now validated.
  * Jobs: portal submissions and Script Workbench scripts run as the owner without a shell and with a minimal environment. A job needs a project its owner belongs to and its queue lists.
  * Queues: `keep_forever` and `terminate_when_idle` work only on queues set up for them, `restricted_parameters` also covers them and `tags`, and a job cannot use another project's instance profile. A job's Lustre name, group, stack and uid are checked before they reach a node.
  * Job folders and events: the jobs folder is now validated when it is made and used, and the scheduler records job status only from itself or the job's own nodes.
  * SSH: a Linux desktop or single-job compute node accepts SSH only from its owner, cluster administrators and local accounts, and logs each refusal. Shared-capacity nodes are unchanged.
  * Hosts: the directory join uses a 128-bit one-time key, a computer account is named or deleted only from the host's own identity, bootstrap packages are private to the service that builds them, and scratch mounts get the sticky bit.
  * Roles: the desktop controller, broker, gateway, desktop host, compute node and project roles hold less. The controller acts only on its own cluster's instances, hosts read only their bootstrap packages, write only their own status and status detail tags on their instance and tag only this cluster's volumes and network interfaces, and image builder sweeps stay in their cluster. Service roles reach only their own module's instances, tables, job stacks, DNS zone and bucket prefixes.
  * Network: the analytics search domain is reachable only from the control-plane services and the analytics stream, unless `analytics.opensearch.endpoints.external.enabled` is set (default off). `delete-cluster` removes only this cluster's log groups and Lambda interfaces and lists them first.
  * Accounts: only cluster administrators can name a user id, create accounts or groups in privileged groups, change privileged groups, change storage or scratch mounts, network settings or the sign-in logo, and set site hook checksums. Managers could do some of these before. Module administrators manage only their own module's settings.
  * Job templates: Jinja2 job script templates are trusted content from scheduler administrators and render in the viewer's browser with a fixed set of filters, tests and methods.
  * Downloads on hosts: packages a host installs as root are checked against a pinned checksum, commit or signing key.
  * Email: templates render in a sandbox, values in the HTML body are escaped, and a template that does not compile is refused when saved.

* **Scratch cleanup**: a job's numbered Lustre scratch folder is removed 30 days after success or 60 after failure, after two weekly digest notices to its owner. Off by default; a cluster administrator turns it on and runs a one-time backfill (Manage jobs, Scratch cleanup). Folders stay while their owner has any active job or a job that depended on them is active. A job ended with `qdel` waits the failure period. A dry run records finished jobs and allows a backfill, so its checks show real results; it removes nothing and tells nobody, and each folder still gets both notices after dry run is off. A removal stopped after its last file is finished by a later check. See [scratch cleanup](modules/hpc-workloads/admin-documentation/scratch-cleanup.md).
* **Scratch cleanup alerts**: a notice counts only once SES accepts the digest; one not accepted within a day, such as under an SES sandbox, counts as not sent and alerts. The cluster manager role gains `dynamodb:PutItem` on the scratch cleanup table for its `delivered` rows, at upgrade. Past 5000 folders due at once, each check handles the 5000 soonest and alerts daily. Bad settings, an unreadable table and a failing check loop log `SCRATCH_CLEANUP_ALERT`.
* **Scratch cleanup failures**: a folder the cleanup cannot remove (a file it may not delete, an I/O error) no longer stops every later run. It is retried in the next two runs, then left for an administrator with one alert that names it, and the folders behind it are removed.
* **Cluster health metrics**: clusters record certificate expiry, ECS task stops and rollouts, file server directory settings, AD automation, image bakes, desktop provisioning, PBS, bastion and storage levels as `idea.health.*` metrics, each collector with its own off switch. The collectors' four read-only grants join the cluster manager's existing application policy, so the task role carries no more managed policies than on 26.11.1. See [cluster health metrics](first-time-users/cluster-operations/cluster-health-metrics.md).
* **Daily configuration checks**: each cluster checks file server signing or sealing, DNS, AES, secure DDNS, the directory secret, must-match settings and settings `values.yml` owns, and reports `idea.health.drift.state` (ok, drift or unknown). An empty `ssh_client_ip` reads ok; its count is in `idea.health.drift.value`. A check that fails is tried again after 5 minutes. Read only; off with `metrics.health.drift_checks.enabled`. See [drift checks](first-time-users/cluster-operations/cluster-drift-checks.md).
* **Health metric details**: add `/api/svm/svms` readonly to the metrics role; without it the directory collector reads `no_records` and drift checks `unknown` even when a CIFS server is joined. Every `idea.health.*` point carries `idea_module`, and ECS metrics name the service in `ecs_service_name`. Read ECS stops with `max` and `idea.health.ecs.rollouts` with `sum` across series. Every `storage.mount_ok` point carries `reason` (`ok`, `timeout`, `stuck`, `failed` or `local_disk`), and every cluster manager and scheduler task reports its own mounts.
* **AD automation**: with `directoryservice.ad_automation.enable_root_password_reset` on, the admin password is reset 2 days before it expires, not 2 days after. A `directoryservice.password_max_age` of 0 means it never expires and is not reset; below 4 days the reset comes at half the age.
* **Failed desktops and bakes**: a failed desktop or bake logs scrubbed tail lines of the host's EC2 console and bootstrap log, counts a reason in `idea.health.failure.captures`, and shows a likely cause in the portal and on the Images page. Needs `ec2:GetConsoleOutput`, added at upgrade. Off with `cluster.failure_capture.enabled`. See [logging](first-time-users/cluster-operations/logging.md).
* **Expiring software stacks**: stacks the monthly rebuild does not feed can have an owner and an expiry date. On upgrade nothing warns or expires unless given its own date. `vdc.software_stacks.expiry.enforce_from` gives the rest an expiry 90 days after creation and hides expired stacks from that date; stacks already older read Expired at once, so extend or exempt them first. See [expiring software stacks](first-time-users/cluster-operations/expiring-software-stacks.md).
* **Instances with no desktop**: Diagnostics lists desktop-tagged instances with no portal desktop, and `idea.health.desktop.orphan_instances` counts them. `VirtualDesktopAdmin.ListOrphanInstances` takes `min_age_minutes` (default 60, 0 to 525600).
* **Desktops**: a desktop with no session row no longer stays in the admin desktop list, and a reboot event no longer sends a READY desktop back to INITIALIZING, as new Windows desktops did. Windows desktops map an ONTAP share with single backslashes even when `fsx_netapp_ontap.volume.cifs_share_name` was stored with doubled ones.
* **Image bakes**: a bake past `vdc.software_stacks.image_pipeline.bake_time_limit_minutes` (default 120) fails as `reason:time_limit` in `idea.health.bake.failures` (`reason:step_timeout` and `reason:canary` for a step timeout and a failed test launch). A failed bake removes what it created and logs `IDEA_IMAGE_BAKE_FAILED`. A bake that stops on a kernel that would not boot fails at once with the reason, and a validated image being promoted is no longer failed by the time limit. RHEL and Rocky desktop images keep two kernels (`installonly_limit=2`) so /boot no longer fills.
* **Monthly image rebuild**: rebuilds every desktop and compute image even when the vendor image and release are unchanged, waiting for bakes in flight and skipping pinned and held rows.
* **Storage usage** (IDEA-324): folder sizes come from ONTAP File System Analytics when it is on for the volume, with NFS and SMB quota bytes totalled per user, and from the short scan otherwise. Turning analytics on needs no redeploy and is picked up within 5 minutes; until a volume's first analytics scan holds 90% of its files and folders, the short scan is used. Folders are opened as the user; with analytics on, folders they cannot open are counted but not listed. A large folder shows its 1,000 largest subfolders. An attachment with no metrics login of its own uses one from another attachment on the same SVM. If ONTAP answers a volume's root without its modified-time labels, that volume shows as unavailable for a minute and is asked again.
* **Delete folder** measures the folder again when it opens and removes exactly the folder it checked.
* **Costs by user**: storage cost setup reads as complete when every ONTAP attachment is on an SVM some attachment has a metrics login for, so a second volume on the same SVM no longer causes `not_configured` / `missing_credentials`.
* **ONTAP**: IDEA's ONTAP client refuses any read that could reach file contents. Limit the metrics role's `/files` path to the home volume; see [ECS control plane](first-time-users/cluster-operations/update-idea-cluster/ecs-control-plane.md).
* **Scheduler job cache** (IDEA-307): finished jobs leave the job cache after 400 days (`scheduler.job_cache.finished_job_retention_days`), within hours of passing it. The compacted EFS copy runs hourly, not every five minutes (`scheduler.job_cache.backup_interval_seconds`). A restored scheduler no longer repeats completion emails and metrics. Stale `.job-cache-*` temporary files are removed.
* **EBS scratch**: a job with `scratch_provider=ebs` gets its compute stack again; on 26.11.1 it failed with `None.Ebs is EBSBlockDevice, expected EbsBlockDevice`.
* **Licensed jobs**: a licensed job reset after its stack failed or timed out gives back its licenses, so it and other jobs no longer wait on them. A cluster that never ran a licensed job can submit one, where `qsub` returned "internal error".
* **Personal costs** (IDEA-308, IDEA-309, IDEA-311): desktop inventory changes are stored instead of a 15-minute snapshot, and admin reports, Insights and the admin user costs page read stored records instead of scanning. Stored amounts are the same; a healthy desktop disk day now prices in full, where it priced about 97%. "Collector overdue" no longer shows during the head index seed, only for a seed stuck past two minutes or a collector a minute past its estimate.
* IDEA-310: Bedrock usage aggregation scans only new log time, and unchanged month rollups are no longer rewritten.
* **Scheduler log archive** (IDEA-312): the archive copies only changed files, and the cluster bucket expires `logs/<scheduler module id>/` after 400 days (`scheduler.log_archive.s3_retention_days`, 0 keeps it forever). Only `ideactl bootstrap` applies it, and it refuses any other value under 30. In the portal it is **Log archive retention (days)**, badged **Applies on next ideactl bootstrap**.
* IDEA-239: `idea.session.count` reports desktops by state, OS and project on DogStatsD clusters. `idea.job.cpu_efficiency.measured` leaves out jobs that recorded zero CPU. The cost collector re-reads seven days of Cost Explorer by default, so late tax lands. Backfilled cost for multi-day jobs priced before 26.08.0 is corrected; My Costs and reports keep the stored figure.
* **Cost backfill**: the standalone cost collector backfills cost history as a one-off task with `IDEA_COST_METRICS_BACKFILL_DAYS` on the `cost-metrics` container; it is a dry run unless `IDEA_COST_METRICS_BACKFILL_APPLY=true`, and any other value stops the task with an error.
* **My costs**: a tile shows its amount with a note when days are not or only partly counted, and the header cost a trailing `+`. A desktop disk day is `partial` only below 90% observed or with an unpriced disk, and a healthy day is priced in full; days stored before the upgrade stay lower and read partly counted until the month close on the 5th recomputes them. **Costs last calculated** is the last collection. With `cluster-manager.bedrock.enabled` off, AI cost is `not_applicable` and has no tile.
* **Report CSV**: **Complete** and the missing-days notes say "at least" the most days any one facet or user is missing, instead of a sum, and **Complete** describes the row's **Total spend**.
* **Upgrade defaults**: the cost lookback (3 to 7 days) and interval (6 to 24 hours) defaults also move on rows still holding the old default from install, even one written in the install file; values changed after install stay. Rows moved to a new template default are stamped `template`, not `cli`.
* **Compute images and FSx for Lustre**: on Lustre clusters, RHEL and Rocky compute bakes and nodes on older images keep their kernel series and take its newest kernel with a Lustre client module, fixing RHEL 9 and 10 compute bakes. EL 9.9 hosts (kernel 5.14.0-741) install the client from the new FSx el/9.9 repository, and EL 9.9 desktops keep that kernel instead of moving to 5.14.0-687. Rocky 10 bakes on Lustre clusters move to kernel 6.12.0-211 until FSx publishes a client for Rocky 10.3 (kernel 6.12.0-264); see the entry on images ahead of the FSx client below. A kernel with no Lustre module fails a bake within minutes as `reason:lustre_kernel` (was `check_lustre`).
* **Desktop and compute boot**: a kernel becomes the boot kernel only once its initramfs exists and can be read to the end. Before each bootstrap reboot a host builds a missing initramfs or initrd, goes back to the running kernel, or fails its bootstrap, where since 26.11.1 it panicked on reboot.
* **OpenSSH**: the control-plane image, bakes and unbaked hosts install the distribution's newest OpenSSH, and a bake with an older one fails. The control-plane image takes current AL2023 security updates.
* **Bastion**: `PerSourceMaxStartups` is removed; since 26.11.1 it could refuse real logins and the health check, replacing the task and dropping its SSH sessions. The health check reads sshd's banner instead of running `ssh-keyscan`, so a connection flood no longer replaces a healthy task. `idea.health.bastion.connection_drops` counts `MaxStartups` drops: `source:loopback` live, `source:remote` mostly at episode end on OpenSSH 9.9.
* **Client error reports**: `Portal.ReportClientError` audit lines carry `actor:user` and no API token id, and a report must name one of the portal's own route patterns.
* **RHEL 8 compute nodes**: the scheduler search domain survives a NetworkManager reload, so nodes join and RHEL 8 compute images pass validation.
* **Scheduler**: an instance whose queue was deleted logs one warning, not about 600 errors an hour. A finished job whose queue profile was deleted no longer blocks every finished-job record. A job is recorded finished only when PBS says so or no longer knows it, and a stack is deleted for a timeout only after PBS confirms the job has not started. An all-digit account or project no longer breaks job listings. A job deleted before any instance came up on its own stack now deletes that stack; it was left up.
* **Array jobs**: `qsub -J` jobs get capacity in single-job and batch queues. Their stack, log group, metrics namespace and `idea:JobId` tag use `123-array`, so outside tools must look them up by that; the FSx for Lustre prefix keeps `job-123[]-<job_uid>`. An array is one job (`123[]`): one row, record, cost and email pair, Running from its first subjob, exit 0 only if every subjob's was. On a single-job queue subjobs run one after another.
* **Jobs whose nodes never start them**: a single-job queue job whose nodes launched but never joined is held the first time the 30-minute `scheduler.job_provisioning.stack_provisioning_timeout_seconds` or `node_unavailable_timeout_seconds` passes, with "Job held: nodes launched but the job did not start in 30 min. Check instance_ami. qrls <id> to retry." It used to be reprovisioned silently every 32 minutes. A node too small for an unbaked image (under 2 GiB, tagged `idea:BootstrapStatus=insufficient-memory`) holds its job and names the instance type. An instance that arrives late gets the node timeout to join before its job is held. A failed stack or short spot fleet is still retried up to `max_provisioning_retries`.
* **Spot jobs**: spot jobs launch again. The spot fleet launch template no longer asks to tag network interfaces at launch, which the spot fleet's service-linked role may not do. The node tags its interfaces during bootstrap, a minute or so later.
* **Edited waiting jobs**: a waiting batch job whose request is changed with `qalter` is grouped by its new request. A user's own `qalter` is checked with the job's current request, not only the queue defaults, and the job keeps its identifier. It is not yet checked against the CPUs of the job's instance type; see Known issues at the top of this entry. An edit no longer rewrites the job's node request: the CPUs, memory and MPI ranks of every chunk stay as they were, and only an edit of `select` itself changes them. A job that still cannot be matched to capacity counts toward `scheduler.job_provisioning.max_provisioning_retries` and is held with the reason.
* **`qmove`**: moving a job between queues works. The move is checked with the job's own request in the destination queue, and the job's group is recomputed for it. A job that would not start there is refused with the reason. A job that already has a node is refused and told to delete it and submit it to the new queue, or to move a job before it is given a node. A job that carries its source queue's pinned FSx for Lustre file system into a queue that restricts it is refused. A user's own `qalter` of a job that already has a node is accepted on clusters whose name contains a hyphen, where it was refused as a pattern error. A moved job is provisioned once, by the queue profile it was moved to and with that profile's limits.
* **Multi-node jobs**: a multi-node job keeps the job group it was given at submission instead of being regrouped once at its first placement.
* **Scheduler permissions**: the read-only policy of the scheduler roles adds `ec2:DescribeNetworkAcls`, `autoscaling:DescribeLifecycleHooks` and `autoscaling:DescribeNotificationConfigurations`, which CloudFormation uses with those credentials when it creates a job stack. Create-time access denials for them stop.
* **Status updates of provisioned jobs**: the scheduler processes the status updates of jobs that already have capacity again. It reads the provisioning time as the batch system hook sends it, and a job attribute that cannot be read is logged instead of dropping the update.
* **Removed shared file systems**: removing a shared file system's settings while the cluster runs no longer leaves an empty entry behind. The scratch cleanup and compute image bakes skip a file system with no provider instead of failing; the log warns once per entry, naming the settings still to set or delete.
* **Queue profile saved during a retry**: saving a batch queue profile while its jobs retry no longer logs a traceback. The next provisioner takes the jobs over.
* **First submission by a new user**: a user who submits a job before the scheduler knows their new account is told to try again in a minute, and is no longer locked out by a jobs folder left owned by root. A folder left by an earlier attempt is handed back automatically when it is empty; for one with content, an administrator runs `chown <user>:<group>` on the jobs folder in the user's home.
* **Unresponsive home directories**: the file calls a submission makes in the user's home are bounded at 60 seconds and `qsub` at 120. A home that does not answer fails the submission with "The home directory ... did not answer within 60 seconds" and frees the submission slot. A blocked call stays until the mount answers.
* **Jobs held for shared storage**: a job whose node stopped with `shared-storage-unavailable` is held at once, with no retry, as "a shared file system configured for the cluster could not be mounted on the node (<mount directories>). An administrator must check that file system and its network access. This is not a problem with the job or the image." The scheduler log names the same directories. When a node does not report them, for example before the host roles are updated, the reason has no directories. Release it with `qrls <id>` after the file system is fixed.
* **Compute image validation reasons**: a validation that times out names the phase it reached. With no node launched the reason says the environment is the cause, with the scheduler's refusal when it gave one. A node that launched but never registered points to the image. A job that started but did not finish points to the file system. An output file that cannot be read says the shared home is the likely cause. A rebake probes the home once and every row waits on that answer; the time limit is unchanged. Each probe and each reuse of its answer is logged as `home probe <path>: answered|did not answer in N.N seconds` or `cached result used`.
* **Job records and held jobs**: a deleted job's record says who deleted it, from the PBS server log: "Cancelled by the owner." (`cancelled`), "Deleted by root." (`administrator`) or "Cancelled.". A held or dependency-waiting job deleted is recorded as cancelled, not `retries_exhausted`. A subjob deleted before it ran leaves its array with no exit status. `qrls` clears a held job's reason and retry count. A record names the image and instance types the job was provisioned with.
* **Job lists**: a running job no longer shows the scheduler's comment from while it waited. The completed jobs search finds typed text inside the job id, name, owner, queue, project or state, as active jobs does. A running job whose record has no start time no longer shows "waiting" or "Not started": Job Info says "Running, start time not recorded", Queued For shows "-", and an empty Start Time or End Time shows "-" instead of "Invalid Date".
* **Queue profiles**: a queue name over PBS's 15 characters is refused when a profile is created or a queue added, and a profile left without its queue by an earlier release can now be deleted. Turning scratch storage off in a queue profile and saving clears its stored scratch and FSx for Lustre defaults; the form says so when you turn it off, and turning scratch on again starts from empty fields. A profile already stored with scratch off keeps its values on any other edit. A job asking for a new FSx on a queue whose FSx default is off gets the built-in defaults, not the queue's stored ones. A job that took its queue's default existing FSx cannot be moved with `qmove` into a queue that restricts `fsx_lustre` and has a different default or none; submit it to that queue instead.
* **Job submission**: a `#PBS` line `qsub` refuses is reported in qsub's words, naming the line, not as "The scheduler hit an internal error".
* **Job scripts**: portal form and Script Workbench jobs keep their script in the owner's `jobs` folder (`<name>_<job uid>.que` or `.sh`, mode 0600), as in 25.x. Passing dry runs keep one too and nothing removes them. `Scheduler.SubmitJob` returns `job_script_path`. Text outside Latin-1 is sent as UTF-8. A `json` dry run returns the mode asked for. In a batch, each job is checked against its own project's budget and license seats add up across the batch.
* **Email templates**: a default template still equal to an earlier default takes the corrected text at cluster manager start; edited templates are never overwritten.
* **Bootstrap**: sshd config checks work on socket-activated Ubuntu hosts, sssd no longer attempts DNS updates, compute images keep their kdump initrd, directory-joined Ubuntu hosts no longer come up `degraded`, and a compute node's local `/scratch` disk is writable by the job's users.
* **Images**: on images baked after the upgrade, RHEL and Rocky compute nodes skip the 30 to 40 s kdump rebuild on first boot, and a node's system log holds only its own lines under its own host name.
* **Image builders**: Linux desktop and compute images bake on 2xlarge builders by default (`c7i.2xlarge`, `c8g.2xlarge`), which cut builder time by about a third in testing. Set the type per architecture in cluster settings (`builder_instance_types` under the desktop image pipeline; with `config set` the key starts `vdc.software_stacks.image_pipeline.builder_instance_types`). A region that does not offer the type, or a launch EC2 refuses, falls back to the previous builder once. A full rebake needs about 320 On-Demand vCPUs at once unless you lower `max_concurrent_bakes`.
* **Image builder disks**: builder root disks are gp3 with provisioned IOPS and throughput, so bakes spend less time on disk. Desktops and compute nodes keep gp3 at 3000 IOPS and 125 MiB/s.
* **Image tags**: managed images carry tags that record how they were baked and from which vendor image.
* **Images ahead of the FSx for Lustre client**: on a cluster that uses FSx for Lustre, an EL 9 or 10 bake or desktop whose base image boots a kernel series the client has no build for (Rocky 10.3 today) moves to the newest kernel of the newest supported series and reboots before the client installs. Rocky takes that kernel from its vault. If no supported kernel can be installed the bake stops with `lustre-module-missing` and the reason, and the row keeps its previous image. Client failures now say what to do.
* **Rocky in GovCloud**: in the AWS GovCloud (US) partition the image pipelines no longer attempt Rocky Linux images. Rocky rows show "Not available in this partition" instead of failing, and a pinned or custom Rocky image keeps working.
* **Kernel room on `/boot`**: before a bake installs a kernel it removes rescue images and kernels older than the running one. If `/boot` still cannot hold the new kernel, the bake stops with `kernel-install-failed`, which says to use a base image with a larger `/boot`.
* **Amazon Linux 2023 images and hosts**: every signature check a host runs works with the image's minimal gpg, so image bakes and unbaked nodes no longer stop at the AWS CLI or CloudWatch agent signature check. A check that fails because the signature does not match still stops the host.
* **Windows downloads**: image bakes and first boots wait out a vendor download outage of a few minutes, retrying after 5, 10, 20, 40 and 60 seconds, instead of failing after about ten seconds. 7-Zip also downloads from its GitHub release when its site is unavailable, still checked against the pinned hash.
* **Account tasks**: a failing cluster-manager user, group or project task retries from 10 s, doubling to 15 min, and stops after 10 attempts (about 51 minutes), recorded as `last_task_failure` and shown in the Users page Status column. It does not resume when the directory comes back: set the password or save the record again. On AWS Managed Microsoft AD a password the directory refuses is not retried; on OpenLDAP it retries like other tasks. Home folder and password tasks no longer wait on the account's other tasks.
* **Password hand-off**: a new password reaches the directory through a short-lived Secrets Manager secret `<cluster>-password-sync-<random>` (tagged `idea:ClusterName`, `idea:Purpose=password-sync`; `cluster.secretsmanager.kms_key_id` when set), not a file. The cluster-manager role gains `secretsmanager:CreateSecret` and `secretsmanager:TagResource` on that name with only those tags, plus `GetSecretValue` and `DeleteSecret`. Orphans go after 9 days, `ideactl delete-cluster` removes the rest, and `idea.health.secret.password_sync_waiting` counts passwords waiting over an hour.
* **Passwords**: once every cluster-manager task runs 26.11.2, an older queued password cannot replace a newer one. Each cluster-manager sets at most 4 at once; one waiting over 10 s fails with `The password could not be set right now. Try again.` Forgot password by email address now sets the directory password too. A username the user pool refuses 5 times in 15 minutes is turned away until the window passes. A password change then says `Too many attempts. Try again in 15 minutes.`; the reset and new-password screens give the answer an unknown username gets. A busy user pool does not count: no password is set for 10 s.
* **Role changes**: the scheduler task role gains `ec2:GetConsoleOutput` on this cluster's tagged instances, `logs:GetLogEvents` on `/<scheduler module id>/ami-builder*`, `fsx:DescribeDataRepositoryAssociations`, and access to its new `<cluster>.<scheduler module id>.scratch-cleanup` table. The virtual desktop controller role gains `ec2:GetConsoleOutput` on tagged instances a write of its `<vdc module id>.software_stacks.expiry_last_digest_on` settings row, `ec2:DescribeSubnets`, and a new managed policy for the administrator's project move (read instance profile associations; change the instance profile of this cluster's desktop instances; pass this cluster's project roles to EC2; change project tags on this cluster's volumes). That is one more managed policy on the role: see [Before you upgrade](first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster.md#before-you-upgrade). The controller and gateway task execution roles gain a read of the internal load balancer certificate secret. The gateway task role no longer carries `cluster.iam.ec2_managed_policy_arns`. The compute node and desktop host roles may also write one more tag key, `idea:BootstrapDetail`, on their own instance (`ec2:CreateTags`, still limited to that instance and to the keys `idea:BootstrapStatus`, `idea:BootstrapDetail` and `idea:AmiBuilderStatus`); until a cluster's roles are updated the status tag is still written and only the detail is missing. The scheduler task role also gains `logs:CreateLogGroup` and `logs:PutRetentionPolicy` on its job log groups. The cluster-manager role gains read-only `elasticloadbalancing:DescribeListenerCertificates`, `acm:DescribeCertificate`, `secretsmanager:ListSecrets` and `ds:DescribeDirectories` for the health collectors, the password-sync grants under Password hand-off, `ec2:DescribeSubnets`, and `dynamodb:PutItem` on `delivered` rows of the scratch cleanup table and of the new `<cluster>.<vdc module id>.desktop-cleanup` table.
* **Site hook checksums**: each site hook has a checksum setting under its module's id: `bastion-host.site_hook_sha256`, `scheduler.compute_node_site_hook_sha256`, `scheduler.ami_builder_site_hook_sha256`, `vdc.dcv_host_site_hook_sha256` and `vdc.ami_builder_site_hook_sha256`. Empty, the hook runs as before and the log warns with the checksum to set. Set, the hook runs only when the file matches, from a checked copy, so `$0` points at the copy. On a mismatch the login node skips the hook and starts; a compute node, a new desktop and an image bake stop with `site-hook-mismatch`, and the job is held with the setting named. Set the value again after every edit of the hook. See [Site Hook Checksums](first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster.md#site-hook-checksums). A hook without a checksum runs from the same private copy whose SHA-256 the warning prints, as a pinned hook does, so the logged checksum is always the content that ran.
* **Scheduler limits**: `max_provisioned_instances` counts every instance of the queue profile, and batch profiles hold a whole batch to it and to `max_running_jobs`. A new shared stack past the limit waits. Queue position orders provisioning: every job of a profile's first queue goes before any job of its second. At most half of `scheduler.server.max_workers` (8 by default) take portal and API submissions at once; the next gets "The scheduler is busy with other job submissions. Try again in a few seconds." A bash submission script is ended after 300 s, and a dry run of a bash application is refused. A job cannot ask for a `terminate_when_idle` above its queue's. A shared-capacity job whose stack disappears uses one provisioning attempt. A `job_uid` may hold letters, digits, underscores and dashes, up to 64 characters; a job queued before the upgrade is held with the reason, instead of provisioned, only if its stored `job_uid` or `job_group` fails the submission rule, and is then deleted and resubmitted. A keep-forever pool, including one built before the upgrade, refuses jobs whose instance profile differs from the one recorded when the pool was built.
* **Queues and queue profiles**: a queue can belong to one queue profile. A queue another profile lists is refused when a profile is created or updated, a built-in profile whose queues already belong to another profile is not re-created at start (logged as a warning), and a PBS queue stays while any stored profile lists it. An API update that leaves a default out keeps it; send `null` to clear it. A queue profile save clears the stored Spot price, allocation count and allocation strategy only when that edit turns Spot off; the form says so, and a profile stored with Spot off keeps them. Switching a queue profile's scratch provider clears the stored settings of the previous provider; the form says so, and an unrelated edit keeps them.
* **FSx for Lustre on queues**: a queue profile's default existing FSx for Lustre now reaches its jobs and can be entered in the portal; it applies while the scratch provider is "existing FSx" and is fixed on the job at submission. Queue profiles have a new switch, **Jobs may create a new FSx for Lustre**: stored and built-in profiles keep allowing it, and profiles created from this release start with it off. A PERSISTENT_2 file system linked to an S3 bucket is refused at submission. A job's file system, new or existing, must mount: the node stops with `scratch-unavailable` or `existing-fsx-unavailable` and the job is held with the reason.
* **Licenses**: availability check commands run as `ideaserviceaccount` through bash with the environment they had before. A missing account is an error, so a scheduler on an image older than 26.11.2 cannot check licenses. Only cluster administrators create, change or delete license resources.
* **Sessions and tokens**: signing a user out everywhere, resetting their password or disabling them also ends any browser terminal opened with an earlier sign-in, within 15 seconds, and no new terminal opens from it. From 26.11.2 on, ending a user's sessions also stops the API tokens created before that moment; sessions ended before the upgrade do not affect existing tokens.
* **Revoked tokens and ended sessions**: an API token that is revoked, or that ends because its user was signed out everywhere, disabled or had their password reset, can keep working for up to 30 seconds on the other tasks of a service that runs more than one task, because each task keeps authorization answers for 30 seconds.
* **Storage costs**: the home scan for storage costs measures disabled accounts too, and an account it cannot measure is logged and skipped.
* **Accounts**: at every cluster manager start, project membership is recomputed from each project's enabled groups, which also removes rows left by earlier releases. A disabled group grants no project access until it is enabled again; running jobs and desktops are not stopped. Disabling an account renames its `~/.ssh/authorized_keys` and `authorized_keys2` aside (`authorized_keys.disabled`), and enabling renames them back; a key file that is a link or has a second name is set aside the same way; accounts already disabled are handled by a background pass at every start. Deleting an account renames its home aside as `<username>_<time>`, readable by root only; a home that is a link or its own mount stays in place. A re-enabled account without single sign-on gets a password reset email. A new password must hold one of the listed symbols when the policy asks for one, and a refused password is told the rule. See [users](modules/cluster-manager/users-management.md).
* **Users created with groups**: on Active Directory, a user created with groups gets their projects again, and no longer shows a failed group membership task. A member the directory already has counts as added.
* **Project membership refresh**: the start-time refresh removes access only on an explicit `enabled: false`. A group with no `enabled` value grants. A project with none neither adds nor removes rows and logs a warning if it has rows. A project group with no group record keeps the rows of users its membership records still place in it; other rows follow the groups that have records. If any read fails nothing changes. An optional read-only check is in [Before you upgrade](first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster.md#before-you-upgrade).
* **Desktop shares and projects**: a desktop can be shared with a group of up to 100 members; current members connect until the share expires, and a disabled group admits nobody. A share ends at its expiry. A desktop whose owner is no longer a member of its project, or whose project is disabled, cannot be started or connected to, and its scheduled starts fail; a running session is not cut off. Only cluster administrators can move a stopped desktop to another of its owner's projects. The move always puts the host on the target project's instance profile and changes its project tags; if a step fails, what was changed is put back. The portal still shows the action to managers, who are refused. The owner keeps full access to a desktop shared with a group they belong to, and **Shared with me** lists user and group shares together, with paging and totals covering both.
* **Stopped desktop cleanup**: a warned desktop is deleted only after the cluster manager records what became of the notice in `<cluster>.<vdc module id>.desktop-cleanup`. When the owner cannot be emailed for a lasting reason (cluster email off, notifications off, the notice switched off, the owner disabled, removed or without an address), the desktop is still deleted once the warning window has passed, and the controller logs why. A send that fails is retried and the window starts again. With email on but its sender address, region or template missing, or a mail service that keeps refusing the message, the desktop is warned every window and never deleted: look for `warning again` in the controller log and `failed to send email notification` in the cluster manager log. See [stopped desktop cleanup](modules/virtual-desktop-interfaces/admin-documentation/stopped-desktop-cleanup.md).
* **Desktop events**: `virtual-desktop-controller.events.max_receive_count` is no longer read. A failing event goes to the dead-letter queue after 16 receives, and one malformed event no longer delays other desktops' events. Running Linux desktops are refreshed once more (refresh version 10). Retained Amazon Linux 2 desktops keep the SSH access they had.
* **Windows desktops**: local passwords are made at first boot and are in no file. A desktop stops in error, with the cause in the bootstrap log, when the directory join or the bootstrap package download fails. A failed package download tags the instance `idea:BootstrapStatus=bootstrap-download-failed`. Share paths are treated as text, and per-user `%UserName%` home shares map again.
* **Portal sessions**: with `session_management: in-memory` (the default), a browser that cannot start the service worker keeps the session in page memory and never in browser storage, so a reload signs the person out. Tokens an earlier release left in browser storage are removed on load. A busy user pool during renewal no longer signs people out.
* **Desktop connection files**: the `.dcv` file tells the native client to accept the gateway's certificate only when the cluster uses its own self-signed one (`dcv_connection_gateway.certificate.provided` false). With a provided certificate, or when the setting cannot be read, the client checks the certificate itself. Files downloaded earlier keep what they said.
* **Files**: folder uploads keep their structure. `DeleteFiles` removes a folder only when the request sets `include_folders: true`; the portal sends no folders. A save that fails for a full disk, a quota, a read-only file system, a name too long or a file too large is refused with its own message and error code, and leaves the old content. A folder lists its first 10,000 entries with `truncated: true`. One person can have 2 download archives being prepared at once and a server 6; a further one waits 5 s, then is refused. `/` no longer lists system folders. Saving a file in the editor keeps its owner, group, permissions and ACL, also in a shared project folder. The editor opens files up to 5 MB and larger ones are downloaded.
* **Job templates**: Jinja2 job script templates are trusted content written by scheduler administrators and render in the viewer's browser. No longer available: `cycler`, the `callable` test, the `forceescape`, `random` and `urlize` filters, list methods that take a function (`map`, `filter`, `forEach`, `reduce`, `some`, `every`, `find`), changing a form value's list in place, and `include`, `import` and `extends`. One render is limited to 1,000,000 loop and set steps and 10,000,000 characters, and `range` to 100,000 numbers. The limits are a safeguard, not a boundary between administrators and users. See [job submission workflows](modules/hpc-workloads/admin-documentation/create-web-based-job-submission-workflows.md).
* **Host bootstrap**: a host now stops, with a status tag and a reason in its bootstrap log, when a checked download fails (`download-unverified`, `download-failed`), a share in its scope does not mount, a job's FSx for Lustre is unavailable, the directory join fails or a directory secret cannot be read. Shared storage and job scratch mount `nodev` on new hosts, unless the stored options already name `dev` or `nodev`; set-id programs keep working. A share scoped by two or more of module, project and queue profile mounts only where all of them match. Only a blank disk of the requested size becomes job scratch, and EBS scratch never takes an instance store disk. Instance store scratch setup stops with a logged error when `/dev/md0` already exists or the array cannot be created. A file system created for a job gets the same mount check as an existing one and fails with `scratch-unavailable`. A directory host is stopped by the join step only when it could not leave an old membership and this run's join also failed. An image bake cleans `/tmp`, `/var/tmp` and `/var/crash` only where they are on the root file system or a tmpfs. Hosts with no EFS share in scope skip efs-utils.
* **`shared-storage-unavailable`**: a host whose cluster shared storage still does not mount after 5 attempts stops with this status and a reason that names the directories. A compute node also tags its instance `idea:BootstrapDetail` with the mount directories, and the held job's reason and the scheduler log name them. A compute node's job is held at once; see Jobs held for shared storage.
* **Download pins**: `global-settings.package_config` gains `prometheus.installer.linux.x86_64_sha256` and `aarch64_sha256`, the same pair under `prometheus.exporters.node_exporter.linux`, `efs_utils.commit` and `amazon_cloudwatch_agent.sha256` (one or more digests). Shipped releases need none. A CloudWatch agent package with no digest set must have its `.sig` next to it. `openpbs.commit` must resolve in `openpbs.repo_url`: a commit hash builds exactly that commit, and a branch or tag name builds whatever it names when each host bootstraps, with the commit logged.
* **Login node**: the control-plane image keeps set-id bits only on `sudo` and the PBS authenticator, so `su`, `newgrp`, `sg`, `passwd`, `gpasswd`, `mount`, `umount`, `write`, `wall`, `at` and `crontab` run only with the caller's own rights; tools a site hook installs keep their modes. Each user gets a private tmux directory under `/run/idea-tmux`; tmux sessions end when the task is replaced, as before.
* **Scheduler task**: it is replaced when `pbs_sched` stops, and its health check needs a successful answer from the scheduler. On the first start after the upgrade, PBS datastore files owned by root are given to the datastore account, about one change per file.
* **Container storage**: a share scoped to modules is mounted only into the tasks of the modules it names, so the default `[bastion-host, cluster-manager]` no longer reaches the scheduler, controller or broker tasks; cluster-scoped `apps` and `data` are unchanged. A share that does not name `cluster-manager` is not visible to the portal file browser. Stored mount values the new rules refuse stay in service and are logged as errors at cluster manager start; on container hosts they stop the container stack deploy with the setting named.
* **Desktop gateway**: the gateway sees client addresses, so the cluster prefix lists apply to desktop connections, and the cluster's NAT gateways are admitted. With an existing VPC, add its NAT addresses to a prefix list.
* **upgrade-cluster and deploy**: an upgrade ends with a second cluster stack deploy, which removes the VPC-wide broker listener rules once the desktop controller stack holds its own. Refused before anything changes: an analytics upgrade while a deployed service has no search rule of its own, an unknown module id, and Lustre `apps` or `data` storage with no `dns` and `mount_name`. If you answer No to the AMI and settings updates while `ecs.image` still names an older release, the upgrade stops before deploying anything. Before each service deploys, the shared storage mounts of every active container host are checked, also with `--refresh-hosts`; a host built before a control-plane share was added or moved stops the upgrade with a command that replaces the hosts. Operator rows (`cli`, `api`) of global settings survive the end-of-upgrade cleanup, and so do the rows of every module set the cluster has, for the modules this release still has. To go back, use the 26.11.1 administrator and image together: see [Going Back to 26.11.1](first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster.md#going-back-to-26111).
* **`idea-admin.sh`**: runs the control-plane image by digest, and refuses an image whose release differs from the revision asked for. A local build needs `IDEA_LOCAL_IMAGE=true`. See [mirrored registries and offline hosts](first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster.md#mirrored-registries-and-offline-hosts).
* **Release builds**: the control-plane image installs Python packages only from the hashed lock, and the image vulnerability scan blocks a release build. Release promotion and candidate tagging stop when a release or tag cannot be read with a definite answer.
* **Accounts in Active Directory**: a new user is added by one task on one domain controller, so no `CNF:` copy is left enabled after a disable or delete. Copies made by an earlier release stay: search the users OU for `CNF:` and delete them. cluster-manager can hold 20 directory connections, was 10.
* **Deleting a user** removes the directory account and group and project memberships before the record, where an SSH-capable account could be left. If the directory or user pool is unreachable the delete fails with the user disabled; delete again to finish.
* **Logs**: the hourly storage usage snapshot no longer logs every username with their bytes; setting log lines show `usage_snapshot` as a summary. Cluster-manager logs no longer hold password material, and failure capture also hides sssd, nslcd and slapd password keys.
* **`ldap search-users`** and **`search-groups`** print "no matching users" or "no matching groups" and match a query as written (`*` is not a wildcard). Values put into directory search filters are now validated.
* **ideactl**: in a control-plane task shell a module's commands run in its own task (`jobs` in scheduler; `accounts`, `groups`, `ldap` in cluster-manager; desktop commands in vdc) and elsewhere name the task to use. `config set` accepts an exact `Value=` on a string, so the maintenance message can be cleared. A refused settings write says to use a cluster-manager task or administrator profile (`IDEA_DEBUG=1` shows why). `shared-storage add-file-system` and `attach-file-system` are unavailable; use `config set` per [storage management](modules/storage/storage-management.md).
* **upgrade-cluster**: completion verification no longer fails when an application writes its own progress row during the deploy (`accounts.reconcile.last_run`, `software_stacks.expiry_last_digest_on`, `metrics.backfill.cost`, `metrics.backfill.jobs`).
* **upgrade-cluster timing**: each phase and stack prints a timestamp and its elapsed time, and the run ends with a timing table (phase, stack, seconds).
* **Stack waits**: `upgrade-cluster` and `deploy` read a deploying stack every 5 seconds, was 15, so the next stack starts sooner.
* **upgrade-cluster groups**: on an upgrade the bastion deploys with the scheduler and desktop stacks, and analytics deploys with the settings-only stacks once every deployed service holds its own search rule. `--max-parallel` (default 4) bounds the stacks deployed at once and `--serial` keeps the earlier groups. When a stack fails, the others of its group finish, nothing else starts, values.yml is still saved and the error names every failed stack. Lines of stacks deploying together carry the stack name.
* **verify-cluster**: a new read-only command, also run at the end of `upgrade-cluster`, reports stack status, ECS service counts, rollout and image, target health, scheduler and bastion container health and recent access denials of the cluster's roles in one table. It reads AWS APIs only and exits 1 when a line fails; a CloudTrail lookup it may not make reads `not checked`. At the end of an upgrade it waits up to 10 minutes for ECS services that are still draining their old tasks instead of failing them, and the standalone command reports such a service as `wait` and asks you to run it again in a minute. A container without a health check is listed as unchecked, a scoped upgrade holds only the selected modules to the release image, and a failed verification says to run `verify-cluster` again rather than the upgrade.
* **upgrade-cluster re-runs**: a re-run after an interrupted full upgrade reuses that run's deployment id, so stacks it already deployed show no changes and are not updated again. A re-run of an interrupted scoped upgrade (one that named modules) can update an already finished stack once more; that is harmless.
* **Portal**: the desktop image page saves owner and expiry. Default client timeout is 180 s, was 600 s. `/download`, `/upload` and `/generate-download-url` refusals use real status codes. Download zips are removed from `~/idea_downloads` once sent in full. The `qsub` hook wording needs the updated hook on the scheduler. **Go to home** on the error screen works on every page, a failed list load sends one error report, not two, and **Connect** on the admin desktops page says why it failed.
* IDEA-323: the release job retries its tag read-back when public ECR serves a stale manifest.
* Tools and Python locks are updated. `.ruff.toml` holds the lint rule set the repository already enforces under ruff 0.17.
* **Generated passwords**: IDEA's random passwords come from Python's `secrets` module only, with unchanged length and character rules; random-password-generator is removed.
* Removed unused code nothing called, including the old interactive installer, the unrouted AI usage page (`/cluster/ai-usage` still redirects) and the `semver` dependency. No behaviour changes.
* **Dependencies**: Node.js 26.13.1 (from 26.8.2, with the 26.12.1 and 26.13.1 security fixes) for ideactl and CI, CDK CLI 2.1148.1 / library 2.276.0, TypeScript 7 and Vite 8.3.8 for the portal, and glob 14 / minimatch 11 under workbox-build to clear advisories. Python: boto3 1.43.127 (held on 1.43, as 1.44 changes the default retry mode), pydantic 2.14.3; opensearch-py stays below 3.1.

## [26.11.1] - 2026-11-04

> **Upgrade floor: 26.10.0.** 26.11.1 upgrades only clusters whose modules are all on 26.10.0 or later, and refuses before changing anything otherwise. A cluster on an older release upgrades to 26.10.9 first (that release also completes the move to ECS), then to 26.11.1. Clusters on 25.11.0 or newer reach 26.10.9 directly; older clusters follow each intervening release's upgrade instructions first (see [Full IDEA Upgrade](first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster.md)).

**Highlights for users**

* Select **Shell** in the top bar for a terminal on the bastion, or the shell button beside **Connect** on one of your running Linux desktops in My desktops. Terminals open in a panel at the bottom of the portal and stay open while you move between pages. Copy and paste with the keyboard. On a phone, tap the terminal for your keyboard; a small key bar adds Ctrl, Esc, Tab and arrows. Desktops launched before the upgrade get Terminal the next time they start, or within six hours while running.
* During maintenance, new job submissions from `qsub` or the portal are refused with the maintenance notice and its planned end time in UTC when one is set; running and queued jobs continue.
* When AWS has no capacity to start your desktop, it stays stopped. Select **Start** again in a few minutes. If hibernation is disabled, you can also use **Update session** to choose another allowed size in the same instance family. The message names the availability zone.
* A job that depends on another by its short id (`qsub -W depend=afterok:70`) now starts when the parent finishes; before, it stayed held forever. A job already held this way does not recover: `qdel` it and submit it again. Desktops pick this up within six hours or the next time they start; jobs submitted from compute nodes started before the upgrade still need the full id (`afterok:70.scheduler`).

* IDEA-263: a scheduled resume that hits InsufficientInstanceCapacity leaves the desktop stopped and is not retried immediately; the message names the availability zone, suggests **Start** again, and offers same-family resizing through **Update session** only when hibernation is disabled.
* IDEA-273: new ephemeral jobs use their unique id in log groups, metrics namespaces, job directories and default FSx Lustre output prefixes (`job-<job_id>-<job_uid>`); explicit FSx export paths and running nodes retain their existing paths.
* IDEA-299: software stack index updates create missing documents immediately, alongside the existing leader reindex.
* IDEA-298: new base desktop stacks inherit the union of same-architecture base stack projects, with default-project fallback only when none exist.
* IDEA-297: new desktop OS and architecture rows are queued for baking even when the release was already marked baked.
* IDEA-285: cluster settings keep streaming across shard closes and splits, with child updates replayed after their parent drains.
* **PBS dependencies on short job ids**: desktops, compute nodes and the bastion set `PBS_SERVER` and the MoM `$clienthost` to the scheduler's short name, the server's own `server_name`, instead of its full DNS name. qsub completes a bare id with `PBS_SERVER`, and the server releases a dependency only on the exact id it generated, so `afterok:70` stored as `70.scheduler.<zone>` never released. The short name resolves through the private zone in each client's search path to the same Route53 record, so clients still follow a scheduler replacement; the server, its job ids and queued jobs are unchanged. Existing hosts pick it up on the desktop refresh (the next time a Linux desktop reaches READY, or the six-hourly sweep), on bastion restart (the upgrade replaces its task), and on new compute nodes; running compute nodes keep the full name until replaced. Jobs already held need `qdel` and resubmission, or `qalter -W depend=...` with the full parent id.
* **Settings stream recovery**: a child shard of a drained parent is read from its first sequence number, so records trimmed during a long discovery outage force a full settings resync instead of being skipped.

* **Desktop session ownership**: UpdateSession resizes only the stored session's own instance and rejects a mismatched `server.instance_id`. Screenshot requests require `idea_session_id` and resolve `dcv_session_id` from the stored session; session info returns only the caller's stored desktop. Update API clients that send only `dcv_session_id` for screenshots or a stale instance id for updates before upgrading.
* **Host deployment removed**: cluster-manager, scheduler, virtual-desktop-controller, DCV broker, connection gateway and bastion run only on ECS. Compute nodes, desktop hosts, image builders and the ECS container hosts stay on EC2, and so does the OpenLDAP directory server.
* **Upgrade floor 26.10.0**: every deployed module must meet it; migration paths for older releases are removed.
* **idea-cli removed**: the unused Python package; administrator commands stay in ideactl and the three service CLIs stay in their packages.
* **Python dependencies**: consolidated into runtime and development locks; unused direct dependencies and unreferenced SDK and data-model modules are removed.
* Contributors use mise tasks for builds, tests, schema generation and requirements locks, replacing Invoke and unused Python maintenance scripts; run `mise install` and `hk install` after updating the checkout, and use `mise run <task>` for development commands. trufflehog is the single secret scanner, run by the same `scripts/trufflehog-scan.sh` in hk and CI.
* **Maintenance admission**: the queuejob hook reads `cluster-manager.maintenance.enabled` on each submission. Non-admin submissions are refused while it is on; root and cluster administrators can still submit. The configured image-pipeline validation user (default `idea-validate`) is also exempt so post-upgrade image canaries can run; see [maintenance admission](modules/cluster-manager/maintenance-banner.md). Clearing the flag restores submission after config propagation without a restart. No queue enable/disable commands are needed for drains.
* **Maintenance end time**: `maintenance.ends_at` offsets must be between -12:00 and +14:00, and the scheduler omits an end time it cannot convert to UTC instead of failing the submission with a generic error.
* **Cost collection toggle**: after upgrading, `cluster-manager.metrics.cost.enabled` is checked every collection cycle, so enabling or disabling takes effect without a restart or redeploy. The task role always includes the collector's three read-only Cost Explorer actions.
* **Personal costs collect incrementally**: the cluster-manager leader's 15-minute personal-costs run used to recompute every user's month to date and all of last month day by day, so its CPU and its reads of the `personal-costs` table grew through each month (31 to 61 day calculations per user per run). It now stores each user's settled days in that table (`days:<YYYY-MM>`, compressed, expiring after 400 days) and recomputes only today and the three days before it, the window in which Cost Explorer, job records, storage shares and desktop running hours can still change. Every day of a month is computed once more from the 5th of the next month, after the bill closes. A day whose sources failed is not stored and is retried next run. Within a run, a user's project list, desktop session history and a project's token rows for a day are read once instead of once per user-day: on a 50-user mid-month fixture a run makes 50 session-history and 50 user-projects queries (was 2,300 each), 100 project reads (was 4,600) and 8 bedrock usage queries (was 4,600). The first run after the upgrade computes everything once, as before; from then on a mid-month run does about 11x less work (4 days per user instead of 46). **Refresh** in My costs recomputes the open days only. A run that takes longer than the 15-minute period now waits as long again before the next, so the collector is never busy more than half the time. Published amounts are unchanged; a settled day's source date is the time it was computed. The leader logs one INFO line per run with its duration and the days computed and reused.
* **DogStatsD container tags**: the Datadog agent daemon mounts the host's `/proc` and cgroup tree at `/host/proc` and `/host/sys/fs/cgroup`, where it looks for them. Before, it could only match a sender to a container through that container's first process, so live scheduler points (jobs, `jobs_*`, API invocations) carried no `env`, `service` or ECS tags while cluster-manager's did. The upgrade replaces the agent task on every container host; live points from every module task gain that task's tags from then on.
* **Native metrics environment tag**: native runtime Datadog series other than `job.*` include `env:<cluster name>` alongside `idea_cluster`. Cost and storage collectors retain their historical `idea_cluster` tags so replaying points does not duplicate series; filter these metrics by `idea_cluster`. The job formatter omits `env`, but agent origin detection enriches live DogStatsD job points with container tags, including `env:<cluster name>` and `service:scheduler`; HTTP backfills lack this enrichment. Live and backfilled job points can therefore form different series; summing overlapping delivery windows can double-count. See [Datadog metric identity](first-time-users/cluster-operations/update-idea-cluster/ecs-control-plane.md) before replaying job history.
* **Measured CPU efficiency**: dashboards can select `idea.job.cpu_efficiency.measured`. Both CPU efficiency series omit missing or invalid measurements and include measured zero CPU; the existing series keeps its behavior and tags.
* **Native job duration**: when PBS history is unavailable or has neither timestamp, completion records take a start/end pair from the latest execution attempt's hooks (or the cached pair when history and hooks are both absent). Hooks older than the cached start leave timing unknown. An endpoint missing from fresh PBS history is never filled from another source, and that job's duration and cost are left unknown. See [job completion timing](modules/hpc-workloads/admin-documentation/job-completion-timing.md). Runs shorter than one second retain a zero duration; jobs that never started emit no duration. Missing execution evidence is logged instead of using restart time. Rerun history retains every attempt; recovered duration and efficiency use only the latest attempt, excluding waits between attempts.
* **Job CPU efficiency**: heterogeneous multi-node allocations use the largest chunk for the one-host CPU bound. A `select=1:ncpus=64+1:ncpus=4` job with only 64 cores of reported CPU time now shows unknown efficiency instead of 94%.
* **GovCloud release image**: upgrades use the public release repository when `ecs.image_repositories.aws-us-gov` is unset. The public fallback is resolved to a manifest digest before any upgrade writes. Fresh GovCloud installs use the mutable public tag until their first upgrade pins it; a re-pushed tag can change the image on the next task launch. Set `ecs.image` explicitly to a digest to pin it from installation. Mirror users must set both the repository key and `ecs.image`; non-ECR-Public mirrors require `--skip-release-image-check`.
* **Bastion SSH sources**: upgrades restore `cluster.network.ssh_client_ip` from `ssh_client_ip` in values.yml, including removed entries and empty lists. Preview identifies the values.yml update. A stored list that differs from values.yml needs drift confirmation (`--accept-config-drift` for unattended runs); update `values.yml` first to keep a `config set` change.
* **Browser SSH**: single-use 30-second tickets, strict portal Origin checks, verified host keys, and five-minute user certificates with PTY permission only.
* **Operations**: `cluster-manager.web_terminal.enabled` defaults to true. Cluster-manager holds a per-cluster encrypted CA; bastion and desktop bootstrap install public trust and tmux. Desktops launched before the upgrade get the same trust from the desktop refresh (see [Older desktops](modules/cluster-manager/web-terminal.md#settings-and-deployment)).
* **Desktop terminal trust**: `idea-terminal-trust.service` retries in the background and never delays boot, cloud-init or the bootstrap reboot. A site `AuthorizedPrincipalsFile` or other principal command stops it with status 78 instead of retrying. `userdata_customizations.sh` runs under `/run/idea-terminal-trust.lock` so site and trust edits to `sshd_config` do not overwrite each other. The manual refresh in the [operator guide](modules/cluster-manager/web-terminal.md) clears the previous ready marker, uses `--no-block`, and waits a bounded time for this refresh, stopping early on status 78 and exiting non-zero on failure. The helper reloads sshd with `reload-or-try-restart`, and only after `sshd -t` accepts the file sshd will load; a rejected file is restored and sshd is not reloaded. Linux desktops launched before 26.11.1 get the same trust from the desktop refresh (version 5) the next time they reach READY or within six hours; a second run changes nothing and does not reload sshd. The post-quantum key exchange drop-in now restarts sshd only when its content changes.
* **Terminal errors**: an SSH refusal is retried as trust still refreshing, including after an OS reboot; a refusal that persists through the client's retry budget (about a minute) asks for administrator attention. Desktops in an error or deleting state return `TERMINAL_TARGET_ERROR`.
* **Scheduler managers**: no bastion gets a PBS manager grant; a host-era `root@ip-…` grant is removed on every scheduler start even when the old bastion name is still in settings.
* **Limits and audit**: three connections per user across replicas, configurable 30-minute idle and 12-hour duration limits, bounded transport, and session metadata logging without terminal content.
* **Terminal panel**: no Terminal page or navigation entry. A top-bar **Shell** button (shown when the bastion is a target) and a per-desktop icon-only shell button beside the card's primary button (also **Terminal** in its Actions menu) open tabs in a docked, resizable panel that persists across navigation; `#/home/terminal` bookmarks open the panel. A tab connects when it opens and disconnects when it closes, freeing its connection immediately; there is no Connect or Disconnect button, and minimizing keeps tabs connected. Desktop Terminal is disabled with a reason in the button's tooltip for Windows desktops, desktops that are not running, and desktops whose trust the refresh has not installed yet. Copy is Cmd+C on macOS and Ctrl+Shift+C elsewhere; paste is Cmd+V / Ctrl+Shift+V or the right-click menu; Ctrl+C interrupts.
* **Terminal renderer**: pinned ghostty-web 0.4.0 with portal-hosted, lazy-loaded WASM. On touch screens without a hardware keyboard: a key bar (Ctrl, Esc, Tab, arrows, tmux Scroll), native caret gestures move the shell cursor, drag scrolls with momentum, pinch sets the text size, and a long press opens native text selection. Screen-reader terminal output is out of scope; log-tail retains xterm.js. See the [operator guide](modules/cluster-manager/web-terminal.md) for deployment and CA rotation.

**Security**

* **Web terminal session end**: ending the portal session (sign-out, expiry or a different user) closes every terminal tab, and a new terminal tab never shows an earlier tab's output. Font size and dock height are kept.
* **Web terminal and API tokens**: `Terminal.ListTargets` and `Terminal.CreateTicket` require a signed-in session; API tokens are refused, so a leaked token cannot open a web terminal.
* **Web terminal handshakes**: an unauthenticated terminal WebSocket must send its ticket within 5 s and is capped at 16 concurrent per client address and 256 per cluster-manager; over-limit sockets close with 1013.
* **Terminal principals command**: sshd runs it as the unprivileged `idea-terminal` system account instead of root. Desktops move over through bootstrap refresh 6, bastions on the next task start.
* **Bastion brute force**: sshd refuses a source address that keeps failing to log in (about 15 failed logins in a burst, up to 10 minutes) and caps unauthenticated connections per address. Loopback, the VPC and `ssh_client_ip` entries of /8 or narrower are exempt, so health checks, browser terminals and an office behind one NAT address are never refused.
* **Image build**: DCV broker, gateway and web-viewer RPMs must be signed by the NICE key committed in the repository (fingerprint 5B9E EBC8 6444 9701 F6CE 566A 11B5 C70A 170C 6114); the build no longer trusts a key downloaded next to the packages or accepts unsigned packages.
* **Desktop DCV packages**: desktops and desktop image bakes verify DCV packages against the NICE key shipped with IDEA (fingerprint 5B9E EBC8 6444 9701 F6CE 566A 11B5 C70A 170C 6114) instead of a key downloaded from the package host. RPMs (Amazon Linux 2023, RHEL/Rocky 8-10) and Ubuntu 22.04 packages must be signed by that key. NICE does not sign the Ubuntu 24.04 and 26.04 packages, so those install DCV 2026.0 from versioned URLs pinned by SHA-256 in `package_config.dcv`; the upgrade moves stored defaults to the pinned pair and names any customized value for a manual update. `package_config.dcv.gpg_key` is no longer read. Existing desktops are unchanged; rebake desktop images to pick up verified packages.
* **Windows desktop installers**: Windows desktops and image bakes check every installer before running it. DCV server, session manager agent, AWS CLI, CloudWatch agent and EC2Launch must have a valid Authenticode signature from Amazon Web Services, Inc., and the NVIDIA GRID driver must be signed by NVIDIA Corporation. 7-Zip is not signed, so it is pinned to 26.05 by SHA-256. A failed check stops the desktop or bake with the reason in the bootstrap log. Existing desktops are unchanged; rebake Windows desktop images to pick up checked installers.
* **Linux kernel hardening**: desktop image bakes install the newest kernel of their series and boot it before the image is captured. Every Linux host IDEA configures sets `net.mptcp.enabled=0` and `net.ipv4.tcp_migrate_req=0` and drops IPv4 TCP packets that carry IP options, behind `global-settings.kernel_hardening.drop_tcp_ip_options` (default on); running desktops pick this up through the desktop refresh. Replace desktops to move them onto the new kernel, and replace ECS hosts once their AMI carries a fixed kernel.
* **Analytics**: OpenSearch Dashboards is no longer routed through the internet-facing load balancer, and upgrading removes the existing route; the portal no longer links it. Reach Dashboards privately (VPN or Session Manager port forwarding).
* **IAM**: the scheduler and desktop controller roles no longer carry policy-write permissions on AWS service-linked roles.
* **Unused services**: cups-browsed is removed from Ubuntu desktop images and new desktops, and stopped and masked on running desktops; DCV printing is unchanged. The PostgreSQL and sendmail daemons installed as OpenPBS build dependencies are stopped (packages stay; a PostgreSQL with user databases is left running). The telnet client is removed from new Ubuntu hosts and images.
* **Kernel modules**: the algif_aead, esp4 and esp6 kernel modules can no longer be loaded on Linux hosts, as interim hardening; running desktops get this through the desktop refresh. Ubuntu desktop bakes refuse a base image whose kernel series no longer receives security fixes.
* **Default AMIs**: the default Amazon Linux 2023 AMIs move to the 2026-11-02 release. The ECS host replacement guide covers moving hosts onto the current ECS AMI with `--refresh-hosts`.
* **CI**: the AWS CLI installer is verified against the AWS CLI team's PGP signature before it is installed.
* **Terminal CA**: the web terminal docs describe the CA's blast radius and the manual rotation procedure.

**Performance and cost**

* **DCV broker logs**: `dcv.sm.agent.handlers.SessionsUpdateRequestHandler` logs at WARN, like the health check loggers, dropping four INFO lines per desktop heartbeat. Broker log lines are written once, to the files in `/var/log/dcv-session-manager-broker` that the `dcv-broker-file-logs` sidecar ships to the broker log group and Datadog; before, the same lines also went to stdout and arrived twice. The container's stdout stream keeps the role script, launcher and JVM output; the file stream carries every broker line and `DcvSmBrokerCli.log`.
* **PBS server log**: the scheduler sets `log_events` to 255 on start when the server has the PBS default 511, on new and existing datastores, dropping the per-request "request received" lines. Any other value is an operator's and is left alone.
* **Instance monitor**: the scheduler reads DescribeInstances 1000 instances per page instead of 20, so one pass is usually one call.
* **Cost Explorer collection**: the default `cluster-manager.metrics.cost.interval_hours` is 24, for new clusters and for `ideactl cost-collector`. The upgrade rewrites the setting from 6 to 24 only when it still holds the six-hour default earlier releases installed and no operator set it (the preview lists it as a template default); any other value, an operator's 6, or a missing row is left alone.
* **Container Insights**: off on the ECS cluster when `ecs.datadog.enabled` is true, since the agent already collects per-task CPU and memory; clusters without Datadog keep it. The upgrade changes the cluster setting in place. `ECS/ContainerInsights` metrics and the `/aws/ecs/containerinsights/<cluster>-ecs/performance` log group stop updating on Datadog clusters.
* **Bastion health-check logs**: the bastion drops sshd's `Connection closed by 127.0.0.1 port N [preauth]` (its own ssh-keyscan check) and `Connection closed by <private address> port N` (the load balancer's TCP check, which closes before sending an SSH identification) before they reach the task log, so they are no longer shipped as errors. Logins, failed and invalid-user attempts, other `[preauth]` closes, closes from public addresses and all other sshd lines are unchanged.
* **Scheduler job cache**: the scheduler copies its job cache to the scheduler-pbs EFS volume every five minutes instead of every minute, which cuts EFS writes that grew with job history. `scheduler.job_cache.backup_interval_seconds` still overrides it, and an orderly stop still writes a final copy.
* **Admin report storage**: the admin report and Insights read only the selected period's storage cost rows instead of every stored day.
* **Desktop history backfill**: the desktop controller no longer re-reads 90 days of CloudTrail RunInstances events on every leader start once the backfill is done.
* **Metrics outbox**: the cluster manager saves and sends cost and storage metric points in batches of up to 500, one S3 object and one Datadog request each, instead of one per point. A batch is deleted only after Datadog accepts it.
* **Scheduler log archive**: the daily archive no longer stops at a busy `.nfs` file in the PBS log directories, so compute node logs are archived and pruned again.
* **Dependencies**: AWS SDK for JavaScript 3.1161.0, CDK CLI 2.1147.0 / library 2.275.0, Cloudscape components 3.0.1409 / design tokens 3.0.117 / collection hooks 1.0.111, Vite 8.3.5, Sass 1.107.1, undici 8.12.3, @types/node 26, pyasn1 0.6.5 (security), and the setup-python action refresh. Python locks recompiled. Clears the fast-uri, brace-expansion, source-map-js and serialize-javascript advisories.

## [26.10.9] - 2026-10-22

**Highlights for users**

* SSH to the bastion uses your key only; download it from SSH access.

* **Bastion SSH**: container and host bastions disable password and keyboard-interactive authentication, retain PAM account checks, and limit login grace to 30 seconds.
* **Software stack index**: the controller rebuilds once when it becomes leader, including delayed elections and failover.
* **Application CLIs**: distinct module commands avoid installation-order collisions in the shared image.
* **Cluster-manager IAM**: task permissions use three customer-managed policies to fit GovCloud limits with Bedrock enabled.
* **Job CPU efficiency**: multi-node jobs whose CPU total fits on one host show no efficiency, since ranks launched outside PBS (for example Intel MPI over ssh) are not counted.
* **certifi 2026.10.19**: drops the emSign ECC root whose revoked intermediates had compromised keys (GHSA-6q48-6c7w-9gw2).
* **Bastion health checks**: the load balancer checks every 30 seconds instead of 5 and the container check asks for the ed25519 key only, so sshd logs far fewer health check connections.
* **Bastion SSH sources**: `ssh_client_ip` in values.yml gives the bastion its own prefix list for SSH, replacing the cluster and operator prefix lists for port 22 only; the portal and DCV gateway keep theirs. Empty keeps today's behavior.

## [26.10.8] - 2026-10-21

**Highlights for users**

* Ubuntu 26.04 and RHEL 10 desktops are available in GovCloud (us-gov-west-1) on x86 and Arm.
* Interactive jobs (`qsub -I`) start again; they had been ending right after starting with "job apparently deleted".
* MPI jobs on EFA nodes use OpenMPI 5 by default. To use OpenMPI 4, see [OpenMPI 4 vs 5](modules/hpc-workloads/user-documentation/submit-a-job.md#openmpi-4-vs-5).

* **OpenMPI default**: on nodes where the EFA installer provides OpenMPI 5 (`efa_support=true` jobs or images baked with EFA), login shells and PBS jobs get `/opt/idea/openmpi5/bin` first on `PATH` (library paths stay per job); OpenMPI 4 stays at `/opt/idea/openmpi4`. Nodes without EFA are unchanged.
* **Existing data file system**: `use_existing_data_fs` no longer requires `use_existing_vpc`, so a cluster-owned VPC can keep an existing FSx for ONTAP file system.
* **GovCloud images**: Ubuntu 26.04 and RHEL 10 base AMIs for x86_64 and arm64 in us-gov-west-1.
* **Upgrade completion**: a compute AMI promoted by the image pipeline during the run passes verification.
* **DCV host role**: operator-added inline policies on the role are a warning, not a failed upgrade; IDEA's legacy inline policy still fails.
* **Desktop image pipeline**: skips OS and architecture pairs with no base stack in the region instead of failing them.
* **Interactive jobs**: `qsub -I` works again from the containerized bastion and older clients. The queuejob hook fills in the interactive auth settings newer MoMs require, and compute nodes can reach the bastion's qsub port.
* **Cost-only collector**: the standalone collector gets its Datadog key from the container, so spend reaches Datadog; in 26.10.7 every run failed before delivery.

## [26.10.7] - 2026-10-21

**Highlights for users**

* A stopped desktop no longer shows its last screen in My desktops; the card shows its state until the desktop runs again.
* The "Preview not captured yet" box connects to a ready desktop when clicked, like the preview does.
* If a desktop's session disappears, IDEA restarts the session for you; a temporary connection loss preserves your running applications. Connect and the DCV client file now say what went wrong instead of doing nothing.
* Ubuntu 26.04 desktops used only over SSH are no longer stopped as idle.
* A desktop's preview appears within seconds of it becoming ready, and a desktop that restarts never shows its old screen.
* Ubuntu 26.04 desktops on Arm instances no longer crash at login when your home folder was used on a different kind of Arm instance.

* **Desktop card preview**: the card shows a capture only while the desktop is ready and otherwise falls back to the state placeholder.
* **Desktop previews**: My desktops checks every 5 seconds while a desktop is changing state or is ready without a first preview (up to a minute), then returns to every 30 seconds, and drops a cached preview when the desktop leaves Ready.
* **Desktop session recovery**: when a desktop's DCV session disappears while its instance is healthy, the controller recreates it after 1, 5 and 15 minutes, then marks the desktop Error with a reason. Recovery waits at most 15 minutes for instance health; stopped or stopping instances return to Stopped, and terminated or shutting-down instances show Error. Recovery starts only on running instances. The controller role gains `ec2:DescribeInstanceStatus`.
* **Preserve sessions during broker outages**: two consecutive non-READY broker observations are required to start recovery for a Ready desktop; a READY observation resets the check. Recovery recreates only missing or DELETED broker sessions. UNKNOWN and other transient states wait through the existing recovery window, then show Error with a reason without deleting the session or its running applications.
* **Idle detection**: SSH logins are counted through logind, so desktops without `last` (Ubuntu 26.04) are not stopped while in use. Empty or malformed results are logged and never stop a desktop.
* **Ubuntu 26.04 Arm desktops**: Mesa's on-disk shader cache is turned off on Arm hosts without a GPU (`MESA_SHADER_CACHE_DISABLE=true` in `/etc/environment.d`). Its cache key ignores the Arm CPU model, so llvmpipe code compiled with SVE on Graviton4 and saved in a shared home crashed gnome-shell with SIGILL on Graviton2. Shaders are still compiled at runtime. Rebake Ubuntu 26.04 images to pick it up.
* **Ubuntu 26.04 first boot**: the unused networkd wait is masked, which saves about 1m40s per boot. Rebake Ubuntu 26.04 images to pick it up.
* **EL10 x86 desktops**: the virtual display stays off the console seat, so only the DCV login screen runs.
* **DCV logs**: server, session launcher and agent logs reach the desktop hosts' CloudWatch log group.
* **Cost-only collector**: the Fargate task runs on arm64 like the control-plane image. It previously defaulted to x86_64 and could not start.
* **Dependencies**: all dependencies updated, including undici 8 for ideactl.

## [26.10.6] - 2026-10-14

**Highlights for users**

* My costs shows what your desktops actually cost: it now counts the hours they ran, not every hour since they were created. Desktop figures from before this release were often several times too high.
* Compute costs are labelled as on-demand estimates, and the page says that FSx backups and Lustre scratch are not included in storage.
* A Linux desktop started after a scheduler change can run `qsub` and `qstat` right away.
* A job that finishes well under its time limit no longer shows a warning; cost follows the time a job actually ran.
* Jobs on RHEL 10 and Rocky 10 compute nodes can use Lustre scratch.
* The login node (`ssh.<cluster>`) has editors again: `vi`, `vim`, `nvim` and `nano`.
* New desktop operating systems: RHEL 10, Rocky Linux 10 and Ubuntu 26.04, on x86 and Arm instances. They run virtual sessions only, so the Console session type and AMD GPU (`g4ad`) instances don't work with them.

* **Desktop broker logs**: the session manager broker no longer logs every load balancer health check and agent heartbeat (about 42,000 lines per 15 minutes on a busy cluster); those two loggers now sit at WARN. Set `DCV_BROKER_LOG_LEVEL` (default `info`) on the broker task to change the broker's overall log level.
* **Walltime efficiency wording**: a job that finishes well under its requested time no longer shows a warning. The tile and help now say that cost follows the time a job actually ran, and that a closer time limit helps the scheduler and stops stuck jobs sooner.
* **My costs**: the "paid for unused cores" sentence now compares unused-core spend with the jobs that have CPU measurements, not with every finished job, and tiny unused core-hours show as "<0.1" instead of "0".
* **Desktops after a scheduler move**: a Linux desktop started or resumed after a scheduler change picks up the new scheduler name as soon as it reaches READY, instead of waiting up to six hours for the background refresh, so `qsub` and `qstat` work right away.
* **Desktop costs**: desktops are billed for the hours they actually ran. The controller now records each start and stop, and the cost pages, the cost header, the administrator listing and Reporting add up those runs; a desktop that was stopped most of the month and started once is no longer billed for the whole month. Desktops already running at the upgrade get a run from that moment. Time from before the upgrade is estimated from the instance's CloudWatch CPU datapoints (one hour with a datapoint is one hour running) and marked as an estimate; the cluster manager role gains `cloudwatch:GetMetricData` for this.
* **FSx for Lustre on EL10**: RHEL 10 and Rocky 10 desktops, compute nodes and image bakes install the Lustre client. They import the FSx repository's newer signing key (`fsx-rpm-public-key-2.asc`), which signs the EL10 packages; the original key carries only a SHA-1 signature, which EL10 refuses to import, so every install failed and Lustre was never mounted. A failed key import on any RHEL or Rocky version is now logged as an error.
* **Lustre client install failures**: a compute node, compute image bake or desktop whose FSx for Lustre client fails to install, or whose kernel has no client build, now stops at once with one error and a reason code (`lustre-client-install-failed` or `lustre-module-missing`) instead of rebooting up to ten times. A compute image bake reports the reason in its in-bake checks instead of timing out after 60 minutes, and the log says "FSx for Lustre client installed" only when it was. A reboot is kept only when a newly installed kernel is waiting to boot.
* **Image bakes run in parallel**: desktop and compute image bakes now run up to 32 at a time by default (was 4), so a full rebuild finishes in about one bake's time instead of queueing; it costs the same, since each bake is one builder either way. Lower `virtual-desktop-controller.software_stacks.image_pipeline.max_concurrent_bakes` or `scheduler.images.max_concurrent_bakes` if EC2 quotas are tight.
* **Effective compute rate**: job and desktop compute is priced at the public on-demand rate, and every cost page (My costs, Reporting, By user, the cost header) now says so. Set `cluster.costs.compute_rate_multiplier` (Settings > Costs > Compute rate, default 1.0) to what the account actually pays, e.g. 0.72 under savings plans, and compute shows as "adjusted (×0.72)". Spot, EBS, file-system storage and AI are not scaled; a value outside 0 < x <= 1.5 is ignored and logged once. Jobs keep the rate in force when they finished. Desktop costs for this month and last are recomputed at the current rate on each 15-minute collection run; a day whose source could not be read then keeps the amount, and rate, it was collected at.
* **By user window**: every column of the administrator By user listing now covers the same last 30 days. Storage used to add the calendar month to date on top of 30 days of jobs and desktops; it now sums the stored daily storage amounts in the window. Jobs, desktops and storage use cluster time zone days, matching Reporting; AI usage stays on UTC days, as its records are kept.
* **Storage cost scope**: My costs, Reporting and By user state that storage cost leaves out FSx backups and Lustre scratch.
* **Desktops deleted before this release**: the virtual desktop controller reads 90 days of CloudTrail `RunInstances` events once, on the leader, and puts the instance id back on each such desktop's history record when exactly one launch matches its owner and creation time, so its cost comes from CloudWatch instead of every hour from creation to deletion. A desktop it cannot match is counted but not priced ("N desktops deleted before usage history existed aren't priced"). The controller role gains `cloudtrail:LookupEvents`.
* **Container sizing defaults**: new clusters get `m7g.xlarge` ECS hosts (was `m7g.large`) and a 1024 CPU / 2048 MiB login node task (was 256 / 512); 512 MiB ran out of memory under a handful of ssh sessions. Existing clusters keep their values; set `ecs.tasks.bastion-host.cpu` / `.memory` and `ecs.hosts.instance_type` to change them, then `ideactl deploy bastion-host --upgrade` and `ideactl deploy ecs --upgrade --refresh-hosts`.
* **Login node editors**: the control-plane image installs `vi`, `vim` and `nano` from AL2023 and a pinned, checksum-verified `nvim` release. `emacs-nox` adds about 840 MB with its dependencies to an image every service pulls, so it is left out; a cluster that wants it installs it from the bastion site hook (`/apps/<cluster>/bastion-host/userdata_customizations.sh`), for example in the background with `setsid nohup dnf install -y emacs-nox ... &`.
* **Faster upgrades without dropping a replica**: two-task control-plane services (portal, desktop controller, desktop broker and gateway, login node) now start every replacement at once and stop an old task only after its replacement passes its health check, so a service never drops below its desired count during a rollout (it used to stop one of two first). Replicas still never share a host, so a two-task service needs four distinct hosts mid-rollout: new clusters rest at four container hosts (`ecs.hosts.min: 4`, `ecs.hosts.max: 5`). Existing clusters keep their values; set `ecs.hosts.min` to 4 and `ecs.hosts.max` to 5, then `ideactl deploy ecs --upgrade`, before upgrading, or each rollout waits for a host to launch. A stopping task drains for 30 seconds instead of 300; a desktop stream on a stopping gateway reconnects once to an already healthy gateway. The broker, gateway and log-follower containers now run under an init process that passes SIGTERM on, and the cluster manager stops waiting on a directory queue poll, so stops no longer sit out 30 seconds and end in SIGKILL. `upgrade-cluster` deploys the stacks of one priority group in parallel by default, so the scheduler no longer waits for the desktop stack; `--no-optimize-deployment` deploys one at a time. The scheduler still stops before its replacement starts.
* **RHEL 10, Rocky Linux 10 and Ubuntu 26.04 desktops**: Amazon DCV 2026.0 supports these as virtual-session hosts on Wayland, and they are now desktop operating systems for x86_64 and arm64: base software stacks (`ss-base-rhel10-*`, `ss-base-rocky10-*`, `ss-base-ubuntu2604-*`, seeded on upgrade in the regions with a vendor image), desktop image bakes, and the session and stack OS filters. Their bootstrap installs the GNOME desktop with Wayland left on, the `el10`/`ubuntu2604` DCV server, web viewer and session manager agent packages, and no Xdcv, DCV GL or X dummy driver; a Console session on them is refused. The image bake adds a `wayland` check (graphical target, GDM Wayland not disabled). EL10 desktops keep and version-lock the kernel their image boots (10.1 or 10.2, which have FSx for Lustre clients). Ubuntu 26.04 gets the FSx for Lustre client from the repository's new `resolute` suite; bakes move to and hold the kernel that suite has a module for, as on 24.04. Ubuntu 26.04 stays out of the compute `base_os` list (the pinned EFA installer has no build for it). RHEL 10 and Rocky Linux 10 are also accepted as the cluster `base_os` with the virtual desktop module (install and `upgrade-cluster`); the host-mode broker and connection gateway install their `el10` packages.
* **Base software stacks for new OSes**: the desktop controller seeds base stacks once per release and again whenever the base stack list changes, so a release candidate or a release that adds an OS creates its stacks on clusters that already seeded that version.
* **DCV 2026.0 desktops start their sessions**: RHEL 10, Rocky 10 and Ubuntu 26.04 desktops keep the DCV server's own service unit, which creates its runtime directories, so the session launcher starts and virtual sessions are created. Image bakes now fail when the session launcher does not start.
* **Image bakes on new base images**: Ubuntu builders refresh package lists before installing the AWS CLI's prerequisites, and a builder whose AWS CLI install or bootstrap download fails stops at once and says why instead of waiting out the 60-minute timeout. Kernel modules (DCV USB, NVIDIA) install the kernel-devel package for the running kernel, retrying while mirrors catch up, and fail naming both versions when it is not available.
* **Desktops on RHEL 10 and Rocky 10 are reachable**: the host firewall stays off on every image. fail2ban pulled in firewalld after the bootstrap had already checked for it, which blocked DCV's port.
* **Wayland desktops open as the owner**: RHEL 10, Rocky 10 and Ubuntu 26.04 sessions log the session owner into GNOME without a second password, as X11 desktops always have. Only the DCV session's owner is signed in, only on that session's remote display, and Active Directory remote-desktop policy still applies.
* **Wayland desktops lock like X11 desktops**: the owner is signed in automatically only on a desktop's first launch; after a reboot, stop/start or idle lock the normal password prompt applies.
* **Locked Wayland desktops show the lock screen**: GNOME blanks a locked screen to black, which also blanked the portal preview; a small session helper keeps the lock screen visible while locked, without unlocking or typing anything.
* **Desktop previews when a desktop is locked**: a preview that comes back black shows "Desktop locked for security. Preview unavailable. Connect to unlock." On Wayland desktops the lock screen helper checks the GNOME interface it relies on and turns itself off with a single warning if a future GNOME drops it, and an image bake only warns.
* **New desktops start clean**: RHEL 10, Rocky 10 and Ubuntu 26.04 desktops open in dark mode, skip the Ubuntu welcome and Pro windows, hide the desktop Home and Trash icons that landed mid-screen, and do not offer software updates to users, since desktop updates arrive through image rebakes. Ubuntu security updates keep running.
* **No crash dialog on new desktops**: image bakes clear crash reports left by the build (Ubuntu apport, EL abrt and core dumps), so a new desktop no longer opens with "a problem has occurred". Crash reporting stays on for users.
* **Wallpaper survives moving between desktops**: home folders are shared by all of a user's desktops, so a wallpaper chosen on one OS can be missing on another and showed a flat colour. Wayland desktops now fall back to their own default when the saved wallpaper file does not exist there, and keep it when it does.
* **Image bakes survive a slow package mirror**: package installs drop a mirror that stalls below 512 KB/s for 30 seconds and move to the next, with parallel downloads, instead of spending the whole bake on it. Installs are never interrupted mid-transaction.
* **No crash report from the first boot**: bootstrap reboots now wait for cloud-init to finish, so new Ubuntu desktops no longer start with a cloud-init crash report and its "a problem has occurred" dialog.
* **Each desktop OS keeps its own wallpaper**: home folders are shared by all of a user's desktops, so one OS's wallpaper setting showed a flat colour on the others. Wayland desktops now show their OS's stock light and dark wallpaper, locked; a missing file only costs a plain colour.
* **Optional parts never stop a host**: a failed DCV USB driver, NVIDIA driver (when not required), optional Lustre client or an apt index error no longer aborts a desktop or compute node bootstrap; the host comes up without that part and says so.
* **Clearer instance-type refusals**: a job refused for its instance type names the queue and the instance types it allows, and the job submission page shows the selected queue's allowed types.
* **Lighter desktop start and cost paths**: desktops reaching READY no longer scan the SSM command table, reports and the per-user cost listing bound their CloudWatch reads, and the CloudTrail backfill cannot stall on a refused page.
* **Dependencies**: AWS SDK, CDK, Vite 8, vite-plugin-pwa 2, Vitest 5 and refreshed Python locks.
* **Compute nodes that cannot finish setup say so**: an unbaked compute node with under 2 GiB of memory stops at once with idea:BootstrapStatus=insufficient-memory instead of hanging until the scheduler replaces it, and a bootstrap reboot that cannot complete tags reboot-failed.

## [26.10.5] - 2026-10-13

**Highlights for users**

* Jobs get the full CPU count of the node you asked for again; if you set `ncpus` yourself, it is kept.
* The web file browser lists, uploads, deletes and renames again.
* Ubuntu desktops launch again, and a desktop that fails to start can now be deleted.
* The login node (`ssh.<cluster>`) is a small ARM Linux box for ssh, rsync and qsub; it now has uv, rsync and git. Run heavier or x86-only tools (h5dump, lmstat) on a desktop.
* Desktops created before the 13 October move can submit jobs again after their next start.
* Your Completed jobs list no longer empties when the scheduler restarts.

* **File browser**: a folder that holds a symbolic link whose target is missing (for example `~/.vscode-server` pointing at a desktop's `/var/tmp`) lists again. The link is shown as a file; previously the whole folder came back empty.
* **Image bakes**: Linux desktop bakes on clusters with FSx for Lustre no longer fail their in-bake check on `crontab -l` after the Lustre reboot, and desktop and compute bakes check every expected mount point after `mount -a` instead of trusting its exit status, so an already-mounted Lustre file system no longer fails the bake and a missing mount still does. The first failure left clusters on their previous desktop images.
* **Ubuntu image kernels**: Ubuntu desktop bakes select and hold a kernel the FSx for Lustre repository publishes a module for, so a package upgrade cannot move the image to a kernel without one; the Lustre client is installed, and Lustre mounted and validated, after the reboot onto that kernel. An Ubuntu image whose kernel has no module failed every desktop with `lustre-module-missing`.
* **Scheduler name resolution**: the cluster's private DNS zone now stays in the resolver search path across the reboots a host performs during setup (systemd-resolved, NetworkManager and plain `resolv.conf` hosts). Compute nodes that rebooted for a kernel update never started their PBS service, so their job stayed queued; desktops lost the same entry.
* **Desktops after a scheduler move**: Linux desktops created before a scheduler moved to its stable name rewrite `PBS_SERVER` and the MoM client host from the current `scheduler.private_dns_name` the next time they reach READY, and restart PBS only when it changed. Previously `qsub` from such a desktop failed with "No route to host".
* **Release promotion read-back**: the image tag read-back after promotion compares the digest of the raw manifest, which works for a multi-architecture index. The `26.10.4` promotion wrote its tags correctly but reported a failure and never published the release page.
* **File browser uploads, deletes and renames**: an upload from the browser on a container cluster errored after the file was written and left it owned by root in the user's folder; the file is now created for the user before anything is written, and a name that already exists in any form, a link included, is skipped for the next free `name(n)`. Delete and rename work again on read-only files and on those earlier uploads: both need write permission on the folder, not on the file. Deletes of those files failed silently, with the error only in the server log.
* **AD computer cleanup**: the desktop controller and the scheduler retire a node's Active Directory computer object from containers again. Every delete request on a container cluster failed as an unknown instance and was redelivered until the queue gave up, leaving the objects behind. A container sender is now verified through ECS as a host is through EC2, and a request that cannot be verified is dropped.
* **Deleting a failed desktop**: a desktop whose host was released after a failed start can be deleted, and a second delete of the same desktop (two terminations racing, or a retry) is quiet. The delete returned GENERAL_ERROR and left the desktop in the list.
* **Job CPUs**: jobs get the CPUs of the node they pay for. On container clusters every job was queued with `ncpus=1` whatever the instance type, and an explicit `select` was rewritten down to 1. The scheduler now sizes `ncpus` itself when a job is submitted, from the queue's or the job's instance type (the smallest of several alternatives, cores or threads as `ht_support` or `enable_ht_support` says); an explicit `ncpus` is honoured and a chunk whose count cannot be determined is left as submitted. The `calculate_ncpus` hook that did the rewriting is removed from PBS on upgrade, on hosts and in containers. The efficiency report reads a `select` with instance type alternatives again.
* **Completed jobs**: the scheduler's job cache survives a scheduler container replacement. A restart emptied the Completed jobs list, lost finished jobs that were still to be indexed and dropped running jobs' host records. The cache stays on the container's local disk and a copy is kept on the scheduler's persistent volume, refreshed every minute when something changed and when the container stops; a new container starts from that copy, so at most the last minute is lost.
* **.ppk download**: the PuTTY key download works on container clusters, which carry no puttygen; IDEA writes the key itself, in the layout puttygen produced.
* **Scheduler start**: PBS hooks and license resources are applied on every scheduler start, so hook fixes reach existing clusters on upgrade and license-gated jobs run. A hook is reimported and enabled only when the release carries a different file, so a hook an administrator disabled stays disabled until a new version replaces it. A license entry that cannot be restored is logged and skipped rather than keeping the scheduler down, each license check runs from its own script, and declarations of licenses IDEA restored that have since left the table are removed (resources declared by hand stay); a license table that cannot be read leaves them all as they are. On container clusters the bastion gets no `qmgr` manager grant (administrators run `qmgr` from inside the scheduler task); grants of the host era to `root@ip-…` addresses are removed on start, since such an address can be reused by a desktop. The previous `pbs_environment` is kept as a dated copy before it is rewritten.
* **Cost reports**: a missing token denominator for AI project attribution is reported once per collection run, not once per user, project and day.
* **Login node**: the container login node (arm64 Amazon Linux 2023) carries `uv`, `rsync` and `git`, and runs `/apps/<cluster>/bastion-host/userdata_customizations.sh` at every start when the file exists, is owned by root and is writable by no one else (for at most two minutes; sshd starts regardless), so a site can add the tools its users expect. AL2023 packages no hdf5, so `h5dump` is not included.
* **Logging**: clusters log at INFO by default (`cluster.logging.default_log_level`, with a per-module override such as `scheduler.logging.default_log_level`; DEBUG stays available). The hourly scheduled-stop messages for deleted desktops are gone. When the Datadog agent is enabled, `ecs.datadog.logs_enabled` (default on) ships the IDEA containers' logs with source and service tags; CloudWatch logging is unchanged.
* **PBS logs**: the scheduler container archives and prunes PBS logs daily again.

## [26.10.4] - 2026-10-08

* **Windows image validation**: Windows bakes no longer fail on a read-only share such as Apps. The check runs as the desktop's machine account, which users never write as, so each share is now listed instead of written to. For a per-user path, a parent whose listing and existence checks are refused to SYSTEM passes as "not probed (refused to SYSTEM)"; a missing parent still fails. For other paths, a refused listing passes only when the server's share list or the parent folder shows the share or folder exists, because Windows refuses a missing share with the same error. Errors are no longer hidden behind a misleading "Could not find file".
* **ideactl release files**: the downloadable ideactl executables deploy every module. Bundled CDK assets ship at the paths CDK reads them from; the v26.10.3 executables stopped at the analytics stack with "Cannot find asset". Each release now synthesizes every module with the packaged executable on every platform and requires the result to match a build from source before publishing.
* **Image bakes and host setup**: package installs on RHEL, Rocky and Amazon Linux retry with a metadata refresh and backoff, then fall back to the newest consistent package set (`--nobest`) when a mirror publishes a package before its dependency. A package no repository carries still fails at once, existing per-distribution tolerances are unchanged, recovered attempts no longer fail the log checks, and a final failure stops desktop stages immediately or fails compute image checks before publication.
* **Release candidates**: a release is first published as a release candidate (`v<version>-rc.N`, image tag `<version>-rc.N`) and proven from those exact files. Merging to main releases the candidate's executables and image digest unchanged; with no candidate built from the merged source, nothing is released. An upgrade moves the control-plane image to the release image only after the registry confirms it exists, and otherwise stops before changing anything; a cluster running this release's candidate keeps it.

## [26.10.3] - 2026-10-07

* **Windows image validation**: a Windows share whose path is per user (`%UserName%`) is checked for reachability during the test launch instead of being written to. It previously failed every Windows bake on clusters with per-user home shares. Access denied counts as reachable; a missing path or network failure still fails.
* **Portal sessions**: returning to an idle portal tab no longer leaves it on "Destination unavailable" until a manual refresh. A lost single sign-on session signs in again through SSO automatically, which can discard a form or upload in progress. A temporary renewal failure is retried with the page kept as it was. If the session is lost again within a minute, the portal stops at the sign-in page instead of looping. An explicit sign-out stays signed out.
* **Upgrade re-runs**: re-running an upgrade after the previous run was interrupted waits for any stack CloudFormation is still updating, then continues, instead of failing with "can not be updated".
* **Docs**: Images now explains adding site software with bake hooks and how queues follow the managed image.

## [26.10.2] - 2026-10-06

* **Security**: PyJWT 2.15.0, urllib3 2.8.0, Mako 1.4.2 and multidict 6.9.1, for published advisories including a critical PyJWT one.
* **Job project**: a job submitted without a project runs under the first project on that queue you belong to, recorded in PBS for `qstat -f` and accounting. If project membership cannot be read, submission is rejected. If you belong to none of them, the error lists enabled queue projects or explains that none are configured. A project you cannot use lists the ones you can. Altering an existing job keeps its project and owner.
* **Job CPUs**: when a job asks for more CPUs than an instance has with hyper-threading off, the error names that instance's cores and says to use that many or turn hyper-threading on.
* **Windows image bakes**: a Windows desktop image builder launches without the cluster SSH key, so an ED25519 key pair no longer stops the bake. Windows desktops already launch without that key.
* **Base desktop images**: base desktop images require at least 20 GB; existing base stacks below that are raised on upgrade and retried on later ticks if housekeeping fails. Edits below 20 GB are rejected; valid edits saved while that raise is in progress are kept.
* **Image launches**: a desktop bake, including a custom build, uses the larger of the base stack minimum (20 GB when no size is given) and the base image root disk, and a compute bake uses the larger of 10 GB and the base image root disk. A desktop or job whose root is smaller than the image snapshot launches at the snapshot size. When the image size cannot be read, the launch fails and names the image.
* **Image customizations**: a bake or host with no userdata customizations script continues and logs that there are none. A script that is present and fails stops the bake; regular compute nodes and Linux desktops log a warning and continue.
* **Image customizations**: a site hook receives the cluster environment on a bake that does not reboot, so `IDEA_CLUSTER_HOME` is set when the hook runs.
* **DCV bake check**: the in-bake DCV check fails when `dcvserver` cannot load its libraries or a regular package payload file is missing; optional config and documentation files may be absent. Units remain disabled, which is how the image ships.
* **Image snapshot**: the controller stops the builder and creates the image without rebooting it, so cloud-init does not run the bake a second time. A desktop or compute node launched from the image still runs cloud-init.
* **RHEL 9 desktop bakes**: the nettle source the RHEL 9 x86_64 DCV install builds comes from ftp.gnu.org or one of two mirrors, checked against a pinned SHA-256, so an unreachable ftp.gnu.org no longer fails the bake.

## [26.10.1] - 2026-10-05

* **Images page**: the admin page is now Images, with a Managed images tab (one row per OS, architecture and GPU variant with status, checks, log link, Refresh and validate all / selected, Force rebake, Rebuild, Roll back, Pin) and a Custom images tab for project images the pipeline never touches
* **Desktop delete**: deleting desktops whose hosts are partly gone already terminates the rest instead of none of them; a session whose host could not be terminated stays listed as failed instead of disappearing while its instance keeps running
* **Image pipeline hygiene**: a bake resumed after a controller restart terminates its builder, the monthly check claims its month so it cannot run twice, and every cleanup sweep logs a one-line summary even when it deletes nothing
* **Security reports**: report security issues through the repository's private vulnerability reporting (Security tab) instead of email
* **Upgrade note**: desktop and compute builder images made before 26.10.1 carry no cluster tag, so the automatic cleanup never removes them; review and remove them once by hand after upgrading, keeping any a software stack, queue profile, launch template or the scheduler default still uses
* **Validated images**: desktop and compute images are rebuilt and validated after every upgrade, on a monthly check for newer vendor images, and from Refresh and validate on the Images page, and only an image that passed every check replaces the one in use.
* **Once a day per image**: an image already baked today (cluster time) is skipped by the monthly check, the upgrade trigger and Refresh and validate, which lists those rows as already updated today; an administrator can bake them again with Force rebake on a row or a selection.
* **Test-launch limits**: a test launch must reach Ready within 10 minutes on Linux and 15 minutes on Windows (ready_gate_seconds_linux and ready_gate_seconds_windows).
* **Rocky compute images**: the compute image bake drops slow Rocky mirrors like the hosts do, instead of running out its hour on one slow mirror.
* **Old builder images**: the image cleanup also removes this cluster's desktop and compute builder images the pipeline did not bake (builds made by 26.10.1 or later outside the pipeline; older builder images carry no cluster tag, see the upgrade note) once they are older than images.legacy_cleanup_min_age_days (30 by default, 0 keeps them) and no setting, queue, software stack, image row, instance or launch template names them, at most 20 per sweep and each one logged, with the snapshots no remaining image uses; images without this cluster's tag are never touched.
* **Image rollback and pins**: Roll back returns a row to its previous validated image and holds automatic updates, and a pinned row, software stack or queue profile is never moved.
* **Windows desktop images**: Windows Server 2019, 2022 and 2025 desktop images are baked, checked and generalized like the Linux ones.
* **Compute image canary**: a compute image is promoted only after a real job on a hidden queue lands on it, mounts every shared file system and exits cleanly.
* **Job submit checks**: a job is rejected at submit when its AMI does not exist or is not shared with the account, when none of its instance types is offered in its subnets' availability zones, and architecture or base_os rejections name the queues that fit; an AMI or offering that cannot be looked up is still allowed.
* **Stuck jobs**: a job whose nodes launched but never started it is held with a comment naming the cause and the qrls to retry, instead of retrying silently, and a pinned AMI that is deprecated or older than the queue default is noted in the job comment.
* **Reporting speed**: the report reads per-user cost heads with a filtered parallel scan, and cost generations are kept for an hour instead of a day, which took a production cost table from 138 MB toward a fraction of that.
* **Desktop efficiency**: Reporting and My costs show idle desktop hours and their cost by user and project, a coaching line and per-desktop hints, from the checks the idle stop already makes; a desktop without checks is left out rather than shown as zero.
* **Diagnostics**: a report source that cannot be read is logged instead of silently showing no data, a new cluster with no jobs or desktops yet shows empty reports without warnings, ideactl names the cluster from --values-file in its missing-configuration message, and quick-setup finishes a cluster with an internal portal load balancer instead of failing the endpoint check it cannot reach.
* **Scheduler IAM**: the scheduler's read-only describes and its compute image pipeline permissions move from its inline policy into two customer-managed policies (<cluster>-<region>-scheduler-read-only and -image-pipeline) on the scheduler host and task roles, keeping the inline policy under IAM's 10,240-byte limit that the image pipeline grants would otherwise exceed; a test now measures every role's policies at synthesis.
* **qdel on container clusters**: the bastion resolves the scheduler's short name, so qdel, qstat and qselect pipelines accept full job ids such as 1.scheduler instead of rejecting them as illegally formed.
* **Desktop list**: a new desktop no longer disappears and a terminated one no longer lingers until a page reload while the search index catches up.
* **Job spend**: Reporting, My costs, job tables and budgets price jobs at what was charged (on-demand or spot, plus job storage); the hypothetical reserved-instance discount is no longer subtracted, and the on-demand comparison is removed because real spot savings cannot be shown from the job record.
* **My desktops**: one primary button per desktop follows its state, the DCV client file is explained, and the schedule line says what will happen in cluster time.
* **My jobs**: submitted, runtime and cost columns, finished and failed statuses, owner hidden on your own jobs, and Write script as the primary action; the completed jobs CSV export follows the new columns.
* **Write script**: a queue reference lists each queue's architecture, operating system and default instance types (new Scheduler.ListQueues API), only #PBS -P is required, and check results are shown as the scheduler wrote them.
* **Desktops on a new cluster**: the DCV broker container registers the sign-in keys after the broker is up instead of before, so desktops on a freshly installed cluster leave Provisioning; clusters upgraded from host-based releases already had the registration.
* **Desktop kernels**: Amazon Linux 2023 and Ubuntu desktop hosts keep the kernel their image boots instead of switching to a pinned one, and stop with lustre-module-missing when the FSx for Lustre module is missing for that kernel; a failed kernel install on RHEL or Rocky stops with kernel-install-failed instead of rebooting into a mismatch; a desktop whose host stopped its bootstrap moves to Error within about a minute with a plain reason instead of waiting out the provisioning timeout.
* **Ubuntu 24.04 desktops**: the host keeps systemd-networkd during bootstrap instead of switching netplan to NetworkManager, which took the host offline and stopped its bootstrap before the desktop became ready.
* **Desktop bootstrap logs**: Linux and Windows desktop hosts send their bootstrap logs to CloudWatch (stream bootstrap_<instance id> in the dcv-host log group), with the agent started before the kernel step on Linux, and a desktop that fails while starting names that stream for administrators.
* **Rocky Linux downloads**: Rocky 8 and 9 desktop and compute hosts set dnf to download in parallel from the fastest mirror before their first package install.
* **Files and SSH access**: selection actions move into one Actions menu with dates and times and a Home crumb; SSH access gives one set of terminal steps for Linux, macOS and Windows, file copy commands, how to reach a job's node, and the bastion host name when bastion-host.ssh_hostname is set.

## [26.10.0] - 2026-10-01

* **Reporting and My costs**: job efficiency leads both pages: the spend that paid for unused cores, CPU, memory and walltime efficiency, unused core-hours and their cost, and per-job hints to lower a core or memory request. Memory is measured against the request, or against the job's own instance when it requested none (single-job capacity with one instance size only). Reporting readers can filter every view and export to one user. Reporting's total and spend tiles use recorded costs including desktop disks and AI, so they match My costs. One job table sorts by cost or unused cores, a Breakdown view switches between users and projects, daily cost is a stacked area chart, system accounts group as System, and expired reports refetch from the server's error instead of the browser clock. Money is rounded to four places and other numbers to two in the API.
* **Landing page**: the Home dashboard is removed and My costs is the default landing page; a personal landing-page preference, then the cluster default, still wins, and a saved Home preference opens My costs. My costs is the Reporting view scoped to the signed-in user, and the header cost ticker opens it.
* **Upgrades**: completion verification no longer fails when the desktop controller records the release it seeded base software stacks for during the upgrade, which every version change did.
* **Directory service**: an expired AWS Managed Microsoft AD admin password (bind error 532 or 773) is reset through the Directory Service API under the existing lock instead of failing every directory join; the new password is written to its secret and picked up without a restart, and a rejected password with any other code never triggers a reset.

## [26.09.5] - 2026-09-29

* **Shared storage costs**: estimate daily costs from storage rates without cost-allocation tags, retain complete ONTAP quota shares and tier footprints, and count absent users as zero when a default user quota rule exists. Historical days without dated shares remain missing; a process that has not collected every target keeps the saved usage snapshot. Storage prices are matched to exactly one product with the expected unit (EFS Infrequent Access and Archive list request products next to the storage product, One Zone file systems use their own classes), a second-generation ONTAP capacity pool is priced with the pool product the price list publishes under the first-generation name, and the stored month carries each file system's measured bytes so the administrator's Costs by user shows storage GB. Storage rates match exactly one price per unit (EFS Infrequent Access, Archive and One Zone classes), a second-generation ONTAP capacity pool prices with its published pool product, and the stored month carries each file system's share so Costs by user shows storage GB.
* **Host Node.js**: desktops and compute hosts install Node 26.8.2 with npm 11.19.1, matching the control-plane toolchain.
* **Background tasks**: terminal task failures show with their message and time on users, groups and projects, and clear when the same task succeeds.
* **Virtual desktop instance types**: administrators can grant per-user instance type exceptions without changing the global allow list; the deny list still takes precedence.
* **Network-preserving upgrades**: pre-deploy checks refuse removal of VPCs, subnets, gateways, routes, route tables and Elastic IPs; their associations and VPC endpoints are not retained.
* **Desktop images**: each release seeds its base software stacks once at controller startup (a stack an administrator deleted stays deleted until the next release, and a seeding failure does not stop the controller), and the image page lists every supported OS and architecture for building even when its stack is missing or disabled.
* **API tokens**: users can create expiring, revocable automation tokens with live user permissions, hashed storage, and account-page management; a token cannot create or revoke tokens, only a signed-in user can.
* **Job visibility**: show scheduler status reasons and retained completion dispositions, preserve system deletions and owner cancellations, display completed-job savings and budget impact, distinguish unavailable pricing, and show blocked queue usage.
* **Settings**: the administrator Settings page consolidates 267 cards into 32 across 12 groups with curated labels, one badge per card, a single schedule table and a single notification table, merged AI access settings, read-only install-time values and package pins, and Costs by user explains how to enable storage costs; reconciliation preview and apply run on demand even when scheduling is off; the API refuses read-only and hidden rows (the service autoscaling blocks included), and group names, IAM policy rows and every directory service row accept administrators only; the sudo group name takes a plain group name; the desktop schedule saves only the days and hours that changed, blank list rows are dropped, and the two scheduler IAM policy rows no stack reads are hidden.
* **Reporting**: an additive operations-lead role (administrators and managers included) unlocks a read-only Reporting section with period tiles, per-user and per-project tables and CSV export built from stored cost, job and desktop records; the job index is read for the selected period only. Managers now see per-user desktop and AI spend through Reporting.
* **GPU desktops**: add g7 and g7e driver mappings and refresh the default desktop instance-family allow list.
* **Container control plane only**: new deployments require the container control plane, the inactive `migrate` command is removed, and container bastions no longer publish unused host bootstrap packages; existing host clusters continue to upgrade with `upgrade-cluster --drain`.

### **🐛 Bug Fixes**
* **Routine upgrades**: advance release repository images automatically and update template-marked defaults without drift acceptance; rows written from the portal or the command line keep their values and markers across upgrades (the settings writer itself skips them on a template overwrite), and only rows with no marker still require drift acceptance.
* **Upgrade stack cleanup**: `upgrade-cluster` waits up to four hours for stack cleanup, reports progress every five minutes, and continues when a stack is still deleting replaced resources at the deadline because the update itself is complete.
* **Scheduler node cleanup**: job nodes that remain down or unknown beyond the configured timeout are reclaimed once they hold no jobs; keep-forever nodes without idle termination remain exempt.
* **Desktop kernel boot selection**: a kernel series such as 6.1 no longer matches 6.12 when selecting or checking the boot kernel; Rocky Linux and Red Hat family desktop hosts boot the kernel installed during bootstrap instead of returning to an older image default; a host that still comes back on the old kernel stops after one reboot and reports a clear session error.
* **Stopped desktop costs**: deleting a legacy stopped desktop no longer bills its inactive time as running, and uncertain historical stop times are marked as estimates.
* **OpenSearch upgrades**: `upgrade-cluster` keeps the current analytics data node type while a service software update is available or pending, and names the update to apply first.
* **Controller commands**: the virtual desktop controller installs PrettyTable so its command entry point loads.
* **Timestamps**: the SDK's current time and epoch conversions are true UTC on hosts with a non-UTC timezone, so idle stops and log timestamps no longer drift.
* **Analytics**: one failed delivery no longer stops the buffer flush loop; the failure is logged with the entry count and the next flush retries.
* **Job placement**: single-node jobs never carry a placement group, so they keep every configured subnet; multi-node placement groups, requested or defaulted by the queue profile, collapse to one Availability Zone.
* **GPU fallback lists**: a job whose instance types mix AMD and NVIDIA GPUs is rejected at submission with both vendors named.
* **Idle badge**: desktops show the idle-stop badge only on days whose schedule runs the idle check.
* **Bedrock usage reconciliation**: usage rows keep their attribution mapping and survive a partial project teardown; deletion is limited to projects resolvable in the same run.
* **Submit job**: the large-job confirmation uses the shared confirm dialog; test fakes drop write-only recorders and unused options.
* **Finished jobs**: a job leaves the active cache as soon as its completion record is stored; the job index write is retried from the stored record on later cycles, one rejected document no longer holds back the others, and nodes are reclaimed while the index is unavailable.
* **Administrator deletions**: a job an administrator deletes is recorded as deleted by an administrator, not cancelled by the owner.
* **Desktop updates**: renaming or scheduling a desktop no longer re-checks its current instance type, so desktops on a type that is no longer allowed can still be edited.
* **Desktop list**: a terminated desktop leaves the list at the next refresh; the page no longer keeps a desktop the controller stopped listing until a full reload.
* **Container hosts join the directory**: the ECS host pool joins Active Directory or OpenLDAP after registration through the compute-node automation, so NFSv4 owner names on the shared homes map on every host and container (unjoined hosts presented every owner as `nobody`, and the bastion's strict modes refused every `authorized_keys` file); the bastion is placed only on joined hosts, terminated hosts have their computer objects removed, and `upgrade-cluster --refresh-hosts` replaces the host group when a host runs an older launch template (new hosts first, managed draining moves the tasks) before waiting for every host to join and deploying the bastion; without the flag the upgrade stops and names the hosts that cannot join. Password logins in the bastion use a file-based Kerberos cache, and the portal writes `authorized_keys` with mode 0600.
* **Home ownership converges to the account**: the accounts reconcile pass fixes a home directory, `.ssh` and key files left on a stale uid or gid by an earlier incarnation of the account, queues a background repair of the rest of the tree (only entries on the stale id), and reports the counts; `Accounts.RepairHomeOwnership` runs it on demand with a dry run.
* **VPC endpoints on new VPCs**: a new install with VPC endpoints renders its endpoint lists again instead of failing `config generate`; an existing cluster keeps the endpoints it has.
* **Configuration generation**: `config generate --values-file` adds `enable_ecs: true` to a values file that predates the container control plane only when the cluster does not exist yet; an existing cluster keeps the control plane it runs.

## [26.09.4] - 2026-09-24

* **Cost header**: administrators can enable a compact cached WTD, MTD, QTD or YTD personal cost total beside the signed-in user's name, with its as-of time and a link to My costs.
* **Landing page and Home**: administrators can choose the portal's default landing destination, users can override it for their own account, and Home now independently loads the cost billboard, recent jobs and desktops, and quick links instead of static marketing content.
* **Custom images**: rename Job images to Custom images across administrator navigation, page titles and guides to reflect job and desktop image building.
* **Health**: hide an empty Infrastructure hosts section on container clusters; host clusters retain their existing view.
* **Live services**: Desktop services and Job service use a fixed-width role-first table with full service names, multi-tag images, digests and task health in popovers, plus rollout indicators and relative deployment times.

* **Metrics history**: administrators can backfill native job and cost metrics through the Datadog HTTP API.
* **Personal storage**: Home and My costs now share durable calendar-month estimates for completed-job compute, desktop time, provisioned desktop disks, dated shared-storage allocation, and daily token-apportioned AI. A leader-only collector publishes every user's five facets and daily series at startup and every 15 minutes to a dedicated table; personal reads and the MTD ticker use stored generations. Compact comparison charts, coverage badges, missing-day notes, collecting estimates and deduplicated refresh requests keep unknown costs explicit and visible amounts stable. My costs groups folder usage and quotas separately from calculation rules. Files retains folder deletion with size and age details and exact folder-name confirmation; large scans return partial results and usage is cached for one hour.
* **Portal navigation**: user destinations and administrative task tabs retain existing route aliases and per-view access filters, align page and breadcrumb names, give My jobs actions their own leaves, preserve configured report titles, and refresh related Settings, storage, Files, help, and guide copy.
* **Settings administration**: frequently used groups lead the navigation and rarely changed groups sit under Advanced; sections use key-value view mode with one Edit/Save/Cancel cycle at a time, only restart and upgrade badges remain, and search uses a Setting/Group/Key results table.
* **Costs by user**: adds shared-storage cost and GB columns, keeps AI totals, sorts by Total, and opens the five-facet personal cost view with project AI spend in a split panel; the separate AI navigation tab is removed.
* **Portal polish**: SSH access and the Files transfer help use Cloudscape steps, copy buttons and text content; the Files toolbar keeps the same buttons whatever is selected; queue status, empty states, confirmations and help panels drop hand-styled markup for Cloudscape primitives, and the portal lint now rejects presentational HTML outside TextContent.
* **Dependencies**: the portal moves to Font Awesome 7, xterm 6, Uppy 6, react-router 7 and Vitest 4; the build, image and tool run on Node 26.8.2; grouped minor and patch updates across the tool, portal and Python packages.

### **🐛 Bug Fixes**
* **Upgrades survive a flaky network**: AWS calls retry transient network failures for about two and a half minutes with growing backoff (1, 2, 4, 8, 16 s, then 20 s), and a CDK deploy that fails on a network error is run again with the same backoff; other failures still stop at once. Container services may replace one of two replicas before its successor starts, so a rollout no longer waits on a host with spare memory.
* **No more surprise password prompts**: Amazon Linux and Red Hat family desktops stop asking for your password through GNOME Online Accounts, and Online Accounts keeps working, the same way it already does on Ubuntu desktops. New desktops get it from the start; running desktops pick it up within a few hours and apply it at your next log out and back in.
* **Files is back**: on container clusters, Files could not open your home folder. It now browses, uploads and downloads as before, shows how much space each folder takes and how long since anything in it changed, and lets you delete a folder you no longer need after you type its name to confirm.
* **Post-quantum SSH key exchange**: existing Linux desktops receive the sshd drop-in after READY, off the boot path.
* **Account reconciliation**: the admin page opens with saved table values, applies saves immediately, and shows the next run and last result. The main view has an on/off switch and dry-run/apply buttons; optional settings are under Advanced. Users deleted before their first scan are treated as missing after email and username lookups. Individual read errors leave those users unchanged while successful reads can still apply; errors above the cap or an unreachable directory refuse the run.
* **Rolling upgrades don't drop replicas anymore**: new tasks come up and pass a real app health check before old ones drain, so the portal, controller, broker and gateway stay at full strength through an image upgrade. A surge that doesn't fit on the three hosts borrows a fourth for the length of the deploy and gives it back. Global settings are updated in place instead of deleted and rewritten, and leftovers are cleared after the last stack. The scheduler is still a single task by design; expect job submission to pause for about a minute and a half while it swaps (87 s measured on dev)
* **Borrowed container hosts are returned**: the upgrade drains the host it added beyond the group minimum once every service has rolled, and `return-hosts` does the same on demand.
* **Image row follows the release**: `upgrade-cluster` moves `ecs.image` to the new release tag when it names the release repository at an older tag; a private-registry, digest-qualified or build-tagged image stays as set.
* **Portal outage on a container-to-container upgrade**: `upgrade-cluster` held the `ecs` module-set row for the whole run on a cluster whose cluster-manager already resolves the container module, so every portal page answered 500 until the last stack finished. The row is held only for a cluster-manager from before 26.09.1
* **Native cost and job metrics count once**: collector points carry no container tags and the outbox retires a point after it is sent, job points are stamped with the job's end time, unpriced jobs count as `job.price_unavailable` instead of `job.cost`, and job points carry `state` and both `cluster` and `idea_cluster`.


## [26.09.3] - 2026-09-18

**Upgrade Instructions:**
* Clusters on 26.09.1 or 26.09.2 upgrade with `upgrade-cluster` (no `--drain`, no `--allow-replacement`). On a cluster with `enable_ecs: true` the bastion host moves from an instance to an ECS service behind a Network Load Balancer: its public address and SSH host fingerprint change once, then stay fixed across every future replacement. The account needs Elastic IP quota for one address per public subnet; check `aws service-quotas get-service-quota --service-code ec2 --quota-code L-0263D0A3` before the window. Users with the old bastion address or fingerprint pinned update them once
```bash
./idea-admin.sh upgrade-cluster --aws-region $IDEA_AWS_REGION --cluster-name $IDEA_CLUSTER_NAME
```

### **✨ New Features**
* **Container bastion**: With `enable_ecs: true`, the existing bastion stack runs SSH tasks on the shared ECS host pool behind a dedicated TCP Network Load Balancer. Public subnets receive fixed Elastic IPs; private clusters use an internal load balancer. SSH host keys persist in Secrets Manager, directory authentication and shared home directories carry over, and the cutover no longer needs a bastion instance replacement override. The first move changes the address and fingerprint; later task replacements preserve both, although active sessions must reconnect. Host clusters keep their existing deployment shape.

### **🔧 Improvements**
* **Container builds**: OpenPBS compiles in a cached stage of `idea-control-plane`, the only published image. Release builds smoke-test OpenPBS and ideactl in that image before promoting its exact digest to the version tags and `latest`

### **🐛 Bug Fixes**
* **Upgrade read-back**: The completion verification reads each deployed stack's template and accepts rows the stack no longer publishes (the metrics stack drops `metrics.cloudwatch.dashboard_arn` once the provider is DogStatsD), instead of stopping a finished upgrade at the read-back
* **Termination protection warning**: A run that stops after deployment names only instances that still exist, not the ones the deployment replaced
* **Post-quantum SSH key exchange**: The bastion, Linux desktops and compute nodes offer `mlkem768x25519-sha256` and `sntrup761x25519-sha512` first; the RHEL-family crypto policy pinned a list without them, so OpenSSH 10 clients warned on every connection

## [26.09.2] - 2026-09-18

**Upgrade Instructions:**
* A hotfix to the container control plane release. Clusters on 26.09.1 or 26.09.0 upgrade with the same `upgrade-cluster` run as before; a cluster moving to containers with Datadog metrics no longer needs a private copy of the agent image or a `config set` before the run
```bash
./idea-admin.sh upgrade-cluster --aws-region $IDEA_AWS_REGION --cluster-name $IDEA_CLUSTER_NAME --drain
```

### **🐛 Bug Fixes**
* **Datadog agent image**: The host-pool daemon and the cost-only collector run Datadog's official image from Datadog's public ECR gallery, pinned by digest to agent 7.83.2, instead of requiring a copy in a private ECR repository of every account. `datadog_agent_image` (values) and `--agent-image` (cost collector) are now optional overrides and accept any digest-pinned image reference at the operator's own risk; a tag is still refused because the agent holds the host's Docker socket
* **Metrics provider cutover in one run**: With `metrics_provider: dogstatsd` in `values.yml`, `upgrade-cluster` writes `metrics.provider` and `metrics.dogstatsd.url` after Phase 3 instead of leaving them on the previous provider through the add-only sync; the preview lists both under `PROVIDER_CUTOVER` and they never count as operator drift. The runbook's separate `config set` step and the five-row container path are gone
([Move the control plane to containers](https://docs.idea-hpc.com/first-time-users/cluster-operations/update-idea-cluster/ecs-control-plane))

## [26.09.1] - 2026-09-17

**Upgrade Instructions:**
* Clusters on 25.11.0 or newer upgrade directly in one run of `upgrade-cluster`. Below 26.09.0, the read-only historical plan requires complete module coverage, global replacement, full settings sync, interval-key migration, AMI/settings updates and all deployed modules; completion requires settings and version readback
* The administrator is now `ideactl`, a Node tool that `idea-admin.sh` runs inside the `idea-control-plane` image, or from source with `IDEA_DEV_MODE=true`. Every command keeps its name and flags; `patch` is removed (see the updated documentation)
* Existing clusters opt in to containers; the interactive installer initializes new clusters with `enable_ecs: true`. For an existing cluster: set `enable_ecs: true` in `values.yml` and run `upgrade-cluster --drain` once. Without it the upgrade redeploys the host shape as before
* Before turning containers on: the account's `awsvpcTrunking` ECS setting must be enabled, `ecs.hosts.instance_type` (default `m7g.large`) must be offered in the cluster's subnets, and, for this historical release, a GovCloud cluster needs the image pushed to a repository in its account with `ecs.image` pointing at it (26.11.1 defaults fresh installs and upgrades to the public release repository; an explicit `ecs.image_repositories.aws-us-gov` overrides that fallback)
* The move makes the cluster manager, the scheduler, and the virtual desktop controller, DCV broker and DCV connection gateway ECS services on a Graviton host pool. Job submission is closed for the run and the host scheduler is drained first; job ids start again from zero, once; the portal is unavailable for a few minutes while the cluster-manager stack cuts over; the bastion host is recreated once, with a new public address
* Every Lambda handler is now Node 22. The self-signed certificate custom resources remain in the templates as retained no-ops and the solution-metrics function is neutered; both are removed in the next release
```bash
./idea-admin.sh upgrade-cluster --aws-region $IDEA_AWS_REGION --cluster-name $IDEA_CLUSTER_NAME --drain
```
([Move the control plane to containers](https://docs.idea-hpc.com/first-time-users/cluster-operations/update-idea-cluster/ecs-control-plane))

### **✨ New Features**
* **Cost-only deployment**: `ideactl cost-collector deploy|destroy` runs account spend collection and a Datadog sidecar in one Fargate task in a commercial billing account, including bills for GovCloud clusters, without cluster settings tables
* **Container Control Plane**: The control plane modules run as ECS services on a small Graviton host pool instead of one host each, from a single `idea-control-plane` image, on clusters with `enable_ecs: true`
* **Rolling Upgrades**: Point `ecs.image` at a new release and run `upgrade-cluster`; most services roll behind their load balancer; the scheduler stops before its replacement starts, briefly interrupting submissions and its API while running jobs are designed to survive, and desktop connections may reconnect through the gateway
* **ideactl**: The administrator is a TypeScript tool with the same commands as before; it synthesizes the same CloudFormation templates as the Python administrator, checked by a parity gate against the deployed templates of real clusters
* **Change-Set Guard**: Every deploy creates a change set and reads it before executing; definite replacements of any resource, conditional stateful replacements, stateful removals and unrecognized custom-resource removals are refused and named. Deliberate exceptions require a reviewed `deploy --upgrade --allow-replacement <logical-id>`; `upgrade-cluster` has no such flag. Task definition revisions and the two retired custom resources are allowed by name
* **Scheduler Cutover Gate**: `upgrade-cluster` reads the host scheduler's PBS job inventory over Systems Manager before the container cutover and refuses a non-empty one; `--drain` closes submission through the maintenance flag, waits, upgrades and reopens; `--drain-timeout-minutes` and `--skip-drain-check`
* **Proof Matrix**: `tools/e2e/proof-matrix.ts` proves a running cluster with ten non-metrics checks plus `metrics-sink`: desktop end to end, `desktop-stream`, desktop SSH through the bastion, gateway and broker task replacement, scheduler replacement and image upgrade with a witnessed job, job burst, API load and gateway load
* **Offline Upgrade Rehearsal**: `tools/parity/upgrade-dry-run.ts` replays `upgrade-cluster` against a captured cluster and lists every write it would make, without touching an account
* **Datadog Metrics**: `metrics_provider: dogstatsd` sends the modules' metrics, including per-job cost, duration and CPU efficiency from the scheduler, to a Datadog agent over DogStatsD; on a container cluster `datadog_api_key_secret_arn` and `datadog_agent_image` in `values.yml` run the agent as a daemon on every host from a digest-pinned image in the account's ECR, with the key read from Secrets Manager
* **Per-Job Cost Detail**: `idea.job.detail.cost` tags each completed job with `job_id`, `job_uid` and `instance_type` for dashboard drill-down; disabled on CloudWatch to avoid a separate metric charge for every job
* **Spend Metrics**: The cluster-manager publishes Cost Explorer spend as `idea.cost.*` by module, project, owner, service and storage usage type, rereading a trailing window to replace revised daily totals; enable with `cluster-manager.metrics.cost.enabled`, off by default
* **Storage Metrics**: The cluster-manager publishes FSx for NetApp ONTAP quota and volume gauges as `idea.storage.*` per user, volume and tier using read-only credentials stored in Secrets Manager; enable with `cluster-manager.metrics.storage.enabled`, off by default

### **🔧 Improvements**
* **Release files**: Self-contained ideactl for macOS arm64, Linux arm64 and x64, and unsigned Windows x64, with native offline smoke tests and release checksums
* Ubuntu desktop hosts now install the kernel the FSx for Lustre modules are built for, so /lustre mounts again
* **Upgrades**: The scheduler's DNS record is retained with a policy-only stack update before the container cutover, so the container scheduler takes the name over without CloudFormation deleting it; the container module's module-set registration is held until the last stack deploys, so the running portal keeps working through the upgrade
* **Deploys**: A bootstrap archive is named by its rendered content, so a host whose bootstrap did not change is left alone by an image-only upgrade; a change set that replaces a termination-protected instance clears the protection first, so the old instance is deleted rather than left running unreferenced
* **Dependencies**: aws-cdk-lib 2.269, CDK CLI 2.1141, AWS SDK 3.1133, TypeScript 7, cdk-nag 3 and js-yaml 5; an unacknowledged cdk-nag finding fails synthesis when scanning is enabled; the wrapper defaults scanning off, so set `IDEA_ADMIN_ENABLE_CDK_NAG_SCAN=true` to enable it
* **Documentation**: A runbook for the move to containers, the module code update page rewritten for the deploy paths, and the new `upgrade-cluster` flags
* **Metrics Delivery Check**: The proof matrix can query Datadog for the cluster's `idea.api_invocations` over the last fifteen minutes; it reports the check as not run when API credentials are absent

### **🐛 Bug Fixes**
* **Account Reconciliation**: Optional AD, Cognito and Okta account checks share an administrator dry-run API and periodic service with a bulk-disable cap. Disabled users have desktop schedules cleared and sessions stopped; queued jobs are removed and new submissions refused, while running jobs finish.
* **Metrics Agent Startup**: The host daemon uses the EC2 launch type without a capacity provider strategy, so ECS accepts the service
* **Metrics Socket**: The agent listens on the shared DogStatsD socket used by container tasks and enables origin detection for container tags
* **Collector Replicas**: A shared checkpoint lets one replica publish per interval, and collector points use the cluster name as their host to prevent duplicate totals across hosts
* **Collector Providers**: Spend collection runs only on DogStatsD, and storage collection on DogStatsD or CloudWatch, so each uses a provider that supports its metric semantics
* **Spend Corrections**: Zero spend rows replace earlier nonzero values when Cost Explorer revises a daily total
* **Container Storage Mounts**: Hosts mount ONTAP, OpenZFS and Lustre with configured volume paths and mount options, install the Lustre client when needed, respect node scope and stop before joining ECS if a mount fails
* **Scheduler Logs**: Log sidecars follow date-named files and rescan for new files, starting existing files at their end to avoid replaying old logs
* **Scheduler Hostname**: The scheduler task, settings and DNS record use the configured module hostname
* **Secret Decryption**: Execution roles receive `kms:Decrypt` scoped to the configured customer-managed key so ECS can resolve injected secrets
* **Termination Protection**: Upgrades save each instance's protection baseline before clearing it, allowing a later run to restore protection after a failed upgrade
* **Retained Resource Guard**: The change-set guard allows retained removals only for Route 53 record sets used in DNS handover; retained storage removals still require explicit permission
* **Deploy Exit Status**: `deploy` exits nonzero when the requested modules are already deployed, so scripts can detect that no deployment ran

### **🗑️ Removed**
* The Python administrator (`source/idea/idea-administrator`), its container image and build, the Python Lambda toolchain, and `idea-admin.sh patch`

## [26.09.0] - 2026-09-04

**Upgrade Instructions:**
* Configuration and code release on top of 26.08.0. Redeploy all modules; there are no base OS, AMI map or schema changes
* New optional settings, all default off or empty: `cluster.network.preferred_subnet_id`, `virtual-desktop-controller.dcv_session.first_boot_dnf_update`, `cluster-manager.maintenance.{enabled,message,ends_at}`
* The cluster-manager role gains `pricing:GetProducts`, so redeploy cluster-manager for desktop hours to price
* `upgrade-cluster` gains `--disable-eol-stacks-in-use`, and `idea-admin.sh` gains `IDEA_ADMIN_NO_TTY` for unattended runs
* `upgrade-cluster` moves module hosts still on the `m6i.large` default to `m7i.large` at their next instance replacement, and the analytics data nodes from `m5.large.search` to `m7g.large.search` as an OpenSearch blue/green deployment of about 30 minutes with no downtime; any other stored value is kept
* The DCV broker DynamoDB tables move to on demand billing when the virtual-desktop-controller starts and when a broker boots; set `virtual-desktop-controller.dcv_broker.dynamodb_table.on_demand` to false to keep provisioned capacity
```bash
./idea-admin.sh upgrade-cluster --aws-region $IDEA_AWS_REGION --cluster-name $IDEA_CLUSTER_NAME
```
([Upgrade Documentation](https://docs.idea-hpc.com/first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster))

### **✨ New Features**
* **My Costs**: Home > My Costs shows each user their own trailing 30 day AI, job and desktop costs, with every figure marked as an estimate
* **User Costs**: Cluster Management > User Costs lists every user with a measured cost in the window and drills into any one of them
* **AI Usage Page**: Cluster Management > AI Usage lists every Bedrock project over the trailing 30 days, and breaks the selected project down per model and per user
* **Custom AMIs**: Scale-Out Computing > Custom AMIs lists the compute and desktop images the cluster launches from with the last build per base OS, and builds new ones from the portal
* **Desktop Image Build**: `ideactl build-desktop-image` builds a DCV host image per base OS, so desktops provision in minutes rather than about 15
* **Refresh Base Stack AMIs**: Administrators can refresh the base software stack AMIs from the portal, all base stacks or a selection, with per-stack results
* **Maintenance Banner**: `cluster-manager.maintenance.enabled`, `.message` and `.ends_at` put a warning banner on every portal page and make the scheduler refuse job submissions with the same message, with no redeploy
* **AZ Preference**: Jobs and desktops without an explicit subnet prefer `cluster.network.preferred_subnet_id` and keep the other subnets as capacity fallback
* **Desktop Updates**: Opt-in first-boot `dnf update` for RHEL, Rocky Linux and Amazon Linux 2023 desktops
* **Non-Interactive Admin**: `IDEA_ADMIN_NO_TTY=true ./idea-admin.sh <cmd> --force` runs fully unattended
* **End-of-Life Stacks**: `upgrade-cluster --disable-eol-stacks-in-use` disables the blocking end-of-life software stacks and continues instead of aborting the upgrade
* **Bedrock**: A failed reconcile records an error state on the project instead of passing unnoticed

### **🔧 Improvements**
* **AI Usage**: The Projects page column reports the trailing 30 days rather than the calendar month, so a project used late in the previous month no longer reads as unused on the first; aggregation runs every 15 minutes and project budgets stay on the calendar month through AWS Budgets
* **Upgrades**: `upgrade-cluster` restores a missing `values.yml` from the cluster bucket and saves it back after a successful upgrade
* **Instance Types**: The defaults move to the most current instance type of the same architecture that every configured region offers. Module hosts go from `m6i.large` to `m7i.large`, the compute node image builder and the `compute` queue profile from `c5.large` to `c7i.large`, the arm64 image builder from `m6g.large` to `m8g.large`, the desktop image builder from `m6i.large` to `m7i.large`, and the demo application form from the `m5` sizes to `m7i`. `m7i.large` and `c7i.large` are each offered in all 28 of the 29 regions in `region_ami_config.yml` that can be checked, where `m8i.large` and `c6i.large` are each missing from several; the twenty-ninth, me-south-1, is an opt-in region that could not be queried. New clusters install on these, and new jobs, desktops and image builds pick them up straight away. Module host types are stored settings and the settings sync is add-only, so `upgrade-cluster` moves a host still on the `m6i.large` default to `m7i.large` after checking that the region offers it, which the host runs when its instance is next replaced; any other stored type is one you chose and is kept, and an unreadable offering list leaves every host alone
* **Analytics**: New clusters place the OpenSearch data nodes on `m7g.large.search`, a Graviton type with the same 2 vCPU and 8 GiB as the `m5.large.search` it replaces, listed in the commercial, GovCloud and China partitions. `upgrade-cluster` moves a cluster still on `m5.large.search` when the region offers the new type for the domain engine version, which OpenSearch Service applies as a blue/green deployment with no downtime, and keeps any other type the operator chose. On the current price list it saves about 0.007 USD per instance hour in us-east-1 (0.135 against 0.142) and about 0.007 USD in each GovCloud region (0.17065 against 0.178), roughly 0.014 USD per hour for the two node default, and it lists below the old type in cn-north-1 and cn-northwest-1 as well
* **Config**: Empty list values are stored as empty lists instead of DynamoDB NULL
* **DynamoDB Cost**: The DCV broker tables are moved to on demand billing in place of the five read and five write units each was provisioned with, which the broker never came close to using; the switch runs at virtual-desktop-controller start and on every broker boot, because a rolling update can hand the boot event to a controller task still draining on the previous release, and the autoscaling policies that held that floor are no longer applied
* **Admin Image**: Ships `awscrt` so `aws login` credential profiles work, and pins `greenlet` in the lock file
* **Tests**: Added the missing coverage for architecture-mismatch validation, for EC2 lookup failure tolerance and queue profile save rejection
* **CI**: The build fails when the admin wrapper revision does not match `IDEA_VERSION.txt`
* **Release Publishing**: The workflow runs again, with the AWS CLI installer unpacked outside the checkout so the secret scan no longer walks the 25,000 files it left in the workspace; the published repository is named by a new `image_name` input that a dispatch from a branch other than `main` has to set
* **Docs**: New administrator guide for enabling Amazon Bedrock, plus link and package list fixes

### **🐛 Bug Fixes**
* **AI Usage**: Usage aggregation no longer deletes stored rows when the model invocation log query returns nothing, so a missing or recreated log group cannot wipe every project's recorded usage in the lookback window
* **Upgrades**: `upgrade-cluster` without `--base-os` keeps the base OS the cluster already runs instead of defaulting to Amazon Linux 2023, which with `--force` redeployed every module onto a different OS without a prompt; the upgrade refuses to start when the current value cannot be read
* **Compute Images**: `upgrade-cluster` keeps the compute image the cluster runs when it was built from the Custom AMIs page and is newer than the release image, instead of resetting `scheduler.compute_node_ami` to the stock AMI on every upgrade; an older built image is still replaced and the run says so
* **Credentials**: SSO profiles no longer send the admin CLI into infinite recursion, and an initialization failure reports the underlying error
* **Software Stacks**: The controller reconciles the search index against DynamoDB at startup, so a deletion made outside the portal cannot leave a stack listed; `update-base-stacks` Rocky Linux patterns now match RESF image names
* **Provisioning**: A failed compute stack costs one retry rather than two, a stack that cannot be deleted still counts each cycle so the retry cap holds the job with a visible reason, and controller sweeps resume where they stopped instead of rescanning the same page
* **Desktops**: The Ubuntu first-boot upgrade runs noninteractively, so a debconf prompt cannot hang provisioning
* **Desktop Events**: One failing event no longer blocks the controller queue: a message whose handler keeps failing is dropped after `virtual-desktop-controller.events.max_receive_count` receives, 3 by default, with its id, event type and session logged. A scheduled stop no longer fails for a host that never registered with SSM
* **Web Portal**: The API invoker honors its timeout option instead of a fixed 11 minutes
* **API**: Application tokens carrying the right module scope are accepted by the virtual desktop admin and DCV broker APIs; session material and username-coupled namespaces stay admin-user only
* **File Browser**: The header checkbox and Ctrl+A select every entry in the directory listing rather than the current page, the header count reads "N of M selected", and Escape clears the selection
* **Costs outside the commercial partition**: Instance hours are priced from the public AWS price list files when the Pricing API is unreachable, so desktop and job costs are no longer blank or zero in GovCloud and China regions. The cluster needs outbound HTTPS to `pricing.us-east-1.amazonaws.com`, the price map is built in the background and refreshed daily, and costs read "Not available" until the first load completes
* **Job Costs**: A job the scheduler could not price records that on its estimate, so My Costs and User Costs read "Not available" instead of $0.00, while a job that genuinely cost nothing still reads $0.00

## [26.08.0] - 2026-08-28

**Upgrade Instructions:**
* Amazon Linux 2 is removed as a base OS (EOL 2026-06-30). Move AL2 settings and queue profiles to `amazonlinux2023` before upgrading
* The upgrade preflight deletes virtual desktop software stacks whose base OS is Amazon Linux 2 and logs each one; if a desktop session still references one, it stops with the list instead
* A full cluster upgrade is recommended; base AMIs, dependencies and settings have all changed
* Jobs over 100 nodes are rejected by default: raise `scheduler.job_provisioning.max_nodes_per_job` if needed
* The DCV host policy becomes a customer-managed policy, so clusters near the limit of 10 managed policies per role need headroom
* Job-shared capacity is matched on more job parameters, so shared compute stacks created before the upgrade are not reused by new submissions and idle out normally
* Enabling `cluster-manager.bedrock.enabled` needs `cluster-manager` and `virtual-desktop-controller` redeployed
* To disable Bedrock, turn it off per project, let the reconcile run, then set the flag false and redeploy
* Bedrock for jobs is separate: set `scheduler.bedrock.enabled` and redeploy `scheduler` as well
* Bedrock spend only reaches a project budget once the `idea:` cost allocation tags are active, which only the organization's management account can do
* Bedrock model invocation logging is now managed by default, and it captures every Bedrock caller in the account, not only IDEA's; set `invocation_logging.manage_configuration` false to leave it alone
```bash
./idea-admin.sh upgrade-cluster --aws-region $IDEA_AWS_REGION --cluster-name $IDEA_CLUSTER_NAME
```
([Upgrade Documentation](https://docs.idea-hpc.com/first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster))

### **✨ New Features**
* **New Base OS Support**: Rocky Linux 10 and RHEL 10 for compute nodes, not virtual desktops
* **Per-Job Node Cap**: `scheduler.job_provisioning.max_nodes_per_job`, default 100
* **Per-Session Idle Auto-Stop**: Users set their own idle stop delay, bounded by an admin cap
* **Amazon Bedrock for Projects**: Per-project model allowlist with scoped IAM and usage tags (default off)
* **Bedrock Usage Tracking**: Per-project and per-user token totals beside project budgets
* **Bedrock for HPC Jobs**: Compute nodes run under their project's Bedrock role, `scheduler.bedrock.enabled` (default off)
* **Bedrock Budget Enforcement**: An over-budget project stops getting model access, and is told what share of its spend was Bedrock (default off)
* **Waiting Job Signals**: Which provisioning attempt a queued job is on, and which limit is holding it
* **Job Detail Fields**: Queued time, elapsed vs requested walltime, exit status, and error message
* **Held Jobs Kept**: A job held at the retry cap stays in Completed Jobs with its reason
* **Clear Provisioning Status**: A real provisioning comment in qstat instead of "Can Never Run"
* **Provisioning Lifecycle Events**: Structured event log for attempts, retries, and outcomes
* **Job List Auto-Refresh**: Opt-in polling on your own Active Jobs, plus a last-updated time
* **My Projects**: Account settings shows the user's project memberships
* **Custom Dashboard**: Optional external dashboard in a sandboxed iframe (default off)
* **Stopped Desktop Cleanup**: Opt-in cleanup of desktops stopped longer than a cutoff and of session records whose instance is gone, through the normal delete path, with an optional owner notice before deletion and an admin per-session exemption (default off, dry run first)

### **🔧 Improvements**
* **Web Portal**: Migrated to Vite, uplifted to React 19 and current Cloudscape
* **File Browser**: Rebuilt on Cloudscape with sortable columns and an editable path bar, replacing chonky, which is no longer maintained
* **File Browser Select All**: Select-all covers the visible page (100 rows), so a larger directory is acted on a page at a time
* **Dependencies**: Updated AWS CDK, Python (3.13.15), Node (22.23.2), and all Python packages
* **AMI Updates**: Refreshed base AMI IDs and virtual desktop software stack images across all regions, GovCloud included (first-party Rocky Linux images, no Marketplace; the previous GovCloud Windows images had been withdrawn by AWS), and fixed the lookup tooling so GovCloud resolves Red Hat and Canonical images from their gov-partition publisher accounts
* **HPC Instance Families**: Fixed quota accounting so new hpc* types work without code changes
* **GPU Bootstrap**: Fails loudly when no driver mapping exists instead of booting driverless
* **Submit-Time Validation**: Rejects known-broken job configurations at qsub with a clear reason
* **Bounded Provisioning Retries**: Failed jobs are held with a visible reason instead of retrying forever
* **Virtual Desktop Requests**: A refused desktop names the real reason instead of a generic message
* **Idle Detection**: Counts ssh sessions without a terminal, so remote editors keep a desktop alive
* **Multi-Rail EFA**: Optional support for multiple EFA interfaces on capable types (default off)
* **Virtual Desktop IAM**: DCV host permissions are now a customer-managed policy
* **Windows**: Fixed GPU display-driver installation and NVIDIA GRID driver selection

### **🐛 Bug Fixes**
* **Job Costs**: Runtimes over 24 hours no longer lose whole days; terminated jobs billed on elapsed time
* **CORS Preflight**: OPTIONS requests no longer return 500
* **Submit Errors**: A rejected submission shows the reason instead of nothing, on both submit paths
* **Desktop Actions**: Failed start, stop, reboot, and delete now report the failure
* **Deleting a Desktop**: Deleting a session the database cannot find now says so, instead of failing with an internal error
* **Web Portal Requests**: A request that never gets a reply fails visibly instead of spinning forever
* **User Creation**: A failed create no longer leaves an account that cannot sign in
* **Bedrock Teardown**: Project roles release the permissions boundary before it is deleted, so a cluster that has used Bedrock can be torn down
* **Bedrock Log Group**: The invocation log group is adopted when it already exists, so turning Bedrock back on no longer fails the deploy
* **Completed Jobs**: Hyphenated usernames now see their own jobs
* **Completed Job by Id**: A job id reused after the scheduler host is replaced no longer returns a different job's record and costs; `Scheduler.GetCompletedJob` also accepts `job_uid`, which names one job
* **HPC Job Monitor**: Fixed jobs stuck in Provisioning until a second submission
* **Instance Type Cache**: Fixed valid instance types being rejected during cache refresh
* **Submit Form**: Backend errors shown to the user; duplicate submissions prevented
* **Queue Management**: Deleting a busy queue no longer leaves it disabled
* **Job Scripts**: User select directives are no longer overwritten by a site template
* **Job-Shared Queues**: Capacity reuse now respects base OS
* **Job Provisioning**: A job that trips a queue limit stays queued instead of being dropped
* **Rolled-Back Compute Stacks**: A stack left in ROLLBACK_COMPLETE is now deleted and the job re-provisioned, instead of the job waiting forever on a stack that can never be reused
* **Capacity Failures**: A job waiting on an instance type EC2 cannot launch now shows the reason, from the scaling activity, in `qstat -f` and the scheduler log
* **Compute Node Registration**: Nodes registered and offlined by private IPv4, not private DNS
* **Bootstrap Retries**: ENI tagging, EBS tagging, and the PBS restart now actually retry
* **EBS Tagging**: Volume ids are passed as separate values, so tagging no longer fails
* **EFA on Ubuntu**: Fixed install guard and missing kernel headers
* **Floating Licenses**: The availability check runs under python3
* **License Server Outages**: An unreachable, slow or unparsable license server no longer rejects submissions; only a server reporting no seats does
* **Never-Started Jobs**: A job that never got capacity leaves its cost unset rather than zero, so it is not read as a run that was free
* **Virtual Desktops**: The bootstrap package is built once per request, not per subnet retry
* **CDK Commands**: Removed a deploy-only change set flag appended to every command
* **Admin Image Selection**: `idea-admin.sh` uses a locally built administrator image instead of pulling the released one over it, and now prints the image and its build date
* **Bedrock Project Roles**: The project permissions boundary no longer voids the CloudWatch agent's tag and log-group reads, and an administrator-supplied EC2 managed policy the boundary cannot honor is refused with a reason instead of attached and dead
* **Bedrock Desktop Access**: A desktop that launched before its project's instance profile existed is moved onto that profile instead of keeping the shared one for life, and is marked in the portal until it is
* **EFS Mount Helper on RHEL, Rocky and Ubuntu**: Built from a pinned efs-utils release (`global-settings.package_config.efs_utils.version`) with a current Rust toolchain from rustup, so an EL 10 node no longer fails bootstrap when the AWS SDK crates require a newer compiler than the distribution ships
* **EFA on EL 10**: `rhel10` and `rocky10` jobs asking for EFA are rejected at submission, and a failed EFA install now fails the node instead of joining the scheduler without RDMA
* **Held Jobs**: A job held before it got capacity no longer launches a compute stack the scheduler will never use
* **Queue Profile Updates**: A queue that could not be deleted stays on the queue profile, so its queued jobs keep being provisioned
* **Idle Detection**: The last ssh disconnect is read from a sortable timestamp, so a stale logout no longer stops a desktop with no grace period
* **File Browser Shift-Click**: The range anchor now resolves against the current listing, so navigating, paging, sorting or filtering before the next Shift-click no longer selects a stale range
* **Stuck Desktop Provisioning**: A desktop whose host never becomes usable now fails after `virtual-desktop-controller.dcv_session.provisioning_timeout_seconds` (default 1800) with the reason the host recorded, and its instance is released instead of billing forever
* **Misc**: PuTTY download URL, unpinned Lambda deps, a qstat parse crash, silent CloudFormation failures

### **🔒 Security Updates**
* **Job Scripts**: Job names are sanitized before use in a file path; writes no longer follow symlinks
* **Job Reads**: Fetching a job by id now requires ownership
* **Module Settings**: Non-admin users receive only the settings the portal needs
* **Projects**: Non-admin queries are scoped to the requesting user
* **Module Info**: Version details now require authentication
* **Queue Limits**: The provisioning error no longer carries a cluster-wide threshold
* **Virtual Desktops**: The instance profile is chosen server-side, not taken from the request

## [25.12.0] - 2025-12-17

**Upgrade Instructions:**
* It's recommended to perform a full cluster upgrade as Base AMIs and other settings have been updated
```bash
./idea-admin.sh upgrade-cluster --aws-region $IDEA_AWS_REGION --cluster-name $IDEA_CLUSTER_NAME
```
([Upgrade Documentation](https://docs.idea-hpc.com/first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster))

### **🔧 Improvements**
* **Dependencies**: Updated AWS CDK (2.1031.2), Python (3.13.9), Node (22.21.1), and all Python packages
* **NVIDIA GPU Drivers**: Updated driver versions
  * LTSB from `470.239.06` to `470.256.02`
  * Production from `580.65.06` to `580.105.08`
* **AMI Updates**: Refreshed base and software stack AMI IDs across all regions
  * Amazon Linux 2023 updated to kernel 6.12
* **HPC Job Provisioning**: Added configurable job reconciler interval (`scheduler.job_provisioning.job_reconciler_interval_seconds`, default: 60 seconds)
* **FSx Lustre Support**: Added FSx Lustre support for modern kernels

### **🐛 Bug Fixes**
* **HPC Job Monitor**: Fixed job monitor thread crash from unhandled exceptions in finished job processor
* **HPC Job Provisioning**: Fixed jobs getting stuck when PBS hooks don't fire immediately
  * Added job reconciler fallback to catch missed jobs
* **EC2 Instance Type Cache**: Fixed cache overflow preventing job provisioning for new instance types
  * Enhanced with larger size and on-demand fetching
* **Lustre Client Repo**: Fixed repo family on Ubuntu
* **CDK Template**: Removed invalid TTL on Alias record
* **GovCloud VDC Deployment**: Fixed EventBridge scheduler rule deployment failure in AWS GovCloud

## [25.09.1] - 2025-09-22

**Upgrade Instructions:**
* It's recommended to perform a full cluster upgrade as Base AMIs and other settings have been updated
* If you are already on `25.09.0` only an update to the `scheduler` module is required.
```bash
./idea-admin.sh upgrade-cluster --aws-region $IDEA_AWS_REGION --cluster-name $IDEA_CLUSTER_NAME
```
([Upgrade Documentation](https://docs.idea-hpc.com/first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster))

### **🐛 Bug Fixes**
* **Node House Keeper**: Fixed completed jobs not being properly removed and cleaned up

### **🔧 Improvements**
* **Node House Keeper**: Added additional debug logging

## [25.09.0] - 2025-09-03

**Upgrade Instructions:**
* It's recommended to perform a full cluster upgrade as Base AMIs and other settings have been updated
```bash
./idea-admin.sh upgrade-cluster --aws-region $IDEA_AWS_REGION --cluster-name $IDEA_CLUSTER_NAME
```
([Upgrade Documentation](https://docs.idea-hpc.com/first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster))

### **✨ New Features**
* **Instance Storage Support for VDI**: Automatic detection and configuration of instance storage on virtual desktop hosts
  * **Windows VDI**: Detects NVMe and ephemeral drives, formats as NTFS or creates Storage Pool for multiple disks
  * **Linux VDI**: Detects NVMe and ephemeral drives, formats as ext4 or creates RAID 0 for multiple disks
  * Supports instance types with local storage (e.g., C5d, M5d, R5d, I3, etc.)
* **Force Stop for Virtual Desktop Sessions**: Added ability to force stop virtual desktop sessions
  * Available when sessions are in STOPPING state for immediate cleanup
  * Provides faster termination when normal stop process is stuck or slow

### **🔧 Improvements**
* **OpenPBS Scheduler**: Updated to latest commit for improved stability and bug fixes
* **AMI Updates**: Updated base AMI IDs across all regions
* **DCV Package Management**: Simplified DCV package configuration for automatic latest version updates
  * Updated all DCV components (server, agent, broker, connection gateway) to use dynamic "latest" URLs
  * Implemented dynamic SHA256 checksum verification for enhanced security
  * Added AL2023 support for DCV connection gateway
* **Kernel Management**: Improved kernel version control across supported distributions
  * New `set_kernel` function allows for deterministic Kernel handling across all OS
  * Enhanced compatibility with FSx Lustre and other services
* **Cross-Platform Compatibility**: Enhanced support across different Linux distributions
* **Bootstrap Process**: Enhanced installation and configuration reliability
  * Enhanced system upgrade error handling with better logging
  * Improved instance storage detection and configuration

### **🐛 Bug Fixes**
* **DCV Session Validation**: Fixed instances running indefinitely when DCV broker validation gets stuck
  * Added configurable timeout (`dcv_session.validation_timeout_minutes`, default: 2 minutes)
  * Forces EC2 stop/terminate actions after timeout to prevent cost overruns
* **HPC Job Provisioner**: Fixed CloudFormation stack failures blocking entire queue processing
  * Failed/timeout jobs now properly hand off to node housekeeper for cleanup and retry
* **Virtual Desktop Session Management**: Enhanced session state handling for better reliability
* **Bootstrap Process**: Fixed various installation and configuration issues
  * New reboot loop detection to prevent infinite reboot cycles
  * Fixed system upgrade process to prevent failures and infinite loops
  * Fixed EFA driver installation error handling
  * Fixed scratch storage fstab entry conflicts
  * Fixed chronyd service reliability issues with fallback handling
* **Cross-Platform Installation**: Fixed installation issues across different distributions
  * Fixed cJSON library detection using ldconfig for cross-platform compatibility
  * Fixed package error handling to prevent script failures
* **Cluster Upgrade Process**: Enhanced global settings update reliability
  * Fixed potential stale configuration by deleting existing global settings before update

## [25.08.1] - 2025-08-25

**Upgrade Instructions:**
* It's recommended to perform a full cluster upgrade as Base AMIs and other settings have been updated
```bash
./idea-admin.sh upgrade-cluster --aws-region $IDEA_AWS_REGION --cluster-name $IDEA_CLUSTER_NAME
```
([Upgrade Documentation](https://docs.idea-hpc.com/first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster))

### **✨ New Features**
* **Web UI Settings Management**: Administrators can now edit various cluster and module settings directly from the web interface
  * Virtual desktop settings (idle timeouts, CPU thresholds, working hours, subnet configurations)
  * Default scheduling configurations for desktop sessions
  * Secure validation ensures only authorized administrators can modify sensitive parameters
* **Module Settings API**: New secure API endpoint backing the web UI settings functionality
* **Default Schedule Modal**: Comprehensive scheduling interface for virtual desktop sessions
* **Enhanced Settings Components**: New UI components (`SimpleSettingsButton`, `SimpleSettingsEditor`) with improved permissions and form handling
* **Faster EC2 Instance Termination**: Added support for AWS EC2 force termination with skip OS shutdown, improving speed and reliability when stopping or deleting virtual desktops and clusters.

### **🔧 Improvements**
* **Form Handling**: Dynamic form updates when props change with improved validation
* **Build System**: Parameterized Docker builds with configurable software versions (Python 3.13.7, Node 22.18.0, AWS CDK 2.1026.0)
* **TypeScript Support**: Enhanced API client with type safety for new settings functionality
* **G6F Fractional GPU Instance Support**: Added support for g6f instance types

### **🐛 Bug Fixes**
* **Shared Storage**: Fixed prebootstrapped AMIs not applying updated EFS/FSx configurations
* **Cluster Upgrade**: Fixed upgrade-cluster command not executing Phase 3 to update Base OS AMIs under some conditions
* **Integration Tests**: Fixed auth token expiration errors, race conditions, and connection error handling in scheduler and vdc tests
* **WAF Configuration**: Fixed WAF blocking legitimate file downloads
* **Package Installation**: Fixed system and DCV package installation issues on RHEL/Rocky 9
* **System Upgrade Determinism**: Only upgrade system packages on new eVDI machines.

### **📦 Updates**
* **Core Dependencies**: Updated AWS CDK (2.1026.0), Python (3.13.7), Node (22.18.0), and related packages
* **GPU Drivers**: Updated NVIDIA GPU drivers to version 580.65.06
* **AMI Updates**: Refreshed base AMI IDs across all regions

## [25.07.0] - 2025-07-15

**Upgrade Instructions:**
* It's recommended to perform a full cluster upgrade as Base AMIs and other settings have been updated
```bash
./idea-admin.sh upgrade-cluster --aws-region $IDEA_AWS_REGION --cluster-name $IDEA_CLUSTER_NAME
```
([Upgrade Documentation](https://docs.idea-hpc.com/first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster))


### **🔒 Security Updates**
* **WAF enabled by default for public ALB deployments**
  * WAF is now automatically enabled for public ALB deployments as a security best practice
  * For private ALB deployments, WAF remains disabled by default
  * To manually override, set `cluster.load_balancers.external_alb.waf.enabled` in cluster configuration
* **WAF Managed Rule Version Updates**:
  * Common Rule Set updated to Version 1.18 for latest OWASP protection
  * Known Bad Inputs Rule Set updated to Version 1.22 for enhanced malicious pattern detection
  * Added optional Bot Control Rule Set (Version 3.2, Common inspection level) - enabled by default for public ALB deployments
    * Pricing: $10/month + $1 per million requests after first 10M free
* fail2ban enabled on `bastion-host`

### **🔄 Updates**
* **Enhanced Upgrade Cluster Command**: Added optional full configuration sync to `upgrade-cluster` command to apply new settings that don't exist in DDB already
* **Bastion Host Performance Optimizations**: Added TCP buffer optimizations for improved SCP/SFTP transfer performance
* **WAF Logging Enhancements**: Added CloudWatch logging for WAF with configurable retention and cost optimization
  * WAF logs use cluster-wide retention settings via `cluster.cloudwatch_logs.retention_in_days`
  * Added `cluster.load_balancers.external_alb.waf.logging.drop_allow_actions` setting to filter out ALLOW actions for cost optimization (enabled by default)
* **eVDI Size Order**: Reversed instance size order to show smallest first
* **AMI Updates**: Updated AMIs for Base OS and Software Stacks
* **CDK Telemetry**: Force disable CDK Telemetry collection
* **SSH Optimization**: Fine tuned SSH optimization settings on Bastion Host
* **eVDI Sharing Validation**: Added comprehensive validation to eVDI sharing session permission update API
```mermaid
  graph TD
      A[User attempts to share session] --> B[Validate target user exists]
      B --> C[Check if cluster admin]
      C -->|Yes| E[Check project membership]
      C -->|No| D[Check VDI group membership]
      D -->|Not in VDI groups| F[❌ Reject: Not authorized for VDI]
      D -->|In VDI groups| E[Check project membership]
      E -->|Not in same project| G[❌ Reject: Different project]
      E -->|In same project| H[✅ Allow share]
```

### **🐛 Bug Fixes**
* Fix Permissions tab in eVDI Session Detail not rendering content when eVDI session is shared
* Fix isActorUnique method in Desktop Sharing table modal always claiming non-uniqueness


## [25.06.3] - 2025-06-27

**Upgrade Instructions:**
* It's recommended to perform a full cluster upgrade as Base AMIs have been updated
```bash
./idea-admin.sh upgrade-cluster --aws-region $IDEA_AWS_REGION --cluster-name $IDEA_CLUSTER_NAME
```
([Upgrade Documentation](https://docs.idea-hpc.com/first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster))

### **🆕 New Features**
* FileRename API and Renaming Capabilities in Cluster Manager File Browser
  * Users can now rename single or multiple files and directories via the Web UI

### **🔄 Updates**
* Backup IAM Policies updated to include `TagResource` this must be completed by 9/30/25 or backups will stop working.
* Cluster Manager IAM role updated to be able to read the JWT signing secret for file downloads
* Added additional logging to `node-house-keeper`
* Updated `build_modules` CI action for better build determinism
* Refactored file downloads from Cluster Manager File Browser using short lived JWT tokens
  * Added user feedback for multiple file downloads
  * Downloading now supports directories and mixed archives of files and directories
* File Browser Uploading and Downloading now uses file streams to avoid excessive memory consumption and oom crashes
* TailFile API improved to reduce potential to cause memory leaks in cluster-manager
* Software Stack and Base AMIs updated
* Add GHA caching to Docker CI builds
* Update Python Requirements
* Update CDK to `2.1019.2`
* Increased the DCV broker DynamoDB tables WCU from 20 to 101

### **🐛 Bug Fixes**

* **Kinesis Data Stream Retention**: Kinesis Data Streams now have proper destroy retention and will delete with CloudFormation deletion of analytics stack.
* **Web UI Memory Leaks**: Fixed Web UI memory leaks in File Browser
* **idea-admin AWS Regions**: Fixed a bug not using the specified AWS region when running the `idea-admin` tool

### **⚠️ Known Issues**
* **ASG Contention**: When an HPC Job is launched and the ASG fails to acquire the total number of nodes, the stack can enter a `ROLLBACK_COMPLETE` state and block further job submission - additional logs added to `node-house-keeper` to debug this in a later release

## [25.06.2] - 2025-06-17

### **🔧 Critical Hotfixes**

This maintenance release addresses critical stability and compatibility issues in the Virtual Desktop Controller (VDC) and Cluster Manager components.

**Upgrade Instructions:**
* From `25.05.1`: Update only `vdc` and `cluster-manager` (non-service impacting)
```bash
./idea-admin.sh upgrade-cluster cluster-manager vdc --aws-region $IDEA_AWS_REGION --cluster-name $IDEA_CLUSTER_NAME
```
* From other versions: Run full `upgrade-cluster` ([documentation](https://docs.idea-hpc.com/first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster))

### **🔄 Updates**
* Software Stack and Base AMIs updated
* Fixed changelog link typos

### **🐛 Bug Fixes**

* **TailFile API Optimization**: Refactored to reduce memory consumption and prevent OOM crashes in cluster-manager supervisord process
* **Windows Server 2025 GPU Support**: Fixed NVIDIA GPU compatibility by using Windows Server 2022 drivers (Windows Server 2025 drivers not yet available from AWS)
* **YAML Config Generation**: Fixed YAML Formatting issue preventing `upgrade-cluster` from running successfully
* **Scheduler Default Queues**: Fixed placement group default settings for queues that prevented new scheduler deployments

## [25.06.1] - 2025-06-10

> **📋 TL;DR - KEY HIGHLIGHTS**
> - 🚨 **Breaking:** Amazon Linux 2 no longer supported for Infrastructure Base OS
> - 📅 **Versioning:** Switched to CalVer from Semantic Versioning
> - 🛠️ **New Tool:** Unified `upgrade-cluster` command for easier upgrades
> - 💻 **OS Support:** Added AL2023, Windows Server 2022/2025, Ubuntu 22.04/24.04
> - ⚡ **Major Feature:** Script Workbench for PBS job creation in Web UI

* This release marks the change to [CalVer](https://calver.org/) from Semantic Versioning

### **⚠️ BREAKING CHANGES** - Read Carefully!

**Amazon Linux 2 Support for Infrastructure Base OS Removed**
* Amazon Linux 2 is no longer supported as an Infrastructure Base OS
* **Action Required:** The new `upgrade-cluster` tool will assist with updating the Base OS and AMI for Infrastructure Hosts as part of the upgrade process
* **New Default:** Amazon Linux 2023 is now the default for new installs

### **🚀 Upgrade Paths**

There are two recommended upgrade paths:

1. **⭐ Recommended: Use the new unified upgrade-cluster command** (simplest approach)
   ```bash
   ./idea-admin.sh upgrade-cluster \
     --aws-region us-east-2 \
     --cluster-name idea-test1
   ```
   This command handles all the necessary steps including base OS updates, global settings backup and regeneration, and module upgrades in a single operation.

   Detailed information about the `upgrade-cluster` command can be found in the [IDEA Upgrade Documentation](https://docs.idea-hpc.com/first-time-users/cluster-operations/update-idea-cluster/upgrade-cluster).

2. **Alternative: Manual update process**

   If you prefer more control over the upgrade process, follow the detailed instructions in the [IDEA Upgrade Documentation](https://docs.idea-hpc.com/first-time-users/cluster-operations/update-idea-cluster/update-idea-backend-resource).

### **📋 Post Upgrade**

**Merge Software Stacks (Optional)**

   After completing the upgrade, you can run `ideactl merge-software-stacks` from the VDC Controller to merge new default software stacks from the release into your cluster.

## **🆕 Major New Features**

### **Script Workbench**
Added [Script Workbench](https://docs.idea-hpc.com/modules/hpc-workloads/user-documentation/script-workbench) - a game-changing feature that allows users to create, validate (dry run), and submit PBS job scripts directly from the Web UI with real-time directive validation and cost estimation.

### **Expanded Operating System Support**
* **Amazon Linux 2023** support for eVDI, Infrastructure, and Compute hosts
* **Windows Server 2022 & 2025** support for eVDI
  * All Windows eVDI nodes now bootstrap GPU drivers and DCV packages allowing for more modern instance types and increased flexibility
* **Ubuntu 22.04 and 24.04** HPC Job support
* **RHEL 8/9 & Rocky 8/9** Infrastructure host support
* **FSx Lustre client** for Ubuntu 24.04

### **New Unified Upgrade Command**
* `upgrade-cluster` command that combines multiple steps into a single operation for easier upgrades
* Handles base OS updates, global settings backup and regeneration, and module upgrades automatically

## **✨ Features**

### **Administration and Tools**
* New `idea-admin.sh` tools
  * `backup-update-global-settings` command to update the global cluster settings in DDB
* New `vdc-controller` cli tools in `ideactl`
  * `merge-software-stacks` tool to merge in new software stacks after a cluster upgrade
  * `cleanup-orphaned-schedules` tool to cleanup the schedules table in DDB if sessions were improperly deleted
  * `terminate-sessions` tool to delete sessions by ID, username, or created date. Useful for deleting old sessions en mass
  * `update-base-stacks` tool to automatically update base software stacks with latest AMI versions
* Added optional `--reset` parameter to `ideactl reindex-software-stacks` and `ideactl reindex-user-sessions` on VDC Controller to first clear OpenSearch data before reindexing from DDB
* Updated `ami_update.py` and `ami_update_stacks.py` to use more maintainable dictionary definitions
* Admins can now force stop sessions in any state
* Added Session Health tab for DCV Session Info to Admin eVDI Session detail page
* Implement Github Actions for CI for build, push, and unit tests

### **Software Stack Management**
* Added the ability to clone existing software stacks
* Software Stack AMI, RAM, and Storage are now modifiable from the Web UI
* Added the ability for admin users to enable / disable / delete software stacks from the Cluster Manager Web UI
  * Added DeleteSoftwareStacks Admin API
  * Software Stack table is now multi-select and Admins can delete/disable multiple stacks at once
* Added the ability to set allowed instance types on a per software stack basis
* Admins can now assign projects to software stacks without needing to be a project member
* Admins can see all available projects in both the Create Software Stack and Capture from Session modals

### **User Experience and Interface**
* Added the ability to sort most tabular objects alphanumerically
* Added the ability for admins to launch sessions on behalf of users using instance types not defined in the allowed lists
* Refactored the Create Session form in Cluster Manager Web UI to only show users what they have permissions to launch
* Added Budget tab to the Submit Job Web UI page for users to review existing budget consumption if the submitting project has a budget attached
* Enhanced session validation for eVDI instances. Sessions in an ERROR state can now be recovered by Reboot or Admin Stop/Resume if the problem causing the ERROR has been resolved. Example: Bad `.bashrc` causing DCV session creation to fail
* Added the ability to export page tables in CSV format
* Updated default Job Notification email to include queue name and exit code
* Dark Mode is now default
* Various front end cosmetic improvements

### **Infrastructure and Security**
* VDC and Compute Hosts will now be deleted from AD upon termination
* Windows eVDI hosts now support extended metrics collection via Cloudwatch Agent
* Linux Compute nodes enable file logging via Cloudwatch Agent
* Added additional Cloudwatch log file consumption to Infrastructure & Application hosts
* Add `JobOwnerEmail` tag to eVDI and Compute nodes
  * Update your cost allocation tags to consume this new tag into CUR
* Reworked `filesystem_helper` for better file deletion management
* Implemented Github Actions CI for
  * Linting & Pre-Commit Checks
  * Unit Tests
  * Build Tests
  * Production Build & Push
* Implemented commit checks & linting
  * Updated codebase to satisfy `ruff`, `j2lint`, `typos` and more

## **🔄 Changes**

### **Core Dependencies and Services**
| Component | Previous Version | New Version | Notes |
|-----------|------------------|-------------|-------|
| AWS CDK | `2.164.1` | `2.1016.1` | CDK stacks updated for deprecating actions |
| Python | `3.9.19` | `3.13.3` | Lambda runtimes now use Python 3.13 |
| Node | `18.20.4` | `22.14.0` | - |
| NVM | `0.40.1` | `0.40.2` | - |
| NPM | `10.5.2` | `10.9.2` | - |
| AWS EFA | `1.35.0` | `1.41.0` | - |
| OpenSearch | `2.15` | `2.19` | - |

### **DCV Updates**
| Component | Previous Version | New Version |
|-----------|------------------|-------------|
| Amazon DCV Server | `2024.0-17979` | `2024.0-19030` |
| Amazon DCV Agent | `2024.0.781-1` | `2024.0-817-1` |
| Amazon DCV Connection Gateway | `2023.0.710-1` | `2024.0-777-1` |
| Amazon DCV Broker | `2024.0.457-1` | `2024.0-504-1` |

### **System Configurations**
* Update NVIDIA Production GPU Drivers from `550.127.05` -> `570.124.06`
* New installs use Amazon Linux 2023 by default for Infrastructure hosts
* New installs use AWS Managed Active Directory by default
* OpenLDAP is no longer supported for new deployments
* Included `ec2:DescribeInstanceTypes` and S3 access to GPU Drivers on eVDI instance IAM role
* Cognito IDP Advanced security is now a paid feature, default to OFF to avoid Plus plan requirement

### **User Experience Improvements**
* Set `pro config set apt_news=false` on Ubuntu to prevent advertising
* Install Firefox on Ubuntu with apt instead of snap to prevent launch issues
* Made `terminate instance` button more obvious that it is a destructive action
* Documentation is now residing in the `main` branch

## **🐛 Bug Fixes**

### **User Interface**
* Fixed Chrome background handling closing the Service Worker causing premature auto-logouts
* Fixed projects page not loading when AWS Budget had been deleted or expired
* When capturing a Software Stack from a session, Project selection is now respected in the resulting stack
* Fixed GiB/GB conversion issue resulting in captured software stacks having incorrect Min RAM
* Fixed session filtering by calendar range
* Fixed CodeEditor theming

### **Infrastructure and Services**
* Fixed automated generation of data model. Updated to support Pydantic v2
* Fixed an issue with JSON output from qstat with multiple jobids, added `-E` flag to ensure successful output
* Fixed and refactored integration tests
* Fixed multi-node non-spot jobs not being launched in placement groups
* Fixed infrastructure deployments failing with non-default AWS profile using `idea-admin` utility
* Fixed GPU drivers installation failing on GPU instances in AWS Gov Cloud
* Added file size validation to open operations from Web UI File Browser
* Fixed dependency with HPC Jobs using placement groups, CloudFormation stack no longer fails to delete
* Fixed instance type EFA validation when queue has EFA enabled by default and submit script does not contain `efa_support` directive
* Updated to Tail File mechanism for resilience and robustness
* Linux and Windows eVDI nodes now provide Cloudwatch Agent metrics if Metrics & Logging is enabled
  * Extended eVDI metrics use the `CWAgent` namespace so they appear in the AWS Console on the Monitoring Tab alongside default metrics

## **⚠️ Known Issues**

### **Platform Limitations**
* Backend APIs return paginated results so table sorting is only per page
* CSV Exports are limited to 10000 results
* AMD GPUs (`g4ad`) only work on Windows and Rocky8/9
  * Incompatible OS's are filtered client side in the eVDI Create Session form

### **Browser-Specific Issues**
* Logins fail with multiple sso-enabled clusters on Safari
* Software Stacks captured from running sessions where AMI creation exceeds 8 minutes will fail to auto-enable and must be enabled manually

## [3.1.10] - 2024-10-29

### Notes
* This upgrade does require an update to the global settings. Please review [Global Settings Upgrade](https://docs.idea-hpc.com/first-time-users/cluster-operations/update-idea-cluster/update-idea-backend-resource#global-settings-backup-and-upgrade) before upgrading.
* You should update the IDEA CDK Bootstrap to fix [CDK Issue #31885](https://github.com/aws/aws-cdk/issues/31885) - This is a security fix and should be addressed on all CDK stacks regardless of IDEA
  * To update the IDEA CDK Bootstrap for existing deployments, use idea-admin:
    ```
    idea-admin.sh bootstrap --cluster-name <CLUSTER_NAME> --aws-region <CLUSTER_REGION> --aws-profile <AWS_PROFILE>
    ```

### Features
* Nice DCV Updated from `2023.1` to `2024.0` and renamed to Amazon DCV
* Ubuntu 24.04 Support for eVDI

### Changes
* Update AWS CDK from `2.154.1` to `2.164.1`
* Update Python Requirements
* Update NVIDIA Production GPU Drivers from `550.90.07` to `550.127.05`
* Update Installer and Software Stack AMIs - Raised minimum storage to 20 GB for Linux Stacks on new IDEA installs
* Update EFA Installer from `1.31.0` to `1.35.0`
* Default CDK Nag Scan to `false` in `idea-admin.sh`
* Added owner filtering, GovCloud support, and Ubuntu support to `ami_update_stacks.py` and `ami_update.py`
* Updated `browserslist` in Cluster Manager Web App
* Update IDEA `CdkBootstrapVersion` from `18` to `23`
* Update OpenSearch from `2.7` to `2.15`
* New installs use VPC Endpoints by default

### Bug Fixes
* Fixed Ubuntu eVDI nodes attempting Auto-Update - [Issue #177](https://github.com/cfs-energy/idea/issues/177)
* Fixed CDK version mismatch causing upgrade issues without Dev Mode
* Fixed Firefox menu entry on Ubuntu
* Fixed OpenSearch Private IP and Target Group logic
* Fixed initial eVDI session creation failing when instances requiring reboot take longer than expected
* Removed `OS_CENTOS7` reference from IDEA Admin Utility

### Known Caveats
* There is no FSx Lustre client for `Ubuntu 24.04` thus any FSx Lustre mounts will not function with `Ubuntu 24.04` eVDI until AWS releases a client
* OpenPBS is compiled from latest code in Github repository when using `Ubuntu 24.04`
* Amazon Windows DCV AMIs are using DCV server `2023.1.17701`

## [3.1.9] - 2024-08-29

### Notes
* DCV session files with no `transport` set have a 1 second timeout where `QUIC` is tried first and then a fallback to `TCP/WS` - In testing, this has found to leverage `QUIC` automatically intermittently when `QUIC` is enabled in IDEA. This will likely be resolved in the future with a customizable timeout to ensure `QUIC` connections complete in time.
* Docs need updating to reflect Ubuntu usage and removal of EOL OS options.

### Features
* Added GPU Driver support for `g6e` instance types

### Changes
* Added default to disable QUIC datagrams in DCV on eVDI nodes
* Update AWS CDK from `2.147.3` to `2.154.1`
* Update Python Requirements
* Update Node from `18.20.2` to `18.20.4`
* Update NVM from `0.39.7` to `0.40.1`

### Bug Fixes
* Fixed taskbar not appearing on Ubuntu eVDI nodes
* Removed non-existent `cfn_template` from devtool `release.update-version`
* Fixed snap on Ubuntu to use `/data/home` user directory
* Update firefox.desktop `NoDisplay=false` to show in Ubuntu application launcher
* Change input method for Ubuntu to `xim` to fix issues with `ibus` not allowing keyboard input in certain apps
* Only OpenSearch In-Use IPs should be added to the `dashboard` target group
* Adjusted pagination to `1000` records in `ListUsersInGroup` calls from Cluster Manager Web UI. This should be adjusted in the future to use proper pagination.

### Known Caveats


## [3.1.8] - 2024-07-17

### Notes
* This upgrade does require an update to the global settings. Please review [Global Settings Upgrade](https://docs.idea-hpc.com/first-time-users/cluster-operations/update-idea-cluster/update-idea-backend-resource#global-settings-backup-and-upgrade) before upgrading.
* Removed `RHEL 7` and `CentOS 7` due to EOL on 6/30/2024
  * Remove software stacks and existing eVDI deployments that are running `CentOS 7` or `RHEL 7` BEFORE upgrading to IDEA 3.1.8

### Features
* Support for Ubuntu 22.04.04 in eVDI
  * Full support for Kernels up to `6.2.0-1018-aws`
* Added GPU Driver support for `g6` instance types

### Changes
* Update AWS CDK from `2.137.0` to `2.147.3`
* Update NVIDIA GPU drivers used during installation
  * Production `550.54.15` to `550.90.07`
* Update Python Requirements
  * Pin `requests` to `2.31` for ideactl
* Move from `apt-get` to `apt` in Dockerfile

### Bug Fixes
* Fix `global-settings` indent error for Ubuntu DCV keys
* NICE DCV GL Package removed from Bootstrap
* Fix job submissions failing when requesting existing FSx Lustre file systems
* Fix job designer variable checks for required variables used in Jinja2 conditional statements
* Fix Windows eVDI instances getting stuck in an initializing state when resuming

### Known Caveats
* Internal DNS zone uses `.local` which should be reserved for mDNS per RFC6762
* DCV USB Forwarding not available on
  * `RHEL 9`
  * `Rocky 9`
  * `Ubuntu 22.04` with kernel newer than `6.2`
* No Lustre client for Ubuntu with kernel newer than `6.2`
* When accessing multiple IDEA deployments at once in Safari, SSO logins hang for environments that were loaded after the first. Also exists in prior releases.
* When using SSO and Chrome, inactive tabs time out more quickly than desired. Also exists in prior releases.
* Docs need some updates to reflect addition of Ubuntu and removal of RHEL 7 and CentOS 7

## [3.1.7] - 2024-06-01

### Notes
* This upgrade does require an update to the global settings. Please review [Global Settings Upgrade](https://docs.idea-hpc.com/first-time-users/cluster-operations/update-idea-cluster/update-idea-backend-resource#global-settings-backup-and-upgrade) before upgrading.
* Pre-upgrade script `scripts/pre-upgrade-317.sh` will assist by outputting the cluster settings command to update Base OS AMI as well as rename occurrences in settings for schedule `STOP_ALL_DAY` to `STOP_ON_IDLE`.
* Schedule Update script included in scripts to be able to update existing sessions to `STOP_ON_IDLE` via API

### Features
* First truly Open Source IDEA Release!
* Documentation combined into IDEA monorepo under `docs` folder
* Multi Architecture Administrator Docker Image
  * Added build-push-multi task to use buildx to create the IDEA Admin container and auto-push to ECR
* Added DCV Checks in the eVDI Auto Power off event. This will check CPU, DCV, and SSH connections based on the idle time setup before stopping eVDI hosts
  * Renamed schedule `STOP_ALL_DAY` to `STOP_ON_IDLE` to better represent stop schedule behavior
  * Set default schedule for all days to `STOP_ON_IDLE`
* Login page will show a Login With SSO button when SSO is enabled.

### Changes
* Update AWS CDK from `2.95.1` to `2.317.0`
* Update Node from `16.20.2` to `18.20.2`
* Update Python from `3.9.18` to `3.9.19`
* Update NVM from `0.39.5` to `0.39.7`
* Update NPM from `9.8.1` to `10.5.2`
* Update OpenMPI from `4.1.5` to `5.0.3`
* Update EFA Driver from `1.25.1` to `1.31.0`
* Update DCV and components from `2023.0` to `2023.1`
* Update NVIDIA GPU drivers used during installation
  * LTSB from  `470.199.02` to `470.239.06`
  * Production `535.104.05` to `550.54.15`
* Update all AMIs for Base OS and Software Stacks. Update Amazon Linux 2 AMI to Kernel 5.10
  * Pre-Upgrade script can assist in updating AMI in DDB Settings. Software Stacks will remain untouched during upgrade
* Implement Renovate for dependency tracking
  * Update all applicable Python packages per Renovate best-practices config
    * `sanic` left at `23.6.0` for socket authorization issues in `ideactl`
  * Dependency pinning and some dependency updates for Cluster Manager Web App node packages
* Added gcc and python3-dev to Docker image for building Python requirements
* Removed AWS Corporate ECR dependency in `idea-admin.sh`
* New Active Directory users will get their account name applied to the givenName and sn attributes to satisfy directory import syncing with Okta requirements
* Updated Help menu in Cluster Web App to direct issues to GitHub
* Update references to old Github Repo
* Update references to old Docs URL
* Added AMI update scripts in `scripts/dev` to update AMI versions for base and software stacks. These will be worked into devtool at a later time

### Bug Fixes
* Fixed FSx for Lustre allowed size mismatch between AWS and IDEA
  * This likely needs a re-work for different FSx Lustre types.
* Fixed NVIDIA GPU Driver install for Amazon Linux 2 with Kernel 5.10
* Remove trailing whitespace from ENI IDS for tagging in instance bootstrap
* Fixed HPC Job Name pydantic validation to allow strings, integers, and floats instead of just strings for HPC job names submitted from CLI
* Set PBS config on eVDI Nodes to use the Rt53 scheduler record instead of the ec2 hostname. This will enable existing eVDI nodes to access PBS with an upgraded scheduler with a new ip.
* Fix root storage size calculation for new eVDI nodes with hibernation enabled
* Fix resuming Hibernated eVDI nodes
* Fixed ID Token claims for SSO enabled clusters. Added Cognito pre token generation Lambda to stuff custom attributes to ID token
* Fix License Server Check script permissions
  * Cluster home directory `/apps/idea-<cluster name>` from `700` to `701` to allow traverse to script directory
* Fix Home Dir permissions for New Users from `700` to `710` to allow file sharing when using `Add User to My Group` feature
* Fix scratch storage mount permissions for HPC jobs on Linux
* In `idea-admin.sh` sso configuration, multiple scopes can be submitted separated by `,` this will be replaced with a space in Cognito

### Known Caveats
* Data model was updated in 3.1.6, devtool web-portal.typings needs to be re-worked to support changes in Pydantic v2 and IDEA data model
* Developer documentation needs some re-work / updates
* When using OpenLDAP and doing an upgrade, replacement of the directoryservice instance removes existing directory entries. This can be avoided by backing up and restoring post upgrade or using ideactl on cluster manager to sync groups and users from DynamoDB into OpenLDAP. Generally there is not an explicit need to upgrade the directoryservice module.
* After upgrading the scheduler module, job id's reset to 0. This is purely cosmetic and does not affect functionality. However, users tracking analytics by job id may want to be aware of this upon upgrade.
* Tests need some re-work
* Node dependencies need updating in more places. Cluster Manager Web App
* Python needs updating. 3.9 is EOL October 2025


## [3.1.6] - 2023-10-20

### Features

* Create all EFA interfaces for instances that support multiple-EFA interfaces (when an HPC job sets `enable_efa` to `True`)
* Added support for `Red Hat Enterprise Linux 9.2` and `Rocky Linux 9.2` as supported operating systems for VDI and compute nodes.
  * **NOTE:** Subscription to `Rocky Linux 9` in AWS Marketplace (https://aws.amazon.com/marketplace/pp/prodview-ygp66mwgbl2ii) is required to access Rocky Linux AMIs.
  * `Red Hat Enterprise Linux 9.2` and `Rocky Linux 9.2` are not currently supported as installation / infrastructure nodes.


### Changes
* Improvements to Active Directory join process for Windows eVDI sessions.
  * Improved debug logging for troubleshooting
  * Add minimum floor of `3` seconds to wait before attempting AD join
  * Auto-retry eVDI Active Directory process to reduce the chance of a join failure in busy environments
  * Active Directory join timers are now controlled with new configuration options
    * `directoryservice.ad_automation.ad_join_min_sleep` - The minimum sleep interval before attempting join (per loop)
    * `directoryservice.ad_automation.ad_join_max_sleep` - The maximum sleep interval before attempting join (per loop)
    * `directoryservice.ad_automation.ad_join_retry_count` - The retry count (loop count) to attempt Active Directory joins
  * Allow the `cluster-manager` to supply an `OU` and `hostname` back to the joining client.
    * This can be used to move `hostname` generation logic and `OU` sorting to `cluster-manager` (customizations required)
    * Auto-rename the host on AD join when `cluster-manager` supplied hostname differs from the hostname
* Dashes (`-`) are now allowed in IDEA usernames
  * Dashes are not permitted at the start or end of a username, or appearing consecutively
* `cluster-manager` will now mask the content of the API request `FileBrowser.SaveFile` (used when editing/saving a file in the browser)
* NICE DCV historic session information from the internal API is available for up to `1-hour` after the DCV server has been removed
* NICE DCV servers can be purged from API responses after being unreachable for `900` seconds
* Update NVIDIA GPU drivers used during installation
  * LTSB from `470.141.03` to `470.199.02`
  * Production `525.105.17` to `535.104.05`
* Update OpenPBS Scheduler from `v22.05.11` to `v23.06.06`
* Update Python from `3.9.16` to `3.9.18`
* Update AWS CDK from `2.93.0` to `2.95.1`
* Updated boto3 from `1.28.12` to `1.28.44`
* Update all Classes to be compatible with `Pydantic v2`
* Update OpenAPI spec to `3.1.0`
* Update swagger links to newer OpenAPI (`3.1.0`) compatible versions
* Allow `VDC Controller` IAM permissions for Auto Scaling Groups
* Misc 3rd party package updates

### Bug Fixes
* In the File browser right-click / context menu - the `Open Selection` action didn't open the file.
* Updated installer policies for missing IAM permissions
* AWS tag `JobOwner` was not being set for eVDI sessions. This has been fixed.
* Misc PEP cleanups


### Known Caveats
* FSxL is not supported on Rocky9 and RHEL9
* EFA is not supported on RHEL9
* RHEL9 / Rocky9 is not able to be used as infrastructure nodes (IDEA/NICE DCV application nodes)


## [3.1.5] - 2023-09-06

### Features
* Install XDummy driver for non-gpu Linux console eVDI sessions
* Add command-line options (`--custom-permissions-boundary`, `--cloudformation-execution-policies`, `--public-access-block-configuration`) for `idea-admin.sh bootstrap` sub-command. These are passed to the underlying `cdk bootstrap` command as needed to support IAM permissions boundary and S3 bucket restrictions during the `cdk bootstrap` phase.
  * Users may also need to customize `cdk.json` for the IDEA-created IAM roles to attach IAM permissions boundaries, depending on their specific AWS Account policy. See [this blog post](https://aws.amazon.com/blogs/devops/secure-cdk-deployments-with-iam-permission-boundaries/) for additional information regarding AWS CDK and IAM permission boundaries.
* In Active Directory environments - added a cache for discovered Active Directory information (domain controller IP addresses)
* Support added for [HPC7a](https://aws.amazon.com/ec2/instance-types/hpc7a/) and [P5](https://aws.amazon.com/ec2/instance-types/p5/) instance families
* Added `delete-backups` sub-command for `idea-admin.sh`


### Changes
* Update AWS EFA Installer from `1.23.1` to `1.25.1`
* Improve ability for IDEA SDK consumers (such as `scheduler` module) to support newly launched AWS EC2 instances on the same day of launch. This changes the authoritative source of instance type validity from the installed boto3 to the AWS API call `describe_instance_types()` and provides a caching method.
* Adjust Project budget display (and other displays of currency) to be formatted with commas
* Change default instance types to be `m6i` family from `m5` family in keeping with current generations of available instance families. Older family instances can still be updated in the generated YAML configuration files before `config update`.
* Support egress IPv6 traffic in security groups where IPv4-traffic was permitted
* Split apart VDC Broker Security group generation
* Update OpenSearch default engine from `2.3` to `2.7`
* AWS CDK `2.63.0` -> `2.93.0`
* AWS CDK template updates from `v14` to `v18`
* Set the FSx/Lustre filesystem version to `2.15` for newly created filesystems
* Updated default scratch size to `60GiB` in the WebUI (when editing Queue profiles -> EBS Scratch Provider)
* Misc 3rd party package updates

### Bug Fixes
* Fixed missing IAM permission for VDC Controller scheduled event transformer lambda when using a customer-managed KMS key for SQS. This would have impacted the ability for eVDI schedules to apply to sessions.
* Fixed an issue that prevented `Red Hat Enterprise Linux 8.7` from launching VDI sessions on `G4ad` instances
* Windows eVDI instances were not correctly tagging their underlying EBS volumes and Elastic Network Interfaces. This has been fixed (Linux eVDI was not impacted)
* HPC Job DryRun functionality was not properly sending EBS Encryption settings. This could cause jobs to fail a DryRun in environments with Service control policies (SCPs) that required Encrypted EBS volumes. The actual job submission would work properly but the DryRun requirement was a gate that was required to be passed first.
* Restore ability to have spaces in the Project `title`
* During `GovCloud` installation - display a list of AWS profiles for the commercial profile versus requiring the user to type it in.
* Correct a defect that was not allowing the selection of Tenancy Choices for a Software stack.
* Improve eVDI subnet retry logic for both Capacity exceptions and Unsupported Instance exceptions
* OpenSearch domains that were not completely deployed were being listed during `idea-admin.sh config generate --existing-resources`
* When generating a stack from a session - make sure to copy the minimum storage and projects from the session. This should restore the ability to create stacks from existing sessions.
* Fixed WebUI modal for Session Sharing permissions appearing with a dark blue header no matter what the selected theme is
* The example configuration displayed in the SSH Access screen was missing the `Hostname` (IP address) when the bastion was deployed in Private subnet scenarios
* Misc PEP cleanups


### Known Caveats

## [3.1.4] - 2023-07-25

:heavy_exclamation_mark: - *Please note the IDEA ECR Repository location has changed as of `3.1.4`*

Users of older `idea-admin.sh` and `idea-admin-windows.ps1` may need to manually update these files for the new repo location (`public.ecr.aws/h5i3y8y1/idea-administrator`).


### Features
* Added support for `Launch Tenancy` for eVDI software stacks. This allows the IDEA administrator to configure [EC2 Launch Tenancy](https://docs.aws.amazon.com/autoscaling/ec2/userguide/auto-scaling-dedicated-instances.html).


### Changes
* Reduced IAM actions for SQS and SNS in scheduler, VDC broker, and VDC Host to least required privileges
* eVDI session tiles now display the Project of the associated eVDI session (along with putting this information in boxes for clarity)
* Updates to the ECR Repo alias/location
* Add additional logging during (`debug` logging profile) for some latency sensitive operations such as Active Directory lookups.


### Bug Fixes
* In Active Directory (AD) environments - the DynamoDB AD automation table would continue to grow and not properly expire old entries.
* In Active Directory environments - an incoming Windows eVDI session was not using the same domain-controller that `cluster-manager` pre-created the object. This could lead to a race condition where the incoming client would fail to join the domain properly as the AD object had not replicated within the domain.
* In Active Directory environments - users were not displayed properly as members of a group on the Active Directory `Member Of` tab within Active Directory Users and Computers.
* Restore AMI IDs for `us-gov-west-1` region (missing since `3.1.3`)
* Fixed a bug that prevented `userdata_customizations.sh` from executing for jobs that require EFA driver to be installed
* Fixed a syntax error in the `robots.txt` on `cluster-manager` that allowed bots to index IDEA.
* Expand skipping service quotas to batch queues when `scheduler.job_provisioning.service_quotas` is set to `False`
* Added missing IAM actions to installer policies
* Project titles were allowed to exceed character limits in some cases. Project titles are now restricted to `3-32` characters.
* Under certain conditions - the `cluster-manager` task manager could have difficulty keeping up with task execution requirements. Additional configuration parameters have been added to address this.


## [3.1.3] - 2023-06-16

### Features

* Added support for `Red Hat Enterprise Linux 8.7` and `Rocky Linux 8.7` as supported operating systems for VDI and compute nodes.
  * **NOTE:** Subscription to `Rocky Linux 8` in AWS Marketplace is required to access Rocky Linux AMIs.

* `ideactl` now supports adding multiple users to multiple named groups in a single command. For example: `ideactl groups add-user-to-group --username user1 --username user2 --groupname group1 --groupname group2`  will add both `user1`  and `user2`  to groups `group1` and `group2`
* Added support for new instance families: `i4g`, `inf2`, and `trn1n`
* eVDI session startup now validates that there is remaining budget for the associated project. If there is no remaining budget a session cannot be started for the project. This is controlled via the new configuration setting `vdc.controller.enforce_project_budgets`  (defaults to `True` ).

### Changes

* Update boto3 from `1.26.61` to `1.26.138`
* Update requests module from `2.27.1` to `2.31.0`
* ALB deployments will now set the option to Drop Invalid Headers
* Default Web/API page size increased from `20` to `50`
