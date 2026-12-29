# Mail scheduling and agents

OpenShip Mail uses the published `mindwire@0.1.61` daemon SDK. It has no dependency on a sibling Mindwire checkout. Users connect an OpenAI or Anthropic API key, or a Responses-compatible custom API, from Settings → AI & agents. Mindwire owns authentication, agent setup and conversations. Dedicated Webmail runs the SDK on its own VM. Each connected mailbox has a private runtime identity and home.

For sample inboxes and a real local IMAP/SMTP cycle, run `bun run dev:email:sample` from the repository root. See [the sample environment guide](dev/README.md).

## Mailbox flow

- **Send later** uses the existing composer and SMTP driver. Scheduled mail is persisted in SQLite, survives a server restart and browser sign-out, and appears in **Mail → Scheduled**. Users can change its time or cancel before processing starts.
- **Undo Send** now cancels a real delayed job. The delay follows the existing Undo Send preference. A message already handed to SMTP cannot be recalled.
- **Snooze** persists a wake-up time and uses the existing IMAP snooze/unsnooze operations. Re-snoozing or manually waking a message supersedes its old schedule.
- **Settings → AI & agents** separates AI provider setup from external MCP connections. Opening Connect AI prepares the mailbox runtime and shows progress before accepting the key. The global assistant and the existing **Write with AI** composer share the same integration. Compose suggestions use separate temporary chats with no mailbox MCP tools.
- Mailbox owners choose permissions per connection in **Settings → AI & agents**. Only granted tools are available. The permission list in [mail-permissions.ts](server/src/lib/mail-permissions.ts) is shared across browser consent, access tokens and Assistant. The [tool registry](server/src/mail/mcp-tools.ts) maps actions to the required permissions.
- `mail:send` only prepares a proposal. The owner reviews the recipients, body, attachments and schedule in **Scheduled**. Only the owner can approve the proposal.
- `mail:send-direct` separately enables `mail_send`, `mail_send_status` and, with read access, `mail_send_draft`. Give each send a fresh UUID in `requestId` and reuse it if retrying the same submission. A pending result means the message is queued. Direct sends and approved proposals allow at least 15 seconds to cancel. The worker rechecks the corresponding permission at dispatch. Older jobs and grants retain their original approval requirements.
- Reading attachments, discarding drafts, moving mail to Trash and permanently deleting messages from Trash each require separate access. Agents cannot grant permissions, retrieve credentials or approve proposals.

The server uses the same mailbox identity and IMAP/SMTP operations for the browser and MCP. Mailbox identity includes the instance namespace, email address and backend hosts/ports. A dashboard administrator or Cloud API credential does not authenticate to the mail MCP endpoint.

### Full mailbox access

In **Settings → AI & agents**, choose **Full access** and review the selected permissions before confirming. This includes sending without approval and permanently deleting messages from Trash. For an existing manual connection, replace its token. For OAuth, reconnect from the client and request every scope advertised by Webmail. A client that requests a subset can receive only that subset. Existing credentials do not inherit new permissions.

- Search by folder, sender, subject, attachment or custom label with `mail_search`. For example, pass `{"q":"from:alex@example.org label:Work"}`. The `labelIds` array matches any listed label.
- Read messages and attachments, manage drafts, send, reply, forward, schedule, organize mail, manage blocked senders, templates, preferences and shortcuts, and run newsletters.
- With `mail:notifications`, use `mail_list_notification_channels` to find a channel and `mail_manage_notification_channel` to test, edit, pause, resume or remove it. HubSpot filter edits and resuming sync require `mail:read`, plus `mail:attachments` if file sync is enabled. These settings persist after the agent disconnects.
- Connect new destinations in **Settings → Notifications**. Credentials, account linking, permission grants and approving proposed sends stay with the signed-in owner. An authorized agent can use `mail_send` directly.

## Newsletters

Open **Mail → Newsletters → Subscribers**. **All groups** lists each person once in this mailbox. A subscriber counts as active if they are in at least one active group. Choose a group to see status within it. Select a subscriber to view their groups, add them to another group with consent, or unsubscribe them from a specific group. Reimporting never reverses an opt-out.

Use **New group** and **Add subscribers** to import up to 1,000 opted-in addresses at a time. Each group is a separate mailing list. **New campaign** opens the mail composer. Choose a group in **To**. The sender is fixed to the current mailbox. The message uses the same editor as regular mail, with formatting, links and images. **Add a button** adds an HTTPS link below the message. File attachments are unavailable for campaigns.

In both **Compose** and **New campaign**, open **Formatting options → Edit HTML** to paste a design with tables and inline styles. Use **Preview** to check it before sending. Drafts that contain a design reopen in this mode, because the visual composer cannot keep tables. Clear **Show the group name and subject above the message** if the design has its own header. Webmail removes scripts, forms, stylesheets, CSS images and positioning, and always adds the unsubscribe footer.

Uploaded PNG, JPEG, GIF and WebP images are sent inline with every message. A campaign can include up to 10, with a combined limit of 1 MiB, and they count toward the sending allowance like regular attachments. The editor shows the extra sends per subscriber. Images linked by HTTPS URL use none.

Use **Preview** to check the desktop and mobile layouts. Choose **Save draft** or **Review send** to send now or schedule for a local time. The server stores the selected instant and sends even when the browser is closed. Scheduled campaigns show their recipients and message before sending begins.

On confirmation, the server saves the audience and the sender. Each subscriber receives a separate marketing message through the OpenShip Mail API. A later import cannot expand the audience. Webmail checks membership again before each submission. **Pause** and **Cancel** stop future submissions. **Analytics** shows submission outcomes across the full campaign. Select a count to filter individual receipts. **Submitted** means the API accepted the message for processing. **Unsubscribes** counts the first opt-out via that campaign’s signed link. Manual removals, scanner visits and repeated requests do not increase the count. Webmail does not collect opens or clicks. The unsubscribe link opts out of SES link tracking.

**Queue** shows the current mailbox’s active campaigns and total remaining recipients across pages. Future campaigns join at their scheduled time. Paused and cancelled campaigns leave the queue. The progress ring counts recipients with a final submission outcome, including skipped, rejected and unconfirmed attempts. A campaign can reach 100% with fewer submissions than recipients. Check **Analytics** for the breakdown.

Webmail allows up to 30 managed sends per minute per mailbox. All ready campaigns in that mailbox take turns, sharing up to 24 attempts per minute. Two equally busy campaigns can therefore each get about 12 turns per minute. The workspace’s marketing rate and sending allowance still apply across mailboxes. Regular mail, retries, network delays and other queued work can reduce throughput.

A temporary rate limit holds the mailbox’s newsletter queue, including new and resumed campaigns. The hold survives restarts. Webmail uses the provider’s retry time when available and otherwise waits a minute. Other mailboxes can keep sending. Webmail allows one in-flight newsletter request per mailbox and up to four across the installation. Each mailbox can perform up to ten bulk operations per minute, including multi-address imports and new campaign confirmations. Pausing and cancelling remain available.

The operator must configure a trusted public HTTPS webmail origin as described below, preserve the Host header, and route public GET and POST requests to `/api/newsletters/unsubscribe/*` without login or a browser challenge. Redact that path in proxy logs. A GET displays confirmation. A signed one-click POST opts out of a single list. Keep the webmail database and `SESSION_ENCRYPTION_KEY` together across upgrades. The key protects stored content, subscriber addresses and job credentials, and authenticates unsubscribe links.

Sending requires the configured IMAP host, mailbox sending through the OpenShip API and marketing access for the sending namespace. The same quotas apply to campaigns. If marketing access is paused, the campaign pauses and explains why. A mailbox owner can resume it after access is restored. Webmail never falls back to SMTP for newsletters.

### Managing newsletters through MCP

Grant **View campaigns and subscribers** (`mail:newsletters`) for read-only access. `mail_list_newsletters` lists campaigns, groups, sender, delivery setup issues and queue totals. Pass `queueOnly: true` to restrict the campaign rows to the sending queue. `mail_get_newsletter` includes recipient outcomes, and `mail_list_subscribers` accepts optional group ID (`listId`), status and exact email filters. Use offsets in steps of 25. The scope includes email addresses.

In **Settings → AI & agents**, keep view access enabled and select only the additional permissions you need. Existing grants stay unchanged. Reconnect OAuth clients or replace a manual token to add permissions. Refresh the client's tool list after connecting.

| Additional permission | Tools |
| --- | --- |
| Manage subscriber groups (`mail:newsletter-subscribers`) | `mail_create_subscriber_group`, `mail_import_subscribers`, `mail_unsubscribe_member` |
| Manage newsletter drafts (`mail:newsletter-drafts`) | `mail_save_newsletter_draft`, `mail_discard_newsletter_draft` |
| Send newsletters without approval (`mail:newsletter-send`) | `mail_send_newsletter`, `mail_schedule_newsletter`, `mail_pause_newsletter`, `mail_resume_newsletter`, `mail_cancel_newsletter` |

1. Create a group with `name`. Use its returned `id` as `listId`. Import up to 1,000 addresses per call with `emails` and `consent: true` only after confirming opt-in for this group. Reimports preserve opt-outs. To unsubscribe one member, use the group's membership ID as `memberId` together with `listId`.
2. Save a draft with `listId`, `subject`, `body` (text or `{ html }`) and an optional `button` with `label` and HTTPS `url`. HTML keeps tables, inline styles, links and images from HTTPS URLs or base64 data URLs. Set `hideHeading: true` if the design has its own header. `mail_get_newsletter` returns uploaded images as `cid:image-N`. Keep those references when replacing the draft to reuse its images. To replace the draft, include `existing: { id, revision }`. Stop here for owner review in Webmail.
3. **Delivery permission allows bulk sending without another approval.** Review the saved campaign and the current group. Pass the campaign's `id`, `revision` and `expectedAudience: { active, unsubscribed }` from the matching group. Scheduling also requires a future `scheduledAt` with a time zone, such as `2027-01-05T10:00:00+02:00`. If the draft or audience changed, review it again. After an uncertain response, check campaign status before retrying.
4. Pause, resume or cancel with `id` and the latest `revision`. Resume queues the remaining recipients immediately unless you provide a new `scheduledAt`. Removing delivery access immediately pauses that connection’s campaigns and clears their saved sending credentials. Replacing the token does not restart them. Review and resume each campaign in Webmail or through an authorized connection. The worker also checks access before each submission. Already submitted messages cannot be recalled.

The regular `mail:send` and `mail:send-direct` permissions grant no newsletter access. Webmail and MCP share the same bulk update limit and delivery queue. For the embedded Assistant, configure `MAIL_PUBLIC_URL` to the public HTTPS Webmail origin for unsubscribe links.

Hosted webmail rechecks the mailbox with the configured IMAP server on every MCP newsletter operation. Disabling the mailbox stops access through an existing grant. If you plan to give a deleted address to a different person, first retire the previous owner's webmail records, grants and scheduled jobs. Recreating the same address on the same backend can reconnect the new owner to the old data. See the [shared mail review](./SHARED-MAIL-REVIEW.md).

## Connecting an external agent

Shared, dedicated and self-hosted users can connect external agents in **Settings → AI & agents**. The **Connect via MCP** action on shared mailboxes opens the same setup. Select a client for its setup instructions. Check the client callback and the mailbox before approving browser access. Read is the only permission selected by default when requested. Each additional permission requires explicit consent.

For browser sign-in, set `MAIL_PUBLIC_URL` to the public HTTPS webmail origin or include that origin in `TRUSTED_ORIGINS` when no public URL is set. Preserve the public Host header through the reverse proxy. Local loopback also supports HTTP. Route `/.well-known/oauth-*`, `/oauth/*`, `/settings/agents` and `/mcp` to this instance. The single webmail process keeps authorization codes for two minutes. Public clients use dynamic registration, PKCE S256 and an exact callback. Hourly access tokens and rotating refresh tokens are bound to this MCP resource. Reuse of a rotated refresh token revokes the connection.

For ChatGPT, use the Webmail URL ending in `/mcp`. If you run a reverse proxy, forward both `/mcp` and `/mcp/` without redirects. Preserve Webmail’s `Cross-Origin-Opener-Policy` on `/login` and `/settings/agents` so the sign-in popup can report completion. Webmail keeps ordinary sign-ins and mailbox pages isolated.

For clients with manual headers, choose **Access token → Create token**, name the connection and copy the secret once. A Streamable HTTP configuration looks like this.

```json
{
  "mcpServers": {
    "openship_mail": {
      "url": "https://mail.example.com/mcp",
      "headers": { "Authorization": "Bearer <mailbox-token>" }
    }
  }
}
```

Some clients call the header field `httpHeaders`. Keep all copies out of logs and source control. Both methods default to 30 days and allow up to 90 days. Under **Manage**, removing a sending permission cancels affected pending emails and pauses affected newsletters. Revocation blocks new calls, withholds data from in-flight reads, cancels queued emails and proposals, and pauses the connection’s newsletters. It cannot recall a message whose SMTP dispatch has already begun.

Open **Manage → Sending** to review sending access for an existing agent.

- For a manual token, turn on **Send email without approval** and choose **Replace token**. The old token stops working immediately. The connection keeps its expiry and any scheduled mail that still has permission. Copy the new token into the client before closing the dialog.
- For browser sign-in, reconnect from the MCP client. If it requests specific scopes, include `mail:send-direct`. Choose **Send email without approval** in Webmail and confirm. Revoke any connection you no longer use.

## Built-in AI connections

Users choose **Connect AI**, select OpenAI, Anthropic or Custom API, and enter their own API key. Custom APIs require an HTTPS base URL, a model ID, Responses API support and tool calling. Read and draft access start selected. Choose permissions at connection time or use **Manage access** later. Replacing Assistant access cancels sends and proposals still pending under its old grant. This flow uses API keys, not ChatGPT/Claude subscription sign-in. API usage is billed by the selected provider.

### Deployment setup (once per mail installation)

Dedicated Webmail runs Mindwire inside the Webmail server on its assigned VM. Each turn uses an in-memory MCP connection to the existing mail tools. The signed-in mailbox supplies the identity and its own model key. Webmail keeps the key encrypted and stores chat history per mailbox. Disconnecting revokes mail access and removes the local key. Mailboxes moving from an older assistant runtime reconnect their provider in Webmail. Revoke the old runtime’s key with its provider when retiring it. Compose receives no mailbox tools. Each chat turn inherits only the permissions the owner selected.

Shared Cloud mailboxes offer external MCP connections and a dedicated-plan upgrade. The server enforces this for Assistant setup, chat, compose and internal grants, including when a previous grant exists. Self-hosted installations can opt into the embedded runtime with `MAIL_LOCAL_ASSISTANT=true`. Dedicated placement uses the installation’s existing hosting binding and IMAP server.

For a private dedicated or self-hosted image, supply the native Mindwire SDK archive matching `server/mindwire/mindwire.sha256` at build time. The currently published npm release of `mindwire@0.1.61` contains the standalone coding harness. The native SDK has its own frozen dependency lock. Put the verified archive in a separate directory as `mindwire.tgz`. Run the build from the OpenShip repository root.

```sh
docker buildx build --load -f apps/email/Dockerfile.webmail --target dedicated-webmail \
  --build-context mindwire-sdk=/path/to/sdk-directory -t webmail-dedicated .
```

For local server development, copy the matching archive to `apps/email/server/mindwire/mindwire.tgz`, verify the checksum there, and run `bun install --frozen-lockfile --ignore-scripts` in that directory. Run `bun test` in `apps/email/server` to exercise the native SDK with a fixture model. OpenAI and Anthropic use their standard endpoints. For custom Responses-compatible providers, the administrator lists the exact trusted HTTPS API base URLs in `MAIL_ASSISTANT_PROVIDER_URLS` (comma-separated). Each mailbox supplies its own API key and model.

Standalone installations can also configure an assistant-only Docker engine and the webmail server's public URL.

```sh
MAIL_MINDWIRE_DOCKER_SOCKET=/path/to/dedicated/docker.sock
MAIL_PUBLIC_URL=https://mail.example.com
```

When the API and runtime containers share a private Docker network, also set:

```sh
MAIL_MINDWIRE_DOCKER_NETWORK=mail-assistants
MAIL_MINDWIRE_MCP_URL=http://webmail:4080/mcp
```

These are server settings, not values accepted from users. The API needs permission to manage that dedicated engine. The local sample environment wires this automatically to its selected local Docker engine. Ordinary webmail deployments do not gain Docker access automatically.

The SDK provisions one container per mailbox from a common base image. Each container keeps its own keys and runtime state. It runs with all capabilities dropped, no host mounts or Docker socket, and limits of 512 MB, one CPU and 128 processes. Each engine accepts up to 32 mailbox containers. Standalone Docker deployments use loopback or their configured private network.

Keep runtime containers and their private state across webmail upgrades. An intentional runtime reset removes saved AI connections, so users must reconnect. Restrict worker-network egress to the mail API and approved AI providers; filesystem isolation does not replace network policy. Read-only native settings and mail-only instructions are additional controls, not a substitute for the container boundary.

### Existing isolated runtimes

On standalone installations, operators can bind a mailbox to an existing Mindwire daemon using `MAIL_MINDWIRE_TARGETS`. Obtain its mailbox identifier from the authenticated `assistant.state` API.

```sh
MAIL_MINDWIRE_TARGETS='{"<mailbox-identifier>":{"url":"https://alice-agent.example.com","token":"<daemon-access-token>","agent":"codex","directory":"/workspace/mail"}}'
```

Each endpoint must belong to exactly one mailbox, with no unrelated files, hooks, tools or credentials. HTTPS is required in production. Users still connect their provider from Settings; manual provider authentication is no longer required. The runtime must support application-managed bots (`botsVersion >= 9`).

Each assistant turn receives a short-lived token tied to that mailbox's consent. Turning the assistant off revokes access, cancels pending proposals and attempts to cancel the active turn. Consent expires after 90 days and can be renewed by enabling again. Mail read by the assistant is shared with the assigned runtime and its configured model provider. Only message references actually read through MCP become clickable citations.

## Persistence and delivery semantics

Queued payloads, credential snapshots and assistant history are encrypted with the existing `SESSION_ENCRYPTION_KEY`, with authenticated context binding them to their mailbox and record. Keep the key with a database backup. The database and key are server secrets: access to both grants access to retained mailbox credentials. Scheduling and MCP consent authorize work after the browser signs out; use cancellation/revocation to stop that access.

Only token hashes are stored. Job credentials are removed on completion/cancellation; grant credentials are removed on revocation/expiry. Completed and cancelled jobs are removed after 30 days. Each mailbox is limited to 100 active jobs, 50 MB of outbox storage and 20 active grants. Failed or uncertain jobs remain visible until removed. Local assistant history retains the latest 50 messages; the assigned Mindwire host and AI provider have their own transcript retention policies.

The worker atomically claims a job before sending. It never automatically resends after an ambiguous SMTP error or interrupted send. Such jobs display **Check delivery**: inspect Sent or confirm with the recipient before manually sending again. Exactly-once SMTP delivery cannot be guaranteed across a lost acknowledgement.

## Validation

Run from each nested package, using the repository's pinned Bun version:

```sh
cd apps/email/server
bun test
bun run build
cd ../client
bun test
bunx tsc --noEmit
bun run build
```

Server tests use temporary databases. Coverage includes cross-mailbox denial, scopes, expiry/revocation, immutable approvals, worker claims and cancellation, restart persistence, snooze rescheduling, MIME attachments, exact draft replacement and the installed Mindwire SDK over HTTP/SSE fixtures. Tests do not send mail to external recipients or invoke a live AI provider.
