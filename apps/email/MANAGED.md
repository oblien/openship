# Openship managed mail

Openship Mail owns inbound SMTP, Dovecot IMAP, mailbox data and webmail. The Emails dashboard calls the same domains, mailboxes, aliases, DNS and statistics routes for all inbox placements. The control plane authorizes the requested service and resolves it to the instance, the shared worker under the organization’s namespace, or its dedicated VM. A connected instance can open the same Cloud dashboard. API sending uses the organization’s Oblien namespace independently of inbox placement. DNS automation uses the customer's connected DNS provider in either mode.

New hosted mailbox purchases and first-time host assignments require `OPENSHIP_MAIL_HOSTED_ENROLLMENT_ENABLED=true` on the Cloud API. Leave it off for a sending-only rollout. Existing hosts, funded orders, Email API purchases and compute billing keep their normal lifecycle.

For a dedicated pilot while public enrollment is closed, set `OPENSHIP_MAIL_DEDICATED_PILOT_ORGS` on the Cloud API to a comma-separated list of production workspace IDs. Those workspaces can buy and resume dedicated orders through the normal paid checkout. Shared mailbox checkout has its own release gate.

For a shared pilot, set `OPENSHIP_MAIL_SHARED_PILOT_ORGS` to the eligible workspace IDs. Each workspace needs a current mailbox entitlement and an available shared engine in `OPENSHIP_MAIL_ENGINES`. The **Mailboxes** tab then offers activation through the normal tenant provisioning flow.

## Run locally

| Flow | Command from the repo root | Open |
| --- | --- | --- |
| Self-hosted dashboard | `bun dev` | `http://localhost:3001/emails` |
| Cloud dashboard | `bun run dev:local-saas` | `http://localhost:3002/emails` |
| Two real local sample inboxes | `bun run dev:email:sample` | `http://127.0.0.1:3040` |

Mail checkout follows the Cloud API’s shared `BILLING_ENABLED` setting and requires service offers in Oblien’s reseller catalog.

Use the repository's pinned Bun version. The sample runs with Docker and has seeded inboxes and an automated delivery check. See [the sample guide](dev/README.md).

The standalone GreenMail sample has its own inboxes. For mailbox writes from the Cloud dashboard, register a writable OpenShip Mail worker using the capacity configuration below. **Mailboxes → Manage → Change password** updates the account Dovecot authenticates on the selected worker. **Delete** opens the confirmation for that same account.

To exercise Cloud activation without reserving a worker or spending provider credits, run the authenticated route tests from the repository root.

```sh
bun run --cwd apps/api test test/modules/managed-mail
```

They use a migrated in-memory database and fixtures for the worker, DNS resolver and provider. They cover concurrent activation, organization isolation, ownership proof, quota checks, private key installation and checkout recovery.

### Test a customer workspace against live Oblien

1. Sign in to the local Cloud dashboard and open [Emails → Sending](http://localhost:3002/emails?mailView=sending). Use a test workspace with an active email allowance and a subdomain you control. Add the sender domain, publish the records shown, and verify until its status is ready.
2. Create an API key for that domain. Submit one plain-text message to OpenShip’s `POST /api/mail/send` with the send-only bearer key shown in the dashboard. Cloud resolves its workspace and verified domain from the PAT grant. Use a mailbox you control or the [AWS SES delivery simulator](https://docs.aws.amazon.com/ses/latest/dg/send-an-email-from-console.html). Save the receipt ID and idempotency key. A replay with the same payload and key should return the same ID.
3. Check that receipt with `mail.messages.get(namespace, id)` using the Cloud management credential on the server. Wait for `delivered` and refresh Sending. A one-recipient submission should add one accepted recipient to the sender and domain totals reported by `mail.senders.listUsage` and `mail.domains.listUsage`. In Sending, set a cap of zero on the disposable domain and retry with a **new** idempotency key. Expect `mail_quota_exhausted` and no additional accepted recipient. Clear the temporary cap and revoke the test key.
4. To test hosted inboxes, attach a writable worker, activate shared mailboxes, verify the inbound domain and publish its MX. Create a disposable mailbox in the dashboard and enable managed sending for its domain. Deliver a message from a controlled external mailbox, open it in webmail, and check the Overview inbox count. Send a new plain-text message back and check its arrival and the sender's usage. Change the mailbox password and verify that a fresh IMAP connection requires the new password. Delete the disposable mailbox and verify that a fresh login fails.

Webmail uses the socket peer for sign-in rate limits and audit logs. The catalog deployment enables `TRUST_PROXY=true` behind the OpenShip edge. For an existing or custom reverse-proxy deployment, set it only when the proxy overwrites `X-Real-IP` and is the only way to reach webmail.

### Run mail in the OpenShip Compose stack

On a Linux Compose host, OpenShip Cloud and self-hosted OpenShip can run the same `openship-mail` image alongside the control plane. The Emails installer prepares the mail engine, its private Postgres database, mailbox storage, queue and DKIM keys. Webmail is the linked HTTPS app for that engine.

1. Get the running control plane’s Compose project name from `docker compose ls`. Set `OPENSHIP_MAIL_COMPOSE_PROJECT` to that name in the **self-hosted worker API’s environment** before installing mail on this host. Restart that API to pick up the setting.
2. Register the Linux host on the worker and run **Emails → Set up mail** for its primary domain. For Cloud shared hosting, the fleet’s `prepare: true` path can run that same installation. Complete the DNS and certificate steps and link webmail. The installer starts the `mail` and `db` services in the named project and writes their manifest to `/var/lib/openship/mail/compose.yaml`.
3. For the source/Cloud stack set `COMPOSE_FILE=docker-compose.yml:docker-compose.mail.yml` in the root `.env` and keep the same Compose project name. For the pull-based stack use `COMPOSE_FILE=docker/docker-compose.yml:docker-compose.mail.yml` from the repo root with `--env-file .env`. Run `docker compose config --quiet` and `docker compose ps mail db`. Subsequent stack updates read the installer’s image, volumes and credentials. Set `OPENSHIP_MAIL_MANIFEST` if the Compose client reads the generated file through another filesystem path.

Existing standalone mail installations continue to use their original project. Changing a project name in the environment does not migrate an existing database or mailboxes.

### Publish the shared webmail sign-in

Use a separate installation domain for the shared engine so the operator can host its own corporate mailboxes on a dedicated service. For example, installing the shared engine for `shared.example.net` gives it the technical hostname `mail.shared.example.net`. Point that hostname at the mail VM. By default, shared customers use it as their MX target. The VM accepts inbound SMTP on port 25 and mailbox logins over TLS on port 993.

In the worker’s Emails dashboard, open **Deploy webmail** for that engine. Give the linked Webmail app the public hostname, for example `mail.example.net`, and route HTTPS for that name to the app. In the SaaS API’s `OPENSHIP_MAIL_ENGINES` entry, use `mail.shared.example.net` for `hostname` and `https://mail.example.net` for `webmailUrl`. The worker verifies the linked app’s origin and IMAP host before accepting a shared assignment.

To use the public webmail hostname for shared mail delivery too, point its A or AAAA record directly to the shared engine and include the hostname on its mail TLS certificate. Set the shared installation’s published MX and the fleet entry’s `publicHostname` to that name. Customer domain setup, mail clients and desktop discovery then use the public address.

Each fleet entry has its own webmail origin. The shared sign-in opens the inboxes on that engine. Users on a dedicated VM reach their installation through **Open webmail** in the Cloud dashboard. The operator can assign its corporate domain’s MX to its dedicated VM independently of the public sign-in hostname.

At `https://mail.openship.io`, the browser asks for an address first. Webmail sends only its domain to Cloud discovery. Shared users sign in on the same origin. Dedicated users continue to their assigned HTTPS webmail and enter their password there. Configure the central installation with `https://mail.openship.io` among its trusted origins.

### Mail Desktop

A mailbox user opens **OpenShip Mail**, chooses **OpenShip Cloud**, and enters their email address. Desktop sends the domain to `GET /api/mail/discovery`. Cloud matches the ownership TXT or primary MX to a provisioned service, then asks its assigned worker whether it hosts that domain. The response contains the webmail origin. The mailbox password goes directly to webmail over HTTPS. The same inbox, managed sending relay, and dedicated assistant settings serve browser and desktop clients.

For a self-hosted mailbox, choose **Self-hosted** and enter the HTTPS address of the webmail installation. An internal hostname works when the device can resolve and reach it, including over a VPN. Each saved mailbox has its own browser session and cache. Use **Mailboxes → Switch or add mailbox** to switch, add, or remove a mailbox from the device.

Run `bun run dev:mail-desktop` from the repository root. To use local SaaS discovery, prefix the command with `OPENSHIP_CLOUD_API_URL=http://127.0.0.1:4100`. Development also accepts loopback HTTP webmail URLs. With the [sample mail environment](dev/README.md) running, `OPENSHIP_MAIL_SAMPLE_URL=http://127.0.0.1:3040 bun run --cwd apps/mail-desktop test:e2e` checks mailbox sign-in and inbox access in Electron. Run `bun run build:mail-desktop` on the target OS to make the desktop ZIP in `apps/mail-desktop/out/make`.

### Customer-owned Webmail

A new dedicated subscription installs the catalog Webmail App in the purchasing workspace on the VM allocated by the mail order. In **Apps → Webmail**, workspace admins can change the image and settings, add a verified custom hostname, redeploy, or delete the App. **Emails → Open webmail** and Mail Desktop use the running App’s verified route. Deleting Webmail removes browser access. The VM, mail engine, and mailbox data belong to the mail service and retain their own lifecycle. Replacement images need the Webmail admin API to receive managed sending settings.

Roll out the worker API before enabling this flow on SaaS. Its operator PAT needs admin access to the registered server and its mail installation. OpenShip sends each verified domain’s send-only key to the linked App on that VM. A standalone catalog install also accepts an OpenShip sending API key in App settings with a pinned IMAP host.

### IPv4 ingress for existing worker-owned webmail

Deploy the [webmail ingress](webmail-ingress/compose.yaml) on an OpenShip-operated Linux host with a public IPv4 address, outbound IPv6, and ports 80 and 443 available. Set `FLEET_DOMAIN` to the operator-owned DNS zone in `OPENSHIP_MAIL_DEDICATED_FLEET`. The gateway resolves dedicated VM addresses with an IPv4-reachable DNS resolver. Set `DNS_RESOLVER` to use your own resolver. Start the gateway from the repository root.

```sh
FLEET_DOMAIN=mailfleet.example.net docker compose -f apps/email/webmail-ingress/compose.yaml up -d
```

For a worker-owned installation that uses this gateway, point its existing `webmail.<service-id>.<fleet-zone>` A record at the gateway and its AAAA record at the VM. New customer-owned Webmail Apps use the standard Cloud edge route. Shared installations use their configured `webmailUrl`.

The gateway forwards TLS by server name to the VM's IPv6 address. Webmail presents its own certificate and authenticates the mailbox there. Port 80 forwards certificate challenges and redirects ordinary requests to HTTPS. The mail hostname and customer MX continue to route SMTP and IMAP independently of the webmail gateway.

### Cloud capacity

Configure the Cloud API in `apps/api/.env.local-saas` for local testing or in the deployment environment. The API applies its database migration during startup. The following is one entry in `OPENSHIP_MAIL_ENGINES`.

```json
[{
  "origin": "https://worker.example.net",
  "serverId": "registered-server-id",
  "token": "worker-organization-pat",
  "hostname": "mail.slot01.example.net",
  "webmailUrl": "https://mail.slot01.example.net",
  "placement": "standard",
  "shared": true,
  "prepare": true
}]
```

The origin is an Openship self-hosted **API** running this revision. The token belongs to the worker organization that owns the registered Linux target and can manage its mail server and webmail project. Keep it server-side. For local development a loopback HTTP API origin is supported.

If the worker's network restricts DNS to its hosting provider, set `OPENSHIP_MAIL_DNS_RESOLVERS` on the worker API to a comma-separated list of that provider's recursive resolver IPs. Mail setup and DNS health checks use these for the published records. The defaults are `1.1.1.1` and `8.8.8.8`.

For a disposable development target, build the updated webmail image on its Docker runtime from the repo root. The normal catalog deploy reuses the local image.

```sh
docker build -f apps/email/Dockerfile.webmail -t ghcr.io/oblien/openship-webmail:latest .
```

### Shared and dedicated placement

A shared host runs one OpenShip Mail Compose project, its Postgres database and a linked webmail deployment. The worker persists domain ownership in the mail database and scopes domains, mailbox operations, aliases, DNS and statistics to that owner. A removed domain stays reserved until its mailbox data has been cleaned up. Mailbox preferences belong to the authenticated mailbox. Each verified domain has its own sending credential. Shared aliases can deliver to another domain owned by the same organization. External automatic forwarding currently requires a private installation.

For a shared fleet upgrade, apply worker database migration 0240 and deploy the worker and Cloud APIs together. Cloud uses the operator PAT to enroll each existing or new service. The worker binds a separate bearer credential to its local server, organization namespace and Cloud service ID. It checks the operator PAT’s current grants, expiration and revocation on customer requests. Rotating the operator PAT re-enrolls the same service. For the first upgrade, allow IMAP clients to reconnect once when the worker activates the private-inbox policy. This disables IMAP folder sharing across the shared host while preserving ordinary private folders.

Use `"placement": "standard", "shared": true` for the shared fleet. Existing entries without the shared flag retain their exclusive assignment. Each host needs persistent storage, backups and a routable address for inbound SMTP and IMAP. Identify a physical worker by its API origin, registered server ID and technical hostname. Retire and wipe an old host before reusing it.

When upgrading webmail from unsigned session cookies, update all webmail replicas for the host together. Users sign in once per mailbox to receive signed cookies. Keep the installation's existing `SESSION_ENCRYPTION_KEY` across replicas and restarts.

Dedicated mail is a separate monthly capacity subscription. In **Billing → Email plans → Dedicated mail server**, choose mailbox storage and a sending tier, then review the single monthly charge. Payment confirmation provisions a new permanent VM in its own Oblien namespace. Existing shared inboxes and Cloud VMs keep their assignments. The Emails service picker opens each installation in the regular mail admin panel.

Dedicated Webmail can run Mindwire directly on the mail VM. Deploy the Webmail image with the native SDK, then sign in to a mailbox and open **Settings → AI & agents**. Webmail uses the existing dedicated hosting binding and IMAP hostname. Each mailbox owner connects their own AI provider. [Mail assistant deployment setup](MAIL-AGENTS.md#deployment-setup-once-per-mail-installation)

For customer-managed DNS, set only `origin`, `token` and `sshPublicKey` in `OPENSHIP_MAIL_DEDICATED_FLEET`. After checkout, the customer opens the dedicated plan in **Emails** and chooses a free or custom webmail address. The dedicated plan opens its service dashboard under **Emails**. Overview, Mailboxes, Domains and Sending use the hosted mail console. **Manage mail app** opens the linked project on the assigned VM for deployment, engine status and webmail settings. Its Domains settings manage the browser address. Add the first mailbox domain once and choose whether to enable sending. The saved draft survives a refresh. With sending enabled, OpenShip uses the sender’s ownership proof and verifies its signing records. Receive-only domains use the service ownership TXT. The server AAAA appears when the worker supplies its IPv6 address. Saving the webmail route starts the catalog client on the assigned VM. Until the mail engine is ready, the client pins sign-in to its own loopback. After domain verification, OpenShip installs the mail engine and PostgreSQL, deploys the same App with the engine’s IMAP and SMTP settings and connects any requested sending credentials. Create the first mailbox before publishing the receiving MX.

Existing worker registrations using operator-owned technical hostnames can retain their original DNS settings. For automatic engine installation before a customer adds any inbox domain, set `provisionTechnicalDomains: true` on an operator fleet with its own DNS zone. During enrollment OpenShip publishes a DNS-only AAAA record and an MX for this order’s technical domain, then uses the same container installer, DKIM checks and TLS flow. The customer's browser address still belongs to the App. A fleet configured only for customer-managed DNS installs the engine after verification of the first mailbox domain. Customers can optionally preview and apply the displayed records through their workspace’s connected DNS provider.

To configure the worker, set `OPENSHIP_MAIL_DEDICATED_FLEET` on the SaaS API. It accepts a JSON object with the following fields.

| Field | Value |
| --- | --- |
| `origin`, `token` | HTTPS origin of the OpenShip self-hosted worker and an organization-bound scoped token with server write for VM registration and mail-server admin for mail installation. Set its public token ID as `OPENSHIP_MAIL_DEDICATED_PROVISIONER_TOKEN_ID` on the worker. A verified provider SSH registration or lease renewal binds that installer to the specific plan and VM. Legacy operator-managed registrations use their existing VM grant. |
| `sshPublicKey` | Optional legacy setting for fleets with existing agent-based registrations |
| `domain` | Operator-controlled DNS suffix for technical mail hostnames |
| `dnsProvider`, `dnsToken`, `zoneId` | Cloudflare or DigitalOcean provider name (`cloudflare` or `digitalocean`), zone-scoped DNS token and authoritative zone ID |
| `provisionTechnicalDomains` | Set to `true` with the DNS settings to provision a technical hostname for new customer-owned mail Apps |

Run `bun run --cwd apps/api cloud:check --dedicated-mail-fleet` with the deployed SaaS environment to check billing, the configured fleet, worker inventory access and DNS zone read access when configured. To review the local configuration, run `bun --env-file=.env.local-saas scripts/cloud-readiness.ts --dedicated-mail-fleet` from `apps/api`. These checks are read-only. A live purchase on a pilot domain exercises VM creation, customer DNS verification, certificate issuance and inbox delivery.

The fleet uses the immutable VM returned for the paid order. For new registrations, the provider issues an expiring SSH credential for that VM. The worker checks the gateway fingerprint before authentication. Cloud renews the credential while the order covers the VM, including after installation. It enables inbound IPv6 for SMTP, submission, IMAP and web traffic, registers the target with the worker and runs the existing Compose mail installer. Fleets using customer-managed DNS verify ownership and the VM address before installation. Cloud links the funded VM as an Apps destination and installs Webmail with the normal Apps installer. This automatic network path requires an IPv6-capable provider node and clients. For IPv4 reachability, provision inbound IPv4 routing for the technical hostname. Oblien handles outbound delivery through the managed relay.

For an operator-routed installation, supply a dedicated `OPENSHIP_MAIL_ENGINES` entry whose `providerVmId` matches the purchased VM's immutable Oblien ID. Supply the routed mail hostname, worker origin, worker server ID, token and webmail URL. Existing private installations registered by `cloudServerId` continue to use their original worker. Previously reserved hosts can still activate under their operator grant.

For a wallet-funded dedicated grant, set the grant’s `fundedVm` to an object containing the existing VM’s immutable `id`, its private `openship-mail-vm-…` namespace, and its purchased mailbox `storageGB`. OpenShip verifies the assignment, VM resources and active wallet capacity before enrollment. When the VM uses the namespace of an earlier closed order in the same organization, the grant keeps its own billing record and links the existing VM as its Apps destination. Saving an address does not charge the wallet.

For an entitlement-only local test, set a time-limited grant with your test organization's ID and a future UTC expiry. With `"dedicated": true`, the tier applies to a separate reserved private host. Open **Emails → Dedicated mail server** to choose a Webmail address. A grant alone does not provision or fund a VM. Existing shared inboxes retain their service ID and their own mailbox limits. To grant both placements, set the organization’s value to an array containing its shared grant and its dedicated grant. To simulate an API-only subscription, set `"sendingOnly": true`. This grants the tier’s outbound allowance. Any mailbox allowance still comes from a separate paid compute or hosted entitlement.

```dotenv
OPENSHIP_MAIL_PLAN_GRANTS='{"your-org-id":{"plan":"team","until":"2027-01-01T00:00:00Z","dedicated":true}}'
```

Open Emails, activate mail, add a domain, publish its ownership TXT, then publish the returned MX records and create a mailbox. The overview gives the webmail URL and mail client hostname. IMAP uses port 993 with TLS and native submission uses port 587 with STARTTLS. A billing lookup failure leaves the existing inbox accessible.

### Sending

From a self-hosted dashboard or Desktop, open **Emails → your mail server → Sending → Connect to OpenShip Cloud**. An existing Cloud connection opens the linked workspace directly. If it needs a sending allowance, **View email plans** opens the regular Cloud pricing flow. Select a sender domain hosted on this server, publish its requested DNS records and verify it. Older webmail deployments may need a redeploy to receive their configuration token.

- **Enable API relay** connects authenticated submissions from desktop and mobile mail clients. Clients submit to their usual OpenShip Mail host on port 587 or 465. Postfix sends supported messages to the linked Cloud API over HTTPS using a domain-scoped OpenShip key. This works on the OpenShip Mail container with or without webmail. **Disable API relay** revokes the key and removes that domain’s route. Self-hosted operators can also configure an independent SMTP provider in **SMTP delivery settings**.
- **Enable webmail sending** connects the linked webmail deployment. It proves the mailbox login against the installation’s IMAP host and submits through the same OpenShip API. Webmail uses its outbox message ID for retries and saves the Sent copy.

On shared and dedicated Cloud installations, enabling managed sending for a verified mailbox domain connects both transports. Deploy the updated Cloud API, worker, mail engine image and webmail together. Enable sending on each existing domain to migrate it.

Cloud authenticates the OpenShip key, checks its domain grant and verification, and submits through the Oblien SDK under the key owner’s organization namespace. Postfix selects the route by the authenticated mailbox and checks both the envelope sender and the From header. Each Cloud tenant’s relay runs under a separate Unix identity with access to its own credentials. Reserve UIDs and GIDs 50000–59999 for those identities on the mail engine’s bind mounts. A transient Cloud error leaves the message in the Postfix queue for a retry with the same idempotency key. Inbound MX on port 25 continues to deliver to Dovecot. On authenticated submission ports the managed API transport takes the place of the originating Postfix content filter for enrolled domains. The host administrator, Postfix configuration and Cloud control plane remain trusted infrastructure.

The OpenShip API relay converts mixed, alternative and related MIME messages into structured text, HTML, attachments, inline images, In-Reply-To and References. Calendar invitations and signed content require full MIME delivery. The relay accepts up to 10 nonempty files of 2 MiB each, 5 MiB combined, and 8 MiB per submission including encoding. Validate uploads before sending. The provider does not scan for malware. The managed relay reports unsupported messages. Self-hosted installations can use an independent SMTP transport for full MIME.

### Newsletter queue

Enable mailbox sending through the OpenShip API, approve marketing for the workspace, and configure the public HTTPS webmail origin. Preserve the webmail database and encryption key on restart. Route GET and POST on `/api/newsletters/unsubscribe/*` directly to webmail without authentication or a browser challenge. Redact these paths from request logs.

The [Cloud approval command](../../docs/openship-cloud-launch.md#approve-or-pause-list-mail) registers one signed pause webhook for the workspace. Choose a 30–60 second newsletter buffer at the provider. The default is 45 seconds. The provider controls all senders in that workspace across installations. Webmail hands off one recipient at a time and keeps its sending key scoped to the domain.

If the provider queue fills, webmail waits for `Retry-After` and resubmits the same message with the original idempotency key. A marketing suspension pauses the affected campaign for review. Check **Emails → Sending → Workspace queue** in Cloud, resolve the hold, then resume the campaign in webmail. Regular messages can continue within their own limits.

Set the following positive integers on the webmail server. Restart webmail after changes.

| Variable | Default | Scope |
| --- | ---: | --- |
| `NEWSLETTER_MAX_CONTACTS` | 10,000 | Unique contacts in one mailbox across all groups, including opt-outs |
| `NEWSLETTER_MAX_CAMPAIGNS` | 32 | Scheduled, sending and paused campaigns |
| `NEWSLETTER_MAX_PENDING` | 20,000 | Pending recipient submissions across those campaigns |

The last two limits apply to mailboxes with the same installed sending namespace on the same webmail database. Standalone connections without a namespace use mailbox limits. A rejected import or schedule makes no partial changes. Pausing holds capacity. Cancellation releases unsent capacity, and every finished recipient frees one slot. Lowering a limit preserves existing reservations and history.

The active queue excludes future and paused campaigns. The worker rotates campaigns sharing a mailbox at up to 24 newsletter attempts per minute, leaving room for normal mail. Provider throttling holds other mailboxes in that namespace until the retry time. Plan exhaustion pauses the affected campaign for review. Webmail sends one recipient per handoff with a stable idempotency key. The activity display counts acknowledged submissions in the trailing minute and estimates time remaining after a full minute. A submission can still be awaiting delivery.

The provider owns final admission, delivery and abuse controls across separate webmail installations, SMTP and API clients. Webmail has no authority to raise those limits.

### Plans and billing

Read the current offers from the public `GET /api/billing/plans` response under `data.mail`. It includes hosted and API sending prices in cents, domain and mailbox allowances, and dedicated storage options. The website and dashboard consume the same catalog.

The included allowance is per organization. A standalone subscription supplies the selected allowance. Hosted mailbox quotas reserve capacity from the organization's storage total. Self-hosted inbox capacity belongs to the operator. API keys, managed webmail and the managed relay charge each To, Cc and Bcc recipient to the plan that owns the sender domain. Each recipient uses one monthly send plus 10 extra sends per MiB of decoded files, including inline images. Round up once per recipient after combining files. Daily limits and sender or domain caps count recipients. Self-hosted sending through an independent relay uses that relay’s allowance.

Apply migration 0268 before updating the API. Drain older API replicas that can issue provider credentials. Run `bun run --cwd apps/api cloud:check --mail-sending` with the SaaS environment before rollout. A nonempty provider key inventory fails this read-only check. Move clients to the mailbox SMTP server or a domain-scoped OpenShip key, confirm delivery through the API relay, revoke the old credentials in Sending and repeat the check. Key issuance is disabled on both Cloud routes and the provider key limit is set to zero on policy sync. Existing direct credentials require explicit revocation. A single-plan workspace imports its current usage on its first attachment and refuses the switch if direct keys remain.

For locally reserved sends, the reservation and encrypted retry payload are stored in one database write before contacting Oblien. The retry key is derived from the instance secret and bound to the workspace, service, request and payload hash. Keep the instance secret consistent across API replicas. A confirmed initial refusal or recorded receipt clears the encrypted copy atomically. The minute job retries missing receipts with the original provider idempotency key after rechecking the plan, sender and authorization. It stops retrying after 15 minutes and clears expired copies on its next run. It never infers rejection from a timeout. If an unconfirmed submission warning appears, match the workspace and request ID with the provider before settling it. Do not issue another send with a fresh key. Keep database backup retention in mind when handling encrypted mail data.

The Cloud and linked self-hosted dashboards request usage for the selected Cloud mail service. With multiple plans, select the plan in the self-hosted server’s Sending tab before installing a relay. The installation ID identifies the local mail server. Its Cloud-issued sender credential determines which plan pays for delivery. The linked console uses the same organization connection as Cloud deployments. Ownership and quota reservations are stored in Cloud. OpenShip filters provider identity reports by the domain’s persisted service assignment. Billing admins can set or clear caps for individual addresses or domains. A zero cap blocks sending. Oblien enforces these caps across keys and transports in the UTC calendar month. Clearing a cap preserves usage. Older receipts without a sender stay in the workspace’s unattributed total and can affect sender caps on a known domain.

Dedicated storage is usable mailbox space. The VM receives an additional system allocation from the retail catalog. Mailbox count is limited by the storage pool, and the selected sending tier supplies the domain and recipient limits. Each independently funded dedicated plan owns its sender domains, keys, receipts and recipient allowance. All plans use the organization’s existing provider mail namespace, whose ceiling covers the active sending plans. Buying a second plan creates a separate allowance. A tier change on the same service keeps its assignments and usage. Billing and mailbox storage remain separate for each service.

Cloud uses its existing Oblien management credentials to create a separate mail namespace per organization. The namespace owner's funded wallet pays for accepted recipients and attachment bytes. Enable billing and reseller service offers for paid checkout. Sending uses revisioned calendar-month quotas, a rolling daily cap and a burst cap. The mail control plane reconciles allowances after billing events and every 15 minutes. Expiration stops managed sending and new hosted provisioning. Existing inbox data and the worker assignment are retained.

The plan catalog lives in `packages/core/src/pricing/pricing.json#mail`. Changing the price of a published plan requires a new offer version and verification of existing subscriptions under their original terms.

When per-plan accounting starts, OpenShip preserves existing workspace usage and reserves sends against each plan before submitting. Concurrent requests and retries share a durable reservation. A confirmed pre-acceptance failure releases it. A timeout retains it for a retry with the same idempotency key. Existing provider SMTP or HTTP keys must be replaced with OpenShip credentials before enabling separate budgets. Managed webmail and the OpenShip API relay already use those credentials. A rolling deployment must drain older sending API replicas before enabling a second budget.

Legacy sender domains default to the account plan. An unambiguous sender ID and hostname already saved on a funded dedicated order restore that domain to the dedicated service. Before the split, historical organization usage belongs to the account plan.
