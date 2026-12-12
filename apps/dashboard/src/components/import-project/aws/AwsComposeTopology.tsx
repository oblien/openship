"use client";

import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { awsComposePublic, awsComposeTopology, type AwsComposeOptions } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { useDeployment } from "@/context/DeploymentContext";
import type { DeploymentConfig } from "@/context/deployment/types";
import { deploymentHostingRoutes } from "@/lib/deployment-dns";
import { buildProjectTopology, type TopologyResource } from "@/components/topology/model";
import type { TopologyNodeAction, TopologySelection } from "@/components/topology/TopologyCanvas";
import { TopologySkeleton } from "@/components/topology/TopologySkeleton";
import { useTopologyFullscreen } from "@/components/topology/useTopologyFullscreen";
import { Button } from "@/components/ui/button";
import { awsComposeServiceDescription, awsComposeServiceLabel } from "./AwsComposeSummary";

const TopologyCanvas = dynamic(
  () => import("@/components/topology/TopologyCanvas").then((module) => module.TopologyCanvas),
  { ssr: false, loading: () => <TopologySkeleton /> },
);

const layout = { width: 168, height: 68, gapX: 46, gapY: 40, maxIndependentRows: 3 };
const narrowLayout = { ...layout, gapX: 40, gapY: 32, maxIndependentRows: undefined };

function previewLabel(node: TopologyResource, plan: AwsComposeOptions) {
  switch (node.deliveryService) {
    case "cloudfront":
      return { label: "Public HTTPS", hint: "CloudFront" };
    case "alb":
      return { label: "Load balancer", hint: "AWS ALB" };
    case "eventbridge":
      return { label: "Schedule", hint: "EventBridge" };
    case "efs":
      return { label: "Shared files", hint: "Amazon EFS" };
    default: {
      const service = plan.services[node.name];
      const hints = {
        fargate: `Always on × ${service.replicas ?? 1}`,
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
export function awsComposePreview(config: DeploymentConfig, plan: AwsComposeOptions, narrow = false) {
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
  const graph = buildProjectTopology({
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
  for (const node of graph.nodes) {
    node.layoutWidth = layout.width;
    // Fold ingress above the workloads instead of shrinking four columns to phone width.
    if (narrow)
      node.layoutColumn = node.deliveryService === "cloudfront" || node.deliveryService === "ecs" ? 0 : 1;
  }
  return graph;
}

export function AwsComposeTopology({ plan }: { plan: AwsComposeOptions }) {
  const { config } = useDeployment();
  const [selection, setSelection] = useState<TopologySelection>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const { workspaceRef, toggleRef, trapFocus } = useTopologyFullscreen(fullscreen);
  useLayoutEffect(() => {
    const element = workspaceRef.current;
    if (!element) return;
    const measure = () => {
      if (element.clientWidth) setNarrow(element.clientWidth < 600);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [workspaceRef]);
  const graph = useMemo(() => awsComposePreview(config, plan, narrow), [config, plan, narrow]);
  const open = useCallback((id: string) => setSelection({ kind: "node", id }), []);
  const node = graph.nodes.find((item) => item.id === selection?.id);
  const edge = graph.edges.find((item) => item.id === selection?.id);
  const name = (id: string) => graph.nodes.find((item) => item.id === id)?.name;
  const actions = useMemo(
    () =>
      Object.fromEntries(
        graph.nodes.map((item) => [
          item.id,
          {
            kind: "preview",
            ...previewLabel(item, plan),
            ariaLabel: `View planned resources for ${item.name}`,
            selected: item.id === node?.id,
            statusLabel: "Planned",
          } satisfies TopologyNodeAction,
        ]),
      ),
    [graph.nodes, node?.id, plan],
  );
  return (
    <div
      ref={workspaceRef}
      data-fullscreen={fullscreen}
      className="topology-page flex min-w-0 flex-col"
      role={fullscreen ? "dialog" : undefined}
      aria-modal={fullscreen || undefined}
      aria-label="Planned AWS topology"
      onKeyDown={(event) => {
        if (fullscreen && event.key === "Escape") setFullscreen(false);
        else trapFocus(event);
      }}
    >
      <div className="flex items-center justify-between gap-2 px-5 py-2">
        <p className="text-xs text-muted-foreground">
          Planned resources · Select a resource or connection for details.
        </p>
        <Button
          ref={toggleRef}
          type="button"
          variant="ghost"
          size="icon"
          aria-pressed={fullscreen}
          title={fullscreen ? "Exit full screen" : "Expand topology"}
          aria-label={fullscreen ? "Exit full screen" : "Expand topology"}
          onClick={() => setFullscreen((current) => !current)}
        >
          <Icon name={fullscreen ? "shrink" : "expand"} />
        </Button>
      </div>
      <div
        className={`topology-workspace overflow-hidden border-y border-border/50 ${fullscreen ? "min-h-0 flex-1" : "h-[26rem]"}`}
      >
        <TopologyCanvas
          key={narrow ? "narrow" : "wide"}
          layoutKey={null}
          graph={graph}
          nodeLayout={narrow ? narrowLayout : layout}
          showEdgeLabels={false}
          nodeActions={actions}
          onOpen={open}
          onSelect={setSelection}
          selection={selection}
          fullscreen={fullscreen}
          inert={false}
          ariaLabel="Planned AWS resources"
        />
      </div>
      <div
        aria-live="polite"
        className="min-h-12 overflow-y-auto px-5 py-3 text-sm text-muted-foreground [overflow-wrap:anywhere] max-h-[25vh]"
      >
        {node ? (
          <>
            <strong className="font-medium text-foreground">{node.name}</strong> · {node.description}
            {graph.edges
              .filter((item) => item.source === node.id || item.target === node.id)
              .map((item) => (
                <p key={item.id} className="mt-1 text-xs">
                  {name(item.source)} → {name(item.target)} · {item.label}
                </p>
              ))}
          </>
        ) : edge ? (
          <span>
            {name(edge.source)} → {name(edge.target)} · {edge.label}
          </span>
        ) : awsComposePublic(plan) ? (
          "Public requests go through CloudFront and the load balancer to your services."
        ) : (
          "Private stack · No public routes or load balancer."
        )}
      </div>
    </div>
  );
}
