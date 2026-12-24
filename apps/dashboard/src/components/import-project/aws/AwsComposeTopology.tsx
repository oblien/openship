"use client";

import { awsComposePublic, awsComposeTopology, type AwsComposeOptions } from "@repo/core";
import { useDeployment } from "@/context/DeploymentContext";
import type { DeploymentConfig } from "@/context/deployment/types";
import { deploymentHostingRoutes } from "@/lib/deployment-dns";
import { buildProjectTopology, type TopologyResource } from "@/components/topology/model";
import { awsComposeServiceDescription, awsComposeServiceLabel } from "./AwsComposeSummary";

import { useCallback } from "react";
import { ResourceTopologyPreview } from "@/components/topology/ResourceTopologyPreview";

function previewLabel(node: TopologyResource, plan: AwsComposeOptions) {
  switch (node.deliveryService) {
    case "cloudfront":
      return { label: "CloudFront", hint: node.description };
    case "alb":
      return { label: "Load balancer", hint: node.description };
    case "eventbridge":
      return { label: "EventBridge", hint: node.description };
    case "efs":
      return { label: "Shared files", hint: "Amazon EFS" };
    default: {
      const service = plan.services[node.name];
      const hints = {
        fargate: `ECS Fargate × ${service.replicas ?? 1}`,
        schedule: "Scheduled task",
        job: "Run on deploy",
        valkey: "Valkey",
        postgres: "PostgreSQL",
        mysql: "MySQL",
        existing: "External",
      };
      return { label: node.name, hint: hints[service.target] };
    }
  }
}

// Project topology reads the deployed stack. Review projects the same graph from
// the current service placements and source dependencies, without querying AWS.
export function awsComposePreview(config: DeploymentConfig, plan: AwsComposeOptions) {
  const dependencies = new Map(config.services.map((service) => [service.name, service.dependsOn]));
  const delivery = awsComposeTopology({
    ingress: awsComposePublic(plan)
      ? {
          domain: deploymentHostingRoutes(config)
            .map((route) => route.hostname || "*.cloudfront.net")
            .join(", "),
          loadBalancer: "Private VPC origin",
        }
      : undefined,
    fileSystem: Object.values(plan.services).some((service) => service.efs)
      ? "Shared file system"
      : undefined,
    services: Object.entries(plan.services).map(([name, service]) => ({
      name,
      target: service.target,
      path: service.path,
      hostnames: service.hostnames,
      efs: service.efs,
      schedule: service.schedule,
      dependsOn: dependencies.get(name) ?? [],
      description: [awsComposeServiceLabel(service), awsComposeServiceDescription(service)]
        .filter(Boolean)
        .join(" · "),
    })),
  });
  return buildProjectTopology({
    project: {
      id: config.projectId || "draft",
      name: config.projectName,
      framework: config.framework,
      projectType: "services",
      deployTarget: "aws",
    },
    delivery,
    services: [],
    containers: null,
    connections: [],
  });
}

export function AwsComposeTopology({ plan }: { plan: AwsComposeOptions }) {
  const { config } = useDeployment();
  const build = useCallback(() => awsComposePreview(config, plan), [config, plan]);
  const describe = useCallback(
    (node: TopologyResource) => ({
      ...previewLabel(node, plan),
      ariaLabel: `View planned resources for ${node.name}`,
    }),
    [plan],
  );
  return (
    <ResourceTopologyPreview
      build={build}
      describe={describe}
      title="Planned AWS topology"
      status="Planned"
      hint="Planned resources · Select a resource or connection for details."
      summary={
        awsComposePublic(plan)
          ? "Public requests go through CloudFront and the load balancer to your services."
          : "Private stack · No public routes or load balancer."
      }
    />
  );
}
