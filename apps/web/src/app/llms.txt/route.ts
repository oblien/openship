import { PRODUCT_SUMMARY, CONTROL_PLANE_MODES, PRODUCT_ADVANTAGES } from "@/lib/product";
import { DEPLOYMENT_DESTINATIONS, providerPath } from "@/lib/cloud-providers";
import { localizedHref } from "@/i18n/routing";
import { blogPosts } from "@/lib/blog";
import { mdUrlFor } from "@/lib/llms";
import { SITE_URL } from "@/lib/sitemap-builder";
import { SELF_HOSTED_COMPARISON_PATH, SELF_HOSTED_TITLE } from "@/lib/self-hosted-comparison";

export const dynamic = "force-static";

/** Concise product context; detailed catalogs live behind the linked Markdown pages. */
export function GET() {
  const lines = [
    "# OpenShip",
    "",
    `> ${PRODUCT_SUMMARY}`,
    "",
    ...CONTROL_PLANE_MODES.map((mode) => `${mode.title}: ${mode.description}\n`),
    "## Capabilities",
    ...Object.values(PRODUCT_ADVANTAGES).map(
      (item) => `- [${item.title}](${SITE_URL}/features/${item.feature}.md): ${item.description}`,
    ),
    "",
    "## Product and migration",
    `- [OpenShip overview](${SITE_URL}/index.md): deployment workflow, self-hosting, imports and MCP access.`,
    `- [AI agents and cloud automation](${SITE_URL}/agents.md): connect an MCP client, diagnose failed builds and automate service recovery.`,
    `- [Cloud providers](${SITE_URL}/cloud-providers.md): deploy from Git to your cloud account, a VPS or managed OpenShip Cloud.`,
    ...DEPLOYMENT_DESTINATIONS.map(
      ({ id, headline, summary }) =>
        `- [${headline}](${SITE_URL}${providerPath(id)}.md): ${summary}`,
    ),
    `- [Managed OpenShip Cloud](${SITE_URL}/deployments): Docker hosting, migration and plans.`,
    `- [Complete feature catalog](${SITE_URL}/features.md): feature details, availability, deployment modes and common questions.`,
    `- [Platform comparisons](${SITE_URL}/compare.md): OpenShip advantages, provider capabilities, official sources and migration paths.`,
    `- [${SELF_HOSTED_TITLE}](${SITE_URL}${SELF_HOSTED_COMPARISON_PATH}.md): one table comparing six self-hosted deployment platforms, with first-party sources for every cell.`,
    `- [Migration guides](${SITE_URL}/migrate): guided platform imports, Docker server imports and repository/data migration.`,
    `- [App deployments](${SITE_URL}/deployments): GitHub and Docker Compose hosting on your own VPS or OpenShip Cloud.`,
    `- [Pricing](${SITE_URL}/pricing.md): current self-hosted, OpenShip Cloud and server-management prices.`,
    `- [Free static site hosting](${SITE_URL}/docs/guides/free-static-hosting.md): upload a built folder to OpenShip Cloud and get an HTTPS .opsh.io address. One site, up to 25 MB and 1,000 files, no payment card.`,
    `- [OpenShip Mail](${SITE_URL}/email.md): Sending API, shared and dedicated mailboxes, prices and AI agent access.`,
    `- [Cloud SLA](${SITE_URL}/sla): coverage, service credits and claim requirements.`,
    "",
    "## Cloud hosting, deployment and security guides",
    `- [Cloud hosting guides](${SITE_URL}/docs/cloud.md): plan capacity, deploy a stack, check migrations and rehearse recovery.`,
    ...blogPosts("en").map(
      ({ url, data }) =>
        `- [${data.title}](${mdUrlFor(localizedHref(url, "en"))}) (${data.date}): ${data.description ?? ""}`,
    ),
    "",
    "## Technical documentation",
    `- [Documentation index](${SITE_URL}/docs/llms.txt): every documentation page with a Markdown link.`,
    `- [Runtime model](${SITE_URL}/docs/architecture/runtime-model.md): controllers, destinations, build placement and traffic routing.`,
    `- [Clusters and scaling](${SITE_URL}/docs/guides/mcp-clusters-and-scaling.md): k3s, connected Swarm, replicas, databases and shared storage, including prerequisites and limits.`,
    `- [Backups and restore](${SITE_URL}/docs/guides/backups-restore.md): schedules, destinations, retention and recovery.`,
    `- [API](${SITE_URL}/docs/api.md): shared operations for the dashboard, CLI, SDK and MCP.`,
    "",
    "## Optional",
    `- [Complete product and documentation text](${SITE_URL}/llms-full.txt): the English product catalog, comparisons and technical documentation in one file.`,
    `- [Source code](https://github.com/oblien/openship): Apache 2.0 codebase and release history.`,
    "",
    "Public product pages are available in English, Arabic, German, Spanish, French, Japanese, Portuguese, Russian, Turkish and Chinese. The overview, agents, cloud providers, features and comparisons have localized Markdown versions, including /ar/index.md, /de/cloud-providers.md and /fr/compare/dokploy.md. Technical documentation is in English.",
    "",
  ];
  return new Response(lines.join("\n"), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
