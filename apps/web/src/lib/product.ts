/** Public product facts shared by the website and its Markdown representations. */
export const PRODUCT_SUMMARY =
  "OpenShip is an Apache 2.0 deployment platform for applications, databases and infrastructure. Run an always-on self-hosted web dashboard, use managed OpenShip Cloud, or choose the optional desktop app. Deploy through the dashboard, CLI, API, TypeScript SDK or MCP.";

export const CONTROL_PLANE_MODES = [
  {
    title: "Self-hosted web dashboard",
    description:
      "Run OpenShip on your infrastructure for an always-on dashboard, team access, webhooks and automation. Deploy on the same server or manage connected servers.",
    href: "/docs/getting-started/installation",
  },
  {
    title: "Managed OpenShip Cloud",
    description:
      "Let OpenShip operate the platform and managed compute. Your projects share the CPU, memory and storage of their Cloud Space.",
    href: "/pricing",
  },
  {
    title: "Optional desktop app",
    description:
      "Keep the control plane on your Mac, Windows or Linux computer when you want to manage servers without exposing a public dashboard. Deployed workloads keep running when the app closes.",
    href: "/download",
  },
] as const;

export const PRODUCT_ADVANTAGES = {
  control: {
    title: "Your infrastructure. Your control plane.",
    description:
      "Choose managed Cloud, an always-on self-hosted dashboard or optional Desktop. Keep the same deployment workflow as your infrastructure changes.",
    feature: "deploy-anywhere",
  },
  orchestration: {
    title: "Compose, Swarm and Kubernetes",
    description:
      "Run Compose stacks, deploy to connected Docker Swarm managers, or prepare k3s clusters with application replicas. Cluster management is available from self-hosted and desktop controllers.",
    feature: "autoscaling-load-balancing",
  },
  builds: {
    title: "Spend compute on your apps",
    description:
      "Choose the build location on supported deployment paths and reuse build caches. A build on the controller can keep compilation work off a small production server; Desktop is one way to run that controller.",
    feature: "build-performance",
  },
  edge: {
    title: "A direct path to your application",
    description:
      "OpenResty serves traffic without routing requests through the OpenShip API or database. Edge analytics aggregate in memory, and static sites can be served as files without a persistent application process.",
    feature: "traffic-analytics",
  },
  mail: {
    title: "A mail server, built in",
    description:
      "Host mailboxes on OpenShip Cloud, shared or on a dedicated VM, or run a mail server on your own server, with webmail, IMAP and aliases. Send from your app with the Sending API and send-only keys per domain.",
    feature: "mail",
  },
  data: {
    title: "Recovery is part of the platform",
    description:
      "Schedule service backups, choose external storage and retention, and restore through a reviewed workflow. Kubernetes deployments also have dedicated PostgreSQL, Redis and shared-volume operations.",
    feature: "backups-restore",
  },
  automation: {
    title: "One platform for people and agents",
    description:
      "Use the web dashboard, CLI, API, TypeScript SDK and MCP against the same resource permissions. Add CI workflows, scoped AI agents and chat integrations when you need them.",
    feature: "ai-mcp",
  },
  ownership: {
    title: "Apache 2.0. A practical exit path.",
    description:
      "The OpenShip codebase is Apache 2.0 licensed. Deploy on servers you control, import supported Docker workloads and use transfer workflows to move applications and persistent data.",
    feature: "migration-import",
  },
} as const;

export type ProductAdvantage = keyof typeof PRODUCT_ADVANTAGES;

export const DEPLOYMENT_FLOW =
  "Connect a repository and choose a server or cloud account. OpenShip builds your app, checks its health and puts it online with HTTPS on every push.";

export const CLOUD_DESCRIPTION =
  "Deploy from Git to AWS, Google Cloud, Azure, Cloudflare, your own servers or managed OpenShip Cloud.";

export type ProductQuestion = { question: string; answer: string; requiresFreeHosting?: true };

/** The same availability rule applies to visible copy, structured data and Markdown. */
export function visibleProductContent(freeStatic: boolean) {
  return (item: object) => freeStatic || !("requiresFreeHosting" in item && item.requiresFreeHosting);
}

const liveImport = {
  question: "Can I import a live project without changing DNS?",
  answer:
    "Yes. Link a supported AWS application, Cloudflare Worker or Pages site. Review the resources first. Import leaves traffic, code and secrets in your account.",
};

const selfHosting = {
  question: "Is OpenShip free to self-host?",
  answer:
    "Yes. OpenShip is licensed under Apache 2.0. You can run it on your own server for free and pay your infrastructure provider directly.",
};
const gitPush = { question: "What happens after I push to Git?", answer: DEPLOYMENT_FLOW };
const pushToDeploy = {
  question: "Can I get a PaaS experience in my own cloud account?",
  answer:
    "Yes. Connect your account once, choose a GitHub branch and enable Auto Deploy. OpenShip builds and deploys changes from that branch. The resources stay in your account.",
};
const multipleClouds = {
  question: "Can I use more than one cloud provider?",
  answer:
    "Yes. Run a Next.js app on your VPS, an API on AWS and a Worker on Cloudflare. Manage all three from the same OpenShip workspace.",
};
const connectAccount = {
  question: "How do I connect a cloud account?",
  answer:
    "In Settings, open Integrations and choose a cloud provider. Add and verify a named account, then select it as the destination for a project.",
};
const billing = {
  question: "Who bills me for cloud resources?",
  answer:
    "Your provider bills your account for the resources you use. If you manage a VM through OpenShip Cloud, it also uses a server slot on your plan.",
};
const existingServer = {
  question: "Can I use a server I already own?",
  answer:
    "Yes. Select a Linux VM from AWS, Azure or Google Cloud, or connect a reachable server over SSH. Deploy Git repositories, images and Compose stacks to it.",
};

export const FREE_STATIC_HOSTING: ProductQuestion = {
  requiresFreeHosting: true,
  question: "Can I host a static site for free?",
  answer:
    "Yes. Upload a built folder to OpenShip Cloud and it goes live at an HTTPS address ending in .opsh.io. You don't need a payment card, a Git repository or a server. The free plan covers one static site per organization, up to 25 MB and 1,000 files. Apps that need a build step, an API or a database run on a paid Cloud plan or your own server.",
};

export const HOME_QUESTIONS: readonly ProductQuestion[] = [
  {
    question: "What is OpenShip?",
    answer:
      "OpenShip is an open-source deployment platform for apps and databases. Deploy from Git to your servers, a connected cloud account or OpenShip Cloud.",
  },
  gitPush,
  { question: "Which cloud providers does OpenShip support?", answer: CLOUD_DESCRIPTION },
  selfHosting,
  FREE_STATIC_HOSTING,
  liveImport,
  {
    question: "Can I deploy with an AI agent?",
    answer:
      "Yes. Connect your agent to the OpenShip MCP server to inspect projects, start deployments and check logs with the permissions you grant.",
  },
];

export function homeQuestions(freeStatic: boolean) {
  return HOME_QUESTIONS.filter(visibleProductContent(freeStatic));
}

export const CLOUD_QUESTIONS: readonly ProductQuestion[] = [
  pushToDeploy,
  multipleClouds,
  connectAccount,
  billing,
  liveImport,
  existingServer,
];

export const PROVIDER_QUESTIONS = {
  aws: [liveImport, existingServer, billing],
  gcp: [pushToDeploy, existingServer, billing],
  azure: [pushToDeploy, existingServer, billing],
  cloudflare: [liveImport, selfHosting, multipleClouds],
  servers: [selfHosting, existingServer, gitPush],
} as const;

export const PRODUCT_QUESTIONS = [
  {
    question: "Is OpenShip only a desktop app?",
    answer:
      "No. OpenShip has an always-on self-hosted web dashboard and managed Cloud as well as an optional desktop app. Desktop is useful when you want a local control plane without a public dashboard. Webhooks and controller-managed schedules need an available controller; the applications already deployed on your servers keep running independently.",
  },
  {
    question: "Does OpenShip support Compose and multi-node deployments?",
    answer:
      "Yes. OpenShip supports native Docker Compose, deployment to connected Docker Swarm managers and k3s-based Kubernetes clusters. Self-hosted and desktop controllers can manage clusters and application replicas. Kubernetes database and distributed-storage workflows have their own setup; importing an existing Swarm stack is not the same operation as deploying a new project to Swarm.",
  },
  {
    question: "How does OpenShip reduce deployment and serving overhead?",
    answer:
      "Build location, reusable caches and static-file hosting let you avoid unnecessary production work. The OpenResty edge handles routing without an OpenShip API or database call per visitor request. Traffic analytics use bounded in-memory aggregation, keeping collection out of your application code.",
  },
  {
    question: "What does SSH-based server management mean?",
    answer:
      "OpenShip can manage connected servers over SSH without installing a full OpenShip control plane on every target. The target still needs the runtime components used by its workloads, such as Docker and an edge proxy. Runners, cluster runtimes, host integrations and AI agents can add components when those features are enabled.",
  },
  {
    question: "Are scheduled backups included?",
    answer:
      "OpenShip provides scheduled backups, retention and restore workflows for supported stateful services. Choose S3-compatible storage, SFTP, a connected server or supported local storage. Application rollback restores a release; restoring database contents uses a data backup.",
  },
  {
    question: "Can I migrate without rebuilding every service?",
    answer:
      "Existing Docker workloads can be discovered and reviewed through the server import flow. Railway and Vercel have guided imports; other platforms can move through repository, image and data migration. The correct path depends on the source, persistent data and routing. Review the matching migration guide before switching traffic.",
  },
] as const;
