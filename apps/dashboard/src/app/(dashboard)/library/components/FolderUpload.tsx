"use client";

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { MAX_SOURCE_BYTES } from "@repo/core";
import { acceptsArtifactZip } from "@repo/contracts";
import { Icon as UiIcon } from "@repo/ui/icons";
import { FeatureIllustration } from "@repo/ui/illustrations";

import React, { useState, useRef } from "react";
import { usePlatform } from "@/context/PlatformContext";
import ServerSelector from "@/components/shared/ServerSelector";
import { useRouter } from "next/navigation";
import { buildFolderTarGz, collectFolderFiles, htmlSite, readDroppedSource, type FolderSelection } from "@/utils/tarGz";
import { encodeUploadSlug } from "@/utils/repoSlug";
import { folderApi, type FolderScanResponse } from "@/lib/api/folder";
import { frameworks, type FrameworkConfig } from "@/components/import-project/Frameworks";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { useCloudDeployPricing } from "@/hooks/useCloudDeployPricing";

type Phase = "idle" | "reading" | "packing" | "uploading" | "inspecting";

type Picked =
  | { kind: "artifact"; file: File; name: string }
  | (FolderSelection & { kind: "folder" | "html"; packageManager?: string });

/** Detect the package manager from lockfiles present in the picked tree. */
function detectPackageManager(paths: Set<string>): string {
  if (paths.has("bun.lockb") || paths.has("bun.lock")) return "bun";
  if (paths.has("pnpm-lock.yaml")) return "pnpm";
  if (paths.has("yarn.lock")) return "yarn";
  return "npm";
}

/** One source session and deployment review for automatic detection, explicit
 * framework selections and prebuilt artifacts. No file is uploaded on drop. */
export function FolderUpload() {
  const { t } = useI18n();
  const router = useRouter();
  const { selfHosted } = usePlatform();
  const [serverId, setServerId] = useState<string>();
  const [workspaceId, setWorkspaceId] = useState<string>();
  const [destinationReady, setDestinationReady] = useState(selfHosted);
  const showCloudPricing = useCloudDeployPricing(workspaceId);
  const folderRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [stack, setStack] = useState<FrameworkConfig | null>(null);
  const [selectingStack, setSelectingStack] = useState(false);
  const labels = t.library.folderUpload;
  const [scan, setScan] = useState<FolderScanResponse>();
  const [entry, setEntry] = useState("");
  const [picked, setPicked] = useState<Picked | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const busy = phase !== "idle";
  const isArtifact = picked?.kind === "artifact";

  const select = async (read: () => FolderSelection | File | Promise<FolderSelection | File>) => {
    if (busy) return;
    setPhase("reading");
    setError("");
    try {
      const source = await read();
      if (source instanceof File) {
        if (source.size > MAX_SOURCE_BYTES) throw new RangeError();
        if (selfHosted && /\.zip$/i.test(source.name)) {
          if (!source.size) throw new TypeError();
          setPicked({ kind: "artifact", file: source, name: source.name.slice(0, -4) || "app" });
        } else {
          setPicked({ kind: "html", ...htmlSite(source) });
        }
        return;
      }
      const { entries } = source;
      if (!entries.length) {
        setError(labels.emptyFolder);
        return;
      }
      let name = source.name;
      const manifest = entries.find(e => e.path === "package.json")?.file;
      if (manifest && manifest.size <= 1024 * 1024) {
        try {
          const pkg = JSON.parse(await manifest.text());
          if (typeof pkg?.name === "string" && pkg.name.trim()) name = pkg.name.trim();
        } catch (error) {
          observeCaughtError(error, "dashboard/app/(dashboard)/library/components/FolderUpload");
        }
      }
      setPicked({ kind: "folder", name, entries, packageManager: detectPackageManager(new Set(entries.map(e => e.path))) });
    } catch (error) {
      // File type and size are input errors. Report unexpected filesystem failures.
      if (!(error instanceof TypeError || error instanceof RangeError)) {
        observeCaughtError(error, "dashboard/app/(dashboard)/library/components/FolderUpload");
      }
      setError(error instanceof RangeError ? labels.tooLarge : labels.invalidDrop);
    } finally {
      setPhase("idle");
    }
  };

  const clearSelection = () => {
    setPicked(null);
    setStack(null);
    setServerId(undefined);
    setWorkspaceId(undefined);
    setDestinationReady(selfHosted);
    setSelectingStack(false);
    setEntry("");
    setScan(undefined);
    setError("");
  };

  const handleDeploy = async () => {
    if (!picked || busy || (!selfHosted && !destinationReady)) return;
    setError("");
    try {
      const stackId = picked.kind === "html" ? "static" : picked.kind === "folder" ? stack?.id : undefined;
      let sessionId = scan?.sessionId;
      if (!sessionId) {
        setPhase(isArtifact ? "uploading" : "packing");
        const blob = isArtifact ? picked.file : await buildFolderTarGz(picked.entries);
        setPhase("uploading");
        const session = await folderApi.createSession({
          serverId,
          name: picked.name,
          ...(isArtifact ? { artifact: true } : { stack: stackId, packageManager: picked.packageManager }),
        });
        if (isArtifact && !acceptsArtifactZip(session))
          throw new Error(labels.uploadError);
        await folderApi.upload(session, blob);
        sessionId = session.sessionId;
      }
      if (isArtifact && !scan?.artifact) {
        setPhase("inspecting");
        const result = await folderApi.scan(sessionId, entry ? { entry } : {});
        if (!result.artifact && !result.artifactEntries?.length) throw new Error(labels.uploadError);
        setScan(result);
        setPhase("idle");
        if (!entry || !result.artifact) return;
      }
      const params = stackId ? "?" + new URLSearchParams({ stack: stackId, name: picked.name }) : "";
      router.push(`/deploy/${encodeUploadSlug(sessionId)}${params}`);
    } catch (err: unknown) {
      observeCaughtError(err, "dashboard/app/(dashboard)/library/components/FolderUpload");
      setPhase("idle");
      if (!showCloudPricing(err)) {
        setError(err instanceof Error ? err.message : t.library.folderUpload.uploadError);
      }
    }
  };

  const pickerClass = "inline-flex h-9 items-center gap-2 rounded-xl bg-muted px-4 text-sm font-medium text-foreground hover:bg-muted/70 disabled:opacity-50";
  const count = picked && !isArtifact ? picked.entries.length : 0;

  return (
    <div className="space-y-4 rounded-2xl bg-card p-5">
      {!picked ? (
        <div
          onDragOver={e => { e.preventDefault(); setDragging(true); }}
          onDragLeave={e => { if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setDragging(false); }}
          onDrop={e => {
            e.preventDefault();
            setDragging(false);
            const transfer = e.dataTransfer;
            void select(() => readDroppedSource(transfer));
          }}
          className={dragging ? "rounded-2xl bg-muted py-10 text-center ring-2 ring-foreground/25" : "rounded-2xl bg-background/60 py-10 text-center"}
        >
          <input
            type="file" ref={folderRef} className="hidden"
            {...{ webkitdirectory: "", directory: "", multiple: true }}
            onChange={e => {
              const files = e.currentTarget.files;
              if (files?.length) void select(() => collectFolderFiles(files));
              e.currentTarget.value = "";
            }}
          />
          <input
            type="file" ref={fileRef} className="hidden"
            accept={selfHosted ? ".html,.htm,.zip" : ".html,.htm"}
            onChange={e => {
              const file = e.currentTarget.files?.[0];
              if (file) void select(() => file);
              e.currentTarget.value = "";
            }}
          />
          <FeatureIllustration name="local-folder-deploys" className="illustration-color mx-auto mb-4 h-auto w-20" />
          <h2 className="px-4 text-lg font-medium text-foreground">{labels.dropTitle}</h2>
          <p className="mx-auto mt-1 max-w-md px-4 text-sm text-muted-foreground">
            {labels.dropSubtitle}
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2 px-3">
            <button type="button" className={pickerClass} disabled={busy} onClick={() => folderRef.current?.click()}>
              <UiIcon name="folder-open" className="size-4" />{labels.chooseFolder}
            </button>
            <button type="button" className={pickerClass} disabled={busy} onClick={() => fileRef.current?.click()}>
              <UiIcon name="upload" className="size-4" />{selfHosted ? labels.chooseFile : labels.chooseHtml}
            </button>
          </div>
          {busy && <UiIcon name="spinner" className="mx-auto mt-3 size-4 animate-spin" />}
        </div>
      ) : (
        <>
          <div className="flex items-center gap-3 rounded-xl bg-muted/40 p-3">
            <UiIcon name={isArtifact ? "archive" : "project"} className="size-5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-foreground"><bdi>{picked.name}</bdi></p>
              <p className="break-words text-xs text-muted-foreground">
                {isArtifact
                  ? <bdi>{scan?.artifact ? [scan.artifact.entry, scan.artifact.runtime, scan.artifact.architecture].filter(Boolean).join(" · ") : picked.file.name}</bdi>
                  : picked.kind === "html" ? <bdi>{picked.entries[0]!.file.name} → index.html</bdi>
                  : interpolate(count === 1 ? labels.filesSingular : labels.filesPlural, { count: String(count) })}
              </p>
            </div>
            {!busy && (
              <button type="button" onClick={clearSelection} className="rounded-lg p-2 text-muted-foreground hover:bg-muted hover:text-foreground" aria-label={labels.clearSelection}>
                <UiIcon name="close" className="size-4" />
              </button>
            )}
          </div>
          {picked.kind === "folder" && <p className="text-xs text-muted-foreground">{labels.uploadSubtitle}</p>}
          {isArtifact && !scan && <p className="text-xs text-muted-foreground">{labels.publishHint} {labels.publishExample}</p>}
          {!selfHosted && (
            <ServerSelector
              label={t.billing.workspaces.destination}
              value={serverId}
              onSelect={server => {
                setServerId(server?.id);
                setWorkspaceId(server?.raw.managed?.id);
              }}
              onReadyChange={setDestinationReady}
              forDeployment
              disabled={busy}
            />
          )}
        </>
      )}

      {picked?.kind === "folder" && (
        <div>
          <button
            type="button" onClick={() => setSelectingStack(!selectingStack)}
            className="flex w-full items-center justify-between gap-3 py-1 text-sm"
            aria-expanded={selectingStack} disabled={busy}
          >
            <span className="text-muted-foreground">{labels.stackTitle}</span>
            <span className="flex items-center gap-2">
              {stack?.name ?? labels.automatic}
              <UiIcon name="chevron-down" className={selectingStack ? "size-4 rotate-180" : "size-4"} />
            </span>
          </button>
          {selectingStack && (
            <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">
              {[null, ...frameworks].map(fw => (
                <button
                  type="button" key={fw?.id ?? "auto"} disabled={busy} aria-pressed={stack === fw}
                  onClick={() => { setStack(fw); setSelectingStack(false); }}
                  className="flex items-center gap-2 rounded-xl bg-muted/40 px-3 py-3 text-left text-sm hover:bg-muted aria-pressed:bg-foreground aria-pressed:text-background"
                >
                  {fw && <span className="size-5 shrink-0">{fw.icon("currentColor")}</span>}
                  <span className="truncate">{fw?.name ?? labels.automatic}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {picked && (
        <>
          {scan?.artifactEntries && (
            <fieldset disabled={busy}>
              <legend className="mb-2 text-sm font-medium">{labels.publishEntry}</legend>
              {scan.artifactEntries.map(path => (
                <label key={path} className="flex cursor-pointer items-center gap-3 rounded-xl p-3 text-sm hover:bg-muted/50">
                  <input type="radio" name="entry" value={path} checked={entry === path}
                    onChange={() => setEntry(path)} className="accent-foreground" />
                  <bdi className="break-all">{path}</bdi>
                </label>
              ))}
            </fieldset>
          )}
          <button
            type="button" onClick={handleDeploy}
            disabled={busy || (!!scan?.artifactEntries && !entry) || (!selfHosted && !destinationReady)}
            className="flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
          >
            {phase === "packing" ? labels.packing : phase === "uploading" ? labels.uploading
              : isArtifact && !scan ? labels.inspectZip : labels.continue}
            {busy ? <UiIcon name="spinner" className="size-4 animate-spin" /> : <UiIcon name="arrow-right" className="size-4 rtl:rotate-180" />}
          </button>
        </>
      )}
      {error && <p role="alert" className="rounded-xl bg-danger-bg p-3 text-sm text-danger">{error}</p>}
    </div>
  );
}
