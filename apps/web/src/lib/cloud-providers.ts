import { CLOUD_ACCOUNTS, type CloudAccountProvider } from "@repo/core";
import type { Copy } from "@/i18n/copy";

export const CLOUD_TITLE = "Cloud providers and deployment options";

export type Service = { name: string; detail: string; icon: string };
type DeploymentExample = {
  summary: string;
  setup: string;
  feature: string;
  guide: string;
  title: string;
  description: string;
  options: string;
  runtime: Service;
  resources: [Service, Service, Service];
};

export const CLOUD_SETUP_GUIDE = "/docs/guides/cloud-account-destinations";

const featuredClouds = [
  "aws",
  "gcp",
  "azure",
  "cloudflare",
] as const satisfies readonly CloudAccountProvider[];
type FeaturedCloud = (typeof featuredClouds)[number];

const profiles: Record<FeaturedCloud, DeploymentExample> = {
  aws: {
    summary:
      "Choose EC2 for a full server, ECS Fargate for a Compose stack, Lambda for a Node.js app, or S3 and CloudFront for a static site.",
    setup:
      "Connect a deployment role, choose a region and review the plan. For Fargate, check the estimated monthly cost of services and storage before deploying.",
    feature: "managed-cloud-deployments",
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
    summary:
      "Publish a static site or a Worker with its assets. On self-hosted OpenShip, deploy from Git using your Wrangler configuration.",
    setup:
      "Start with read-only discovery or grant access to publish Workers. Review bindings, queues and schedules before replacing a live version.",
    feature: "cloud-imports",
    guide: `${CLOUD_SETUP_GUIDE}#cloudflare-workers-and-static-sites`,
    title: "Take your site worldwide.",
    description:
      "Publish your site or Worker from Git with self-hosted OpenShip. Review what will change before you go live.",
    options: "Store data in D1, sessions in Workers KV and files in R2.",
    runtime: {
      name: "Cloudflare Workers",
      detail: "storefront.example.com",
      icon: "/provider-logos/cloudflare-workers.svg",
    },
    resources: [
      { name: "D1", detail: "DB", icon: "/provider-logos/cloudflare-d1.svg" },
      { name: "Workers KV", detail: "SESSIONS", icon: "/provider-logos/cloudflare-kv.svg" },
      { name: "R2", detail: "ASSETS", icon: "/provider-logos/cloudflare-r2.svg" },
    ],
  },
  azure: {
    summary:
      "Connect an Azure subscription and choose a resource group. Deploy your app to a new or existing Linux VM in that group.",
    setup:
      "Use Azure DNS for your domain and review costs by resource group. Your app can connect to Azure SQL, Managed Redis and Blob Storage.",
    feature: "domains-ssl",
    guide: `${CLOUD_SETUP_GUIDE}#microsoft-azure`,
    title: "Bring your app to Azure.",
    description:
      "Deploy from Git, connect your domain with Azure DNS and track costs by resource group.",
    options:
      "Your app can use Azure SQL, Managed Redis and Blob Storage alongside an existing API on App Service.",
    runtime: {
      name: "Azure App Service",
      detail: "westeurope",
      icon: "/provider-logos/azure-app-service.svg",
    },
    resources: [
      { name: "Azure SQL", detail: "orders", icon: "/provider-logos/azure-sql.svg" },
      { name: "Managed Redis", detail: "carts", icon: "/provider-logos/azure-redis.svg" },
      { name: "Blob Storage", detail: "images", icon: "/provider-logos/azure-storage.svg" },
    ],
  },
  gcp: {
    summary:
      "Run containers on Compute Engine. Select a Linux VM in your project or create one by choosing a zone, machine type and disk size.",
    setup:
      "Deploy from Git or a container image. Your app can use Cloud SQL and Cloud Storage alongside existing services on Cloud Run.",
    feature: "server-management",
    guide: `${CLOUD_SETUP_GUIDE}#google-cloud`,
    title: "Run apps and jobs.",
    description:
      "Deploy apps and background jobs to Compute Engine with a Git push. Follow each release in OpenShip.",
    options:
      "Use Cloud SQL and Cloud Storage with your Cloud Run services, and analyze data in BigQuery.",
    runtime: {
      name: "Cloud Run",
      detail: "us-central1",
      icon: "/provider-logos/gcp-cloud-run.svg",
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
    summary: "Connect a VPS, a dedicated server or a machine in your homelab over SSH.",
    setup:
      "OpenShip checks what’s installed and sets up Docker if needed. Choose the server when you deploy from Git.",
    feature: "server-management",
    guide: "/docs/guides/custom-servers",
    title: "Deploy to your own VPS.",
    description:
      "Connect your server over SSH and deploy your app, PostgreSQL and Redis together with Docker Compose.",
    options: "Connect a domain, inspect logs by service and roll back to a previous release.",
    runtime: { name: "Linux VPS", detail: "storefront-prod", icon: "/provider-logos/servers.svg" },
    resources: [
      { name: "Node.js", detail: "web", icon: "/app-logos/nodejs.svg" },
      { name: "PostgreSQL", detail: "db", icon: "/app-logos/postgresql.svg" },
      { name: "Redis", detail: "cache", icon: "/app-logos/redis.png" },
    ],
  },
];

export function deploymentDestinations(copy: Copy) {
  return DEPLOYMENT_DESTINATIONS.map((destination) => ({
    ...destination,
    name: destination.id === "servers" ? copy(destination.name) : destination.name,
    title: copy(destination.title),
    description: copy(destination.description),
    options: copy(destination.options),
    summary: copy(destination.summary),
    setup: copy(destination.setup),
  }));
}
