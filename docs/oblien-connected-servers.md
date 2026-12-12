# Buy or connect an Oblien VM

The Servers screen manages individual machines. A connected Oblien VM appears alongside VPSs connected over SSH. Its server detail page identifies the connection as **Connected through Oblien**. Cloud Spaces have their own managed deployment plans and billing.

### Connect a customer-owned VM

Open **Servers → Add Server → Oblien** or select **Add Server** on the Oblien provider page. When you already have a connection, select **Create a VM** to add another machine. The connection’s **Connect existing** action changes to **Open server** once that VM is attached. The workspace and selected connection stay bound to the request.

- **Create a VM → Continue to Oblien** opens the provider’s OAuth flow with `setup=new`. Choose CPU, memory and disk, review the price and complete checkout on Oblien. Oblien prepares the VM. Approve access to that VM to return to OpenShip.
- **Connect existing** opens the VM chooser on Oblien or lets you reuse a previously approved VM. Each approval covers one VM. Switching tabs and opening the provider page do not trigger checkout.
- OpenShip verifies the returned VM and Runtime API, then opens its server page. If registration fails after approval, **Retry** reuses the saved grant. A running VM with a working Runtime API is required to attach. Docker deployments also require Docker installed on the VM.

For a personal VM, the compute purchase, invoices and VM lifecycle belong to the customer in Oblien. Every VM attached through verified Oblien OAuth includes OpenShip management, including VMs the customer already owns. Only external servers connected over SSH consume a Manage slot. These rules apply per server and organization. Managed Cloud uses its existing purchase and deployment flow.

## Configure the integration

1. Sign in to the publisher’s Oblien account and register an application through Settings → Registered applications or `POST /v2/oauth/apps`. For the hosted OpenShip installation the publisher is account 80. Register the exact HTTPS dashboard callback ending in `/connections/callback` and the scopes `vm.read` and `vm.runtime`. A self-hosted installation registers its own client. An Oblien operator can assign the approved OpenShip icon with `scripts/register-oauth-app.ts --owner-account ACCOUNT_ID --client-id APP_CLIENT_ID --icon openship`.
2. Store its client ID and secret in the OpenShip API secret store as `OPENSHIP_CONNECTION_OBLIEN_CLIENT_ID` and `OPENSHIP_CONNECTION_OBLIEN_CLIENT_SECRET`. Desktop registers a public native client on first use and uses the system browser, a loopback callback, and PKCE. A publisher can supply its registered public ID through `OPENSHIP_DESKTOP_OBLIEN_CLIENT_ID`. Hosted instances use confidential clients.
3. Apply OpenShip migration `0247_oblien_connected_servers` before starting this version. Apply the Oblien API and consent dashboard release before enabling the two OpenShip environment variables.
4. Test with a disposable organization and VM. Confirm that the selected VM appears in Servers, the runtime probe succeeds, and new checks fail after the owner revokes the grant. Use Stripe test mode for a purchase rehearsal.

The optional **Manage in Oblien** button for partner-owned Cloud namespaces appears when the installed Oblien SDK supports `namespaces.dashboardLink`. The installed SDK documents the new and existing VM flows in `oblien/docs/oauth-apps.md`.

Connection attempts expire after an hour. An interrupted attachment can be retried through **Previously authorized VMs**. Removing a server follows the usual project-removal choices. To revoke the remaining provider authorization from OpenShip, delete it in Connections after detaching the server. The customer can revoke immediately in Oblien under **Settings → Connected applications**.

### Partner-hosted server checkout (local preview)

In the hosted **Add Server** dialog, choose **Buy a VM**, Oblien and a region when a partner checkout adapter is installed. The provider page always uses the customer-owned flow above. **Continue to Oblien** opens checkout with a one-time link to the partner-owned namespace. The customer selects a size or customizes CPU, RAM, and disk. Completing the preview payment opens the individual server in OpenShip. Cancelling returns to the Oblien picker with the selection intact.

The expected fulfillment result is one organization-bound connected server with `connection: "oblien"` and no Cloud workspace. Reopening the payment return must resolve the same server. Cloud Spaces keep their own checkout and subscription lifecycle.

The local preview uses the SDK namespace link, the Oblien portal, and the OpenShip server detail and inventory views. Payment and VM provisioning are simulated. For production, the paid receipt must be bound to the organization, namespace, and server order before a runtime-ready VM can be attached. The generic Cloud workspace subscription checkout activates a Cloud Space and must stay off this server purchase path.

The purchase screen lists destinations offered by the current installation. It carries the selected provider and region through the namespace link, quote, payment receipt, and return to Servers. The local West and East regions are test fixtures. For a named region, bind its ID to the monthly offer’s `region` and to the link’s `purchase.destination.regionId`. Oblien checks the saved offer before returning the payment URL and reserves eligible capacity before payment. For VM fulfillment, use `client.vms.listRegions()` and pass the chosen `region` to VM creation. Omit the field for automatic placement. A fixed region must also match any paid capacity reservation and attached disks.

The **Firewall** tab reads the bound VM’s ingress rules from Oblien. On hosts with combined rules it displays Private and Oblien Edge together. Direct TCP rules describe allowed ports. Actual public reachability also depends on IPv6 activation. To enable these reads on an OAuth connection, register the additional `vm.firewall.read` scope, set `OPENSHIP_CONNECTION_OBLIEN_FIREWALL_READ=true`, and have the VM owner grant access. Previously issued runtime credentials retain their existing permissions.

Use **Components → OpenShip Edge** to install Edge on a connected VM with healthy Docker. The installer uses the VM Runtime connection. Free hostnames use the assigned public IPv6 from the consented VM and the standard Edge ownership challenge. Enable port 80 at Oblien to complete verification. Public routes and provider firewall changes remain explicit. **Open VM in Oblien** opens the provider console and requires the signed-in Oblien user's own access to that VM. A partner checkout link grants purchase access only.

OpenShip advertises purchasable destinations at `GET /system/servers/purchase-providers`. `POST /system/servers/purchase-link` accepts only a provider and region. Each adapter supplies its currently available catalog and a server-side hosted-checkout opener. The controller binds the response to the authenticated organization and verifies the checkout location. The production registry is empty pending independent Server fulfillment and the partner’s VM management handoff. The private preview uses a disposable adapter. Register a future provider here after its complete purchase and management lifecycle is available.


### VM power and owner settings

To offer Start and Stop on the provider account page, register the `vm.power` OAuth scope and set `OPENSHIP_CONNECTION_OBLIEN_POWER=true` on the OpenShip API. The owner must authorize the selected VM with the additional permission. OpenShip checks the token grant and live VM state before offering either action. The VM console link opens that VM in Oblien for sizing and deletion, which the registered-app grant does not cover.
