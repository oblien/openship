"use client";

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { Icon as UiIcon } from "@repo/ui/icons";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { useState, useRef } from "react";
import { useRouter } from "next/navigation";
import { usePlatform } from "@/context/PlatformContext";
import { ServerSelectorView, useServerSelection, type ServerOption } from "@/components/shared/ServerSelector";
import { buildFolderTarGz, collectDroppedFolder, collectFolderFiles, type FolderFile } from "@/utils/tarGz";
import { encodeUploadSlug } from "@/utils/repoSlug";
import { folderApi } from "@/lib/api/folder";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { useCloudDeployPricing } from "@/hooks/useCloudDeployPricing";

type Phase = "idle" | "reading" | "packing" | "uploading";

interface Picked {
  files: FolderFile[];
  name: string;
}

export function FolderUpload() {
  const { t } = useI18n();
  const copy = t.library.folderUpload;
  const router = useRouter();
  const { selfHosted } = usePlatform();
  const [server, setServer] = useState<ServerOption | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const busy = phase !== "idle";
  const destination = useServerSelection({
    value: server?.id,
    onSelect: setServer,
    forDeployment: true,
    disabled: busy,
  }, !selfHosted && !!picked);
  const showCloudPricing = useCloudDeployPricing(server?.raw.managed?.id);
  const canUpload = !busy && (selfHosted || destination.ready);

  function selectFolder(name: string, files: FolderFile[]) {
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
    try {
      selectFolder(entry.name, await collectDroppedFolder(entry as FileSystemDirectoryEntry));
    } catch (err) {
      observeCaughtError(err, "dashboard/app/(dashboard)/library/components/FolderUpload");
      setError(copy.readError);
    } finally {
      setPhase("idle");
    }
  }

  async function handleUpload() {
    if (!picked || !canUpload) return;
    setError("");
    try {
      setPhase("packing");
      const blob = await buildFolderTarGz(picked.files);
      setPhase("uploading");
      const session = await folderApi.createSession({ serverId: server?.id, name: picked.name });
      await folderApi.upload(session, blob);
      router.push(`/deploy/${encodeUploadSlug(session.sessionId)}`);
    } catch (err) {
      observeCaughtError(err, "dashboard/app/(dashboard)/library/components/FolderUpload");
      setPhase("idle");
      if (!showCloudPricing(err)) {
        setError(err instanceof Error ? err.message : copy.uploadError);
      }
    }
  }

  return (
    <div className="space-y-4">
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
              onClick={() => { setPicked(null); setError(""); }}
              className="rounded-lg p-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
              aria-label={copy.clearSelection}
            >
              <UiIcon name="close" className="size-4" />
            </button>
          </div>
          {!selfHosted && (!destination.automaticCloud || !destination.ready) && (
            <ServerSelectorView selection={destination} label={t.billing.workspaces.destination} />
          )}
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-xs leading-relaxed text-muted-foreground">{copy.uploadSubtitle}</p>
            <button
              type="button"
              onClick={handleUpload}
              disabled={!canUpload}
              className="flex shrink-0 items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
            >
              {phase === "packing" ? copy.packing : phase === "uploading" ? copy.uploading : copy.continue}
              {busy ? <UiIcon name="spinner" className="size-4 animate-spin" /> : <UiIcon name="arrow-right" className="size-4 rtl:rotate-180" />}
            </button>
          </div>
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
