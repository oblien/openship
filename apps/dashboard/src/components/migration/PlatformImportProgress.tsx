"use client";

import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import Link from "next/link";
import type { MigrationRun, TransferProgress } from "@repo/contracts";
import { Icon } from "@repo/ui/icons";
import { Button } from "@/components/ui/button";
import { DeploymentTerminal } from "@/components/import-project/DeploymentTerminal";
import { InstallStepper, type StepStatus } from "@/components/deploy/InstallStepper";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { formatBytes } from "@/lib/formatBytes";
import { statusTone } from "./MigrationRunList";
import { PlatformImportDomains, type ImportDomainService } from "./PlatformImportDomains";

export const importFinished = (status: string) =>
  ["failed", "rolled_back", "succeeded"].includes(status);

export function PlatformImportProgress({
  run,
  progress,
  busy,
  stopping = false,
  canConfirm,
  onConfirm,
  onStop,
  onRetryStatus,
}: {
  run?: MigrationRun;
  progress: TransferProgress | null;
  busy: boolean;
  stopping?: boolean;
  canConfirm: boolean;
  onConfirm: () => void;
  onStop: () => void;
  onRetryStatus: () => void;
}) {
  const { t } = useI18n();
  const copy = t.migration.platform.progress;
  if (!run)
    return (
      <div role="status" className="flex items-center gap-3 rounded-2xl bg-card p-6">
        <Icon name="spinner" className="size-5 animate-spin" />
        {copy.loading}
      </div>
    );
  const tone = statusTone(run.status);
  const ready = run.status === "awaiting_cutover" || run.status === "succeeded";
  const stopPending =
    !importFinished(run.status) && !ready && (stopping || run.cancelRequested === true);
  const canStop = ["queued", "adopting", "moving_data", "deploying", "verifying"].includes(
    run.status,
  );
  const stopped = run.status === "rolled_back" && run.cancelRequested === true;
  const services = (run.inputSnapshot?.services ?? []) as ImportDomainService[];
  const projects = [
    ...new Map(Object.entries(run.importedProjects ?? {}).map(([source, id]) => [id, source])),
  ].map(([id, source]) => ({ id, source }));
  const steps: Array<{ id: string; label: string; status: StepStatus }> = [
    {
      id: "import",
      label: stopped ? copy.importStopped : copy.importServices,
      status: stopped
        ? "pending"
        : ready
          ? "done"
          : importFinished(run.status)
            ? "failed"
            : "active",
    },
    {
      id: "verify",
      label: copy.verify,
      status: run.status === "succeeded" ? "done" : ready ? "active" : "pending",
    },
    {
      id: "complete",
      label: copy.complete,
      status: run.status === "succeeded" ? "done" : "pending",
    },
  ];
  return (
    <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
      <div className="min-w-0 space-y-5">
        <section className="rounded-2xl bg-card p-5 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="font-semibold">
              {projects.length > 1 ? copy.importedProjects : copy.importedProject}
            </h3>
            <span
              className={`inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs ${tone.bg} ${tone.text}`}
            >
              <Icon
                name={stopPending ? "spinner" : tone.Icon}
                className={`size-3.5 ${tone.spin || stopPending ? "animate-spin" : ""}`}
              />
              {stopped
                ? copy.stopped
                : stopPending
                  ? copy.stopping
                  : t.migration.tab.status[run.status]}
            </span>
          </div>
          {run.errorMessage && !stopped && (
            <p role="alert" className="mt-4 rounded-xl bg-danger-bg p-4 text-sm text-danger">
              {run.errorMessage}
            </p>
          )}
          {stopPending && (
            <p role="status" className="mt-4 text-sm text-muted-foreground">
              {copy.stopRequested}
            </p>
          )}
          {progress && !stopPending && (
            <p role="status" className="mt-4 text-sm text-muted-foreground">
              {interpolate(copy.copied, {
                task: progress.task,
                size: formatBytes(progress.movedBytes),
              })}
            </p>
          )}
          <div className="mt-4 space-y-2">
            {projects.map(({ source, id }, index) => (
              <div key={id}>
                <Link
                  href={`/projects/${encodeURIComponent(id)}`}
                  className="flex items-center gap-3 rounded-xl bg-card p-4 hover:bg-muted"
                >
                  <Icon name="project" className="size-5" />
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">
                    {projects.length === 1
                      ? run.projectName
                      : (services.find((s) => s.id === source)?.name ??
                        interpolate(copy.projectFallback, { n: index + 1 }))}
                  </span>
                  <span className="text-xs text-muted-foreground">{copy.openProject}</span>
                  <Icon name="arrow-up-right" className="size-4" />
                </Link>
                {run.status === "awaiting_cutover" && (
                  <Button asChild variant="secondary" size="sm" className="ms-4">
                    <Link href={`/projects/${encodeURIComponent(id)}/domains`}>
                      {t.migration.platformDomains.openDomains}
                      <Icon name="arrow-up-right" className="size-4" />
                    </Link>
                  </Button>
                )}
              </div>
            ))}
            {!projects.length && (
              <p className="py-4 text-sm text-muted-foreground">{copy.projectPending}</p>
            )}
          </div>
          {run.status === "succeeded" && (
            <p className="mt-5 text-sm text-muted-foreground">{copy.success}</p>
          )}
          {run.status === "failed" && (
            <p className="mt-5 text-sm text-muted-foreground">{copy.failure}</p>
          )}
          {stopped && <p className="mt-5 text-sm text-muted-foreground">{copy.stoppedHint}</p>}
        </section>
        {run.status === "awaiting_cutover" && (
          <>
            <PlatformImportDomains
              services={services.filter((service) => run.importedProjects?.[service.id])}
              cutover
            />
            <div className="space-y-4 px-1">
              <p className="text-sm text-muted-foreground">{copy.cutoverHint}</p>
              <Button disabled={busy || !canConfirm} onClick={onConfirm}>
                {copy.confirmCutover}
                <Icon name="check" className="size-4" />
              </Button>
            </div>
          </>
        )}
        {run.deploymentId && (
          <DeploymentTerminal
            deploymentId={run.deploymentId}
            live={!importFinished(run.status) && !ready}
            className="h-80"
          />
        )}
        {run.logs && (
          <details className="rounded-2xl bg-card p-5">
            <DisclosureSummary className="cursor-pointer text-sm font-medium">
              {copy.importLog}
            </DisclosureSummary>
            <pre className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-words text-xs text-muted-foreground">
              {run.logs}
            </pre>
          </details>
        )}
      </div>
      <aside className="space-y-5 rounded-2xl bg-card p-5 lg:sticky lg:top-6">
        <h3 className="font-semibold">{copy.migrationProgress}</h3>
        <InstallStepper steps={steps} />
        <p className="text-xs leading-relaxed text-muted-foreground">{copy.returnHint}</p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="ghost" disabled={busy} onClick={onRetryStatus}>
            <Icon name="refresh" className="size-4" />
            {copy.refresh}
          </Button>
          {(canStop || stopPending) && (
            <Button size="sm" variant="secondary" disabled={busy || stopPending} onClick={onStop}>
              {stopPending ? copy.stopping : copy.stopImport}
            </Button>
          )}
        </div>
      </aside>
    </div>
  );
}
