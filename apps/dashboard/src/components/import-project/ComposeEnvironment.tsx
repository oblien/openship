"use client";

import { Icon as UiIcon } from "@repo/ui/icons";

import React, { useState, useCallback, useEffect, useMemo, useRef } from "react";
import { useDeployment } from "@/context/DeploymentContext";
import { isMaskedValue } from "@repo/core";
import { useProjectEnvReveal, useServiceEnvReveal } from "@/hooks/use-service-env-reveal";
import { EnvironmentEditorModal } from "@/components/import-project/EnvironmentEditorModal";
import EnvironmentVariables, { type EnvironmentVariableRow } from "./EnvironmentVariables";
import { servicesApi } from "@/lib/api/services";
import { getApiErrorMessage } from "@/lib/api/client";
import { serviceEnvironmentRows } from "@/lib/service-environment-editor";
import { Button } from "@/components/ui/button";
import { ServiceIcon } from "@/components/services/ServiceIcon";
import { isEnvironmentValueMissing, type EnvironmentVariableMeta } from "./environment-resolution";
import { composeEnvironmentPreview, editComposeEnvironment } from "./compose-environment-preview";
import { useI18n, interpolate } from "@/components/i18n-provider";
import type { ComposeServiceInfo } from "@/context/deployment/types";
import { useUpdateComposeService } from "@/context/deployment/use-update-compose-service";

type EnvVarRow = EnvironmentVariableRow;

/** Convert Record<string,string> ↔ Array<{key,value,visible}> */
const envToArray = (env: Record<string, string>, visibleByKey: Record<string, boolean> = {}) =>
  Object.entries(env).map(([key, value]) => ({
    key,
    value,
    visible: visibleByKey[key] ?? !isMaskedValue(value),
  }));

const arrayToEnv = (arr: Array<{ key: string; value: string }>) => {
  const env: Record<string, string> = {};
  for (const { key, value } of arr) {
    if (key) env[key] = value;
  }
  return env;
};

const visibilityByKey = (arr: EnvVarRow[]) => {
  const visible: Record<string, boolean> = {};
  for (const env of arr) {
    if (env.key) visible[env.key] = env.visible;
  }
  return visible;
};

const envRecordsEqual = (a: Record<string, string>, b: Record<string, string>) => {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return aKeys.length === bKeys.length && aKeys.every((key) => a[key] === b[key]);
};

const missingEnvCount = (service: ComposeServiceInfo) =>
  Object.entries(service.environmentMeta ?? {}).filter(([key, meta]) =>
    isEnvironmentValueMissing(meta, service.environment[key]),
  ).length;

const SharedEnvironmentCard: React.FC<{
  envVars: EnvVarRow[];
  rootEnvVars: EnvVarRow[];
  onChange: (envVars: EnvVarRow[]) => void;
  onReveal?: (keys: string[]) => Promise<Record<string, string>>;
  envMeta?: Record<string, EnvironmentVariableMeta>;
}> = ({ envVars, rootEnvVars, onChange, onReveal, envMeta }) => {
  const { t } = useI18n();
  const sh = t.importProject.composeServices.shared;
  const [envModalOpen, setEnvModalOpen] = useState(false);
  const [pendingText, setPendingText] = useState(false);
  const envCount = envVars.filter((env) => env.key.trim()).length;
  const importedKeys = new Set(envVars.map((env) => env.key).filter(Boolean));
  const importableRootVars = rootEnvVars.filter((env) => env.key && !importedKeys.has(env.key));

  const importRootEnv = useCallback(() => {
    if (importableRootVars.length === 0) return;
    onChange([...envVars, ...importableRootVars.map((env) => ({ ...env, visible: true }))]);
  }, [envVars, importableRootVars, onChange]);

  return (
    <section aria-label={sh.title} className="@container rounded-2xl bg-card px-5 py-4">
      <div className="flex flex-col gap-3 @min-[34rem]:flex-row @min-[34rem]:items-center @min-[34rem]:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-muted/60">
            <UiIcon name="key" className="size-5" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold">{sh.title}</h3>
              {rootEnvVars.length > 0 && (
                <span className="rounded-md bg-success-bg px-2 py-0.5 text-xs font-medium text-success">
                  {sh.rootEnvFound}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {envCount === 0
                ? sh.optionalVars
                : interpolate(envCount === 1 ? sh.sharedVariableOne : sh.sharedVariableOther, {
                    count: String(envCount),
                  })}{" "}
              {sh.overrideNote}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {importableRootVars.length > 0 && (
            <Button type="button" variant="secondary" size="sm" onClick={importRootEnv}>
              {sh.importEnv}
            </Button>
          )}
          <Button type="button" size="sm" onClick={() => setEnvModalOpen(true)}>
            {sh.manage}
          </Button>
        </div>
      </div>

      <EnvironmentEditorModal
        isOpen={envModalOpen}
        pendingText={pendingText}
        onClose={() => setEnvModalOpen(false)}
        title={sh.title}
        subtitle={sh.modalSubtitle}
        closeLabel={sh.close}
        headerExtra={
          importableRootVars.length > 0 && (
            <button
              type="button"
              onClick={importRootEnv}
              className="mt-3 rounded-lg bg-success-bg px-3 py-1.5 text-xs font-medium text-success transition-colors hover:bg-success-solid/15"
            >
              {interpolate(
                importableRootVars.length === 1 ? sh.importFromRootOne : sh.importFromRootOther,
                { count: String(importableRootVars.length) },
              )}
            </button>
          )
        }
      >
        <EnvironmentVariables
          onTextDraftPendingChange={setPendingText}
          mode="settings"
          showPhase
          hideTitle
          showEditControls={true}
          isEditingMode={true}
          showSettingsActions={false}
          borderless
          envVars={envVars}
          envMeta={envMeta}
          onEnvVarsChange={onChange}
          onReveal={onReveal}
        />
      </EnvironmentEditorModal>
    </section>
  );
};

function ServiceEnvironment({
  service,
  onUpdate,
}: {
  service: ComposeServiceInfo;
  onUpdate: (updates: Partial<ComposeServiceInfo>) => void;
}) {
  const { t } = useI18n();
  const { config } = useDeployment();
  const cs = t.importProject.composeServices;
  const preview = useMemo(
    () => composeEnvironmentPreview(service, config.envVars, config.rootEnvVars),
    [service, config.envVars, config.rootEnvVars],
  );
  const missingCount = missingEnvCount({ ...service, ...preview });
  const envCount = Object.keys(preview.environment).length;
  const [envModalOpen, setEnvModalOpen] = useState(false);
  const [pendingText, setPendingText] = useState(false);
  // Fresh scans already supply editable values. Only saved, masked rows fetch
  // on demand, using the same lookup as the project's service detail panel.
  const onReveal = useServiceEnvReveal(
    config.projectId,
    service.serviceId,
    service.environmentDraft?.environment,
  );
  const [envReadError, setEnvReadError] = useState<string | null>(null);
  const [envReadAttempt, retryEnvRead] = useState(0);
  const updateRef = useRef(onUpdate);
  updateRef.current = onUpdate;
  const envLabels = t.projectDetail.services.detail.environmentState;
  const needsSavedEnvironment = Boolean(
    config.projectId && service.serviceId && !service.environmentDraft,
  );
  useEffect(() => {
    if (!envModalOpen || !needsSavedEnvironment || !config.projectId || !service.serviceId) return;
    let active = true;
    setEnvReadError(null);
    void servicesApi
      .getEnvironment(config.projectId, service.serviceId)
      .then((result) => {
        if (!result.success) throw new Error(envLabels.loadFailed);
        if (!active) return;
        const rows = serviceEnvironmentRows(result.environment, envLabels);
        updateRef.current({
          environmentDraft: {
            environment: result.environment.environment,
            baseline: rows,
            rows,
            generated: Object.fromEntries(
              result.environment.variables
                .filter((row) => row.source === "generated")
                .map((row) => [row.key, row.value]),
            ),
          },
        });
      })
      .catch((error) => {
        if (active) setEnvReadError(getApiErrorMessage(error, envLabels.loadFailed));
      });
    return () => {
      active = false;
    };
  }, [
    envModalOpen,
    needsSavedEnvironment,
    config.projectId,
    service.serviceId,
    envReadAttempt,
    envLabels,
  ]);
  const [envRows, setEnvRows] = useState<EnvVarRow[]>(() =>
    needsSavedEnvironment ? [] : envToArray(preview.environment),
  );

  /** Bridge: EnvironmentVariables uses editable rows - our service config persists Record<string,string>. */
  useEffect(() => {
    if (needsSavedEnvironment) return;
    setEnvRows((current) => {
      const draftRows = service.environmentDraft?.rows;
      if (draftRows) {
        const next = draftRows.map((row) => ({
          ...row,
          value: preview.environment[row.key] ?? row.value,
          visible: current.find((item) => item.key === row.key)?.visible ?? row.visible,
        }));
        return JSON.stringify(current) === JSON.stringify(next) ? current : next;
      }
      if (envRecordsEqual(arrayToEnv(current), preview.environment)) return current;
      return envToArray(preview.environment, visibilityByKey(current));
    });
  }, [preview.environment, service.environmentDraft, needsSavedEnvironment]);

  const handleEnvChange = useCallback(
    (vars: EnvVarRow[]) => {
      setEnvRows(vars);
      const edited = arrayToEnv(vars);
      const draft = service.environmentDraft;
      if (draft) {
        const rows = vars.map((row) => {
          const original = draft.rows.find((before) => before.key === row.key);
          return original && row.value === preview.environment[row.key]
            ? { ...row, value: original.value }
            : row;
        });
        onUpdate({ environmentDraft: { ...draft, rows } });
      } else if (!envRecordsEqual(edited, preview.environment)) {
        onUpdate(editComposeEnvironment(service, preview.environment, edited));
      }
    },
    [onUpdate, service, preview.environment],
  );

  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={() => setEnvModalOpen(true)}
        className="group flex w-full min-w-0 items-center gap-3 rounded-2xl bg-card px-5 py-4 text-start transition-colors hover:bg-muted/70 focus-visible:outline-2 focus-visible:outline-ring"
      >
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-muted/60">
          <ServiceIcon service={service} className="size-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold" title={service.name}>
            {service.name}
            <span className="sr-only"> {cs.card.envVars}</span>
          </span>
          <span className="mt-0.5 block text-xs text-muted-foreground">
            {envCount === 0
              ? cs.card.noneConfigured
              : interpolate(
                  envCount === 1
                    ? cs.card.variablesConfiguredOne
                    : cs.card.variablesConfiguredOther,
                  {
                    count: String(envCount),
                  },
                )}
            {missingCount > 0 && (
              <span className="font-medium text-warning">
                {" "}
                {interpolate(cs.card.missingSuffix, { count: String(missingCount) })}
              </span>
            )}
          </span>
        </span>
        <UiIcon
          name="chevron-right"
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground rtl:rotate-180"
        />
      </button>
      <EnvironmentEditorModal
        isOpen={envModalOpen}
        pendingText={pendingText}
        onClose={() => setEnvModalOpen(false)}
        title={service.name}
        subtitle={
          <>
            {cs.card.envVars}
            {envCount > 0 &&
              ` ${interpolate(envCount === 1 ? cs.card.variableSuffixOne : cs.card.variableSuffixOther, { count: String(envCount) })}`}
          </>
        }
        closeLabel={cs.card.closeEnv}
        headerExtra={
          missingCount > 0 && (
            <div className="mt-3 inline-flex rounded-md bg-warning-bg px-2.5 py-1 text-xs font-medium text-warning">
              {interpolate(missingCount === 1 ? cs.card.needsValueOne : cs.card.needsValueOther, {
                count: String(missingCount),
              })}
            </div>
          )
        }
      >
        {needsSavedEnvironment ? (
          <div className="p-5" role="status">
            {envReadError ? (
              <div className="space-y-3" role="alert">
                <p className="text-sm text-danger">{envReadError}</p>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => retryEnvRead((attempt) => attempt + 1)}
                >
                  {envLabels.reload}
                </Button>
              </div>
            ) : (
              <div className="h-32 animate-pulse rounded-xl bg-muted/40" />
            )}
          </div>
        ) : (
          <EnvironmentVariables
            onTextDraftPendingChange={setPendingText}
            mode="settings"
            showEditControls={true}
            isEditingMode={true}
            showSettingsActions={false}
            borderless
            hideTitle
            envVars={envRows}
            envMeta={preview.environmentMeta}
            onEnvVarsChange={handleEnvChange}
            onReveal={onReveal}
          />
        )}
      </EnvironmentEditorModal>
    </>
  );
}

export function ComposeEnvironment() {
  const { config, updateConfig } = useDeployment();
  const updateService = useUpdateComposeService();
  const { t } = useI18n();
  // Shared variables belong to the project, each override to its own service.
  const sharedReveal = useProjectEnvReveal(config.projectId, "production");
  return (
    <div className="@container space-y-5">
      <SharedEnvironmentCard
        envVars={config.envVars ?? []}
        rootEnvVars={config.rootEnvVars ?? []}
        onChange={(envVars) => updateConfig({ envVars })}
        onReveal={sharedReveal}
      />
      <section className="grid gap-3 @min-[36rem]:grid-cols-2">
        <h3 className="col-span-full text-sm font-semibold">
          {t.importProject.composeServices.card.envVars}
        </h3>
        {config.services.map((service) => (
          <ServiceEnvironment
            key={service.name}
            service={service}
            onUpdate={(updates) => updateService(service.name, updates)}
          />
        ))}
      </section>
    </div>
  );
}
