"use client";

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { Icon as UiIcon } from "@repo/ui/icons";

import React, { useCallback, useEffect, useState } from "react";
import { MAX_ROLLBACK_WINDOW, DEFAULT_ROLLBACK_WINDOW } from "@repo/core";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { useDeployment } from "@/context/DeploymentContext";
import { backupsApi } from "@/lib/api";
import { useRollbackSettings } from "@/components/rollback/useRollbackSettings";
import type { RollbackCapacityUI } from "@/lib/api/projects";
import type { BackupPolicy } from "@/lib/api/backups";
import { RollbackRetentionCards } from "@/components/rollback/RollbackRetentionCards";
import { PolicyEditor } from "@/components/backup/PolicyEditor";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";

interface RollbackBackupPanelProps {
  projectId?: string | null;
  artifactKind: "image" | "files";
}

export function RollbackBackupPanel(props: RollbackBackupPanelProps) {
  const { t } = useI18n();
  const [hasOpened, setHasOpened] = useState(false);
  return (
    <details className="rounded-2xl bg-card" onToggle={event => {
      if (event.currentTarget.open) setHasOpened(true);
    }}>
      <DisclosureSummary className="rounded-2xl px-5 py-4 text-sm font-semibold text-foreground">
        {t.deploy.targetStep.rollbackTitle}
      </DisclosureSummary>
      {hasOpened && <RollbackBackupSettings {...props} />}
    </details>
  );
}

function RollbackBackupSettings({ projectId, artifactKind }: RollbackBackupPanelProps) {
  const { t } = useI18n();
  const ts = t.deploy.targetStep;
  const { config, updateConfig } = useDeployment();

  const settings = useRollbackSettings(projectId);
  const { capacity, togglingStrategy, savingWindow } = settings;
  const [policies, setPolicies] = useState<BackupPolicy[] | null>(null);
  const [editingBackup, setEditingBackup] = useState(false);

  const load = useCallback(async () => {
    if (!projectId) return;
    const pol = await backupsApi.listPolicies(projectId).then((r) => r.data ?? []).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/(deployment)/deploy/[slug]/components/RollbackBackupPanel"); return []; });
    setPolicies(pol);
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  // With no project row there's nothing measured yet, so present the wizard's own
  // pending choice in the same shape the card renders for a real project.
  const pendingCapacity: RollbackCapacityUI = {
    window: config.rollbackWindow ?? DEFAULT_ROLLBACK_WINDOW,
    source: config.rollbackWindow == null ? "instance-default" : "explicit",
    explicit: config.rollbackWindow ?? null,
    snapshotSizeBytes: null,
    measuredAt: null,
    diskFreeBytes: null,
    diskTotalBytes: null,
    maxWindow: MAX_ROLLBACK_WINDOW,
    diskBudgetFraction: 0.25,
    strategy: config.rollbackStrategy ?? "git",
  };

  const effective = projectId ? capacity : pendingCapacity;
  const strategy: "git" | "snapshot" = effective?.strategy === "snapshot" ? "snapshot" : "git";

  const toggleStrategy = async () => {
    const next = strategy === "git" ? "snapshot" : "git";
    if (!projectId) {
      updateConfig({ rollbackStrategy: next });
      return;
    }
    await settings.toggleStrategy();
  };

  const changeWindow = async (next: number | null) => {
    const clamped = next === null ? null : Math.max(0, Math.min(effective?.maxWindow ?? MAX_ROLLBACK_WINDOW, next));
    if (clamped === null ? effective?.explicit === null : clamped === effective?.explicit) return;
    if (!projectId) {
      updateConfig({ rollbackWindow: clamped });
      return;
    }
    await settings.changeWindow(clamped);
  };

  const preDeployOn = (policies ?? []).some((p) => p.enabled && p.triggerOnPreDeploy);
  const backupSummary =
    policies === null || policies.length === 0
      ? ts.backupSummaryNone
      : interpolate(ts.backupSummaryConfigured, {
          count: String(policies.length),
          preDeploy: preDeployOn ? ts.on : ts.off,
        });

  return (
    <div className="space-y-3 px-5 pb-5">
      <p className="text-xs text-muted-foreground">{ts.rollbackHint}</p>

      {settings.error && <p role="alert" className="text-xs text-danger">{settings.error}{" "}
        <button type="button" className="underline" onClick={() => void settings.reload()}>{t.deployments.retry}</button>
      </p>}
      <RollbackRetentionCards
        strategy={strategy}
        capacity={effective}
        artifactKind={artifactKind}
        onToggleStrategy={toggleStrategy}
        onChangeWindow={changeWindow}
        togglingStrategy={togglingStrategy}
        savingWindow={savingWindow}
        readOnly={Boolean(projectId) && (settings.loading || !capacity)}
      />

      {projectId ? (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-border/50 bg-muted/20 px-4 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <UiIcon name="archive" className="size-4" />
            </div>
            <p className="truncate text-[12px] text-muted-foreground">{backupSummary}</p>
          </div>
          <button
            type="button"
            onClick={() => setEditingBackup(true)}
            className="flex shrink-0 items-center gap-1.5 rounded-lg border border-border/60 px-2.5 py-1.5 text-[12px] font-medium text-foreground transition-colors hover:bg-muted"
          >
            {ts.backupManage}
            <UiIcon name="external-link" className="size-3.5" />
          </button>
        </div>
      ) : (
        <p className="text-[12px] text-muted-foreground">{ts.rollbackFirstDeploy}</p>
      )}

      {editingBackup && projectId ? (
        <PolicyEditor
          projectId={projectId}
          existing={(policies ?? []).find((p) => p.serviceId === null) ?? null}
          onClose={() => setEditingBackup(false)}
          onSaved={() => {
            setEditingBackup(false);
            void load();
          }}
        />
      ) : null}
    </div>
  );
}

export default RollbackBackupPanel;
