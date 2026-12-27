"use client";

import { Icon as UiIcon } from "@repo/ui/icons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { useToast } from "@/context/ToastContext";
import { useModal } from "@/context/ModalContext";
import { SlidingToggle } from "@/components/ui/SlidingToggle";
import ServerSelector, { type ServerOption } from "@/components/shared/ServerSelector";
import { MigrationTransferSelect, type MigrationTransferChoice } from "./MigrationTransferSelect";
import { Checkbox } from "@/components/ui/Checkbox";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getApiErrorMessage } from "@/lib/api/client";
import { servicesApi } from "@/lib/api/services";
import { dockerMigrationApi } from "@/lib/api/server-migration";
import {
  missingMigrationDependencies,
  toggleMigrationService,
  validMigrationServiceScope,
  type MigrationServiceScope,
} from "./service-scope";

type Props = {
  projectId: string;
  projectName: string;
  sourceServerId: string;
  sourceServerName?: string | null;
  sourceIsCloud?: boolean;
  onStarted: (runId: string) => void;
  fixedIntent?: "move" | "copy";
  initialServiceNames?: string[];
};

/** Selection and review only. Progress/recovery use the shared migration session. */
export function ProjectMigrationCard(props: Props) {
  return <MigrationForm key={props.projectId} {...props} />;
}

function MigrationForm({
  projectId,
  projectName,
  sourceServerId,
  sourceServerName,
  sourceIsCloud = false,
  onStarted,
  fixedIntent,
  initialServiceNames,
}: Props) {
  const { t } = useI18n();
  const mg = t.projectSettings.advanced.migration;
  const { showToast } = useToast();
  const { showModal, hideModal } = useModal();
  const [target, setTarget] = useState<ServerOption | null>(null);
  const [targetReady, setTargetReady] = useState(false);
  const betweenPlans = sourceIsCloud && (!target || !!target.raw?.managed);
  const [chosenIntent, setIntent] = useState<"move" | "copy">("move");
  const intent = fixedIntent ?? chosenIntent;
  const [transferChoice, setTransferChoice] = useState<MigrationTransferChoice>("");
  const crossServer = !!target && target.id !== sourceServerId;
  // A saved SSH relay preference only applies to connected servers.
  const transferMode = !crossServer ? "" : betweenPlans ? "auto" : transferChoice;
  const [copyName, setCopyName] = useState(`${projectName}-copy`);
  const [services, setServices] = useState<Array<{
    name: string;
    volumes: number;
    dependencies: string[];
  }> | null>(null);
  const [scoped, setScoped] = useState<MigrationServiceScope>(() =>
    initialServiceNames ? new Set(initialServiceNames) : null,
  );
  const [servicesError, setServicesError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [starting, setStarting] = useState(false);
  const submitting = useRef(false);
  const action = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setServices(null);
    setServicesError(null);
    void servicesApi
      .list(projectId)
      .then((res) => {
        if (cancelled) return;
        if (res.success === false) throw new Error(mg.servicesFailed);
        setServices(
          res.services
            .filter((svc) => svc.name)
            .map((svc) => ({
              name: svc.name,
              volumes: svc.volumes?.length ?? 0,
              dependencies: [
                ...new Set([
                  ...(svc.dependsOn ?? []),
                  ...Object.keys(svc.advanced?.dependsOnConditions ?? {}),
                  ...[svc.advanced?.networkMode, svc.advanced?.pidMode]
                    .filter((value): value is string => !!value?.startsWith("service:"))
                    .map((value) => value.slice(8)),
                ]),
              ],
            })),
        );
      })
      .catch((error) => {
        if (!cancelled) setServicesError(getApiErrorMessage(error, mg.servicesFailed));
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, revision, mg.servicesFailed]);

  const scopeForRequest = useMemo(
    () => (intent === "copy" && scoped !== null ? [...scoped] : undefined),
    [intent, scoped],
  );
  const serviceNames = useMemo(() => services?.map((service) => service.name) ?? null, [services]);
  const missingDependencies = useMemo(
    () => missingMigrationDependencies(scoped, services ?? []),
    [services, scoped],
  );
  const selectionValid = validMigrationServiceScope(scoped, serviceNames);
  const scopeValid = services !== null && selectionValid && !missingDependencies.length;
  const valid =
    !!target && targetReady &&
    (intent === "copy"
      ? scopeValid && !servicesError && !!copyName.trim()
      : target.id !== sourceServerId);
  const busy = starting;

  const start = useCallback(async () => {
    // A ref closes the same-tick double-submit window before React renders.
    if (!mounted.current || !target || !valid || submitting.current) return;
    submitting.current = true;
    setStarting(true);
    try {
      const res = await dockerMigrationApi.startProjectMove({
        projectId,
        targetServerId: target.id,
        intent,
        serviceNames: scopeForRequest,
        ...(transferMode && { transferMode }),
        ...(intent === "copy" && { newName: copyName.trim() }),
      });
      if (!res.migrationId) throw new Error(mg.startFailed);
      if (mounted.current) onStarted(res.migrationId);
    } catch (error) {
      if (mounted.current) showToast(getApiErrorMessage(error, mg.startFailed), "error", mg.title);
    } finally {
      submitting.current = false;
      if (mounted.current) setStarting(false);
    }
  }, [
    target,
    valid,
    projectId,
    intent,
    scopeForRequest,
    transferMode,
    copyName,
    mg,
    onStarted,
    showToast,
  ]);

  const confirm = useCallback(() => {
    if (!target || !valid || submitting.current) return;
    const id = showModal({
      title: interpolate(intent === "move" ? mg.confirmTitle : mg.confirmTitleCopy, {
        project: intent === "copy" ? copyName.trim() : projectName,
        server: target.name,
      }),
      message:
        intent === "copy"
          ? [scopeForRequest?.join(", "), mg.downtimeNoteCopy, mg.copyNoDomainsNote]
              .filter(Boolean)
              .join(" · ")
          : [mg.confirmSubtitle, mg.downtimeNote, betweenPlans ? mg.planNote : mg.dnsNote].join(" "),
      icon: intent === "copy" ? "copy" : "warning",
      maxWidth: "560px",
      onClose: () => requestAnimationFrame(() => action.current?.focus()),
      buttons: [
        { label: mg.cancel, variant: "secondary", onClick: () => hideModal(id) },
        {
          label: intent === "move" ? mg.confirmStart : mg.confirmStartCopy,
          variant: intent === "move" ? "danger" : "primary",
          onClick: () => void start(),
        },
      ],
    });
  }, [
    target,
    betweenPlans,
    valid,
    intent,
    projectName,
    mg,
    showModal,
    hideModal,
    start,
    scopeForRequest,
    copyName,
  ]);

  return (
    <div className="@container/migration space-y-4">
      {!fixedIntent && (
        <SlidingToggle
          value={intent}
          onChange={(value) => {
            if (busy) return;
            setIntent(value);
            if (value === "move" && target?.id === sourceServerId) setTarget(null);
          }}
          variant="square"
          size="md"
          backgroundColor="bg-muted/40"
          options={[
            { value: "move" as const, label: mg.intentMove },
            { value: "copy" as const, label: mg.intentCopy },
          ]}
        />
      )}
      <p className="max-w-3xl text-sm leading-relaxed text-muted-foreground">
        {intent === "copy" ? mg.intentCopyHint : betweenPlans ? mg.planNote : mg.intentMoveHint}
      </p>
      <div className="grid items-start gap-5 @2xl/migration:grid-cols-2">
        <section className="min-w-0 space-y-3 rounded-2xl bg-muted/35 p-4">
          <div className="flex items-center gap-3">
            <UiIcon name={sourceIsCloud ? "cloud" : "server"} className="size-5 shrink-0 text-muted-foreground" />
            <p className="min-w-0 truncate text-sm font-medium">
              <span className="me-2 text-muted-foreground">{mg.fromLabel}</span>
              {sourceServerName || mg.currentServer}
            </p>
          </div>
          {intent === "copy" && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                <h3 className="flex items-baseline gap-2 text-sm font-medium">
                  {mg.scopeLabel}
                  {!!services?.length && (
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {
                        services.filter((service) => scoped === null || scoped.has(service.name))
                          .length
                      }{" "}
                      / {services.length}
                    </span>
                  )}
                </h3>
                {scoped !== null && services?.some((service) => !scoped.has(service.name)) && (
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => setScoped(null)}>
                    {mg.scopeAll}
                  </Button>
                )}
              </div>
              {servicesError ? (
                <div role="alert" className="space-y-2 text-sm text-danger">
                  <p>{servicesError}</p>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setRevision((value) => value + 1)}
                  >
                    {mg.retry}
                  </Button>
                </div>
              ) : services === null ? (
                <div
                  role="status"
                  className="flex items-center gap-2 py-5 text-sm text-muted-foreground"
                >
                  <UiIcon name="spinner" className="size-4 animate-spin" />
                  {mg.loadingServices}
                </div>
              ) : services.length ? (
                <div className="max-h-64 space-y-1 overflow-y-auto p-1">
                  {services.map((service) => {
                    const checked = scoped === null || scoped.has(service.name);
                    return (
                      <button
                        key={service.name}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        disabled={busy}
                        onClick={() =>
                          setScoped((previous) =>
                            toggleMigrationService(previous, service.name, serviceNames!),
                          )
                        }
                        className={`flex min-h-10 w-full items-center gap-3 rounded-lg px-3 py-2 text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 ${checked ? "bg-background" : "hover:bg-background/60"}`}
                      >
                        <Checkbox checked={checked} asButton={false} />
                        <span className="min-w-0 flex-1 break-words text-sm font-medium">
                          {service.name}
                        </span>
                        {service.volumes > 0 && (
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {t.migration.discover.volumes} · {service.volumes}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">{mg.singleApplication}</p>
              )}
              {missingDependencies.length > 0 && (
                <div className="space-y-1 px-1 text-sm">
                  <p role="status" className="text-warning">
                    {interpolate(mg.dependenciesRequired, {
                      services: missingDependencies.join(", "),
                    })}
                  </p>
                  {missingDependencies.every((name) => serviceNames?.includes(name)) && (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy}
                      onClick={() =>
                        setScoped(new Set([...(scoped ?? []), ...missingDependencies]))
                      }
                    >
                      <UiIcon name="plus" className="size-4" />
                      {mg.addDependencies}
                    </Button>
                  )}
                </div>
              )}
              {!selectionValid && services !== null && (
                <p role="alert" className="text-sm text-danger">
                  {mg.selectService}
                </p>
              )}
            </>
          )}
          {intent === "move" && (
            <p className="text-sm leading-relaxed text-muted-foreground">{mg.scopeHintAll}</p>
          )}
        </section>
        <section className="min-w-0 space-y-4 rounded-2xl bg-muted/20 p-4">
          <div className="space-y-2">
            <h3 className="text-sm font-medium">
              {intent === "copy" ? t.migration.review.destination : mg.toLabel}
            </h3>
            <ServerSelector
              compact
              forDeployment
              migrationTarget
              onReadyChange={setTargetReady}
              requiredCapability="exec"
              disabled={busy}
              value={target?.id ?? null}
              onSelect={setTarget}
              excludeIds={intent === "move" ? [sourceServerId] : []}
              emptyHint={intent === "move" ? (sourceIsCloud ? mg.noOtherPlans : mg.noOtherServers) : undefined}
            />
          </div>
          {intent === "copy" && (
            <>
              <label className="block space-y-2 text-sm font-medium">
                <span>{mg.copyName}</span>
                <Input
                  variant="filled"
                  value={copyName}
                  disabled={busy}
                  maxLength={255}
                  onChange={(event) => setCopyName(event.target.value)}
                />
              </label>
              {target?.id === sourceServerId && (
                <p className="text-sm leading-relaxed text-muted-foreground">{mg.sameServerHint}</p>
              )}
            </>
          )}
          {crossServer && !betweenPlans && (
            <MigrationTransferSelect
              value={transferChoice}
              onChange={setTransferChoice}
              disabled={busy}
            />
          )}
          {intent === "move" && <p className="text-sm text-muted-foreground">{mg.downtimeNote}</p>}
        </section>
      </div>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        {intent === "copy" ? (
          <p className="flex max-w-md items-start gap-2 text-xs leading-relaxed text-muted-foreground">
            <UiIcon name="info" className="mt-0.5 size-4 shrink-0" />
            {mg.copyImpact}
          </p>
        ) : (
          <p className="max-w-xl text-xs leading-relaxed text-muted-foreground">{mg.cloudLater}</p>
        )}
        <Button
          ref={action}
          className="shrink-0 gap-2"
          size="lg"
          disabled={!valid || busy}
          onClick={confirm}
        >
          {busy && <UiIcon name="spinner" className="size-4 animate-spin" />}
          {intent === "move" ? mg.migrate : mg.reviewCopy}
          {!busy && <UiIcon name="arrow-right" className="size-4 rtl:rotate-180" />}
        </Button>
      </div>
    </div>
  );
}
