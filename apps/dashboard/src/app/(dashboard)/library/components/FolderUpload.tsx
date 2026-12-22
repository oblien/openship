"use client";

import type { StaticUploadStatus } from "@repo/core";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { Icon as UiIcon } from "@repo/ui/icons";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { usePlatform } from "@/context/PlatformContext";
import { ServerSelectorView, useServerSelection, type ServerOption } from "@/components/shared/ServerSelector";
import { buildFolderTarGz, collectDroppedFolder, collectFolderFiles, type FolderSelection } from "@/utils/tarGz";
import { encodeUploadSlug } from "@/utils/repoSlug";
import {
  getActiveOrganizationId, getApiErrorMessage, getApiRequestScopeVersion, subscribeActiveOrganization,
} from "@/lib/api/client";
import { folderApi } from "@/lib/api/folder";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { useCloudDeployPricing } from "@/hooks/useCloudDeployPricing";

type Phase = "idle" | "reading" | "packing" | "uploading" | "publishing";

interface Picked extends FolderSelection {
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
  // The availability request can finish after the user picks a folder.
  const checkSite = !selfHosted && status?.available !== false;
  const site = status?.available ? picked?.site : undefined;
  const issue = status?.available ? picked?.issue : undefined;
  const canPublish = !!site;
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

  function fileCount(count: number) {
    return interpolate(count === 1 ? copy.filesSingular : copy.filesPlural, { count: String(count) });
  }

  function selectFolder(name: string, selection: FolderSelection) {
    setConfirm(null);
    setError(selection.source.length ? "" : copy.emptyFolder);
    if (selection.source.length) setPicked({ name, ...selection });
  }

  function browse(files: FileList) {
    const root = files[0]?.webkitRelativePath?.split("/")[0];
    selectFolder(root || "app", collectFolderFiles(files, checkSite));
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
      const selection = await collectDroppedFolder(entry as FileSystemDirectoryEntry, checkSite);
      if (current()) selectFolder(entry.name, selection);
    } catch (err) {
      observeCaughtError(err, "dashboard/app/(dashboard)/library/components/FolderUpload");
      if (current()) setError(copy.readError);
    } finally {
      if (current()) setPhase("idle");
    }
  }

  async function handleUpload(publish: boolean) {
    const files = publish ? site : picked?.source;
    if (!picked || !canUpload || !files) return;
    if (publish && project && confirm !== "replace") {
      setConfirm("replace");
      return;
    }
    const current = captureScope();
    setError("");
    try {
      const serverId = boundServerId ?? server?.id;
      setPhase("packing");
      if (publish) {
        const { archive, zip } = await folderApi.prepareStatic(files);
        if (!current()) return;
        setPhase("uploading");
        const ticket = await folderApi.openStatic({
          name: picked.name, serverId, archive, files: files.map(({ path, file }) => ({ path, size: file.size })),
        }, project);
        if (!current()) return;
        await folderApi.uploadStatic(ticket, zip);
        if (!current()) return;
        setPhase("publishing");
        const deployed = await folderApi.deployStatic(ticket.sessionId);
        if (!current()) return;
        setStatus({ available: true, project: deployed });
        setPicked(null);
        setConfirm(null);
        setPhase("idle");
        return;
      }
      const blob = await buildFolderTarGz(files);
      if (!current()) return;
      setPhase("uploading");
      const session = await folderApi.createSession({ serverId, name: picked.name });
      if (!current()) return;
      await folderApi.upload(session, blob);
      if (!current()) return;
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
          <div className="flex items-start gap-3">
            <FeatureIllustration name="local-folder-deploys" className="illustration-color h-auto w-12 shrink-0" />
            <div className="min-w-0 flex-1 pt-1">
              <p className="truncate text-sm font-medium text-foreground">{picked.name}</p>
              {site ? (
                <details className="text-xs text-muted-foreground">
                  <summary className="w-fit cursor-pointer hover:text-foreground">{fileCount(site.length)}</summary>
                  <ul dir="ltr" className="mt-2 max-h-36 space-y-1 overflow-y-auto break-all rounded-lg bg-muted p-3 font-mono">
                    {site.map(({ path }) => <li key={path}>{path}</li>)}
                  </ul>
                </details>
              ) : (
                <p className="text-xs text-muted-foreground">{fileCount(picked.source.length)}</p>
              )}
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
            <div className="min-w-0 basis-full text-xs leading-relaxed text-muted-foreground sm:min-w-48 sm:flex-1">
              {canPublish
                ? confirm === "replace" ? hosting.confirmReplace : hosting.public
                : issue && issue.kind !== "missingIndex" ? hosting[issue.kind] : copy.uploadSubtitle}
              {issue?.kind === "unsupported" && (
                <code dir="ltr" className="mt-1 block break-all text-foreground">{issue.path}</code>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {confirm === "replace" ? (
                <button type="button" disabled={busy} className={secondary} onClick={() => setConfirm(null)}>{t.actions.cancel}</button>
              ) : (
                <button type="button" onClick={() => handleUpload(false)} disabled={!canUpload} className={canPublish ? secondary : primary}>
                  {canPublish ? hosting.advanced : copy.continue}
                  {site && site.length !== picked.source.length && ` · ${fileCount(picked.source.length)}`}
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
