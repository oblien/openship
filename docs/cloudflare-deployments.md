# Deploy a Git project to Cloudflare Workers

Self-hosted OpenShip builds the selected Git commit in a disposable Docker container and publishes to the connected Cloudflare account. Serving the release requires no OpenShip application server.

## Set up the destination

1. Make Docker available to the OpenShip API process. The build container uses the Node.js 24 Bookworm image, up to two CPUs and 4 GiB of memory. The first build may need to pull the image. Install scripts and build commands run inside this container.
2. Set up a workers.dev subdomain in Cloudflare. In OpenShip, choose **New Project**, select a Git repository and choose **Cloudflare** in **Destination**. Connect or select a Cloudflare account with Workers enabled. The account needs an API token with Workers Scripts Write access. A DNS-only OAuth connection cannot publish scripts.
3. Check the application's build settings. Set variables for both phases or select build-only and runtime-only variables. OpenShip passes runtime variables to the Worker as secret bindings. Static sites have no runtime environment. Any value compiled into browser assets is public.
4. In **Routing**, keep the generated workers.dev address or choose a domain in an active zone in the same Cloudflare account. Enable DNS access for that connection. Use an unoccupied hostname. OpenShip checks existing records before attaching a [Worker Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/). Cloudflare handles DNS and certificates. The provider address remains available if custom domain setup needs attention.
5. Deploy. Open the published address and check a page, a direct link and any API routes. Change the source and redeploy to update the same Worker.

## Choose a workload

| Workload           | What OpenShip publishes                                                                                                                                                                                                                                              |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Static site or SPA | The selected output directory as [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/). Use a dedicated directory such as `dist` for built sites. Keep private files outside the published directory.                                    |
| Node.js HTTP app   | A bundled JavaScript entry point wrapped with Cloudflare's [Node HTTP handler](https://developers.cloudflare.com/workers/runtime-apis/nodejs/http/). Listen on `process.env.PORT`. Use the startup file override for a compiled entry point that cannot be inferred. |
| Next.js            | OpenShip runs the vinext migration and compatibility check in the temporary checkout, then bundles the Worker and browser assets. Projects already configured with OpenNext keep that adapter. OpenShip never pushes conversion changes to the repository.           |

Cloudflare's [Next.js guide](https://developers.cloudflare.com/workers/framework-guides/web-apps/nextjs/) labels vinext beta. Exercise your application's dynamic routes, middleware and image handling before switching a production hostname. Applications requiring native Node add-ons, durable local files, additional custom Worker bindings, multiple services or long-running background processes may require changes or a server destination.

## Release lifecycle

OpenShip stages assets before publishing the script and asset reference together. The project owns a stable Worker and records each deployment's revision. A failed build leaves the live release in place. Stop cancels the local build until publishing starts. After a restart, OpenShip reconciles a publish only when the remote revision matches that deployment.

Disabling the project serves a temporary 503 response. Enabling it restores the prior version. Deleting a project removes the Worker and its OpenShip-managed domain bindings. Independently attached domains block deletion until detached in Cloudflare.

## Understand traffic

Grant analytics read access to see the traffic available to the token. A Workers custom domain uses the active hostname's zone counters. For a workers.dev address, dynamic apps show Worker invocations. Static assets can be served without invoking code, so that address has no site-wide traffic estimate.

For AWS releases, requests and bytes come from CloudFront across all aliases. OpenShip adds Cloudflare visits and geography only when the primary hostname has a verified proxied Cloudflare record pointing at that distribution. DNS-only records give Cloudflare no HTTP traffic to count. Visits are distinct from unique visitors. Path reporting requires enabling path collection for the project.
