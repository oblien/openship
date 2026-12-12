"use client";

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { Icon as UiIcon } from "@repo/ui/icons";

import React, { useState, useRef, useEffect } from "react";
import { gitProviderDefinition, gitRepositoryLink } from "@repo/core";

import { deployApi, getApiErrorMessage, type RestorePlanUI } from "@/lib/api";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { RollbackConfirmDialog } from "./RollbackConfirmDialog";
import type { Deployment as DeploymentRow } from "../types";
import { canConfirmRestore, canRequestRestorePlan, restoreModeCopy } from "./restore-ui";
import { deploymentUrl } from "../utils";

/** Picked from the shared row type rather than re-declared with `status: string`:
 *  a local structural copy let the status checks below drift onto the API's
 *  vocabulary (`ready`) while the list mapper hands us the UI one (`success`),
 *  which silently disabled rollback and hid Pin entirely. */
type Deployment = Pick<
  DeploymentRow,
  "id" | "status" | "domain" | "gitProvider" | "owner" | "repo" | "artifactRetainedAt" | "pinned" | "isActive" | "publishingManagedRelease"
>;

interface DeploymentMenuProps {
  deployment: Deployment;
  triggerClassName?: string;
  onStatusChange?: () => void;
  /** Lets the row lift its stacking context while the menu is open — the
   *  dropdown's own z-index can't escape the row's. */
  onOpenChange?: (open: boolean) => void;
}

export const DeploymentMenu: React.FC<DeploymentMenuProps> = ({
  deployment,
  triggerClassName,
  onStatusChange,
  onOpenChange,
}) => {
  const { t } = useI18n();
  const [isOpen, setIsOpen] = useState(false);
  // Wrapped in an object so a null PLAN (the preview call failed) still opens the
  // dialog — the rollback itself doesn't need the preview.
  const [confirmPlan, setConfirmPlan] = useState<{ plan: RestorePlanUI | null } | null>(null);
  const [rollbackBusy, setRollbackBusy] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };

    if (isOpen) {
      document.addEventListener("mousedown", handleClickOutside);
    }

    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [isOpen]);

  // Mirrored via effect, not wrapped around each setIsOpen call — there are six
  // of them and a new one would otherwise forget to report.
  useEffect(() => {
    onOpenChange?.(isOpen);
  }, [isOpen, onOpenChange]);

  // `isInFlight` = status-wise busy (the cancel/delete affordances care
  // about this). Distinct from `deployment.isActive` which means
  // "currently the active version" — the chip / rollback gating cares
  // about that one.
  const isInFlight = ["pending", "queued", "building", "deploying"].includes(deployment.status);
  // The row cannot know every restorable source (notably a frozen release-image
  // reference after its local image was pruned). Let every settled successful,
  // inactive release ask the authoritative restore planner.
  const canRollback = canRequestRestorePlan(deployment) && !isInFlight;

  const handleCancel = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setIsOpen(false);
    try {
      await deployApi.cancel(deployment.id);
      onStatusChange?.();
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/deployments/components/DeploymentMenu");
      /* silent */
    }
  };

  const handleRollback = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setIsOpen(false);
    if (!canRollback) return;
    // Ask the API how this restore will actually run so the confirm can say
    // "instant" or "rebuild" truthfully instead of guessing from a DB flag —
    // and which env keys the release's frozen snapshot would change.
    const plan = await deployApi
      .restorePlan(deployment.id)
      .then((res) => res.data)
      .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/deployments/components/DeploymentMenu"); return null; });
    setConfirmPlan({ plan });
  };

  const confirmRollback = async () => {
    if (!canConfirmRestore(confirmPlan?.plan ?? null)) return;
    setRollbackBusy(true);
    try {
      await deployApi.rollback(deployment.id);
      setConfirmPlan(null);
      onStatusChange?.();
    } catch (err) {
      setConfirmPlan(null);
      window.alert(getApiErrorMessage(err, t.deployments.menu.rollbackFailed));
    } finally {
      setRollbackBusy(false);
    }
  };

  const mode = restoreModeCopy(confirmPlan?.plan ?? null);
  const modeLine =
    mode === "rebuild"
      ? t.deployments.menu.rollbackModeRebuild
      : mode === "reacquire-image"
        ? t.deployments.menu.rollbackModeReacquireImage
        : mode === "mixed"
          ? interpolate(t.deployments.menu.rollbackModeMixed, {
              count: String(confirmPlan?.plan?.rebuildServices.length ?? 0),
            })
          : mode === "instant"
            ? t.deployments.menu.rollbackModeInstant
            : "";

  const handleTogglePin = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setIsOpen(false);
    try {
      await deployApi.pin(deployment.id, !deployment.pinned);
      onStatusChange?.();
    } catch (err) {
      window.alert(
        getApiErrorMessage(
          err,
          deployment.pinned ? t.deployments.menu.unpinFailed : t.deployments.menu.pinFailed,
        ),
      );
    }
  };

  const handleDelete = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setIsOpen(false);
    try {
      await deployApi.deleteDeployment(deployment.id);
      onStatusChange?.();
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/deployments/components/DeploymentMenu");
      /* silent */
    }
  };

  return (
    <div className="relative" ref={menuRef}>
      <button
        onClick={(e) => {
          e.stopPropagation();
          setIsOpen(!isOpen);
        }}
        className={
          triggerClassName ||
          "w-8 h-8 rounded-lg flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
        }
      >
        <UiIcon name="more-vertical" className="w-4 h-4" />
      </button>

      {isOpen && (
        <div className="absolute end-0 top-10 w-56 bg-popover rounded-xl shadow-lg border border-border/50 py-2 z-50 animate-in fade-in slide-in-from-top-2 duration-200">
          {deployment.domain && (
            <button
              onClick={() => {
                window.open(deploymentUrl(deployment.domain), "_blank");
                setIsOpen(false);
              }}
              className="w-full px-4 py-2.5 text-start text-sm text-foreground/70 hover:bg-muted transition-colors flex items-center gap-3"
            >
              <UiIcon name="external-link" className="w-4 h-4" />
              {t.deployments.menu.openDeployment}
            </button>
          )}

          {gitRepositoryLink(deployment.gitProvider, deployment.owner, deployment.repo) && (
            <button
              onClick={() => {
                window.open(gitRepositoryLink(deployment.gitProvider, deployment.owner, deployment.repo), "_blank", "noopener,noreferrer");
                setIsOpen(false);
              }}
              className="w-full px-4 py-2.5 text-start text-sm text-foreground/70 hover:bg-muted transition-colors flex items-center gap-3"
            >
              <UiIcon name={(gitProviderDefinition(deployment.gitProvider)?.icon ?? "git-branch") as import("@repo/ui/icons").IconName} size={16} />
              {t.deployments.menu.viewRepository}
            </button>
          )}

          <div className="h-px bg-border/50 my-2" />

          {deployment.domain && (
            <button
              onClick={() => {
                navigator.clipboard.writeText(deploymentUrl(deployment.domain));
                setIsOpen(false);
              }}
              className="w-full px-4 py-2.5 text-start text-sm text-foreground/70 hover:bg-muted transition-colors flex items-center gap-3"
            >
              <UiIcon name="copy" className="w-4 h-4" />
              {t.deployments.menu.copyDomainUrl}
            </button>
          )}

          <button
            onClick={() => {
              navigator.clipboard.writeText(deployment.id);
              setIsOpen(false);
            }}
            className="w-full px-4 py-2.5 text-start text-sm text-foreground/70 hover:bg-muted transition-colors flex items-center gap-3"
          >
            <UiIcon name="copy" className="w-4 h-4" />
            {t.deployments.menu.copyBuildId}
          </button>

          {isInFlight && !deployment.publishingManagedRelease && (
            <>
              <div className="h-px bg-border/50 my-2" />
              <button
                onClick={handleCancel}
                className="w-full px-4 py-2.5 text-start text-sm text-danger hover:bg-danger-bg transition-colors flex items-center gap-3"
              >
                <UiIcon name="x-circle" className="w-4 h-4" />
                {t.deployments.menu.cancelDeployment}
              </button>
            </>
          )}

          {/* Restore this version. The API picks instant-from-artifact vs
              rebuild-from-commit, so this is enabled whenever EITHER is
              possible; the confirm dialog names the mode it resolved. */}
          {!isInFlight && deployment.status !== "building" && (
            <>
              <div className="h-px bg-border/50 my-2" />
              <button
                onClick={handleRollback}
                disabled={!canRollback}
                title={
                  canRollback
                    ? t.deployments.menu.rollbackTitle.enabled
                    : deployment.isActive
                      ? t.deployments.menu.rollbackTitle.active
                      : t.deployments.menu.rollbackTitle.notReady
                }
                className="w-full px-4 py-2.5 text-start text-sm text-foreground/70 hover:bg-muted transition-colors flex items-center gap-3 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
              >
                <UiIcon name="rotate-left" className="w-4 h-4" />
                {t.deployments.menu.rollback}
              </button>
            </>
          )}

          {/* Pin / Unpin — toggles the artifact's exemption from retention
              prune. Successful deploys only: the API rejects a pin on anything
              but `ready`, so `partial_failure` is excluded even though it can be
              rolled back to. */}
          {!isInFlight && deployment.status === "success" && (
            <button
              onClick={handleTogglePin}
              disabled={!deployment.pinned && !deployment.artifactRetainedAt}
              title={
                deployment.pinned
                  ? t.deployments.menu.pinTitle.unpin
                  : !deployment.artifactRetainedAt
                    ? t.deployments.menu.pinTitle.pruned
                    : t.deployments.menu.pinTitle.pin
              }
              className="w-full px-4 py-2.5 text-start text-sm text-foreground/70 hover:bg-muted transition-colors flex items-center gap-3 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
            >
              {deployment.pinned ? <UiIcon name="pin-off" className="w-4 h-4" /> : <UiIcon name="pin" className="w-4 h-4" />}
              {deployment.pinned ? t.deployments.menu.unpin : t.deployments.menu.pin}
            </button>
          )}

          {!isInFlight && (
            <>
              <div className="h-px bg-border/50 my-2" />
              <button
                onClick={handleDelete}
                className="w-full px-4 py-2.5 text-start text-sm text-danger hover:bg-danger-bg transition-colors flex items-center gap-3"
              >
                <UiIcon name="trash" className="w-4 h-4" />
                {t.deployments.menu.deleteDeployment}
              </button>
            </>
          )}
        </div>
      )}

      <RollbackConfirmDialog
        isOpen={!!confirmPlan}
        plan={confirmPlan?.plan ?? null}
        modeLine={modeLine}
        busy={rollbackBusy}
        onConfirm={confirmRollback}
        onClose={() => setConfirmPlan(null)}
      />
    </div>
  );
};
