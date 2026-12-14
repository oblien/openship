"use client";

import React from "react";
import { useI18n } from "@/components/i18n-provider";
import PublicEndpointsCard from "@/components/routing/PublicEndpointsCard";
import { Tabs } from "@/components/ui/Tabs";
import type { PublicEndpoint } from "@/context/deployment/types";

export type RoutingMode = "free" | "custom" | "none";

export interface RoutingModeLabels {
  /** Label for the "None" tab (Free/Custom reuse the shared settingsCard i18n
   *  so they read identically to the wizard's domain tabs). */
  noneLabel: string;
  /** One-line explainer shown under the tabs while "None" is selected. */
  noneDesc: string;
}

interface RoutingModePickerProps {
  mode: RoutingMode;
  onModeChange: (mode: RoutingMode) => void;
  labels: RoutingModeLabels;
  // PublicEndpointsCard passthrough (rendered only when mode !== "none").
  projectName: string;
  endpoints: PublicEndpoint[];
  hasServer: boolean;
  runtimePort: string;
  onEndpointsChange: (endpoints: PublicEndpoint[], runtimePort?: string) => void;
  allowPortEdit?: boolean;
  saveMode?: "change" | "explicit";
  /** Show the per-endpoint "Redirect to" control. Matters here because the www
   *  toggle CREATES a redirect — hiding the control would leave the user with a
   *  301 they didn't see and can't change. */
  allowRedirects?: boolean;
  /** Hostnames behind external ingress — forwarded to the endpoints card so
   *  password protection shows "not supported" for them. */
  externalIngressHostnames?: ReadonlySet<string>;
}

export function RoutingModeTabs({ mode, onModeChange, noneLabel }: {
  mode: RoutingMode; onModeChange: (mode: RoutingMode) => void; noneLabel?: string;
}) {
  const { t } = useI18n();
  const w = t.widgets.routing.settingsCard;
  return <Tabs<RoutingMode> variant="pills" className="w-fit max-w-full rounded-2xl bg-card p-1"
    ariaLabel={t.importProject.routingSection.title} value={mode}
    onChange={next => { if (next !== mode) onModeChange(next); }}
    tabs={[{ key: "free", label: w.free }, { key: "custom", label: w.custom },
      ...(noneLabel ? [{ key: "none" as const, label: noneLabel }] : [])]} />;
}

export function RoutingModePicker({
  mode,
  onModeChange,
  labels,
  projectName,
  endpoints,
  hasServer,
  runtimePort,
  onEndpointsChange,
  allowPortEdit = false,
  saveMode = "change",
  allowRedirects = false,
  externalIngressHostnames,
}: RoutingModePickerProps) {
  return (
    <div className="space-y-2">
      <RoutingModeTabs mode={mode} onModeChange={onModeChange} noneLabel={labels.noneLabel} />

      {mode === "none" ? (
        <p className="px-1 pt-0.5 text-xs text-muted-foreground">{labels.noneDesc}</p>
      ) : (
        <div className="pt-1">
          {/* `www.<apex>` is appended as its OWN endpoint (publicEndpoints is what
              routing reconciles against — a flag on the apex would be dropped by the
              same reconciler). The toggle now lives as the first row INSIDE the domain
              card (a Switch), shown only for a real apex — never a subdomain. */}
          <PublicEndpointsCard
            projectName={projectName}
            endpoints={endpoints}
            hasServer={hasServer}
            runtimePort={runtimePort}
            allowPortEdit={allowPortEdit}
            saveMode={saveMode}
            hideTypeToggle
            allowRedirects={allowRedirects}
            externalIngressHostnames={externalIngressHostnames}
            onChange={onEndpointsChange}
            allowWww={mode === "custom"}
          />
        </div>
      )}
    </div>
  );
}
