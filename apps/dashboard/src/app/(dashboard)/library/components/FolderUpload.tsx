"use client";

import { staticSiteIssue, type StaticUploadStatus } from "@repo/core";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { Icon as UiIcon } from "@repo/ui/icons";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { usePlatform } from "@/context/PlatformContext";
import { ServerSelectorView, useServerSelection, type ServerOption } from "@/components/shared/ServerSelector";
import { buildFolderTarGz, collectDroppedFolder, collectFolderFiles, type FolderFile } from "@/utils/tarGz";
import { encodeUploadSlug } from "@/utils/repoSlug";
import {
  getActiveOrganizationId, getApiErrorMessage, getApiRequestScopeVersion, subscribeActiveOrganization,
} from "@/lib/api/client";
import { folderApi } from "@/lib/api/folder";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { useCloudDeployPricing } from "@/hooks/useCloudDeployPricing";

type Phase = "idle" | "reading" | "packing" | "uploading" | "publishing";

interface Picked {
  files: FolderFile[];
  name: string;
}

export function FolderUpload() {
  const { t } = useI18n();
  const copy = t.library.folderUpload;
  const hosting = copy.hosting;
  const [status, setStatus] = useState<StaticUploadStatus>();
  const [confirm, setConfirm] = useState<"replace" | null>(null);
  const router = useRouter();
  const { selfHosted } = usePlatform();
  const organizationId = useSyncExternalStore(subscribeActiveOrganization, getActiveOrganizationId, () => null);
  const [server, setServer] = useState<ServerOption | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const busy = phase !== "idle";
  const project = status?.project;
  const issue = useMemo(() => {
    if (!picked?.files.some(({ path }) => path === "index.html")) return "missingIndex";
    return staticSiteIssue(picked.files.map(({ path, file }) => ({ path, size: file.size })));
  }, [picked]);
  const canPublish = status?.available && picked && !issue;
  // A replacement already has a Cloud Space, even on accounts with multiple destinations.
  const boundServerId = canPublish ? project?.serverId : undefined;
  const destination = useServerSelection({
    value: boundServerId ?? server?.id,
    readOnly: !!boundServerId,
    destinationKind: "cloud",
    onSelect: setServer,
    forDeployment: true,
    disabled: busy,
  }, !selfHosted && !!picked);

  // Packing and uploading can span an account change. Never start the next
  // request with a different organization or apply an old response to this view.
  const generation = useRef(0);
  function captureScope() {
    const view = generation.current;
    const version = getApiRequestScopeVersion();
    return () => view === generation.current && version === getApiRequestScopeVersion();
  }

  useEffect(() => {
    setPicked(null);
    setServer(null);
    setStatus(undefined);
    setConfirm(null);
    setPhase("idle");
    setError("");
    if (!selfHosted) void refreshStaticUpload(captureScope());
    return () => { generation.current++; };
  }, [selfHosted, organizationId, destination.resourceKey]);

  const showDestination = !selfHosted && !boundServerId && (!destination.ready ||
    (!destination.automaticCloud && (!canPublish || destination.rows.length > 1)));
  const showCloudPricing = useCloudDeployPricing(server?.raw.managed?.id);
  const canUpload = !busy && (selfHosted || destination.ready);

  function selectFolder(name: string, files: FolderFile[]) {
    setConfirm(null);
    setError(files.length ? "" : copy.emptyFolder);
    if (files.length) setPicked({ name, files });
  }

  function browse(files: FileList) {
    const root = files[0]?.webkitRelativePath?.split("/")[0];
    selectFolder(root || "app", collectFolderFiles(files));
  }

  async function handleDrop(event: React.DragEvent) {
    event.preventDefault();
    setDragging(false);
    if (busy) return;
    const { items, files } = event.dataTransfer;
    const entry = items.length === 1 ? items[0]?.webkitGetAsEntry?.() : null;
    if (!entry || !entry.isDirectory) {
      const root = files[0]?.webkitRelativePath?.split("/")[0];
      if (root && Array.from(files).every((file) => file.webkitRelativePath.startsWith(`${root}/`))) browse(files);
      else setError(copy.singleFolder);
      return;
    }
    setError("");
    setPhase("reading");
    const current = captureScope();
    try {
      const files = await collectDroppedFolder(entry as FileSystemDirectoryEntry);
      if (current()) selectFolder(entry.name, files);
    } catch (err) {
      observeCaughtError(err, "dashboard/app/(dashboard)/library/components/FolderUpload");
      if (current()) setError(copy.readError);
    } finally {
      if (current()) setPhase("idle");
    }
  }

  async function handleUpload(publish: boolean) {
    if (!picked || !canUpload || (publish && !canPublish)) return;
    if (publish && project && confirm !== "replace") {
      setConfirm("replace");
      return;
    }
    const current = captureScope();
    setError("");
    try {
      setPhase("packing");
      const blob = await buildFolderTarGz(picked.files);
      if (!current()) return;
      setPhase("uploading");
      const serverId = boundServerId ?? server?.id;
      const session = await folderApi.createSession({ serverId, name: picked.name });
      if (!current()) return;
      await folderApi.upload(session, blob);
      if (!current()) return;
      if (publish) {
        setPhase("publishing");
        const deployed = await folderApi.deployStatic(session.sessionId, project);
        if (!current()) return;
        setStatus({ available: true, project: deployed });
        setPicked(null);
        setConfirm(null);
        setPhase("idle");
        return;
      }
      router.push(`/deploy/${encodeUploadSlug(session.sessionId)}`);
    } catch (err) {
      if (!current()) return;
      if (publish || !showCloudPricing(err)) setError(getApiErrorMessage(err, copy.uploadError));
      if (publish) {
        setConfirm(null);
        await refreshStaticUpload(current);
      }
      if (current()) setPhase("idle");
    }
  }

  async function refreshStaticUpload(current: () => boolean) {
    try {
      const result = await folderApi.staticUpload();
      if (current()) setStatus(result);
    } catch (err) {
      observeCaughtError(err, "dashboard/folder/static");
    }
  }

  const primary = "flex shrink-0 items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50";
  const secondary = "rounded-lg px-3 py-2 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50";

  return (
    <div className="space-y-4">
      {project && (
        <div className="flex flex-wrap items-center gap-3 rounded-2xl bg-card p-4" aria-live="polite">
          <UiIcon name="globe" className="size-5 text-muted-foreground" />
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-xs text-muted-foreground">{project.activeDeploymentId ? hosting.live : hosting.pending}</p>
            {project.activeDeploymentId ? (
              <a href={`https://${project.hostname}`} target="_blank" rel="noopener noreferrer" className="inline-flex max-w-full items-center gap-2 text-sm font-medium text-foreground hover:underline">
                <span className="break-all" dir="ltr">{project.hostname}</span><UiIcon name="external-link" className="size-3.5 shrink-0" />
              </a>
            ) : <p className="break-all text-sm text-foreground" dir="ltr">{project.hostname}</p>}
          </div>
          <button type="button" className={secondary} disabled={busy} onClick={() => router.push(`/projects/${project.projectId}`)}>
            {hosting.openProject}
          </button>
        </div>
      )}
      {!picked ? (
        <>
          <input
            ref={fileRef}
            type="file"
            hidden
            {...{ webkitdirectory: "" }}
            multiple
            onChange={(event) => {
              const input = event.currentTarget;
              if (input.files?.length) browse(input.files);
              input.value = "";
            }}
          />
          <button
            type="button"
            disabled={busy}
            aria-busy={busy}
            onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
            onClick={() => fileRef.current?.click()}
            className={`flex w-full flex-col items-center rounded-2xl border border-dashed px-6 py-12 text-center transition-colors sm:py-16 ${
              dragging ? "border-primary bg-primary/5" : "border-border bg-card hover:bg-muted/60"
            }`}
          >
            <FeatureIllustration name="local-folder-deploys" className="illustration-color pointer-events-none mb-4 h-auto w-20" />
            <span className="pointer-events-none text-[15px] font-medium text-foreground">
              {phase === "reading" ? copy.reading : copy.dropTitle}
            </span>
            <span className="pointer-events-none mt-1 text-sm text-muted-foreground">{copy.dropSubtitle}</span>
          </button>
          {status?.available && !project && (
            <p className="flex items-center justify-center gap-2 px-2 text-xs leading-relaxed text-muted-foreground">
              <UiIcon name="globe" className="size-4 shrink-0" />{hosting.hint}
            </p>
          )}
        </>
      ) : (
        <div className="space-y-5 rounded-2xl bg-card p-5">
          <div className="flex items-center gap-3">
            <FeatureIllustration name="local-folder-deploys" className="illustration-color h-auto w-12 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-foreground">{picked.name}</p>
              <p className="text-xs text-muted-foreground">
                {interpolate(picked.files.length === 1 ? copy.filesSingular : copy.filesPlural, { count: String(picked.files.length) })}
              </p>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => { setPicked(null); setError(""); setConfirm(null); }}
              className="rounded-lg p-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
              aria-label={copy.clearSelection}
            >
              <UiIcon name="close" className="size-4" />
            </button>
          </div>
          {showDestination && (
            <ServerSelectorView selection={destination} label={t.billing.workspaces.destination} />
          )}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="min-w-[12rem] flex-1 text-xs leading-relaxed text-muted-foreground">
              {canPublish
                ? confirm === "replace" ? hosting.confirmReplace : hosting.public
                : status?.available && issue && issue !== "missingIndex" ? hosting[issue] : copy.uploadSubtitle}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {confirm === "replace" ? (
                <button type="button" disabled={busy} className={secondary} onClick={() => setConfirm(null)}>{t.actions.cancel}</button>
              ) : (
                <button type="button" onClick={() => handleUpload(false)} disabled={!canUpload} className={canPublish ? secondary : primary}>
                  {canPublish ? hosting.advanced : copy.continue}
                </button>
              )}
              {canPublish && (
                <button type="button" onClick={() => handleUpload(true)} disabled={!canUpload} className={primary}>
                  {project ? hosting.replace : hosting.publish}
                  <UiIcon name="arrow-right" className="size-4 rtl:rotate-180" />
                </button>
              )}
            </div>
          </div>
          {busy && (
            <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
              <UiIcon name="spinner" className="size-4 animate-spin" />
              {phase === "packing" ? copy.packing : phase === "uploading" ? copy.uploading : hosting.publishing}
            </div>
          )}
        </div>
      )}
      {error && (
        <div role="alert" className="flex items-center gap-2 rounded-lg bg-danger-bg px-3 py-2 text-xs text-danger">
          <UiIcon name="alert-circle" className="size-4 shrink-0" />
          {error}
        </div>
      )}
    </div>
  );
}
