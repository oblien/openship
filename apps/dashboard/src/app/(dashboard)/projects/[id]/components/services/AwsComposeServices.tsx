"use client";

import { projectEnvironmentHref } from "@/context/project-environments";
import { useState } from "react";
import Link from "next/link";
import { projectTabLink } from "@/hooks/useProjectTabNavigation";
import { Icon } from "@repo/ui/icons";
import { awsComposeRoutes, changedAwsRoutes, type AwsComposeOptions } from "@repo/core";
import type { DeliveryTopology } from "@repo/contracts";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/i18n-provider";
import { useProjectSettings } from "@/context/ProjectSettingsContext";
import { hasTaskEnvironment } from "@/context/deployment/aws/compose";
import { awsComposeEditor, awsRoutingAction } from "@/lib/aws/compose-editor";
import { endpoints } from "@/lib/api/endpoints";
import { projectsApi } from "@/lib/api/projects";
import { getApiErrorMessage } from "@/lib/api/client";
import type { Service } from "@/lib/api/services";
import {
  AwsComposeSummary,
  AwsComposeServiceIcon,
  awsComposeServiceDescription,
  awsComposeServiceInfo,
  awsComposeServiceLabel,
} from "@/components/import-project/aws/AwsComposeSummary";
import { WorkloadDetailHeader, type WorkloadTab } from "./WorkloadDetailHeader";
import { ServiceEnvironmentPanel } from "./ServiceEnvironmentPanel";
import { TerminalLogs } from "../logs/TerminalLogs";

type StackProps = { plan: AwsComposeOptions; region: string };

export function AwsComposeServices({ plan, region }: StackProps) {
  const { id, slug, projectData, servicesData, refreshServices } = useProjectSettings();
  const { t } = useI18n();
  const rows = servicesData.services.filter((service) =>
    Object.hasOwn(plan.services, service.name),
  );
  const count = Object.keys(plan.services).length;
  const pendingRoutes = changedAwsRoutes(awsComposeRoutes(plan), projectData.activeAwsRoutes);
  const selected = rows.find((row) => row.id === slug?.[1]);
  if (selected)
    return (
      <ServiceInspector
        key={selected.id}
        plan={plan}
        service={selected}
        rows={rows}
        region={region}
      />
    );
  return (
    <section className="rounded-2xl bg-card px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-2">
        <h2 className="text-sm font-semibold">
          {count} {count === 1 ? "service" : "services"} · {region}
        </h2>
        <Button asChild variant="secondary" size="sm">
          <Link href={awsComposeEditor(id, "configuration")}>
            <Icon name="sliders" />
            {t.importProject.composeDeployment.editConfiguration}
          </Link>
        </Button>
      </div>
      {servicesData.error && (
        <Button variant="ghost" size="sm" onClick={() => void refreshServices()}>
          Retry loading services
        </Button>
      )}
      {pendingRoutes.size > 0 && (
        <p className="py-2 text-sm text-muted-foreground">
          Saved routes differ from live traffic.{" "}
          <Link {...projectTabLink(id, projectEnvironmentHref(id, "domains"))} className="underline">
            Compare with live routes
          </Link>
        </p>
      )}
      <AwsComposeSummary
        plan={plan}
        serviceLink={(name) => {
          const row = rows.find((s) => s.name === name);
          return row && projectTabLink(id, projectEnvironmentHref(id, "services", row.id));
        }}
        publishedUrl={
          projectData.activeDeploymentId && !pendingRoutes.size
            ? (projectData.access?.url ?? projectData.providerUrl)
            : undefined
        }
      />
    </section>
  );
}

function LiveResource({ projectId, name }: { projectId: string; name: string }) {
  const [node, setNode] = useState<DeliveryTopology["nodes"][number]>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  async function inspect() {
    setLoading(true);
    setError("");
    setNode(undefined);
    try {
      const { nodes } = await projectsApi.deliveryTopology(projectId);
      const resource = nodes.find((item) => item.id === "service:" + name);
      if (resource) setNode(resource);
      else setError("This service is missing from the active deployment.");
    } catch (cause) {
      setError(getApiErrorMessage(cause, "Could not inspect this service in AWS."));
    } finally {
      setLoading(false);
    }
  }
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/50 py-3 text-sm">
      <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]" aria-live="polite">
        <span className="text-muted-foreground">Live resource</span>
        {node && (
          <p>
            <span className="capitalize">{node.state}</span> · {node.description}
          </p>
        )}
        {error && <p className="text-destructive">{error}</p>}
      </div>
      <Button variant="secondary" size="sm" disabled={loading} onClick={inspect}>
        <Icon name={loading ? "spinner" : "refresh"} className={loading ? "animate-spin" : ""} />
        {loading ? "Inspecting…" : error ? "Retry" : node ? "Refresh" : "Inspect live"}
      </Button>
    </div>
  );
}

function ServiceInspector({
  plan,
  region,
  service,
  rows,
}: StackProps & { service: Service; rows: Service[] }) {
  const { id, slug, projectData, setActiveTab } = useProjectSettings();
  const { t } = useI18n();
  const choice = plan.services[service.name];
  const task = hasTaskEnvironment(choice);
  const info = awsComposeServiceInfo(choice);
  const serviceHref = (...segments: string[]) => projectEnvironmentHref(id, "services", ...segments);
  const tabs: WorkloadTab[] = ["overview"];
  if (task) tabs.push("env");
  if (task && projectData.activeDeploymentId) tabs.push("logs");
  if (choice.target === "fargate") tabs.push("domains");
  const current = tabs.find((tab) => tab === slug?.[2]) ?? "overview";
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const routing = awsRoutingAction(projectData, service.name);
  const active = projectData.activeAwsRoutes?.find((route) => route.name === service.name);
  const details = [
    ["Region", region],
    [task ? "Resources" : "Configuration", awsComposeServiceDescription(choice)],
    ...(task
      ? [
          ["Image", service.build ? "Built from " + service.build : service.image],
          ["Depends on", service.dependsOn?.join(", ")],
          ["Schedule (UTC)", choice.schedule],
          ["Shared files", choice.efs ? service.volumes?.join(", ") || "Amazon EFS" : undefined],
        ]
      : []),
    ["Existing host", choice.target === "existing" ? choice.endpoint : undefined],
    ["Health check", choice.path ? choice.healthPath || "/" : undefined],
  ];
  return (
    <div className="space-y-4">
      <WorkloadDetailHeader
        id={service.id}
        name={service.name}
        icon={<AwsComposeServiceIcon service={choice} />}
        status={null}
        choices={rows.map((row) => ({
          id: row.id,
          name: row.name,
          icon: <AwsComposeServiceIcon service={plan.services[row.name]} />,
        }))}
        busy={busy || dirty}
        onBack={() => setActiveTab("services")}
        onSwitch={(next) => setActiveTab("services", next, current)}
        actions={
          task &&
          !dirty &&
          !busy && (
            <Button asChild size="sm" variant="secondary">
              <Link href={awsComposeEditor(id, "configuration", service.name)}>
                <Icon name="sliders" />
                {t.importProject.composeDeployment.editConfiguration}
              </Link>
            </Button>
          )
        }
        tabs={tabs.map((key) => ({
          key,
          label: t.projectDetail.services.detail.tabs[key],
          href: busy || dirty ? undefined : serviceHref(service.id, key),
        }))}
        value={current}
        onChange={(tab) => {
          if (!busy && !dirty) setActiveTab("services", service.id, tab);
        }}
      />
      {current === "overview" && (
        <section className="rounded-2xl bg-card px-5">
          <div className="space-y-1 py-4">
            <h3 className="text-sm font-semibold">{awsComposeServiceLabel(choice)}</h3>
            <p className="text-sm leading-5 text-muted-foreground">{info.help}</p>
          </div>
          <dl className="divide-y divide-border/50 border-y border-border/50 text-sm">
            {details.map(
              ([key, value]) =>
                value && (
                  <div key={key} className="flex flex-wrap justify-between gap-x-6 gap-y-1 py-3">
                    <dt className="text-muted-foreground">{key}</dt>
                    <dd className="min-w-0 [overflow-wrap:anywhere]">{value}</dd>
                  </div>
                ),
            )}
          </dl>
          {projectData.activeDeploymentId && (
            <LiveResource key={projectData.activeDeploymentId} projectId={id} name={service.name} />
          )}
          <Link
            className="inline-flex items-center gap-2 py-4 text-sm font-medium hover:underline"
            {...projectTabLink(id, projectEnvironmentHref(id, "topology"))}
          >
            Inspect resources in Topology{" "}
            <Icon name="arrow-right" className="size-4 rtl:rotate-180" />
          </Link>
        </section>
      )}
      {current === "domains" && (
        <section className="space-y-3 rounded-2xl bg-card p-5 text-sm">
          <h3 className="font-semibold">Public HTTPS</h3>
          <p className="text-muted-foreground [overflow-wrap:anywhere]">
            {active
              ? [
                  active.hostnames?.join(", ") || "Shared address",
                  active.path,
                  "Port " + active.port,
                ].join(" · ")
              : "This service has no live public route."}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button asChild size="sm">
              <Link {...projectTabLink(id, routing.href)}>{routing.label}</Link>
            </Button>
          </div>
        </section>
      )}
      {current === "logs" && (
        <TerminalLogs
          projectId={id}
          projectName={service.name}
          streamTarget={endpoints.services.logsStream(id, service.id)}
          historyTarget={endpoints.services.logs(id, service.id)}
          onLogsChange={() => {}}
        />
      )}
      {current === "env" && (
        <ServiceEnvironmentPanel
          projectId={id}
          service={service}
          managed
          applying={false}
          operationBusy={false}
          onDirtyChange={setDirty}
          onBusyChange={setBusy}
        />
      )}
    </div>
  );
}
