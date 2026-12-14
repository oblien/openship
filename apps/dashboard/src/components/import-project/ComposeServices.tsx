"use client";

import { ComposeServiceSkeleton } from "./ComposeServiceSkeleton";

import { Icon as UiIcon } from "@repo/ui/icons";

import React, { useState, useCallback, useEffect } from "react";
import { useDeployment } from "@/context/DeploymentContext";
import { usesServiceDeployment, type ComposeServiceInfo } from "@/context/deployment/types";
import { getModeSwitchUpdates } from "@/context/deployment/mode-config";
import { firstExposedTcpPort, parseContainerPort, serviceExposedPort } from "@/utils/compose-ports";
import DropdownMenu from "@/components/ui/DropdownMenu";
import { Input } from "@/components/ui/input";
import { CustomSelect } from "@/components/ui/CustomSelect";
import BuildSettings from "./BuildSettings";
import { AwsComposeFields } from "./aws/AwsComposeFields";
import { awsComposeServiceInfo } from "./aws/AwsComposeSummary";
import { HintGroup, HintPopover } from "@/components/ui/HintPopover";
import { ServiceIcon } from "@/components/services/ServiceIcon";
import type { AwsComposeOverride } from "@repo/core";
import { awsComposeDefaults, awsComposePlacementLocked, publicAwsServices } from "@/context/deployment/aws/compose";
import { cn } from "@/lib/utils";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { useUpdateComposeService } from "@/context/deployment/use-update-compose-service";

const portDisplay = (port: string) => parseContainerPort(port) || port;

// ─── Port / volume rows (compose string[] ↔ editable rows) ───────────────────
// Round-trips are LOSSLESS for the fields the UI doesn't edit: a port keeps its
// bind IP ("127.0.0.1:8080:3000" — dropping it would flip a localhost-only publish
// to all interfaces) and protocol; a volume keeps its mount options (":ro", ":z",
// ":cached", ":ro,z") and Windows-style source paths. Blank required-field rows
// serialize to "" and are dropped.

type PortRow = { ip: string; host: string; container: string; proto: string };
type VolumeRow = { source: string; target: string; ro: boolean; extra: string };

const parsePort = (raw: string): PortRow => {
  const [mapping, proto = ""] = raw.split("/");
  const parts = mapping.split(":");
  const container = parts[parts.length - 1] ?? "";
  const host = parts.length >= 2 ? (parts[parts.length - 2] ?? "") : "";
  // Everything before host:container is the bind IP (e.g. "127.0.0.1").
  const ip = parts.length >= 3 ? parts.slice(0, parts.length - 2).join(":") : "";
  return { ip, host, container, proto };
};

const serializePort = (row: PortRow): string => {
  const container = row.container.trim();
  if (!container) return "";
  const host = row.host.trim();
  // A bind IP is only valid with a host port (compose "ip:host:container").
  let base = container;
  if (host) base = row.ip ? `${row.ip}:${host}:${container}` : `${host}:${container}`;
  return row.proto ? `${base}/${row.proto}` : base;
};

// Known short-syntax volume mount options — used to tell a trailing ":opts" group
// apart from a path segment so options aren't dropped and Windows drives (C:\…)
// aren't mis-split.
const VOLUME_OPTS = new Set([
  "ro",
  "rw",
  "z",
  "Z",
  "cached",
  "delegated",
  "consistent",
  "nocopy",
  "shared",
  "slave",
  "private",
  "rshared",
  "rslave",
  "rprivate",
]);

const parseVolume = (raw: string): VolumeRow => {
  const segs = raw.split(":");
  let opts = "";
  if (segs.length >= 2 && segs[segs.length - 1].split(",").every((t) => VOLUME_OPTS.has(t))) {
    opts = segs.pop() as string;
  }
  let source = "";
  let target = "";
  if (segs.length >= 2) {
    target = segs.pop() as string;
    source = segs.join(":"); // rejoin preserves a Windows drive (e.g. "C:\\data")
  } else {
    target = segs[0] ?? "";
  }
  const tokens = opts ? opts.split(",") : [];
  const ro = tokens.includes("ro");
  const extra = tokens.filter((o) => o && o !== "ro").join(",");
  return { source, target, ro, extra };
};

const serializeVolume = (row: VolumeRow): string => {
  const target = row.target.trim();
  if (!target) return "";
  const source = row.source.trim();
  const opts = [
    ...(row.ro ? ["ro"] : []),
    ...(row.extra ? row.extra.split(",").filter(Boolean) : []),
  ];
  const base = source ? `${source}:${target}` : target;
  return opts.length ? `${base}:${opts.join(",")}` : base;
};

const sameStrings = (a: string[], b: string[]) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

const RESTART_OPTIONS = ["", "no", "always", "unless-stopped", "on-failure"] as const;

// Stateful images whose data would be lost across a cloud rebuild without backups.
const STATEFUL_IMAGE_RE =
  /(^|\/)(postgres|postgresql|mysql|mariadb|mongo|mongodb|redis|valkey|clickhouse|cassandra|couchdb|influxdb|elasticsearch|rabbitmq)(:|$)/i;
const isStatefulImage = (image?: string) => !!image && STATEFUL_IMAGE_RE.test(image);

// ─── Per-service domain section (always visible when expandable) ─────────────

/**
 * The "no public port" card of the compose import wizard.
 *
 * A service that only declares `expose:` has container ports but nothing
 * published, so it has no domain yet. The card names the ports the service
 * exposes and says which one to publish — before this it said "no public
 * ports" and stopped there, which read as "this service cannot have a domain"
 * (#1733).
 */
export const InternalServiceNotice: React.FC<{ exposedPorts: string[] }> = ({ exposedPorts }) => {
  const { t } = useI18n();
  const d = t.importProject.composeServices.domain;
  const publishPort = firstExposedTcpPort(exposedPorts);
  return (
    <div className="flex items-center gap-3">
      <div className="flex size-9 items-center justify-center rounded-lg bg-muted/50">
        <UiIcon name="lock" className="size-4 text-muted-foreground" />
      </div>
      <div>
        <p className="text-sm font-medium text-foreground">{d.internalService}</p>
        <p className="text-xs text-muted-foreground">
          {exposedPorts.length > 0
            ? interpolate(d.exposedPortsNotPublished, { ports: exposedPorts.join(", ") })
            : d.noPublicPorts}
        </p>
        {exposedPorts.length > 0 && (
          <p className="text-xs text-muted-foreground">
            {publishPort
              ? interpolate(d.publishPortHint, { port: publishPort })
              : d.tcpPortRequiredHint}
          </p>
        )}
      </div>
    </div>
  );
};

// ─── Per-service configuration (ports / volumes / command / restart) ─────────

const ServiceConfigSection: React.FC<{
  service: ComposeServiceInfo;
  onChange: (updates: Partial<ComposeServiceInfo>) => void;
}> = ({ service, onChange }) => {
  const { config } = useDeployment();
  const { t } = useI18n();
  const cfg = t.importProject.composeServices.config;
  const cnt = t.importProject.counts;
  const isCloud = config.deployTarget === "cloud";
  const [open, setOpen] = useState(false);

  const [portRows, setPortRows] = useState<PortRow[]>(() => service.ports.map(parsePort));
  const [volumeRows, setVolumeRows] = useState<VolumeRow[]>(() => service.volumes.map(parseVolume));

  // Resync from external changes (API load / mode switch) without clobbering
  // in-progress local edits.
  useEffect(() => {
    setPortRows((cur) =>
      sameStrings(cur.map(serializePort).filter(Boolean), service.ports)
        ? cur
        : service.ports.map(parsePort),
    );
  }, [service.ports]);
  useEffect(() => {
    setVolumeRows((cur) =>
      sameStrings(cur.map(serializeVolume).filter(Boolean), service.volumes)
        ? cur
        : service.volumes.map(parseVolume),
    );
  }, [service.volumes]);

  const commitPorts = useCallback(
    (rows: PortRow[]) => {
      setPortRows(rows);
      onChange({ ports: rows.map(serializePort).filter(Boolean) });
    },
    [onChange],
  );
  const commitVolumes = useCallback(
    (rows: VolumeRow[]) => {
      setVolumeRows(rows);
      onChange({ volumes: rows.map(serializeVolume).filter(Boolean) });
    },
    [onChange],
  );

  const routedPort = service.exposedPort || serviceExposedPort(service) || "";
  const statefulOnCloud = isCloud && (isStatefulImage(service.image) || service.volumes.length > 0);
  const portsStr = interpolate(service.ports.length === 1 ? cnt.portOne : cnt.portOther, {
    count: String(service.ports.length),
  });
  const volumesStr = interpolate(service.volumes.length === 1 ? cnt.volumeOne : cnt.volumeOther, {
    count: String(service.volumes.length),
  });
  const summary = interpolate(cfg.summary, { ports: portsStr, volumes: volumesStr });

  const labelCls = "text-sm font-medium text-foreground";

  return (
    <div className="mt-3 rounded-xl bg-muted/30">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-3 rounded-xl px-4 py-3 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <span className="flex items-center gap-2.5">
          <UiIcon name="sliders" className="size-4 text-muted-foreground" />
          <span className="text-sm font-medium text-foreground">{cfg.title}</span>
          <span className="text-xs text-muted-foreground">{summary}</span>
        </span>
        {open ? (
          <UiIcon name="chevron-up" className="size-4 text-muted-foreground" />
        ) : (
          <UiIcon name="chevron-down" className="size-4 text-muted-foreground" />
        )}
      </button>

      {open && (
        <div className="space-y-5 border-t border-border/30 px-4 py-4 animate-in fade-in slide-in-from-top-1 duration-200">
          {/* Ports */}
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <UiIcon name="network" className="size-4 text-foreground/70" />
              <span className={labelCls}>{cfg.ports}</span>
            </div>
            <p className="text-xs text-muted-foreground">
              <span className="font-medium text-foreground">{cfg.containerLabel}</span>{" "}
              {cfg.equalsInsideService}{" "}
              <span className="font-medium text-foreground">{cfg.publishedLabel}</span>{" "}
              {cfg.equalsReachableHost}
              {isCloud && ` ${cfg.cloudPortIgnored}`}
            </p>
            <div className="space-y-2">
              {portRows.map((row, i) => {
                const isRouted = !!row.container && row.container === routedPort;
                return (
                  <div key={i} className="flex items-center gap-2">
                    <Input
                      dir="ltr"
                      variant="filled"
                      aria-label={`${cfg.publishedLabel} ${i + 1}`}
                      value={row.host}
                      onChange={(e) =>
                        commitPorts(
                          portRows.map((r, j) => (j === i ? { ...r, host: e.target.value } : r)),
                        )
                      }
                      placeholder={isCloud ? cfg.naOnCloud : cfg.publishedLabel}
                      disabled={isCloud}
                      inputMode="numeric"
                      className="min-w-0 flex-1"
                    />
                    <span className="text-muted-foreground">:</span>
                    <Input
                      dir="ltr"
                      variant="filled"
                      aria-label={`${cfg.containerLabel} ${i + 1}`}
                      value={row.container}
                      onChange={(e) =>
                        commitPorts(
                          portRows.map((r, j) =>
                            j === i ? { ...r, container: e.target.value } : r,
                          ),
                        )
                      }
                      placeholder={cfg.containerLabel}
                      inputMode="numeric"
                      className="min-w-0 flex-1"
                    />
                    {isRouted && (
                      <span className="shrink-0 rounded-md bg-success-bg px-2 py-0.5 text-xs font-medium text-success">
                        {cfg.publicBadge}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => commitPorts(portRows.filter((_, j) => j !== i))}
                      className="flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                      aria-label={cfg.removePort}
                    >
                      <UiIcon name="close" className="size-3.5" />
                    </button>
                  </div>
                );
              })}
              <button
                type="button"
                onClick={() =>
                  commitPorts([...portRows, { ip: "", host: "", container: "", proto: "" }])
                }
                className="inline-flex items-center gap-1.5 rounded-lg bg-muted/60 px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <UiIcon name="plus" className="size-3.5" /> {cfg.addPort}
              </button>
            </div>
          </div>

          {/* Volumes */}
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <UiIcon name="hard-drive" className="size-4 text-foreground/70" />
              <span className={labelCls}>{cfg.volumes}</span>
            </div>
            {statefulOnCloud && (
              <div className="flex items-start gap-2 rounded-lg border border-warning-border bg-warning-bg px-3 py-2 text-xs text-warning">
                <UiIcon name="warning" className="mt-0.5 size-3.5 shrink-0" />
                <span>
                  {cfg.statefulWarnPart1}
                  <span className="font-medium">{cfg.statefulWarnBold}</span>
                  {cfg.statefulWarnPart2}
                </span>
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              {cfg.volumeHint}
              {isCloud && ` ${cfg.volumeCloudNote}`}
            </p>
            {isCloud && service.volumes.length > 0 && (
              <p role="alert" className="text-xs text-destructive">
                {cfg.volumeCloudNote}
              </p>
            )}
            <div className="space-y-2">
              {volumeRows.map((row, i) => (
                <div key={i} className="flex items-center gap-2">
                  <Input
                    dir="ltr"
                    variant="filled"
                    aria-label={`${cfg.sourcePlaceholder} ${i + 1}`}
                    value={row.source}
                    onChange={(e) =>
                      commitVolumes(
                        volumeRows.map((r, j) => (j === i ? { ...r, source: e.target.value } : r)),
                      )
                    }
                    placeholder={cfg.sourcePlaceholder}
                    disabled={isCloud}
                    className="min-w-0 flex-1"
                  />
                  <span className="text-muted-foreground">:</span>
                  <Input
                    dir="ltr"
                    variant="filled"
                    aria-label={`${cfg.containerPathPlaceholder} ${i + 1}`}
                    value={row.target}
                    onChange={(e) =>
                      commitVolumes(
                        volumeRows.map((r, j) => (j === i ? { ...r, target: e.target.value } : r)),
                      )
                    }
                    placeholder={cfg.containerPathPlaceholder}
                    disabled={isCloud}
                    className="min-w-0 flex-1"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      commitVolumes(volumeRows.map((r, j) => (j === i ? { ...r, ro: !r.ro } : r)))
                    }
                    disabled={isCloud}
                    className={cn(
                      "shrink-0 rounded-md px-2 py-1 text-xs font-medium",
                      row.ro ? "bg-primary/10 text-primary" : "bg-muted/60 text-muted-foreground",
                      isCloud && "opacity-50",
                    )}
                    title={cfg.readOnlyMount}
                  >
                    ro
                  </button>
                  <button
                    type="button"
                    onClick={() => commitVolumes(volumeRows.filter((_, j) => j !== i))}
                    className="flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                    aria-label={cfg.removeVolume}
                  >
                    <UiIcon name="close" className="size-3.5" />
                  </button>
                </div>
              ))}
              <button
                type="button"
                disabled={isCloud}
                onClick={() =>
                  commitVolumes([...volumeRows, { source: "", target: "", ro: false, extra: "" }])
                }
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg bg-muted/60 px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground",
                  isCloud &&
                    "cursor-not-allowed opacity-50 hover:bg-muted/60 hover:text-muted-foreground",
                )}
              >
                <UiIcon name="plus" className="size-3.5" /> {cfg.addVolume}
              </button>
            </div>
          </div>

          {/* Command + Restart */}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <span className={labelCls}>{cfg.command}</span>
              <Input
                dir="ltr"
                variant="filled"
                aria-label={cfg.command}
                value={service.command ?? ""}
                onChange={(e) => onChange({ command: e.target.value || undefined })}
                placeholder={cfg.imageDefault}
                className="font-mono"
              />
            </div>
            <div className="space-y-1.5">
              <span className={labelCls}>{cfg.restartPolicy}</span>
              <CustomSelect
                aria-label={cfg.restartPolicy}
                variant="filled"
                triggerClassName="bg-muted/60 hover:bg-muted"
                value={service.restart ?? ""}
                onChange={(restart) => onChange({ restart: restart || undefined })}
                options={RESTART_OPTIONS.map((value) => ({
                  value,
                  label: value === "" ? cfg.restartDefault : value,
                }))}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

// ─── Service card ────────────────────────────────────────────────────────────

const ServiceCard: React.FC<{
  recommended?: AwsComposeOverride["target"];
  service: ComposeServiceInfo;
  onUpdate: (updates: Partial<ComposeServiceInfo>) => void;
  onDelete: () => void;
}> = ({ service, onUpdate, onDelete, recommended }) => {
  const headingId = React.useId();
  const { t } = useI18n();
  const { config } = useDeployment();
  const cs = t.importProject.composeServices;
  const cnt = t.importProject.counts;
  const compose = config.awsRelease?.kind === "compose" ? config.awsRelease.compose : undefined;
  const choice =
    compose && Object.hasOwn(compose.services, service.name)
      ? compose.services[service.name]
      : undefined;
  const info = choice && awsComposeServiceInfo(choice);
  const exposed = compose ? !!choice?.path : service.exposed;
  const statusLabel = exposed
    ? cs.status.public
    : service.ports.length > 0
      ? cs.status.private
      : cs.status.internal;
  const ports = service.ports.map(portDisplay);

  return (
    <section data-compose-service={service.name} aria-labelledby={headingId} className="min-w-0 rounded-2xl bg-card">
      <div className="flex flex-wrap items-center gap-3 px-5 py-4">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted/50">
          <ServiceIcon service={service} className="size-5" />
        </div>
        <div className="min-w-0 flex-1 basis-44">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h4 id={headingId} className="text-sm font-semibold [overflow-wrap:anywhere]">
              {service.name}
            </h4>
            {ports.map((port, index) => (
              <span
                key={`${port}-${index}`}
                className="rounded-md bg-muted/50 px-2 py-0.5 font-mono text-xs text-foreground"
              >
                :{port}
              </span>
            ))}
            <span
              className={`rounded-md px-2 py-0.5 text-xs font-medium ${
                exposed ? "bg-success-bg text-success" : "bg-muted/60 text-muted-foreground"
              }`}
            >
              {statusLabel}
            </span>
          </div>
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground [&>span+span]:before:me-2 [&>span+span]:before:content-['·']">
            <span className="max-w-full truncate">
              {service.image || interpolate(cs.card.buildLabel, { value: service.build || "." })}
            </span>
            {service.dependsOn.length > 0 && (
              <span>
                {interpolate(service.dependsOn.length === 1 ? cnt.depOne : cnt.depOther, {
                  count: String(service.dependsOn.length),
                })}
              </span>
            )}
            {service.volumes.length > 0 && (
              <span>
                {interpolate(service.volumes.length === 1 ? cnt.volumeOne : cnt.volumeOther, {
                  count: String(service.volumes.length),
                })}
              </span>
            )}
          </div>
        </div>
        {info && (
          <HintPopover label={info.product} ariaLabel={`About ${info.product} for ${service.name}`}>
            {recommended === "job" && choice?.target === "job"
              ? "Another service depends on this container finishing successfully. Run it once on each deployment before starting dependent services."
              : info.help}
          </HintPopover>
        )}
        {!compose && (
          <DropdownMenu
            align="right"
            trigger={<UiIcon name="more" className="size-4 text-muted-foreground" />}
            triggerClassName="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
            actions={[
              {
                id: "delete",
                label: cs.card.delete,
                icon: <UiIcon name="trash" className="size-4" />,
                variant: "danger",
                onClick: onDelete,
              },
            ]}
          />
        )}
      </div>

      <div className="border-t border-border/50 px-5 pb-5">
        {compose ? (
          <div className="pt-4">
            {choice && (
              <AwsComposeFields service={service} value={choice} recommended={recommended} />
            )}
          </div>
        ) : (
          <ServiceConfigSection service={service} onChange={onUpdate} />
        )}
      </div>
    </section>
  );
};

// ─── Main component ──────────────────────────────────────────────────────────

const ComposeServices: React.FC = () => {
  const { config, updateConfig } = useDeployment();
  const { t } = useI18n();
  const cs = t.importProject.composeServices;
  const cnt = t.importProject.counts;

  const services = config.services || [];
  const isServiceDeployment = usesServiceDeployment(config);
  const [modeOptionsOpen, setModeOptionsOpen] = useState(false);
  const updateService = useUpdateComposeService();
  const deleteService = useCallback(
    (index: number) => {
      updateConfig({ services: services.filter((_, i) => i !== index) });
    },
    [services, updateConfig],
  );

  const buildCount = services.filter((s) => s.build).length;
  const compose = config.awsRelease?.kind === "compose" ? config.awsRelease.compose : undefined;
  const placementLocked = awsComposePlacementLocked(config);
  const defaults = compose && !placementLocked ? awsComposeDefaults(services).services : undefined;
  const exposedCount = compose
    ? publicAwsServices(compose).length
    : services.filter((s) => s.exposed).length;

  const setDeploymentMode = useCallback(
    (mode: "services" | "single") => {
      updateConfig(getModeSwitchUpdates(config, mode));
    },
    [config, updateConfig],
  );

  const modeOptions = [
    {
      id: "services" as const,
      label: cs.main.modeServicesLabel,
      description: cs.main.modeServicesDesc,
      icon: "layers" as const,
    },
    {
      id: "single" as const,
      label: cs.main.modeSingleLabel,
      description: cs.main.modeSingleDesc,
      icon: "code" as const,
    },
  ];

  const selectedMode =
    modeOptions.find((option) => option.id === config.serviceDeploymentMode) ?? modeOptions[0];

  return (
    <div className="space-y-5">
      <div className="space-y-3 rounded-2xl bg-card px-5 py-4">
        <div className="flex items-center gap-3">
          <div className="p-2.5 bg-warning-bg rounded-xl">
            <UiIcon name="layers" className="w-6 h-6 text-warning" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-foreground">Docker Compose</h3>
            <p className="text-xs text-muted-foreground">
              {isServiceDeployment ? (
                <>
                  {interpolate(services.length === 1 ? cnt.serviceOne : cnt.serviceOther, {
                    count: String(services.length),
                  })}
                  {buildCount > 0 &&
                    ` ${interpolate(cs.main.buildCountSuffix, { count: String(buildCount) })}`}
                  {exposedCount > 0 &&
                    ` ${interpolate(cs.main.exposedCountSuffix, { count: String(exposedCount) })}`}
                </>
              ) : (
                cs.main.deployingSingle
              )}
            </p>
          </div>
        </div>

        {isServiceDeployment && compose && (
          <p className="text-sm leading-5 text-muted-foreground">
            {placementLocked
              ? "Adjust CPU, memory and copies here. Edit public ports and paths in Routing."
              : "Review the suggested service types and storage. These settings lock when the first deployment starts."}
          </p>
        )}
        {!isServiceDeployment && (
          <p className="text-sm leading-relaxed text-muted-foreground">{cs.main.singleAppNote}</p>
        )}
      </div>

      {isServiceDeployment && (
        <HintGroup>
          {services.length ? (
            services.map((svc, i) => (
              <ServiceCard
                key={svc.name}
                service={svc}
                recommended={defaults?.[svc.name]?.target}
                onUpdate={(updates) => updateService(svc.name, updates)}
                onDelete={() => deleteService(i)}
              />
            ))
          ) : (
            <ComposeServiceSkeleton />
          )}
        </HintGroup>
      )}

      {!compose && (
        <div className="rounded-2xl bg-card px-5 py-4">
          <button
            type="button"
            onClick={() => setModeOptionsOpen((open) => !open)}
            className="flex w-full items-center justify-between gap-4 text-start"
          >
            <div className="flex items-center gap-3">
              <div className="flex size-9 items-center justify-center rounded-xl bg-muted/40">
                <UiIcon name="sliders" className="size-4 text-muted-foreground" />
              </div>
              <div>
                <p className="text-sm font-semibold text-foreground">{cs.main.deploymentMode}</p>
                <p className="text-xs text-muted-foreground">
                  {interpolate(cs.main.deploymentModeDesc, { mode: selectedMode.label })}
                </p>
              </div>
            </div>
            {modeOptionsOpen ? (
              <UiIcon name="chevron-up" className="size-4 text-muted-foreground" />
            ) : (
              <UiIcon name="chevron-down" className="size-4 text-muted-foreground" />
            )}
          </button>

          {modeOptionsOpen && (
            <div className="mt-4">
              <div className="grid gap-2 sm:grid-cols-2">
                {modeOptions.map((option) => {
                  const Icon = option.icon;
                  const selected = config.serviceDeploymentMode === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      onClick={() => setDeploymentMode(option.id)}
                      className={cn(
                        "flex items-start gap-3 rounded-xl border p-3 text-start transition-colors",
                        selected
                          ? "border-primary/40 bg-primary/10 text-foreground"
                          : "border-border/50 bg-background/50 text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                      )}
                    >
                      <span
                        className={cn(
                          "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg",
                          selected
                            ? "bg-primary/15 text-primary"
                            : "bg-muted text-muted-foreground",
                        )}
                      >
                        <UiIcon name={Icon} className="size-4" />
                      </span>
                      <span className="min-w-0">
                        <span className="block text-sm font-medium">{option.label}</span>
                        <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                          {option.description}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
      {!isServiceDeployment && <BuildSettings />}
    </div>
  );
};

export default React.memo(ComposeServices);
