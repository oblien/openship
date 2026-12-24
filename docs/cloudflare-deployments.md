# Deploy a Git project to Cloudflare Workers

Self-hosted OpenShip builds the selected Git commit in a disposable Docker container and publishes to the connected Cloudflare account. Serving the release requires no OpenShip application server.

## Connect with Cloudflare

Open **Cloud providers → Cloudflare → Add account**. Choose **Browse resources** for read-only discovery or **Deploy Workers** to publish. Authorize one account in Cloudflare. If you authorize several, select one in OpenShip. Each connection stays bound to that account. Add another connection with a different name for another account or permission level. Existing API tokens and DNS connections keep their previous access.

OpenShip lists Workers, D1, KV, R2, Queues, Durable Objects, Hyperdrive, Vectorize, Workflows, Worker custom domains and zones. The account page refreshes every five minutes while visible and supports manual refresh. An unavailable category shows a dash. Discovery does not import projects, replace Workers or change DNS. Cloudflare storage read scopes can include access to stored data. OpenShip only lists metadata for discovery.

### Configure the OAuth client

Register a [Cloudflare OAuth client](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/) with Authorization Code, PKCE, Refresh Token and the exact dashboard callback ending in `/connections/callback`. For localhost use `http://localhost:3001/connections/callback`, token authentication method None (PKCE), and set `OPENSHIP_LOCAL_CLOUDFLARE_PUBLIC_CLIENT_ID` on the API. For hosted installations use Client Secret Basic and configure `OPENSHIP_CONNECTION_CLOUDFLARE_CLIENT_ID` and `OPENSHIP_CONNECTION_CLOUDFLARE_CLIENT_SECRET` on the server. Private clients are limited to the registering account's members.

- Discovery requires `offline_access`, `account-settings.read` and `workers-scripts.metadata_read`. Register `zone.read`, `query-cache.read`, `vectorize.read`, `d1.read`, `workers-kv-storage.read`, `workers-r2.read` and `queues.read` as optional permissions for the other categories.
- Deployment requests Workers Editor (`workers-scripts.edit`), `workers-routes.read`, `dns.read` and write access instead of read access for D1, KV, R2 and Queues. Register both sets of scopes to support both choices. Grant only the optional product permissions your deployment uses. The separate DNS management flow needs `dns.write`.
- Set `OPENSHIP_CLOUDFLARE_WORKER_OAUTH=read` for a discovery-only registration or `off` for legacy DNS clients. With a configured client the default is `deploy`, which offers both choices. Restart the API after changing configuration. An API token remains available when OAuth is unavailable.

## Set up the destination

1. Make Docker available to the OpenShip API process. The build container uses the Node.js 24 Bookworm image, up to two CPUs and 4 GiB of memory. The first build may need to pull the image. Install scripts and build commands run inside this container.
2. Set up a workers.dev subdomain in Cloudflare. In OpenShip, choose **New Project**, select a Git repository and choose **Cloudflare** in **Destination**. Connect or select a Cloudflare account with Workers enabled. Use a deployment OAuth connection or an API token with Workers Scripts Write access. Read-only and DNS-only connections cannot publish scripts.
3. Check the application's build settings. Set variables for both phases or select build-only and runtime-only variables. OpenShip passes runtime variables to the Worker as secret bindings. Static sites have no runtime environment. Any value compiled into browser assets is public.
4. In **Routing**, keep the generated workers.dev address or choose a domain in an active zone in the same Cloudflare account. Enable DNS access for that connection. Use an unoccupied hostname. OpenShip checks existing records before attaching a [Worker Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/). Cloudflare handles DNS and certificates. The provider address remains available if custom domain setup needs attention.
5. Deploy. Open the published address and check a page, a direct link and any API routes. Change the source and redeploy to update the same Worker.

## Choose a workload

| Workload           | What OpenShip publishes                                                                                                                                                                                                                                              |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Static site or SPA | The selected output directory as [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/). Use a dedicated directory such as `dist` for built sites. Keep private files outside the published directory.                                    |
| Node.js HTTP app   | A bundled JavaScript entry point wrapped with Cloudflare's [Node HTTP handler](https://developers.cloudflare.com/workers/runtime-apis/nodejs/http/). Listen on `process.env.PORT`. Use the startup file override for a compiled entry point that cannot be inferred. |
| Native Worker      | A JavaScript or TypeScript module with a default export that handles `fetch`. Select **Cloudflare Worker** and the Cloudflare destination. No server start command is needed.                                                                                        |
| Next.js            | OpenShip runs the vinext migration and compatibility check in the temporary checkout, then bundles the Worker and browser assets. Projects already configured with OpenNext keep that adapter. OpenShip never pushes conversion changes to the repository.           |

Cloudflare's [Next.js guide](https://developers.cloudflare.com/workers/framework-guides/web-apps/nextjs/) labels vinext beta. Exercise your application's dynamic routes, middleware and image handling before switching a production hostname. Applications requiring native Node add-ons, durable local files, additional custom Worker bindings, multiple services or long-running background processes may require changes or a server destination.

## Build from Cloudflare CLI configuration

Select the directory containing `cloudflare.config.ts`. A passive scan only recognizes the file. Select the Cloudflare account, enter an optional mode and choose **Preview resources**. This step checks out the selected Git revision and executes repository code in a disposable Docker builder. Use trusted repositories. OpenShip excludes the connected Cloudflare token and runtime-only variables. Preview runs with the readable build and shared variables listed above the button. Masked values stay out of the preview. If the build needs one, enter it explicitly in the editor before previewing. A change to the variable list requires a fresh preview.

OpenShip looks for the nearest installed `cf` binary up to the repository root. If needed, the builder installs pinned tools separately and makes them available to the configuration in the disposable checkout. Use the repository’s own package manager to install workspace dependencies.

The builder runs `cf build` and reads the complete default Worker from Cloudflare's build output. Use a single module Worker. Select storage, approve event settings and supply required secret names as runtime variables. A deployment builds the actual commit again and checks its declarations against those choices before uploading. No commit or migration of your repository is required. Multiple Workers in a single output and unsupported binding types are blocked.

## Browse and connect existing resources

Open the connected Cloudflare account in **Providers**. Administrators can filter by resource name or ID without selecting a repository. Each category requests its own permissions. The browser lists Workers, D1, Workers KV, default-jurisdiction R2, Queues, Durable Object namespaces, Hyperdrive, Vectorize, Workflows, Worker custom domains and DNS zones. Listing a product does not enable it as a deployment binding.

Choose the connection that fits how you intend to manage the Worker.

| Goal                                                                  | Where to start                                                              | What happens                                                                                                                                                  |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inspect a running Worker or switch to a version already in Cloudflare | Import a Cloudflare deployment and choose **Worker**                        | Importing leaves code, domains and traffic in place. For eligible Workers, **Deploy a version** moves all traffic to the selected version after confirmation. |
| Publish code from Git to an existing Worker                           | Choose a native Worker repository and select **Connect an existing Worker** | The first approved deployment replaces the running code and configuration.                                                                                    |
| Find the project controlling a Worker                                 | Check **Providers** or the Cloudflare import list                           | **Git deployment** and **Imported project** identify the owner. Select the row in the import list to open the existing project.                               |

Within an OpenShip organization, two credentials for the same Cloudflare account share the same Worker ownership checks. To move an imported Worker to Git, open the imported project's **Settings**, choose **Unlink project**, then refresh the Git picker and review the replacement. Unlinking removes the imported project from OpenShip and leaves the live Worker, data and domains in Cloudflare.

If the list says **Multiple projects**, OpenShip blocks writes from the conflicting projects. Open the import from the list and unlink it after confirming which Git project should keep control. If the Worker was renamed in Cloudflare, refresh its import before making changes. A Worker marked **OpenShip** without a local project may be managed elsewhere. Check the owning installation before proceeding.

### Review an existing Worker for Git deployment

Review the name, version, domains, schedules, queues and bindings. Select the matching storage targets and choose **Approve replacement**. OpenShip checks the account and active version before reserving the Worker name and again before upload. Grant Zone Read and Workers Routes Read across all account zones, and read access to Workers, Workflows, custom domains, schedules, Durable Object namespaces and queue consumers. Tokens limited to selected zones can hide routes. Confirm the full traffic impact in Cloudflare before approving replacement. Split traffic, Workflow ownership, existing queue bindings or consumers, schedules, Durable Objects and unsupported bindings prevent adoption. You can add approved queue producers after linking. Use a new Worker for Durable Objects.

**Deployment replaces production code, assets and configuration.** It enables workers.dev and disables workers.dev preview URLs. Custom domain routing flags remain unchanged. Match existing text, JSON and asset bindings by name and type in the repository. Values come from the new build. At initial linking, keep existing secrets in Cloudflare and leave their names out of OpenShip runtime variables. Removing an OpenShip-managed runtime variable drops it on the next deploy. Independent domains remain attached. Removing the OpenShip project leaves the linked script, routes, triggers and ownership tags in place. Review these in Cloudflare before retiring or reconnecting the Worker.

### Renew approval before the first upload

If the live version or settings change after approval, reopen the saved Git project and select **Refresh** beside the linked Worker. An administrator must check the new version, routes and bindings, acknowledge the route check again, and choose **Approve replacement**. Retry deployment on the same project. OpenShip rechecks the live Worker before saving the replacement approval and again before upload.

Renewal keeps the same account connection, Worker name and resource selections. If you change branches or build inputs in the wizard before the first publication, approve the replacement again.

You can renew after a setup failure, a failed build before upload, or a confirmed upload rejection such as a permissions error. If the connection drops during upload, check the deployment status and follow the recovery instructions before retrying.

### Change inherited secrets

After the first verified deployment, open the project’s Git deployment review. Under **Inherited secrets**, each name defaults to **Keep in Cloudflare**. Only an administrator can approve changes. Remove matching defaults from `openship.json` and exclude these names from imported `.env` values. OpenShip rejects conflicting defaults before saving them.

- Choose **Manage in OpenShip** and set a runtime-only variable with the same name. Enter the replacement as a separate runtime variable. OpenShip stores it in the encrypted deployment snapshot and makes it a project default only when it records the new release. A failed attempt leaves the previous defaults in place. Enter the replacement again when retrying. After publication, rotate it through the project’s environment editor.
- Choose **Remove on deploy** and remove any same-named binding from the new configuration and environment. Make sure your code can run without it.

Review the names and actions, then choose **Approve changes**. Publishing can immediately replace or remove the Cloudflare value. OpenShip cannot retrieve the old value. Keep a separate backup if you may need it.

## Review changes to a deployed Worker

After a verified release, open a Git deployment for the same project. Choose the environment or CLI mode and preview the updated source. Use **Clear selections** to remove obsolete mappings. Choose the new targets and approve any new events. Review the removed and added values and select **Approve changes**. This requires administrator access. The account, linked script and Durable Object declarations stay fixed.

OpenShip checks the previous settings, revision and active version. If a newer deployment wins, refresh and review again. A failed build leaves the previous settings in place. On publication OpenShip commits the new settings and the active deployment together and retains the before and after values on the deployment. A consumer change can briefly interrupt processing. OpenShip removes only subscriptions with matching ownership proofs and leaves the queues and stored data intact. Check deployment warnings because a provider upload can go live before event setup finishes.

## Import a native Worker

Select the directory containing one `wrangler.jsonc`, `wrangler.json` or `wrangler.toml`. Set `main` and `compatibility_date`. OpenShip detects the framework, uses the installed Wrangler when available and otherwise installs Wrangler 4.173.1 inside the temporary builder. It bundles the module using a [Wrangler dry run](https://developers.cloudflare.com/workers/wrangler/commands/workers-commands/). OpenShip publishes to the selected account under a stable project-owned Worker name. Repository account IDs and Worker names never choose the production target.

In **Worker resources**, keep **Top-level configuration** or select a named environment during project creation. Use separate projects for independently deployed environments. OpenShip carries over compatibility flags, variables, observability settings and static assets with their configured binding and routing. A runtime secret overrides a same-named Wrangler variable. Keep secrets out of Git. Use a dedicated asset directory and keep private files outside it.

When you create another project environment, such as staging, OpenShip keeps the Cloudflare account and assigns the environment its own Worker. An administrator must open the Git deployment review, choose the Wrangler environment or CLI mode, map storage and approve any triggers for that branch. Use separate targets for staging to keep test writes and queue consumers away from production data. Automatic deployments are blocked until this review is saved. If a preflight check fails, you can correct the saved selections until the first deployment starts. If another administrator has changed the draft, reload it before editing. Existing environments keep their current settings.

The builder uses the project's Wrangler 4 installation when it provides both configuration readers. If the project uses Wrangler 3 or lacks a compatible parser, OpenShip installs Wrangler 4.173.1 in the temporary build tools directory. Both the parser and the dry run use that version. The repository and its lockfile stay unchanged.

For a bare module without Wrangler configuration, explicitly select **Cloudflare Worker**. Provide one `index.js`, `index.mjs` or `index.ts` in the project directory or its `src` subdirectory. OpenShip bundles it with esbuild using the build date and no compatibility flags.

### Review resource requirements

For a new Worker, choose the web workload. The native Worker framework requires a Cloudflare destination. The API checks the destination and workload before creating or updating a project. The handler runs without a server start command.

Rescanning the same repository and app root keeps the account, Wrangler environment and variable edits. Review resource bindings again after a rescan. Switching Git provider, owner, repository or app root starts a fresh draft. Check the account shown by the picker before deploying. If another Worker already uses the project name for a different source, choose another name.

Opening a saved project’s settings shows its locked Wrangler environment, storage mappings and approved events. Set an install command only if the project needs dependencies. You can edit unrelated settings without a checkout.

Switching branches keeps the saved Worker framework and destination. A Git deployment compares the selected branch’s Wrangler configuration with the saved approvals. If the file is missing, check the branch and project root or restore the file. OpenShip blocks a framework change that would leave those approvals attached to an incompatible app.

OpenShip reads the Wrangler file in the selected project directory during import. The plan is a preview. It does not run project code, look up resources in Cloudflare, change the repository or provision anything. Changing the environment updates the preview. For example, a top-level KV binding does not apply to `staging` unless that environment also declares it. See [Wrangler environment configuration](https://developers.cloudflare.com/workers/wrangler/configuration/#non-inheritable-keys).

| Proposed action    | Meaning                                                                                                                       |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| **Create**         | D1 or KV has no ID, or R2 has no bucket name. Check whether the resource already exists before creating one.                  |
| **Check existing** | The file supplies a D1 or KV ID, bucket name, producer queue name or service name. Availability and ownership are unverified. |
| **Review**         | A Durable Object, queue consumer or cron schedule needs additional setup.                                                     |

### Connect D1, KV and R2

An organization administrator can connect storage during project creation. Select a Workers account with permission to list the relevant [D1 databases](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/list/), [KV namespaces](https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/methods/list/) or [R2 buckets](https://developers.cloudflare.com/api/resources/r2/subresources/buckets/methods/list/). Creating resources also requires write access to the corresponding service.

1. Choose the Wrangler environment. For each binding, select **Use existing** to load resources from the selected account. Check the name and ID before selecting a resource. The Worker will be able to access its data.
2. Alternatively, choose **Create new**, enter a name and press **Create D1**, **Create KV** or **Create R2**. This creates storage immediately and may incur charges. If the request times out, refresh the list before trying again. OpenShip never automatically adopts a resource with a matching name.
3. Deploy when every binding has a selection. OpenShip records the mapping in the project destination. It checks the selected environment against the actual checkout and verifies the targets in the account before publishing. The repository stays unchanged. The Worker receives the selected resources under the binding names in Wrangler.

For example, a declaration of `{ "binding": "DB", "database_name": "orders" }` under `d1_databases` lets you select an existing staging database for `env.DB`. A newly created database is empty. OpenShip does not apply D1 migrations.

Changing the account, environment or source during setup clears draft selections. Redeploys reuse the approved mappings unless an administrator reviews a change. A changed declaration or missing resource detected before upload stops publication. Restore the original configuration or review the new mapping. **Storage remains in Cloudflare when you cancel setup, a deployment fails or a project is deleted.** Remove unused resources separately after checking who uses them.

R2 supports default-jurisdiction buckets only. OpenShip backup buckets are excluded. Approval records both the bucket name and its creation date. A replacement with the same name or a legacy mapping without a date requires a fresh selection. For a saved project, review the new mapping before deploying.

### Approve Queues, cron triggers and Durable Objects

In **Worker resources**, select the environment and expand **Wrangler event configuration**. Review the queue names, consumer settings, UTC schedules and Durable Object classes. Click **Approve events** before deployment. Approval is tied to this project's configuration. Changing the draft account or environment clears it. After a verified deployment, administrators can review changes to queue mappings, consumers and schedules in the same project. Durable Object declarations must stay fixed.

| Wrangler declaration                      | What happens                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queues.producers` and `queues.consumers` | Choose an existing queue or create one in the selected account. Creation is immediate. A producer and consumer referring to the same name share one selection. The actual queue can have a different name. Map distinct queue names to distinct Cloudflare queues. OpenShip verifies both its ID and name on redeploy.                                                                            |
| `triggers.crons`                          | OpenShip registers [UTC schedules](https://developers.cloudflare.com/workers/configuration/cron-triggers/) for the Worker's `scheduled` handler. It refuses to replace a conflicting schedule.                                                                                                                                                                                                    |
| `durable_objects.bindings`                | Export each local class in the Worker and declare it in [Wrangler exports](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/) with `type: "durable-object"` and `storage: "sqlite"`. Alternatively use creation-only migrations with unique tags and `new_sqlite_classes` or `new_classes`. OpenShip sends the migration steps on initial publication only. |

Named environments inherit Durable Object migrations or exports unless overridden. Namespace bindings belong to the selected environment. Review all listed classes, including inherited classes that have no binding in that environment. Approving the deployment can create those classes, and OpenShip protects their state when you try to remove the project.

For queues, the selected token must be able to list the queues and inspect their consumers. Creating a queue or attaching a consumer requires write access. OpenShip records the consumer ID and settings as an ownership fingerprint in the Worker tags. A changed or unverified consumer blocks deployment and removal, even if the script name matches. If Cloudflare accepted a request but the consumer ID was lost, inspect the subscription in Cloudflare. Only detach it manually after verifying its ownership and impact. Then retry deployment. The Worker needs a `queue` handler for consumption. The supported consumer options are `max_batch_size`, `max_batch_timeout`, `max_retries`, `max_concurrency` and `retry_delay`.

**Uploading a Worker can change live traffic immediately.** OpenShip records the intended revision before the upload, then confirms the upload, configures triggers, enables workers.dev and verifies the revision and routing. When the new version is already serving on workers.dev but trigger setup fails or OpenShip cannot confirm preview URLs are disabled, OpenShip marks the release active with a warning. Check the trigger configuration, preview URLs and permissions, then redeploy. OpenShip defers new domain setup while the warning is active.

On first upload, OpenShip reserves a tag for each queue consumer and requested custom domain so Cloudflare checks the tag count before setup. A reservation grants no ownership. OpenShip replaces it with a proof after Cloudflare confirms the resource. Additional domains configured later are checked separately. A queue swap temporarily needs both the old consumer tags and the new reservations. If the provider rejects the tag count, retire consumers in one reviewed release and add their replacements in another. Plan for the interruption between releases.

When a queue was deleted outside OpenShip, remove its declaration and approve the change. OpenShip confirms the original queue ID is absent from the account before clearing its ownership tag. A denied or incomplete inventory blocks cleanup.

If consumer removal fails, the previous subscription can still receive messages. Restore the required permissions and redeploy the approved configuration to finish cleanup before pausing or deleting the project. Resetting consumer options to their defaults can replace the subscription and briefly interrupt processing.

If verification fails after a settings upload, including a temporary 404 after a lost upload response or repeated permission denial, restore read access and check live traffic. Submit the same approved change against the same active deployment. Storage selections can appear in a different order, but each binding must still point to the same target. OpenShip checks the revision serving all traffic and matches its version ID to the saved ID when available. A different revision or proposal requires a fresh review.

Temporary errors leave setup pending. OpenShip inspects the same revision on recovery without creating another Worker version. After Cloudflare returns a consumer ID, OpenShip saves it before confirming the ownership tag. Recovery can repair the tag only for that exact consumer and its settings. If the creation response itself is lost, OpenShip cannot prove ownership and requires manual review. A confirmed ownership change ends recovery without modifying the replacement.

On a first deployment, permission failures can leave an uploaded Worker without a working URL. Check the deployment log for the resource, revision and failed step. Existing schedules and consumers may still run. OpenShip does not roll back the upload or delete queue data.

Cross-script Durable Objects, class deletion, rename or transfer, dead-letter queues and service bindings are unsupported. OpenShip blocks these declarations before publication.

This path requires module Workers. Wrangler-managed routes and custom Wrangler build commands are unsupported. Configure domains in OpenShip.

## Release lifecycle

OpenShip stages assets before publishing the script and asset reference together. The project owns a stable Worker and records each deployment's revision. A failed build leaves the live release in place. Stop cancels the local build until publishing starts. OpenShip adds a unique [version annotation](https://developers.cloudflare.com/workers/configuration/multipart-upload-metadata/) to the upload. It checks the [active deployment](https://developers.cloudflare.com/api/workers/deployments/methods/list/) and saves the provider version ID only after the annotation matches. Recovery requires that version to receive all traffic. An external rollback, split traffic or an older upload without a verifiable annotation requires review in Cloudflare. If the upload predates this check, redeploy to establish a new version ID.

OpenShip checks the approved KV and D1 IDs and R2 bucket creation dates before upload and again before configuring triggers or enabling routing. Recovery repeats the check. If a resource disappears or a bucket is replaced during upload, OpenShip leaves first-time routing disabled. If Cloudflare is already serving the new version, OpenShip records that version as active and warns that storage setup is incomplete. Check the live bindings in Cloudflare before retrying. Resources can still change between provider requests.

OpenShip checks ownership before attaching or detaching a queue consumer. It checks the approved consumers before registering cron schedules, then verifies the complete trigger configuration before activating the Worker. Before enabling workers.dev, OpenShip rechecks the Worker owner, revision and active version. After a restart during activation or verification it also rechecks the approved queues, consumer identities, settings and cron schedules. A Worker with queue consumers and no declared cron schedules must have an empty schedule list. An unexpected schedule blocks the next upload. Correct changed resources or triggers before retrying. An older tag left by a failed consumer update can be replaced only with a matching receipt from that project, credential and revision.

If Cloudflare denies a version, ownership or routing check after a confirmed upload, OpenShip marks the upload **unverified**. If the upload response was lost and Cloudflare denies the follow-up inspection, the upload remains **unconfirmed**. In both cases, restore read access. OpenShip rechecks the same revision without uploading again, enabling routing or attaching domains. A second denial ends the attempt and releases the deployment lock. The previous verified deployment stays selected in OpenShip, even though Cloudflare may already serve the new code. Check the live version and routing in Cloudflare before redeploying.

For HTTP-only Workers, disabling the project serves a temporary 503 response. Enabling it restores the prior version. OpenShip blocks this pause operation for Workers with approved events. Before pausing or deleting a Worker, OpenShip checks live cron schedules even if the project has never configured any. Missing read access or unexpected schedules block the operation. An empty cron list alone allows pausing when the live schedule list is empty. For OpenShip-created Workers with queue consumers, deletion first clears approved cron schedules and confirms the empty schedule list through the API. [Cron changes can take up to 15 minutes to propagate](https://developers.cloudflare.com/workers/configuration/cron-triggers/), so allow for late invocations. OpenShip then detaches matching consumers, removes managed domains and deletes the Worker. Queues remain. If the last step fails, the Worker may still serve HTTP requests. Restore permissions and retry project removal. If a queue was removed separately, OpenShip checks the account inventory for the original queue ID before skipping its consumer. Independently attached domains block deletion until detached in Cloudflare. OpenShip also blocks removal of a Worker that owns Durable Objects to protect its state. Plan a data transfer or retirement in Cloudflare before removing that Worker.

## Understand traffic

Grant analytics read access to see the traffic available to the token. A Workers custom domain uses the active hostname's zone counters. For a workers.dev address, dynamic apps show Worker invocations. Static assets can be served without invoking code, so that address has no site-wide traffic estimate.

For AWS releases, requests and bytes come from CloudFront across all aliases. OpenShip adds Cloudflare visits and geography only when the primary hostname has a verified proxied Cloudflare record pointing at that distribution. DNS-only records give Cloudflare no HTTP traffic to count. Visits are distinct from unique visitors. Path reporting requires enabling path collection for the project.
