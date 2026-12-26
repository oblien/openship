import type { RemoveProjectInput } from "@repo/contracts";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { Icon as UiIcon } from "@repo/ui/icons";
import React, { useEffect, useId, useState } from "react";
import Link from "next/link";
import { scopedBillingHref } from "@/lib/billing-links";
import { getActiveOrganizationId } from "@/lib/api/client";
import { projectsApi } from "@/lib/api";
import { connectionsApi, type ConnectionConsumer } from "@/lib/api/connections";
import { Checkbox } from "@/components/ui/Checkbox";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { useDialogFocus } from "@/hooks/useDialogFocus";

interface Props {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (options: RemoveProjectInput) => void;
  projectName: string;
  projectId?: string | number;
  /** Static self-hosted signal from the caller (not cloud-managed). Gates the
   *  record-only option WITHOUT waiting on / trusting the live deletion preview,
   *  which can't resolve an unreachable or freshly-imported server. */
  selfHosted?: boolean;
  managedProvider?: import("@repo/core").HostedTarget;
  awsCompose?: import("@repo/core").AwsComposeOptions;
}

interface ServicePreview {
  id: string;
  name: string;
  image: string | null;
  volumes: string[];
  hasContainer: boolean;
}

interface Preview {
  selfHosted: boolean;
  renewalWorkspaceId?: string;
  services: ServicePreview[];
  deploymentVolumes: string[];
  networks: string[];
  totalVolumes: number;
  customDomains: string[];
}

export const DeletionModal = (props: Props) =>
  props.isOpen ? <DeletionModalContent {...props} /> : null;

const DeletionModalContent = ({
  isOpen,
  onClose,
  onConfirm,
  projectName,
  projectId,
  selfHosted,
  managedProvider,
  awsCompose,
}: Props) => {
  const { t } = useI18n();
  const titleId = useId();
  const { dialog, onKeyDown } = useDialogFocus(onClose);
  const [inputValue, setInputValue] = useState("");
  const [wipeVolumes, setWipeVolumes] = useState(false);
  // Record-only ("soft") delete: keep the workload + data on the server, drop
  // only the Openship record. Self-hosted only (hidden for cloud below).
  const [recordOnly, setRecordOnly] = useState(false);
  // Release the Openship-managed DNS records (Cloudflare / DigitalOcean) of the
  // project's custom domains only after explicit consent.
  const [deleteDnsRecords, setDeleteDnsRecords] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  // Projects this app is linked into. Deleting it unlinks them automatically
  // (the link can't outlive the app), so this is a heads-up, not a choice — they
  // keep running, minus the injected env var.
  const [linkedProjects, setLinkedProjects] = useState<ConnectionConsumer[]>([]);

  const isConfirmDisabled = inputValue !== projectName;
  const awsStoragePreview = !!awsCompose;

  // Reset state + fetch the deletion preview each time the modal opens.
  // Preview is a read-only snapshot of what teardown will touch - services
  // with their named volumes, networks. Used to render the wipe-data toggle
  // intelligently (no toggle when there's nothing to wipe).
  useEffect(() => {
    if (!isOpen) return;
    setInputValue("");
    setWipeVolumes(false);
    setRecordOnly(false);
    setDeleteDnsRecords(false);
    setPreview(null);
    setLinkedProjects([]);

    if (!projectId) return;
    let cancelled = false;
    setPreviewLoading(true);
    connectionsApi
      .consumers(String(projectId))
      .then((res) => {
        if (!cancelled) setLinkedProjects(res?.data ?? []);
      })
      .catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/projects/[id]/components/DeletionModal"); /* informational — a failed read just hides the notice */ });
    // The Docker volume preview cannot describe AWS data retention.
    if (awsStoragePreview) {
      setPreviewLoading(false);
      return () => { cancelled = true; };
    }
    projectsApi
      .deletionPreview(projectId)
      .then((res) => {
        if (cancelled) return;
        if (res?.success && res.preview) {
          setPreview({
            selfHosted: res.preview.selfHosted,
            renewalWorkspaceId: res.preview.renewalWorkspaceId,
            services: res.preview.services,
            deploymentVolumes: res.preview.deploymentVolumes,
            networks: res.preview.networks,
            totalVolumes: res.preview.totalVolumes,
            customDomains: res.preview.customDomains ?? [],
          });
        }
      })
      .catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/projects/[id]/components/DeletionModal"); /* preview is informational - silent on failure */ })
      .finally(() => { if (!cancelled) setPreviewLoading(false); });
    return () => { cancelled = true; };
  }, [isOpen, projectId, awsStoragePreview]);

  if (!isOpen) return null;

  const hasVolumes = (preview?.totalVolumes ?? 0) > 0;
  const servicesWithVolumes = preview?.services.filter((s) => s.volumes.length > 0) ?? [];
  // One row per linked PROJECT, not per link — an app can inject two env vars
  // into the same project.
  const linkedGroups = new Map<string, { name: string; envKeys: string[] }>();
  for (const l of linkedProjects) {
    const group = linkedGroups.get(l.targetProjectId);
    if (group) group.envKeys.push(l.envKey);
    else linkedGroups.set(l.targetProjectId, { name: l.targetName, envKeys: [l.envKey] });
  }
  const customDomains = preview?.customDomains ?? [];
  const showDnsBlock = !previewLoading && customDomains.length > 0 && !recordOnly;

  // Record-only is offered only for self-hosted projects (cloud must fully
  // delete — the backend enforces this regardless of the UI). Gate on the
  // caller's static signal when given (so an imported/unreachable-server project
  // still shows it), else fall back to the live preview.
  const canRecordOnly = !managedProvider && (selfHosted ?? (!previewLoading && !!preview?.selfHosted));
  const awsServices = Object.values(awsCompose?.services ?? {});
  const storage = [
    ...(awsServices.some(service => service.target === "postgres" || service.target === "mysql") ? ["RDS or Aurora"] : []),
    ...(awsServices.some(service => service.target === "valkey") ? ["ElastiCache for Valkey"] : []),
    ...(awsServices.some(service => service.efs) ? ["EFS"] : []),
  ];
  const showWipeBlock = awsCompose ? storage.length > 0 : !previewLoading && hasVolumes && !recordOnly;

  const handleConfirm = () => {
    if (isConfirmDisabled) return;
    // Record-only keeps the workload serving, so its DNS must keep resolving.
    onConfirm({
      wipeVolumes: showWipeBlock && wipeVolumes,
      recordOnly,
      deleteDnsRecords: showDnsBlock && deleteDnsRecords,
    });
    onClose();
  };

  const handleClose = () => {
    onClose();
  };

  return (
    <div
      className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 z-50"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialog}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="border border-border/60 rounded-2xl max-w-lg w-full shadow-xl overflow-hidden"
        style={{ backgroundColor: "var(--th-card-bg-solid, var(--card))" }}
      >
        {/* Header */}
        <div className="flex items-center gap-3 px-5 py-4 border-b border-border/40">
          <div className="size-9 rounded-xl bg-warning-bg border border-warning-border flex items-center justify-center shrink-0">
            <UiIcon name="warning" className="size-[18px] text-warning" />
          </div>
          <div className="min-w-0">
            <h3 id={titleId} className="text-[15px] font-semibold text-foreground">{t.projectSettings.deletion.title}</h3>
            <p className="text-xs text-muted-foreground mt-0.5 truncate">
              {recordOnly
                ? t.projectSettings.deletion.recordOnlyReversible
                : t.projectSettings.deletion.cannotUndo}
            </p>
          </div>
        </div>

        {/* Body */}
        <div className="px-5 py-4 space-y-4 max-h-[70vh] overflow-y-auto">
          <p className="text-sm text-muted-foreground">
            {t.projectSettings.deletion.aboutToPrefix}<strong className="text-foreground">{projectName}</strong>{t.projectSettings.deletion.aboutToSuffix}
          </p>

          {preview?.renewalWorkspaceId && (
            <div className="rounded-xl border border-warning-border bg-warning-bg px-3 py-2.5 text-xs leading-relaxed text-warning">
              <p>{t.projectSettings.deletion.expiredCloudPlan}</p>
              <Link
                href={scopedBillingHref("/billing/plans", { workspaceId: preview.renewalWorkspaceId, organizationId: getActiveOrganizationId() })}
                prefetch={false}
                className="mt-1.5 inline-block font-medium underline"
              >
                {t.projectSettings.deletion.reviewCloudPlan}
              </Link>
            </div>
          )}

          {/* Linked projects. Not a choice: the link can't outlive the app, so
              deleting it unlinks them. They keep running — this says so. */}
          {linkedGroups.size > 0 && (
            <div className="rounded-xl border border-info-border bg-info-bg px-3 py-3">
              <div className="flex items-center gap-2">
                <UiIcon name="unplug" className="size-3.5 text-info shrink-0" />
                <span className="text-sm font-medium text-foreground">
                  {interpolate(
                    linkedGroups.size === 1
                      ? t.projectSettings.deletion.linkedTitleOne
                      : t.projectSettings.deletion.linkedTitleOther,
                    { count: String(linkedGroups.size) },
                  )}
                </span>
              </div>
              <ul className="mt-2.5 space-y-1.5">
                {[...linkedGroups].map(([id, group]) => (
                  <li key={id} className="flex items-baseline gap-2 min-w-0">
                    <span className="text-[13px] font-medium text-foreground truncate">
                      {group.name}
                    </span>
                    <span className="font-mono text-[11px] text-muted-foreground truncate">
                      {group.envKeys.join(", ")}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="mt-2.5 text-xs leading-relaxed text-muted-foreground">
                {recordOnly
                  ? t.projectSettings.deletion.linkedNoteRecordOnly
                  : t.projectSettings.deletion.linkedNote}
              </p>
            </div>
          )}

          {/* No "delete all environments" choice here on purpose.
              It used to be a DEFAULT-ON checkbox promising "Removes the project app
              and every branch environment under it" — and the server never read the
              flag. `teardownProject` hard-deletes THIS environment and soft-deletes
              the app row only once its last environment is gone. So the operator was
              told every branch had been removed while the siblings kept running,
              which is the "it says deleted but it isn't" report. The remaining copy
              describes exactly what happens; a real cascade delete would have to be
              built server-side before it can be offered again. */}

          {/* Record-only (soft) delete — self-hosted only; keeps the workload on
              the server and drops just the Openship record. */}
          {canRecordOnly && (
            <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-border/50 bg-muted/15 p-3">
              <Checkbox
                checked={recordOnly}
                onCheckedChange={setRecordOnly}
                className="mt-0.5"
                aria-label={t.projectSettings.deletion.recordOnlyLabel}
              />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-foreground">
                  {t.projectSettings.deletion.recordOnlyLabel}
                </span>
                <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                  {t.projectSettings.deletion.recordOnlyDesc}
                </span>
              </span>
            </label>
          )}

          {/* Wipe-volumes block - only shows when there's actual data on disk */}
          {awsCompose && showWipeBlock ? (
            <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-border/50 p-3">
              <Checkbox
                checked={wipeVolumes}
                onCheckedChange={setWipeVolumes}
                tone="destructive"
                className="mt-0.5"
                aria-label="Delete AWS data without a final snapshot"
              />
              <span className="min-w-0 flex-1 space-y-1 text-sm">
                <span className="block font-medium">Delete persistent AWS data</span>
                <span className="block text-xs text-muted-foreground">{storage.join(" · ")}</span>
                <span className="block text-xs leading-relaxed text-muted-foreground">
                  {wipeVolumes
                    ? "AWS deletes these resources without a final snapshot. Back up anything you need before continuing."
                    : "By default, AWS takes final database and cache snapshots and retains EFS file systems. AWS continues billing for retained data until you remove it in AWS."}
                </span>
              </span>
            </label>
          ) : previewLoading ? (
            <div className="flex items-center gap-2 rounded-xl border border-border/30 bg-muted/10 px-3 py-2.5 text-xs text-muted-foreground">
              <UiIcon name="spinner" className="size-3.5 animate-spin" />
              {t.projectSettings.deletion.scanning}
            </div>
          ) : showWipeBlock ? (
            <div className="rounded-xl border border-border/50 overflow-hidden">
              <label className="flex cursor-pointer items-start gap-3 bg-muted/15 px-3 py-3">
                <Checkbox
                  checked={wipeVolumes}
                  onCheckedChange={setWipeVolumes}
                  tone="destructive"
                  className="mt-0.5"
                  aria-label={t.projectSettings.deletion.wipeAria}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <UiIcon name="hard-drive" className="size-3.5 text-muted-foreground" />
                    <span className="text-sm font-medium text-foreground">
                      {interpolate(preview!.totalVolumes === 1 ? t.projectSettings.deletion.wipeLabelOne : t.projectSettings.deletion.wipeLabelOther, { count: String(preview!.totalVolumes) })}
                    </span>
                  </span>
                  <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
                    {wipeVolumes
                      ? t.projectSettings.deletion.wipeOn
                      : t.projectSettings.deletion.wipeOff}
                  </span>
                </span>
              </label>

              {/* Service list - only services that actually have volumes */}
              {servicesWithVolumes.length > 0 && (
                <ul className="border-t border-border/40 divide-y divide-border/30">
                  {servicesWithVolumes.map((s) => (
                    <li key={s.id} className="flex items-center gap-3 px-3 py-2.5">
                      <UiIcon name="database" className="size-3.5 text-muted-foreground/70 shrink-0" />
                      <span className="text-[13px] font-medium text-foreground truncate flex-1">
                        {s.name}
                      </span>
                      <span className="text-[11px] tabular-nums text-muted-foreground/70 shrink-0">
                        {interpolate(s.volumes.length === 1 ? t.projectSettings.deletion.volOne : t.projectSettings.deletion.volOther, { count: String(s.volumes.length) })}
                      </span>
                    </li>
                  ))}
                  {preview!.deploymentVolumes.length > 0 && (
                    <li className="flex items-center gap-3 px-3 py-2.5">
                      <UiIcon name="database" className="size-3.5 text-muted-foreground/70 shrink-0" />
                      <span className="text-[13px] font-medium text-foreground truncate flex-1">
                        {t.projectSettings.deletion.appData}
                      </span>
                      <span className="text-[11px] tabular-nums text-muted-foreground/70 shrink-0">
                        {interpolate(preview!.deploymentVolumes.length === 1 ? t.projectSettings.deletion.volOne : t.projectSettings.deletion.volOther, { count: String(preview!.deploymentVolumes.length) })}
                      </span>
                    </li>
                  )}
                </ul>
              )}
            </div>
          ) : null}

          {/* DNS records — only when the project has custom domains. Openship
              deletes only the records it created (ownership marker), never the
              operator's own MX/SPF/CAA at the zone apex. */}
          {showDnsBlock && (
            <div className="rounded-xl border border-border/50 overflow-hidden">
              <label className="flex cursor-pointer items-start gap-3 bg-muted/15 px-3 py-3">
                <Checkbox
                  checked={deleteDnsRecords}
                  onCheckedChange={setDeleteDnsRecords}
                  className="mt-0.5"
                  aria-label={t.projectSettings.deletion.dnsLabel}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <UiIcon name="globe" className="size-3.5 text-muted-foreground" />
                    <span className="text-sm font-medium text-foreground">
                      {t.projectSettings.deletion.dnsLabel}
                    </span>
                  </span>
                  <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
                    {deleteDnsRecords
                      ? t.projectSettings.deletion.dnsOn
                      : t.projectSettings.deletion.dnsOff}
                  </span>
                </span>
              </label>
              <ul className="border-t border-border/40 divide-y divide-border/30">
                {customDomains.map((hostname) => (
                  <li key={hostname} className="flex items-center gap-3 px-3 py-2.5">
                    <UiIcon name="globe" className="size-3.5 text-muted-foreground/70 shrink-0" />
                    <span className="font-mono text-[12px] text-foreground truncate">{hostname}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {recordOnly ? (
            // Non-destructive: nothing on the server is touched.
            <div className="rounded-xl border border-border/50 bg-muted/20 px-3 py-2.5">
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t.projectSettings.deletion.recordOnlyNote}
              </p>
            </div>
          ) : (
            <div className="rounded-xl border border-warning-border bg-warning-bg px-3 py-2.5">
              <p className="text-xs text-warning leading-relaxed">
                {awsCompose
                  ? "This removes the AWS services, schedules, routes, network and credentials created for this project. Existing external endpoints remain untouched."
                  : managedProvider === "cloudflare"
                  ? "This permanently removes the Worker, deployed assets, and custom domain bindings created for this project."
                  : managedProvider === "aws"
                  ? "This permanently removes the AWS endpoint, release files, and hosting resources created for this project."
                  : wipeVolumes
                  ? t.projectSettings.deletion.amberWipe
                  : t.projectSettings.deletion.amberNoWipe}
              </p>
            </div>
          )}

          <div>
            <p className="text-xs text-muted-foreground mb-2">
              {t.projectSettings.deletion.typePrefix}<span className="font-mono text-foreground bg-muted/60 px-1 rounded">{projectName}</span>{t.projectSettings.deletion.typeSuffix}
            </p>
            <input
              type="text"
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              placeholder={projectName}
              spellCheck={false}
              autoComplete="off"
              className="w-full px-3 py-2 bg-muted/30 text-foreground border border-border/50 rounded-xl text-sm focus:border-primary/40 focus:ring-2 focus:ring-primary/15 outline-none transition-all"
            />
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-border/40 px-5 py-3 bg-muted/[0.04]">
          <button
            onClick={handleClose}
            className="px-4 py-2 rounded-xl bg-foreground/[0.06] text-foreground hover:bg-foreground/[0.1] text-sm font-medium transition-colors"
          >
            {t.projectSettings.deletion.cancel}
          </button>
          <button
            onClick={handleConfirm}
            disabled={isConfirmDisabled}
            className={`px-4 py-2 rounded-xl text-sm font-medium transition-all ${
              isConfirmDisabled
                ? "bg-muted text-muted-foreground/70 cursor-not-allowed"
                : recordOnly
                  ? "bg-primary text-primary-foreground hover:bg-primary/90"
                  : "bg-danger-solid text-white hover:bg-danger-solid/90"
            }`}
          >
            {recordOnly
              ? t.projectSettings.deletion.confirmRecordOnly
              : wipeVolumes
                ? t.projectSettings.deletion.confirmDeleteEnvWipe
                : t.projectSettings.deletion.confirmDeleteEnv}
          </button>
        </div>
      </div>
    </div>
  );
};
