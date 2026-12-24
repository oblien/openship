import { CLOUD_ACCOUNTS, type CloudAccountProvider } from "@repo/core";

export const CLOUD_INTRO =
  "Connect your repository and choose where your app runs. Turn on Auto Deploy to ship changes with a Git push, without building a separate pipeline for every cloud.";

export const CLOUD_TITLE = "Cloud providers and deployment options";

export type Service = { name: string; detail: string; icon: string };
type DeploymentExample = {
  headline: string;
  summary: string;
  setup: string;
  highlights: { title: string; description: string; feature: string }[];
  guide: string;
  title: string;
  description: string;
  options: string;
  runtime: Service;
  resources: Service[];
};

const CLOUD_SETUP_GUIDE = "/docs/guides/cloud-account-destinations";

const featuredClouds = [
  "aws",
  "gcp",
  "azure",
  "cloudflare",
] as const satisfies readonly CloudAccountProvider[];
type FeaturedCloud = (typeof featuredClouds)[number];

const profiles: Record<FeaturedCloud, DeploymentExample> = {
  aws: {
    headline: "Deploy Docker Compose to AWS",
    summary:
      "Push your Compose file to Git. OpenShip turns it into services, workers and scheduled jobs on ECS Fargate.",
    setup:
      "Connect an AWS role, pick a region and review the resources and estimated monthly cost before you deploy.",
    highlights: [
      {
        title: "Keep your Compose file",
        description:
          "Run your API and workers on Fargate with RDS, ElastiCache and EFS. Skip the work of writing ECS task definitions by hand.",
        feature: "managed-cloud-deployments",
      },
      {
        title: "Choose how each app runs",
        description:
          "Use EC2 for a full server, Lambda for a Node.js app or S3 and CloudFront for a static build.",
        feature: "deploy-anywhere",
      },
      {
        title: "Bring a live app",
        description:
          "Link an existing ECS service or Lambda function without changing DNS. Review its dependencies before making changes.",
        feature: "cloud-imports",
      },
    ],
    guide: `${CLOUD_SETUP_GUIDE}#amazon-web-services`,
    title: "Launch on AWS from one file.",
    description:
      "Turn a Docker Compose file into ECS services, workers and scheduled jobs. Review resources and monthly cost estimates before you deploy.",
    options: "Run apps on Lambda or EC2, or serve static sites with S3 and CloudFront.",
    runtime: {
      name: CLOUD_ACCOUNTS.aws.hosting.compose,
      detail: "us-east-1",
      icon: "/provider-logos/aws-ecs.svg",
    },
    resources: [
      { name: "RDS", detail: "PostgreSQL", icon: "/provider-logos/aws-rds.svg" },
      { name: "ElastiCache", detail: "Valkey", icon: "/provider-logos/aws-elasticache.svg" },
      { name: "EFS", detail: "Shared files", icon: "/provider-logos/aws-efs.svg" },
    ],
  },
  cloudflare: {
    headline: "Deploy Cloudflare Workers from Git",
    summary:
      "Use your existing Wrangler configuration with self-hosted OpenShip. Build and publish a Worker and its assets straight from your repository.",
    setup:
      "Choose a Cloudflare account and environment. Review the proposed changes, then publish without running Wrangler by hand.",
    highlights: [
      {
        title: "See what will change",
        description:
          "Check bindings, queues and schedules before publishing. When connecting an existing Worker, compare the live code first.",
        feature: "managed-cloud-deployments",
      },
      {
        title: "Ship code and assets together",
        description:
          "Publish a static build or bundle assets with a Worker. Use D1 for data, Workers KV for sessions and R2 for files.",
        feature: "static-sites-workers",
      },
      {
        title: "Start with a live Worker",
        description:
          "Link a Worker or Pages project without moving traffic. Start with read-only access and grant publishing access when you need it.",
        feature: "cloud-imports",
      },
    ],
    guide: `${CLOUD_SETUP_GUIDE}#cloudflare-workers-and-static-sites`,
    title: "Take your site worldwide.",
    description:
      "Publish your site or Worker from Git with self-hosted OpenShip. Auto-configure Cloudflare DNS for apps on your own servers, too.",
    options: "Store data in D1, sessions in Workers KV and files in R2.",
    runtime: {
      name: "Cloudflare Workers",
      detail: "storefront",
      icon: "/provider-logos/cloudflare-workers.svg",
    },
    resources: [
      { name: "D1", detail: "DB", icon: "/provider-logos/cloudflare-d1.svg" },
      { name: "Workers KV", detail: "SESSIONS", icon: "/provider-logos/cloudflare-kv.svg" },
      { name: "R2", detail: "ASSETS", icon: "/provider-logos/cloudflare-r2.svg" },
    ],
  },
  azure: {
    headline: "Deploy to Azure from Git",
    summary:
      "Connect your Azure subscription and deploy to a Linux VM. OpenShip handles the Docker build, routing and HTTPS for your app.",
    setup:
      "Choose your resource group and reuse a VM or create one. Review the estimated cost before provisioning a new machine.",
    highlights: [
      {
        title: "Deploy on every push",
        description:
          "Choose a branch and enable Auto Deploy. OpenShip builds your app and checks that it starts before routing traffic.",
        feature: "push-to-deploy",
      },
      {
        title: "Connect your domain",
        description:
          "With Azure DNS access, publish records from OpenShip and manage your app’s HTTPS certificate in the same dashboard.",
        feature: "domains-ssl",
      },
      {
        title: "Reuse your Azure services",
        description:
          "Keep Azure SQL, Managed Redis and Blob Storage in your stack. Review spending by resource group with billing access.",
        feature: "cloud-accounts",
      },
    ],
    guide: `${CLOUD_SETUP_GUIDE}#microsoft-azure`,
    title: "Bring your app to Azure.",
    description:
      "Deploy from Git, connect your domain with Azure DNS and track costs by resource group.",
    options:
      "Your app can use Azure SQL, Managed Redis and Blob Storage alongside an existing API on App Service.",
    runtime: {
      name: "Azure VM",
      detail: "westeurope",
      icon: "/provider-logos/azure-virtual-machine.svg",
    },
    resources: [
      { name: "Azure SQL", detail: "orders", icon: "/provider-logos/azure-sql.svg" },
      { name: "Managed Redis", detail: "carts", icon: "/provider-logos/azure-redis.svg" },
      { name: "Blob Storage", detail: "images", icon: "/provider-logos/azure-storage.svg" },
    ],
  },
  gcp: {
    headline: "Deploy to Google Cloud from Git",
    summary:
      "Choose a Compute Engine VM and push your code. OpenShip builds and runs your containers without a manual SSH session for every release.",
    setup:
      "Pick an existing VM or create one in your project. OpenShip can provision the disk, network and public IP together.",
    highlights: [
      {
        title: "Size the VM for your app",
        description:
          "Compare machine types in your region and choose a disk size. Run your web app and background jobs on the same machine.",
        feature: "server-management",
      },
      {
        title: "Keep your data in place",
        description:
          "Connect your app to Cloud SQL and Cloud Storage. Your existing Cloud Run services can keep running alongside it.",
        feature: "managed-databases",
      },
      {
        title: "Trace a release to a commit",
        description:
          "Follow a push from build output to container logs. Check CPU and memory use before deciding to resize the VM.",
        feature: "logs-monitoring",
      },
    ],
    guide: `${CLOUD_SETUP_GUIDE}#google-cloud`,
    title: "Run apps and jobs.",
    description:
      "Deploy apps and background jobs to Compute Engine with a Git push. Follow each release in OpenShip.",
    options:
      "Use Cloud SQL and Cloud Storage with your Cloud Run services, and analyze data in BigQuery.",
    runtime: {
      name: "Compute Engine",
      detail: "us-central1",
      icon: "/provider-logos/gcp.png",
    },
    resources: [
      { name: "Cloud SQL", detail: "PostgreSQL", icon: "/provider-logos/gcp-cloud-sql.svg" },
      { name: "Cloud Storage", detail: "catalog", icon: "/provider-logos/gcp-cloud-storage.svg" },
      { name: "BigQuery", detail: "sales", icon: "/provider-logos/gcp-bigquery.svg" },
    ],
  },
};

// A deployment destination can be a connected Linux server without a cloud account.
export type DeploymentDestination = DeploymentExample & {
  id: FeaturedCloud | "servers";
  name: string;
  shortName: string;
  logo: string;
};

const composeStack: Service[] = [
  { name: "Next.js", detail: "web", icon: "/app-logos/nextdotjs.svg" },
  { name: "Node.js", detail: "worker", icon: "/app-logos/nodejs.svg" },
  { name: "PostgreSQL", detail: "db", icon: "/app-logos/postgresql.svg" },
  { name: "Redis", detail: "cache", icon: "/app-logos/redis.png" },
];

export const DEPLOYMENT_DESTINATIONS: DeploymentDestination[] = [
  ...featuredClouds.map((id) => {
    const account = CLOUD_ACCOUNTS[id];
    return {
      id,
      name: account.label,
      shortName: account.shortName,
      logo: `/provider-logos/${id}.${id === "gcp" ? "png" : "svg"}`,
      ...profiles[id],
    };
  }),
  {
    id: "servers",
    name: "Your servers",
    shortName: "VPS",
    logo: "/provider-logos/servers.svg",
    headline: "Deploy Docker apps to your VPS",
    summary:
      "Connect your server over SSH once. OpenShip sets up Docker and lets you deploy from Git without logging back in for every update.",
    setup:
      "Use a VPS, dedicated server or homelab. Self-host OpenShip for free and keep paying your existing hosting provider.",
    highlights: [
      {
        title: "Run your whole stack",
        description:
          "Deploy a Next.js app, a Node.js worker, PostgreSQL and Redis from one Compose file. Inspect the logs for each service separately.",
        feature: "compose-multi-service",
      },
      {
        title: "Push a fix or roll back",
        description:
          "Enable Auto Deploy on your main branch. If a change goes wrong, select a previous release from the dashboard.",
        feature: "instant-rollbacks",
      },
      {
        title: "Protect your data",
        description:
          "Schedule backups for databases and volumes, choose where to store them and review what a restore will replace.",
        feature: "backups-restore",
      },
    ],
    guide: "/docs/guides/custom-servers",
    title: "Run Docker on your VPS.",
    description:
      "Connect over SSH and deploy a Next.js app, a Node.js worker, PostgreSQL and Redis with one Docker Compose file.",
    options: "Connect a domain, inspect logs by service and roll back to a previous release.",
    runtime: { name: "Linux VPS", detail: "storefront-prod", icon: "/provider-logos/servers.svg" },
    resources: composeStack,
  },
];

export function providerSlug(id: DeploymentDestination["id"]) {
  return id === "gcp" ? "google-cloud" : id;
}

export function providerPath(id: DeploymentDestination["id"]) {
  return `/cloud-providers/${providerSlug(id)}`;
}

export function getProvider(slug: string) {
  return DEPLOYMENT_DESTINATIONS.find(({ id }) => providerSlug(id) === slug);
}

// A VPS is the machine hosting the stack. Only its four application services
// belong in the directory, while the homepage diagram also shows the host.
export function exampleStack({ id, runtime, resources }: DeploymentDestination) {
  return id === "servers" ? resources : [runtime, ...resources];
}

// Managed hosting already has a dedicated page with live pricing and checkout.
export const PROVIDER_DIRECTORY = [
  ...DEPLOYMENT_DESTINATIONS.map((provider) => ({
    id: provider.id,
    name: provider.name,
    shortName: provider.shortName,
    logo: provider.logo,
    summary: provider.summary,
    guide: provider.guide,
    href: providerPath(provider.id),
    stack: exampleStack(provider),
  })),
  {
    id: "openship-cloud",
    name: "OpenShip Cloud",
    shortName: "OpenShip Cloud",
    logo: "/apple-touch-icon.png",
    summary:
      "Deploy from Git without setting up a server. OpenShip manages the infrastructure and your apps, workers and databases share one Cloud plan.",
    href: "/deployments",
    guide: "/docs/cloud/hosting-options",
    stack: composeStack,
  },
];
