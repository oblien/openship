import { visibleProductContent } from "./product";

/** One table comparing six self-hosted deployment platforms. Every rival cell was checked
 * against that tool's own documentation, pricing page or repository on the review date.
 * The page and its Markdown representation render this same data. */

export const SELF_HOSTED_COMPARISON_SLUG =
  "openship-vs-coolify-vs-dokploy-vs-caprover-vs-dokku-vs-kamal";
export const SELF_HOSTED_COMPARISON_PATH = `/compare/${SELF_HOSTED_COMPARISON_SLUG}`;
export const SELF_HOSTED_COMPARISON_REVIEWED_AT = "2026-12-08";
/** Comparison pages that link to this table. */
export const SELF_HOSTED_COMPARISON_LINKED_FROM = ["coolify", "dokploy", "caprover", "dokku"];
export const SELF_HOSTED_CORRECTIONS_URL = "https://github.com/oblien/openship/issues";

export const SELF_HOSTED_TOOLS = [
  "OpenShip",
  "Coolify",
  "Dokploy",
  "CapRover",
  "Dokku",
  "Kamal",
] as const;

export const SELF_HOSTED_TITLE = SELF_HOSTED_TOOLS.join(" vs ");

export type Mark = "yes" | "partial" | "no" | "undocumented" | "text";
/** `raw` notes are product names, versions or numbers and stay untranslated. */
export type Cell = { mark: Mark; note?: string; raw?: boolean };
type Row = { label: string; cells: readonly [Cell, Cell, Cell, Cell, Cell, Cell]; requiresFreeHosting?: true };

const yes = (note?: string, raw = false): Cell => ({ mark: "yes", note, raw });
const partial = (note?: string): Cell => ({ mark: "partial", note });
const no = (note?: string): Cell => ({ mark: "no", note });
const undocumented: Cell = { mark: "undocumented" };
const text = (note: string, raw = false): Cell => ({ mark: "text", note, raw });

export const MARK_LABELS: Record<Exclude<Mark, "text">, string> = {
  yes: "Built in",
  partial: "Partial, limited or paid add-on",
  no: "Not available",
  undocumented: "Not documented",
};
export const MARK_SYMBOLS: Record<Exclude<Mark, "text" | "undocumented">, string> = {
  yes: "✅",
  partial: "◐",
  no: "❌",
};

export const SELF_HOSTED_DESCRIPTION =
  "Compare six self-hosted deployment platforms in one table: dashboards, Git, previews, clusters, backups, permissions, AI agents and mail. Every cell is checked against each tool's own documentation.";

export const SELF_HOSTED_DISCLOSURE =
  "Written by the OpenShip team, so we have a stake in this. Every cell is backed by the tool's own documentation, pricing page or GitHub repository, and we list where the others are stronger.";

export const SELF_HOSTED_SUMMARY = {
  lead: "All six deploy apps to servers you control.",
  points: [
    "Coolify, Dokploy, CapRover and OpenShip are self-hosted dashboards.",
    "Dokku is a command-line, Heroku-style PaaS.",
    "Kamal deploys from your laptop or CI with no control plane on the server.",
  ],
  closing:
    "Coolify has the largest community and one-click catalog. Dokploy is strong on Docker Swarm and permissions. CapRover and Dokku run on 1 GB of RAM. Kamal adds nothing to your servers. OpenShip runs apps, databases, k3s or Swarm clusters and your own mail server from one dashboard, lets AI agents operate it through a built-in MCP server, and offers a managed Cloud plan that includes the server.",
};

export const SELF_HOSTED_PICKS = [
  {
    tool: "OpenShip",
    text: "You want apps, databases, k3s or Swarm clusters and domain mail in one project dashboard. AI agents (Claude Code, Cursor, Codex) can deploy and roll back through the built-in MCP server with scoped tokens. Run it on your own servers, keep the control plane private on your laptop with Desktop, or use managed OpenShip Cloud with the server included from $12/month.",
  },
  {
    tool: "Coolify",
    text: "You want the largest community (68k GitHub stars), 360+ one-click services, previews from GitHub, GitLab, Bitbucket and Gitea, and per-resource member access with an audit log.",
  },
  {
    tool: "Dokploy",
    text: "You want Docker Swarm clustering from a dashboard, 700+ templates, and an Enterprise edition with SSO and SCIM.",
  },
  {
    tool: "CapRover",
    text: "You have a 1 GB server and want a long-established dashboard with Docker Swarm, 300+ one-click apps and a fully editable NGINX config.",
  },
  {
    tool: "Dokku",
    text: "You like Heroku's git push workflow, work in a terminal, and want a long-established, minimal PaaS with a large plugin ecosystem.",
  },
  {
    tool: "Kamal",
    text: "You want zero-downtime deploys from your laptop or CI to one or many servers, with no dashboard or control plane on them.",
  },
] as const;

export const SELF_HOSTED_FEATURE_GROUPS: readonly { title: string; rows: readonly Row[] }[] = [
  {
    title: "Deploying",
    rows: [
      {
        label: "Web dashboard",
        cells: [
          yes("Web, plus optional Desktop app"),
          yes(),
          yes(),
          yes("Plus a CLI"),
          partial("Paid Dokku Pro"),
          no("Command-line tool"),
        ],
      },
      {
        label: "Docker Compose deployments",
        cells: [
          yes("Native support"),
          yes(),
          yes(),
          partial("Experimental subset"),
          undocumented,
          undocumented,
        ],
      },
      {
        label: "Git providers",
        cells: [
          yes("GitHub, GitLab.com", true),
          yes("GitHub, GitLab, Bitbucket, Gitea, other Git hosts"),
          yes("GitHub, GitLab, Bitbucket, Gitea", true),
          partial("Any Git repository through a push webhook"),
          partial("git push, or sync any Git URL"),
          no("Builds your local Git checkout"),
        ],
      },
      {
        label: "Preview deployments per pull request",
        cells: [
          yes("GitHub", true),
          yes("GitHub, GitLab, Bitbucket, Gitea", true),
          yes("GitHub", true),
          undocumented,
          partial("Review apps through Dokku's GitHub Action"),
          undocumented,
        ],
      },
      {
        label: "Rollbacks",
        cells: [
          yes(),
          yes(),
          yes(),
          yes(),
          partial("Failed deploys keep the old release; otherwise manual"),
          yes("kamal rollback", true),
        ],
      },
      {
        label: "One-click services and templates",
        cells: [yes("54", true), yes("360+", true), yes("700+", true), yes("300+", true), no(), no()],
      },
    ],
  },
  {
    title: "Infrastructure",
    rows: [
      {
        label: "Multi-node: one app across nodes",
        cells: [
          yes("k3s replicas or a connected Swarm manager (self-hosted and Desktop controllers)"),
          partial("Swarm deprecated, removed in v5"),
          yes("Docker Swarm", true),
          yes("Docker Swarm", true),
          partial("Optional k3s scheduler"),
          yes("Your own load balancer"),
        ],
      },
      {
        label: "Reverse proxy",
        cells: [
          text("OpenResty (on your servers)"),
          text("Traefik or Caddy"),
          text("Traefik", true),
          text("NGINX", true),
          text("NGINX (switchable)"),
          text("kamal-proxy", true),
        ],
      },
      {
        label: "Automatic Let's Encrypt HTTPS",
        cells: [
          yes(),
          yes(),
          yes(),
          yes(),
          partial("Official plugin"),
          partial("Single server only"),
        ],
      },
      {
        label: "Documented minimum server",
        cells: [
          undocumented,
          text("2 GB RAM", true),
          text("2 GB RAM", true),
          text("1 GB RAM", true),
          text("1 GB RAM (2 GB per k3s node)"),
          text("None stated"),
        ],
      },
      {
        label: "Where the dashboard or control plane runs",
        cells: [
          text("On a server, on your computer with the optional Desktop app, or hosted"),
          text("On a server, which can be separate from your app servers, or hosted"),
          text(
            "On a server or a local machine, which can be separate from your app servers, or hosted",
          ),
          text("On the server itself"),
          text("On the server itself"),
          text("On your computer or in CI (no dashboard)"),
        ],
      },
      {
        label: "Managed cloud option",
        cells: [
          yes("Server included, or manage your own servers"),
          yes("Dashboard only, your servers"),
          yes("Server included, or dashboard only"),
          no(),
          no(),
          no(),
        ],
      },
      {
        label: "Free hosted static site",
        requiresFreeHosting: true,
        cells: [yes("One site on OpenShip Cloud, uploaded as a folder"), no(), no(), no(), no(), no()],
      },
      {
        label: "Adopt Docker containers already running",
        cells: [
          yes("Scan, then adopt in place"),
          undocumented,
          undocumented,
          undocumented,
          undocumented,
          undocumented,
        ],
      },
    ],
  },
  {
    title: "Data",
    rows: [
      {
        label: "Databases",
        cells: [
          yes(),
          yes(),
          yes(),
          partial("As one-click apps"),
          partial("Official plugins"),
          partial("Accessories"),
        ],
      },
      {
        label: "Scheduled backups off the server",
        cells: [
          yes("S3-compatible, SFTP or another server"),
          yes("S3-compatible, SFTP, FTPS or WebDAV"),
          yes("S3", true),
          no(),
          partial("Database plugins, to S3"),
          undocumented,
        ],
      },
      {
        label: "Volume backups",
        cells: [yes(), yes(), yes("Named volumes"), no(), undocumented, undocumented],
      },
    ],
  },
  {
    title: "Team, automation and extras",
    rows: [
      {
        label: "Roles and permissions",
        cells: [
          yes("Roles, restricted members with per-resource grants, scoped tokens, audit log"),
          yes("Roles plus per-resource access and an audit log"),
          yes("Per-member; custom roles, SSO and audit logs in Enterprise"),
          undocumented,
          undocumented,
          undocumented,
        ],
      },
      {
        label: "MCP server for AI agents",
        cells: [
          yes("Built in, plus Claude Code and Codex plugins"),
          yes("Built in"),
          yes("Separate package @dokploy/mcp"),
          undocumented,
          undocumented,
          undocumented,
        ],
      },
      {
        label: "Mail server (mailboxes, webmail)",
        cells: [
          yes("Built in on self-hosted and Desktop; sending API on Cloud"),
          partial("Stalwart as a one-click service"),
          partial("Stalwart or Mailu template"),
          partial("Stalwart or iRedMail one-click app"),
          undocumented,
          undocumented,
        ],
      },
      {
        label: "License",
        cells: [
          text("Apache-2.0", true),
          text("Apache-2.0", true),
          text("Apache-2.0 plus source-available parts"),
          text("Apache-2.0", true),
          text("MIT", true),
          text("MIT", true),
        ],
      },
    ],
  },
];

/** Prices are monthly, in US dollars, as published on the review date. */
export const SELF_HOSTED_HOSTED_OPTIONS = [
  {
    option: "OpenShip Cloud Free",
    requiresFreeHosting: true,
    what: "One static site from a built folder: up to 25 MB and 1,000 files, no payment card",
    price: "$0",
  },
  {
    option: "OpenShip Cloud Hobby",
    what: "Server included: 1 vCPU, 4 GB RAM, 50 GB storage, up to 3 projects",
    price: "$12",
  },
  {
    option: "OpenShip Cloud Starter",
    what: "Server included: 2 vCPU, 8 GB RAM, 128 GB storage, up to 10 projects",
    price: "$24",
  },
  {
    option: "OpenShip Cloud Pro / Scale",
    what: "4 vCPU, 16 GB RAM, 250 GB / 8 vCPU, 32 GB RAM, 600 GB; up to 25 / 50 projects",
    price: "$47 / $119",
  },
  {
    option: "OpenShip Manage",
    what: "Hosted control plane, your servers",
    price: "$5 for 3 servers, $3 per extra server",
  },
  {
    option: "Coolify Cloud",
    what: "Hosted dashboard, your servers",
    price: "$5 for 2 servers, $3 per extra server",
  },
  {
    option: "Dokploy Cloud Hobby / Starter",
    what: "Server included: 1 vCPU, 2 GB RAM / 2 vCPU, 4 GB RAM",
    price: "$19.99 / $39.99",
  },
  {
    option: "Dokploy Connect",
    what: "Hosted dashboard, your servers",
    price: "$4.50 per server; Startup $15 with 3 servers",
  },
  {
    option: "CapRover, Dokku, Kamal",
    what: "Self-hosted only (CapRover and Dokku sell paid Pro add-ons)",
    price: "Free, plus your server",
  },
] as const;

export const SELF_HOSTED_HOSTED_NOTE =
  "Compute includes a server. Manage lets you connect servers you already pay for. All six platforms are free to self-host.";

export const SELF_HOSTED_STRENGTHS = [
  {
    topic: "Community and catalog",
    points: [
      "Coolify has the most GitHub stars (68k), a 21k+ member Discord community and 360+ one-click services.",
      "Dokploy has 700+ templates.",
    ],
  },
  {
    topic: "Git providers",
    points: [
      "Coolify and Dokploy connect to GitHub, GitLab, Bitbucket and Gitea, and Coolify builds previews on all four. OpenShip connects GitHub and GitLab.com, and builds pull request previews from GitHub.",
    ],
  },
  {
    topic: "Permissions",
    points: [
      "Coolify gives per-project and per-resource member access and an audit log.",
      "Dokploy gives per-member permissions in its free edition, and Enterprise adds SSO, SCIM, custom roles and audit logs.",
    ],
  },
  {
    topic: "Backup destinations",
    points: ["Coolify sends backups to S3-compatible, SFTP, FTPS or WebDAV storage."],
  },
  {
    topic: "Footprint",
    points: [
      "CapRover and Dokku document 1 GB minimums.",
      "Kamal adds no control plane to your servers.",
    ],
  },
  {
    topic: "Workflow fit",
    points: [
      "Dokku is the closest to Heroku's git push.",
      "Kamal is the most direct path from a repository to servers without a dashboard.",
      "CapRover lets you edit the full NGINX template per app.",
    ],
  },
  {
    topic: "Track record",
    points: [
      "Dokku (2013), CapRover (2017) and Coolify (2021) have years of production use and forum answers.",
    ],
  },
] as const;

export const SELF_HOSTED_LIMITS = [
  "k3s and Swarm clusters need a self-hosted or Desktop controller. Hosted Cloud doesn't manage them.",
  "Policy-driven autoscaling (CPU or traffic thresholds) isn't implemented. Replicas are set by hand.",
  "Connecting an existing Swarm manager doesn't import its existing stacks.",
  "Owner, Admin and Member are broad roles. Per-resource limits use the Restricted role or scoped tokens.",
] as const;

export const SELF_HOSTED_PROFILES = [
  {
    tool: "OpenShip",
    text: "Open source (Apache-2.0), on your servers or managed OpenShip Cloud. One project holds application code, Docker Compose services, databases, domains and backups, with clusters on k3s or a connected Docker Swarm. It runs your own mail server with mailboxes and webmail, and OpenShip Cloud adds a sending API with a send-only key per verified domain. It can scan Docker workloads already running on a server and adopt them in place, and back up to S3-compatible storage, SFTP or another server. Run the dashboard on a server, keep the control plane private with Desktop, or use Cloud from $12/month with the server included. AI agents can operate everything through the built-in MCP server, with read-only or scoped tokens limited to chosen projects, servers and actions.",
  },
  {
    tool: "Coolify",
    text: "Open source (Apache-2.0), with a web dashboard for apps, databases and 360+ one-click services on any server you can reach over SSH. Built in: database and volume backups to S3-compatible, SFTP, FTPS or WebDAV storage, previews on GitHub, GitLab, Bitbucket and Gitea, roles with per-resource access and an audit log, an API, a CLI and an MCP server. Coolify Cloud hosts the dashboard from $5/month for 2 servers. Trade-offs: a 2 GB RAM minimum, and Docker Swarm is deprecated and will be removed in v5.",
  },
  {
    tool: "Dokploy",
    text: "A self-hosted dashboard with Docker Compose, Docker Swarm clustering, Traefik, GitHub previews and 700+ templates, plus database and named-volume backups to S3. Per-member permissions are in the free edition; Enterprise adds SSO, SCIM, custom roles and audit logs. Dokploy Cloud includes the server from $19.99/month, and Dokploy Connect hosts only the dashboard for your servers from $4.50 per server. Most code is Apache-2.0, and a proprietary folder is source-available. MCP is a separate package (@dokploy/mcp).",
  },
  {
    tool: "CapRover",
    text: "An Apache-2.0 PaaS on Docker, NGINX, Let's Encrypt and Docker Swarm, with a dashboard, a CLI and 300+ one-click apps. It runs on 1 GB of RAM. Docker Compose support is an experimental subset, and the built-in backup covers CapRover's own configuration, not volumes or database contents. CapRover Pro, a paid add-on, adds two-factor login and alerts.",
  },
  {
    tool: "Dokku",
    text: "An MIT-licensed, Heroku-style PaaS: git push to your server, with buildpacks or Dockerfiles. Databases and Let's Encrypt come from official plugins, and the database plugins can schedule backups to S3. It is command-line first; the web UI and a JSON API are in the paid Dokku Pro. It runs on one host by default (1 GB RAM), with an optional k3s scheduler.",
  },
  {
    tool: "Kamal",
    text: "An MIT-licensed deploy tool from 37signals, run from your machine or CI. It connects over SSH, installs Docker if missing, and deploys with zero downtime behind kamal-proxy. Databases are accessories without zero-downtime deploys. Let's Encrypt works on a single server; several servers need your own load balancer.",
  },
] as const;

export const SELF_HOSTED_FAQ = [
  {
    question: "How does OpenShip compare with Coolify and Dokploy?",
    answer:
      "All three are self-hosted platforms with a web dashboard, Git and Docker Compose deployments, databases, automatic HTTPS, rollbacks and scheduled backups. OpenShip also has an optional Desktop app that runs its dashboard on your computer instead of a server. They aren't identical: Coolify and Dokploy connect to more Git providers and have larger one-click catalogs. CapRover and Dokku cover parts of this list, as the table shows.",
  },
  {
    question: "Which of these can an AI coding agent like Claude Code or Cursor operate?",
    answer:
      "OpenShip and Coolify have built-in MCP servers. Dokploy publishes @dokploy/mcp as a separate package. OpenShip also ships Claude Code and Codex plugins and scopes each agent's token to the projects and actions it needs.",
  },
  {
    question: "Which run on the smallest server?",
    answer:
      "Kamal adds no control plane. Of the dashboards, CapRover and Dokku document 1 GB of RAM, and Coolify and Dokploy document 2 GB. OpenShip doesn't document a minimum yet.",
  },
  {
    question: "Does the OpenShip Desktop app use my server's resources?",
    answer:
      "No. The app runs on your computer with its own dashboard, API and database, and manages your server over SSH. Your server still needs resources for your apps, Docker, the reverse proxy, and any builds or backups that run there. Coolify and Dokploy can also keep their dashboard off your app server, by running it on a separate machine. If you connect Desktop to an OpenShip instance on a server, that instance uses the server's resources. Webhooks and scheduled jobs need a controller that stays available, so a self-hosted web dashboard or OpenShip Cloud suits those better.",
  },
  {
    question: "Which have a managed cloud?",
    answer:
      "OpenShip Cloud and Dokploy Cloud include the server. OpenShip Manage, Coolify Cloud and Dokploy Connect host only the dashboard for your own servers. CapRover, Dokku and Kamal are self-hosted only.",
  },
  {
    question: "Which can host a static site for free?",
    requiresFreeHosting: true,
    answer:
      "OpenShip Cloud hosts one static site for free. Upload a built folder, up to 25 MB and 1,000 files, and it goes live at an HTTPS .opsh.io address with no payment card. We found no free hosted plan for the other five. All six are free to self-host on a server you provide.",
  },
  {
    question: "Which deploy Docker Compose files?",
    answer:
      "OpenShip, Coolify and Dokploy, natively. CapRover supports an experimental subset. We found no Compose deployment in Dokku's or Kamal's docs.",
  },
  {
    question: "Which can run their own mail server?",
    answer:
      "OpenShip sets up and manages its own mail server from the dashboard on self-hosted and Desktop controllers: mailboxes, webmail and mail DNS. OpenShip Cloud also has a sending API with a send-only key per verified domain. Coolify, Dokploy and CapRover can deploy a third-party mail server, such as Stalwart, from their one-click catalogs.",
  },
] as const;

export const SELF_HOSTED_CORRECTIONS =
  "Tools change quickly. If a cell is wrong, open an issue with a link to the tool's official docs, and we'll update the page and the review date.";

/** First-party sources, one list per tool. Labels are page addresses, not prose. */
export const SELF_HOSTED_SOURCES: readonly { tool: string; links: readonly string[] }[] = [
  {
    tool: "OpenShip",
    links: [
      "https://openship.io/pricing",
      "https://openship.io/apps",
      "https://openship.io/docs/getting-started/installation",
      "https://openship.io/docs/architecture/runtime-model",
      "https://openship.io/docs/api/git",
      "https://openship.io/docs/guides/preview-environments",
      "https://openship.io/docs/guides/mcp-clusters-and-scaling",
      "https://openship.io/docs/guides/backups-restore",
      "https://openship.io/docs/guides/teams-members",
      "https://openship.io/docs/guides/email-webmail",
      "https://openship.io/docs/api/mail",
      "https://openship.io/docs/guides/free-static-hosting",
      "https://openship.io/docs/guides/migrate-from-coolify-dokploy-dokku",
      "https://openship.io/docs/mcp",
      "https://github.com/oblien/openship",
    ],
  },
  {
    tool: "Coolify",
    links: [
      "https://coolify.io/pricing",
      "https://coolify.io/docs/start-with-self-hosted",
      "https://coolify.io/docs/core/infrastructure/servers/overview",
      "https://coolify.io/docs/applications/sources/overview",
      "https://coolify.io/docs/applications/deployments/preview-deployments",
      "https://coolify.io/docs/core/networking/proxy/overview",
      "https://coolify.io/docs/databases/backups",
      "https://coolify.io/docs/core/persistent-storage/storage-mounts/backups",
      "https://coolify.io/docs/core/team/roles-and-permissions",
      "https://coolify.io/docs/core/infrastructure/scaling/docker-swarm",
      "https://coolify.io/docs/mcp/overview",
      "https://coolify.io/docs/services/stalwart",
      "https://github.com/coollabsio/coolify",
    ],
  },
  {
    tool: "Dokploy",
    links: [
      "https://dokploy.com/pricing",
      "https://docs.dokploy.com/docs/core/installation",
      "https://docs.dokploy.com/docs/core/remote-servers",
      "https://docs.dokploy.com/docs/core/applications/preview-deployments",
      "https://docs.dokploy.com/docs/core/databases/backups",
      "https://docs.dokploy.com/docs/core/volume-backups",
      "https://docs.dokploy.com/docs/core/permissions",
      "https://docs.dokploy.com/docs/core/differences",
      "https://docs.dokploy.com/docs/core/cluster",
      "https://docs.dokploy.com/docs/core/mcp",
      "https://docs.dokploy.com/docs/core/cloud",
      "https://github.com/Dokploy/dokploy",
      "https://github.com/Dokploy/templates",
    ],
  },
  {
    tool: "CapRover",
    links: [
      "https://caprover.com",
      "https://caprover.com/docs/installation",
      "https://caprover.com/docs/deployments/git",
      "https://caprover.com/docs/deployments/other/docker-compose",
      "https://caprover.com/docs/deployments/builds-logs",
      "https://caprover.com/docs/domains/advanced-nginx",
      "https://caprover.com/docs/server/backup",
      "https://caprover.com/docs/server",
      "https://github.com/caprover/caprover",
      "https://github.com/caprover/one-click-apps",
    ],
  },
  {
    tool: "Dokku",
    links: [
      "https://github.com/dokku/dokku/blob/master/docs/getting-started/installation/index.md",
      "https://github.com/dokku/dokku/blob/master/docs/enterprise/pro.md",
      "https://github.com/dokku/dokku/blob/master/docs/deployment/methods/git.md",
      "https://github.com/dokku/dokku/blob/master/docs/networking/proxy-management.md",
      "https://github.com/dokku/dokku/blob/master/docs/community/plugins.md",
      "https://github.com/dokku/dokku/blob/master/docs/deployment/schedulers/k3s.md",
      "https://github.com/dokku/github-action",
      "https://github.com/dokku/dokku-postgres",
    ],
  },
  {
    tool: "Kamal",
    links: [
      "https://kamal-deploy.org/docs/installation/",
      "https://kamal-deploy.org/docs/commands/build/",
      "https://kamal-deploy.org/docs/commands/rollback/",
      "https://kamal-deploy.org/docs/configuration/proxy/",
      "https://kamal-deploy.org/docs/configuration/accessories/",
      "https://github.com/basecamp/kamal",
    ],
  },
];

/** Section headings and labels shared by the page and its Markdown representation. */
export const SELF_HOSTED_LABELS = {
  lastVerified: "Last verified: {date}",
  summary: "Summary",
  pick: "Which should you pick?",
  features: "Feature comparison",
  feature: "Feature",
  legend:
    "✅ built in · ◐ partial, limited or paid add-on · ❌ not available · “Not documented” means we did not find it in that tool's docs, not that the tool lacks it.",
  hosted: "Managed and hosted options",
  hostedDescription: "Monthly prices, as published on {date}.",
  option: "Option",
  what: "What you get",
  price: "Price",
  stronger: "Where the others are stronger",
  limits: "OpenShip's limits",
  profiles: "The six tools in one paragraph each",
  faq: "Frequently asked questions",
  corrections: "Corrections",
  report: "Report a correction on GitHub",
  sources: "Sources",
  sourcesDescription: "Each tool's own documentation, pricing page or repository.",
  linkLabel: "Compare OpenShip, Coolify, Dokploy, CapRover, Dokku and Kamal in one table",
} as const;

/** Prices such as "$12" carry no words to translate. */
export const hasWords = (value: string) => /[a-z]{2}/i.test(value);

/** Keep the comparison, structured FAQ and Markdown on the same catalog snapshot. */
export function selfHostedComparison(freeStatic: boolean) {
  const visible = visibleProductContent(freeStatic);
  return {
    groups: SELF_HOSTED_FEATURE_GROUPS.map(group => ({ ...group, rows: group.rows.filter(visible) })),
    options: SELF_HOSTED_HOSTED_OPTIONS.filter(visible),
    faq: SELF_HOSTED_FAQ.filter(visible),
  };
}

/** Every English source string the page translates; the catalog tests read this list. */
export function selfHostedComparisonCopy(): string[] {
  const cells = SELF_HOSTED_FEATURE_GROUPS.flatMap((group) => [
    group.title,
    ...group.rows.flatMap((row) => [
      row.label,
      ...row.cells.flatMap((cell) => (cell.note && !cell.raw ? [cell.note] : [])),
    ]),
  ]);
  return [
    ...new Set([
      SELF_HOSTED_DESCRIPTION,
      SELF_HOSTED_DISCLOSURE,
      SELF_HOSTED_SUMMARY.lead,
      ...SELF_HOSTED_SUMMARY.points,
      SELF_HOSTED_SUMMARY.closing,
      ...SELF_HOSTED_PICKS.map((item) => item.text),
      ...Object.values(MARK_LABELS),
      ...cells,
      ...SELF_HOSTED_HOSTED_OPTIONS.flatMap((item) =>
        [item.what, item.price].filter(hasWords),
      ),
      SELF_HOSTED_HOSTED_NOTE,
      ...SELF_HOSTED_STRENGTHS.flatMap((item) => [item.topic, ...item.points]),
      ...SELF_HOSTED_LIMITS,
      ...SELF_HOSTED_PROFILES.map((item) => item.text),
      ...SELF_HOSTED_FAQ.flatMap((item) => [item.question, item.answer]),
      SELF_HOSTED_CORRECTIONS,
      ...Object.values(SELF_HOSTED_LABELS),
    ]),
  ];
}
