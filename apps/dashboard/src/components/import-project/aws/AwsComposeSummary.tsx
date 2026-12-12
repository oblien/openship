import Link from "next/link";
import type { AwsComposeOptions, AwsComposeOverride } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { AppLogo } from "@/components/AppLogo";
import { publicAwsServices } from "@/context/deployment/aws/compose";
import { awsComposeSites } from "../deployment-sites";

const database = {
  icon: "rds",
  product: "Amazon RDS",
  use: "Create an empty database",
  help: "AWS runs the database for you. Your app connects using the service name. OpenShip supplies the address and credentials when the app starts.",
};

const services = {
  fargate: {
    label: "Always running",
    product: "Amazon ECS on Fargate",
    icon: "ecs",
    use: "Websites, APIs and workers",
    help: "Keeps your app or worker running and replaces stopped containers. Each copy uses the CPU and memory you select, even when idle.",
  },
  job: {
    label: "Run on deploy",
    product: "One-off ECS task",
    icon: "ecs",
    use: "Migrations and setup tasks",
    help: "Runs once per deployment and must finish successfully. Use this for setup tasks like database migrations.",
  },
  schedule: {
    label: "Run on a schedule",
    product: "EventBridge Scheduler",
    icon: "eventbridge",
    use: "Recurring tasks",
    help: "Starts a container on Amazon ECS at each scheduled time. Use this for tasks that finish and exit, like a nightly report.",
  },
  postgres: { ...database, label: "Managed PostgreSQL" },
  mysql: { ...database, label: "Managed MySQL" },
  valkey: {
    label: "Managed cache",
    product: "Amazon ElastiCache · Valkey",
    icon: "elasticache",
    use: "Create an empty cache",
    help: "AWS runs a Valkey cache for your app. Use a client that supports encrypted connections (TLS).",
  },
  existing: {
    label: "Connect existing",
    product: "Existing endpoint",
    icon: null,
    use: "Keep your current data",
    help: "Use a database or cache you already manage. Your app must be able to reach it from the deployment network.",
  },
} satisfies Record<
  AwsComposeOverride["target"],
  {
    label: string;
    product: string;
    icon: string | null;
    use: string;
    help: string;
  }
>;

export function awsComposeServiceInfo(service: AwsComposeOverride) {
  const info = services[service.target];
  return service.databaseMode === "aurora"
    ? { ...info, icon: "aurora", product: "Amazon Aurora Serverless v2" }
    : info;
}

function mark(name: string | null) {
  return name ? (
    <AppLogo src={`/provider-logos/aws-${name}.svg`} className="size-6 shrink-0 rounded-md" />
  ) : (
    <Icon name="database" className="size-5 shrink-0" />
  );
}

export function AwsComposeServiceIcon({ service }: { service: AwsComposeOverride }) {
  return mark(awsComposeServiceInfo(service).icon);
}

export function awsComposeServiceOption(
  value: AwsComposeOverride["target"],
  selected: AwsComposeOverride,
  recommended?: AwsComposeOverride["target"],
) {
  const info = awsComposeServiceInfo(value === selected.target ? selected : { target: value });
  return {
    value,
    label: info.label,
    description: (value === recommended ? "Recommended · " : "") + info.use,
    icon: mark(info.icon),
  };
}

export function awsComposeServiceLabel(service: AwsComposeOverride) {
  const { label, product } = awsComposeServiceInfo(service);
  return label + " · " + product;
}

export function awsComposeServiceDescription(service: AwsComposeOverride) {
  const size = `${(service.cpu ?? 256) / 1024} vCPU · ${service.memory ?? 512} MiB`;
  switch (service.target) {
    case "postgres":
    case "mysql":
      return service.databaseMode === "aurora"
        ? "Automatic scaling"
        : `${service.storageGiB ?? 20} GiB`;
    case "existing":
      return "Self-managed";
    case "valkey":
      return "TLS";
    case "schedule":
      return service.schedule;
    case "job":
      return size;
    case "fargate":
      return [
        `${service.replicas ?? 1} × ${size}`,
        service.path
          ? `${service.hostnames?.join(", ") ?? ""}${service.path} → :${service.port}`
          : "Private",
      ].join(" · ");
  }
}

/** Saved placement or current draft only. Live resource state belongs to topology. */
export function AwsComposeSummary({
  plan,
  publishedUrl,
  serviceLink,
}: {
  plan: AwsComposeOptions;
  publishedUrl?: string | null;
  serviceLink?: (name: string) => React.ComponentProps<typeof Link> | undefined;
}) {
  const routed = publicAwsServices(plan).length > 0;
  return (
    <div className="@container divide-y divide-border/50 text-sm">
      {routed && (
        <div className="flex flex-wrap items-center gap-2 py-3">
          <span className="inline-flex items-center gap-2">
            {mark("cloudfront")} Public HTTPS · CloudFront
          </span>
          <Icon name="arrow-right" className="size-3.5 text-muted-foreground rtl:rotate-180" />
          <span className="inline-flex items-center gap-2">
            {mark("elb")} Application Load Balancer
          </span>
        </div>
      )}
      {Object.entries(plan.services).map(([name, service]) => {
        const link = serviceLink?.(name);
        const sites = awsComposeSites(publishedUrl, service, name);
        return (
          <div
            key={name}
            className="relative flex flex-col gap-x-4 gap-y-1 py-3 @xl:flex-row @xl:items-center @xl:justify-between"
          >
            {link && <Link {...link} aria-label={`Inspect ${name}`}
              className="absolute inset-y-0 -inset-x-3 rounded-xl hover:bg-foreground/[0.035] focus-visible:ring-2 focus-visible:ring-ring" />}
            <div className="flex min-w-0 items-center gap-2.5">
              <AwsComposeServiceIcon service={service} />
              <div className="min-w-0">
                <div className="font-medium [overflow-wrap:anywhere]">{name}</div>
                <div className="text-xs text-muted-foreground">
                  {awsComposeServiceLabel(service)}
                </div>
              </div>
            </div>
            <div className={`min-w-0 ps-8.5 text-xs text-muted-foreground [overflow-wrap:anywhere] @xl:ps-0 ${link ? "pe-6" : ""}`}>
              <div className="flex flex-wrap items-center gap-2">
                <bdi>{awsComposeServiceDescription(service)}</bdi>
                {service.efs && (
                  <span className="inline-flex items-center gap-1">
                    {mark("efs")} Shared files · EFS
                  </span>
                )}
              </div>
              {sites.map((site) => (
                <a
                  key={site.hostname}
                  className="relative mt-1 block w-fit text-foreground underline underline-offset-2"
                  href={site.url}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {site.hostname} ↗
                </a>
              ))}
            </div>
            {link && <Icon name="chevron-right" className="pointer-events-none absolute end-0 top-1/2 size-4 -translate-y-1/2 text-muted-foreground rtl:rotate-180" />}
          </div>
        );
      })}
    </div>
  );
}
