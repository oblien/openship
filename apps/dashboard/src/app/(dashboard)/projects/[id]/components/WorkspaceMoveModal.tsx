"use client";

import type { ProjectWorkspaceMovePlan } from "@repo/contracts";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { Icon as UiIcon } from "@repo/ui/icons";
import { useEffect, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { useProjectSettings } from "@/context/ProjectSettingsContext";
import { useToast } from "@/context/ToastContext";
import { getApiErrorMessage, projectsApi } from "@/lib/api";
import { getActiveOrganizationId, setActiveOrganizationId } from "@/lib/api/client";
import { authClient } from "@/lib/auth-client";

interface Props {
  isOpen: boolean;
  onClose: () => void;
}

type Workspace = { id: string; name: string };

/** Module-level: Better Auth's organization proxy returns a fresh reference per access. */
const orgClient = (
  authClient as unknown as {
    organization: {
      list: () => Promise<{ data?: Workspace[] }>;
      setActive: (opts: { organizationId: string }) => Promise<{ error?: { message?: string } }>;
    };
  }
).organization;

const selectCls =
  "w-full rounded-xl border border-border/60 bg-background px-3 py-2 text-[13px] text-foreground outline-none focus:border-primary/60 disabled:opacity-60";

/**
 * Move the whole project (every environment) to another workspace on this instance.
 *
 * Always previews first: the server answers with blockers, warnings and how each
 * server maps to the destination's server for the same host, and the move button
 * stays disabled until the preview is clean. The move itself re-checks everything,
 * so a stale preview cannot slip through.
 */
export const WorkspaceMoveModal = ({ isOpen, onClose }: Props) => {
  const { t } = useI18n();
  const { showToast } = useToast();
  const { projectData } = useProjectSettings();
  const c = t.projectSettings.advanced.moveWorkspace;
  const projectId = projectData?.id as string | undefined;

  const [workspaces, setWorkspaces] = useState<Workspace[] | null>(null);
  const [target, setTarget] = useState("");
  const [mappings, setMappings] = useState<Record<string, string>>({});
  const [plan, setPlan] = useState<ProjectWorkspaceMovePlan | null>(null);
  const [checking, setChecking] = useState(false);
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setTarget("");
    setMappings({});
    setPlan(null);
    setError(null);
    let cancelled = false;
    orgClient.list()
      .then((res) => {
        if (cancelled) return;
        const current = getActiveOrganizationId();
        setWorkspaces((res.data ?? []).filter((org) => org.id !== current));
      })
      .catch((err) => {
        observeCaughtError(err, "dashboard/projects/WorkspaceMoveModal");
        if (!cancelled) {
          setWorkspaces([]);
          setError(c.loadFailed);
        }
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  // Re-preview whenever the destination or a server choice changes.
  useEffect(() => {
    if (!isOpen || !target || !projectId) return;
    let cancelled = false;
    setChecking(true);
    setError(null);
    projectsApi
      .previewWorkspaceMove(projectId, { targetOrganizationId: target, ...(Object.keys(mappings).length && { serverMappings: mappings }) })
      .then((result) => {
        if (!cancelled) setPlan(result);
      })
      .catch((err) => {
        if (cancelled) return;
        setPlan(null);
        setError(getApiErrorMessage(err, c.previewFailed));
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, target, mappings, projectId]);

  const targetName = workspaces?.find((org) => org.id === target)?.name ?? "";
  const canMove = !!plan?.ok && plan.targetOrganizationId === target && !checking && !moving;

  const handleMove = async () => {
    if (!canMove || !projectId) return;
    setMoving(true);
    setError(null);
    try {
      await projectsApi.moveToWorkspace(projectId, {
        targetOrganizationId: target,
        ...(Object.keys(mappings).length && { serverMappings: mappings }),
      });
      showToast(interpolate(c.toast.moved, { workspace: targetName }), "success", c.title);
      // The project now lives in the destination: switch there and reopen it.
      const switched = await orgClient.setActive({ organizationId: target }).catch((err) => {
        observeCaughtError(err, "dashboard/projects/WorkspaceMoveModal");
        return { error: {} };
      });
      if (!switched.error) setActiveOrganizationId(target);
      window.location.assign(switched.error ? "/projects" : `/projects/${encodeURIComponent(projectId)}`);
    } catch (err) {
      setError(getApiErrorMessage(err, c.toast.failed));
      setMoving(false);
    }
  };

  if (!isOpen) return null;

  return (
    <Modal isOpen onClose={onClose} closable={!moving} showCloseButton={false} maxWidth="34rem">
      <div className="space-y-5 p-6">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="size-10 shrink-0 rounded-xl bg-primary/15 flex items-center justify-center">
              <UiIcon name="arrows-left-right" className="size-4 text-primary" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-foreground">{c.title}</h3>
              <p className="mt-1 text-xs text-muted-foreground">{c.description}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={moving}
            className="shrink-0 rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground disabled:opacity-50"
            aria-label={c.cancel}
          >
            <UiIcon name="close" className="size-4" />
          </button>
        </div>

        <div className="space-y-1.5">
          <label className="block text-sm font-medium text-foreground" htmlFor="workspace-move-target">
            {c.destination}
          </label>
          {workspaces === null ? (
            <p className="text-xs text-muted-foreground">{c.loading}</p>
          ) : workspaces.length === 0 ? (
            <p className="text-xs text-muted-foreground">{c.noWorkspaces}</p>
          ) : (
            <select
              id="workspace-move-target"
              value={target}
              disabled={moving}
              onChange={(e) => {
                setTarget(e.target.value);
                setMappings({});
                setPlan(null);
              }}
              className={selectCls}
            >
              <option value="">{c.choose}</option>
              {workspaces.map((org) => (
                <option key={org.id} value={org.id}>{org.name}</option>
              ))}
            </select>
          )}
        </div>

        {checking && <p className="text-xs text-muted-foreground">{c.checking}</p>}

        {plan && !checking && (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">
              {interpolate(c.environments, { count: String(plan.environments.length) })}
            </p>

            {plan.servers.some((server) => server.candidates.length > 1) && (
              <div className="space-y-2">
                {plan.servers.filter((server) => server.candidates.length > 1).map((server) => (
                  <div key={server.sourceId} className="space-y-1">
                    <label className="block text-xs font-medium text-foreground" htmlFor={`server-${server.sourceId}`}>
                      {interpolate(c.serverFor, { server: server.name })}
                    </label>
                    <select
                      id={`server-${server.sourceId}`}
                      value={mappings[server.sourceId] ?? server.targetId ?? ""}
                      disabled={moving}
                      onChange={(e) => setMappings((current) => ({ ...current, [server.sourceId]: e.target.value }))}
                      className={selectCls}
                    >
                      <option value="">{c.choose}</option>
                      {server.candidates.map((candidate) => (
                        <option key={candidate.id} value={candidate.id}>
                          {candidate.host ? `${candidate.name} (${candidate.host})` : candidate.name}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
            )}

            {plan.blockers.length > 0 && (
              <div className="rounded-xl border border-danger-border bg-danger-bg/40 p-3">
                <p className="text-xs font-medium text-danger">{c.blockersTitle}</p>
                <ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs text-foreground">
                  {plan.blockers.map((blocker) => (
                    <li key={`${blocker.code}:${blocker.message}`}>{blocker.message}</li>
                  ))}
                </ul>
              </div>
            )}

            {plan.warnings.length > 0 && (
              <div className="rounded-xl border border-border/50 bg-muted/[0.04] p-3">
                <p className="text-xs font-medium text-foreground">{c.warningsTitle}</p>
                <ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                  {plan.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              </div>
            )}

            <p className="rounded-xl border border-border/50 bg-muted/[0.04] p-3 text-xs leading-relaxed text-muted-foreground">
              {c.workloadNote}
            </p>
          </div>
        )}

        {error && <p className="text-xs text-danger">{error}</p>}

        <div className="flex items-center justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            disabled={moving}
            className="px-4 py-2 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
          >
            {c.cancel}
          </button>
          <button
            type="button"
            onClick={() => void handleMove()}
            disabled={!canMove}
            aria-busy={moving}
            className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
          >
            {moving && <UiIcon name="spinner" className="size-3.5 animate-spin" />}
            {moving ? c.moving : c.move}
          </button>
        </div>
      </div>
    </Modal>
  );
};
