# Configure your OpenSearch

## Access your OpenSearch endpoint

OpenSearch Dashboards is private by default: the domain has only a VPC endpoint, and IDEA does not route `/_dashboards` through the external load balancer. Reach it from inside the VPC.

Find the domain endpoint:

```bash
ideactl config show --cluster-name <NAME> --aws-region <REGION> --query analytics.opensearch.domain_endpoint --format raw
```

The domain security group admits HTTPS only from the analytics sink and the cluster-manager, scheduler and desktop controller tasks. To reach Dashboards from anywhere else, first admit your path to that group, and remove the rule when you are done:

```bash
SG=$(ideactl config show --cluster-name <NAME> --aws-region <REGION> --query analytics.opensearch.security_group_id --format raw)
# a network routed to the VPC (VPN or Transit Gateway): your CIDR
aws ec2 authorize-security-group-ingress --region <REGION> --group-id "$SG" --protocol tcp --port 443 --cidr <YOUR_CIDR>
# or a forwarding instance: its security group
aws ec2 authorize-security-group-ingress --region <REGION> --group-id "$SG" --protocol tcp --port 443 --source-group <INSTANCE_SECURITY_GROUP_ID>
```

Remove it afterwards with the same arguments to `aws ec2 revoke-security-group-ingress`.

Once the cluster issues its own sign-in tokens (`identity-provider.token_issuer` is `idea`), the domain accepts only requests signed with AWS credentials. A browser cannot sign them, so put a signing proxy in front, using credentials allowed `es:ESHttp*` on the domain, then open `http://localhost:8080/_dashboards`:

```bash
docker run --rm -p 127.0.0.1:8080:8080 -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_SESSION_TOKEN \
  public.ecr.aws/aws-observability/aws-sigv4-proxy:latest --name es --region <REGION> --host <domain_endpoint>
```

The two methods below work without signing, on a cluster that still uses Cognito tokens.

**From a network routed to the VPC**: open `https://<domain_endpoint>/_dashboards`.

**From a workstation with Session Manager**: forward a local port through the instance you admitted above (any cluster instance that runs the SSM agent):

```bash
aws ssm start-session --region <REGION> --target <INSTANCE_ID> \
  --document-name AWS-StartPortForwardingSessionToRemoteHost \
  --parameters '{"host":["<domain_endpoint>"],"portNumber":["443"],"localPortNumber":["8443"]}'
```

Then open `https://localhost:8443/_dashboards`. The browser warns that the certificate names the domain endpoint, not `localhost`; that is expected for a forwarded port.

## Initialize OpenSearch indexes (first time accessing OpenSearch)

Click the hamburger menu on the left to open the sidebar, then click "**Stack Managemen**t" under "**Management**" section.

Click "**Index Patterns**" on the left sidebar then "**Create Index Pattern**". Refer to the tabs below to create indexes based on your own interest.

{% tabs %}
{% tab title="Virtual Desktop Index" %}
### **User Sessions**

**As Index Pattern Name**, specify your cluster name followed by "**\_vdc\_user\_sessions\***". For example, if your cluster name is "idea-test" then search for "idea-test\_\_vdc\_\_user\_sessions\*". Once done, click "**Next Step**".

Use "**created\_on**" as Time Field then click "**Create Index Pattern"**
{% endtab %}

{% tab title="Scale-Out Workloads Index" %}
### **Compute Nodes**

**As Index Pattern Name**, specify your cluster name followed by "**\_scheduler\_nodes\***". For example, if your cluster name is "idea-test" then search for "idea-test\_scheduler\_nodes\*". Once done, click "**Next Step**".

Use "**provisioning\_time**" as Time Field then click "**Create Index Pattern"**

###

### Job Information

**As Index Pattern Name**, specify your cluster name followed by "**\_scheduler\_jobs\***". For example, if your cluster name is "idea-test" then search for "_idea-test\_scheduler\_jobs\*"_. Once done, click "**Next Step**".

Use "**queue\_time**" as Time Field then click "**Create Index Pattern"**
{% endtab %}
{% endtabs %}

## Validate the index

Once your index is created, click the hamburger menu to open the sidebar and click "**Discover**" within the "**OpenSearch Dashboards**" section.

Select the Index pattern you have created previously using the dropdown section on the right

<figure><img src="../../../.gitbook/assets/bp_analytics_os_conf_validate.webp" alt=""><figcaption><p>Scheduler Index will store Scale-Out Workload jobs. VDC pattern is for Virtual Desktops</p></figcaption></figure>

All your IDEA data should now be visible.

{% hint style="warning" %}
**IMPORTANT**

OpenSearch display the events created within the last 15 minutes by default, make sure to update the timeframe accordingly.
{% endhint %}

<figure><img src="../../../.gitbook/assets/bp_analytics_os_conf_time.webp" alt=""><figcaption><p>Make sure to change the Time selection as needed.</p></figcaption></figure>

OpenSearch will display the various entries ingested by IDEA as well as all the relevant metadata. You can use these metadata as filters to narrow your research to specific key elements.

<figure><img src="../../../.gitbook/assets/bp_analytics_os_conf_exdata.webp" alt=""><figcaption><p>Example of IDEA data being ingested on OpenSearch</p></figcaption></figure>

It's now time to [create-your-own-analytics-visualizations.md](create-your-own-analytics-visualizations.md "mention").

## Troubleshooting access permission[¶](https://awslabs.github.io/scale-out-computing-on-aws/analytics/monitor-cluster-activity/#troubleshooting-access-permission) <a href="#troubleshooting-access-permission" id="troubleshooting-access-permission"></a>

Access to OpenSearch is restricted to the IP you have specified during the installation. If your IP change for any reason, you won't be able to access the analytics dashboard and will get the following error message:

```
{"Message":"User: anonymous is not authorized to perform: es:ESHttpGet"}
```

To solve this issue, log in to AWS Console and go to OpenSearch Service dashboard. Select your OpenSearch cluster and click "Modify Access Policy"

![](https://awslabs.github.io/scale-out-computing-on-aws/imgs/kibana-8.png)

Finally, simply add your new IP under the "Condition" block, then click Submit

![](../../../.gitbook/assets/bp\_analytics\_os\_ts\_expol.webp)

Please note it may take up to 5 minutes for your IP to be validated
