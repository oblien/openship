"use client";

import { useEffect, useRef, useState } from "react";
import { DEFAULT_GIT_PROVIDER } from "@repo/core";
import type { WorkerPlan } from "@repo/contracts";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { DeploymentConfig } from "@/context/deployment/types";
import { workerBuildEnv } from "@/context/deployment/worker-changes";
import { credentialsApi } from "@/lib/api/credentials";
import { getApiErrorMessage } from "@/lib/api/client";

export function WorkerCliPreview({
  config,
  locked,
  modeLocked,
  onMode,
  onPreview,
  onStart,
}: {
  config: DeploymentConfig;
  locked: boolean;
  modeLocked?: boolean;
  onMode(mode?: string): void;
  onStart?(): void;
  onPreview(plan: WorkerPlan): void;
}) {
  const { t } = useI18n();
  const copy = t.deploy.workerPlan;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const buildEnv = workerBuildEnv(config);
  const keys = Object.keys(buildEnv);
  const masked = config.envVars?.some((row) => row.phase !== "runtime" && row.preserveValue);
  const id = config.cloudflareRelease?.credentialId;
  const mode = config.cloudflareRelease?.wranglerEnv;
  const { owner, repo, gitProvider, branch, options } = config;
  const { rootDirectory, installCommand, buildCommand, hasBuild } = options;
  useEffect(() => {
    setBusy(false);
    setError("");
    return () => {
      generation.current++;
    };
  }, [
    id,
    owner,
    repo,
    gitProvider,
    branch,
    mode,
    rootDirectory,
    installCommand,
    buildCommand,
    hasBuild,
    config.workerEnvRevision,
    locked,
  ]);

  async function preview() {
    if (locked || !id || busy) return;
    const current = ++generation.current;
    onStart?.();
    setBusy(true);
    setError("");
    try {
      const { data } = await credentialsApi.workerPreview(id, {
        ...(keys.length && { buildEnv }),
        provider: gitProvider || DEFAULT_GIT_PROVIDER,
        owner,
        repo,
        branch,
        mode,
        root: rootDirectory || ".",
        install: installCommand || "",
        build: hasBuild ? buildCommand || "" : "",
      });
      if (current === generation.current) onPreview(data);
    } catch (err) {
      if (current === generation.current) setError(getApiErrorMessage(err, copy.previewFailed));
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }

  return (
    <section className="space-y-2 text-sm">
      <label className="block space-y-1">
        <span>{copy.cliMode}</span>
        <Input
          value={mode ?? ""}
          disabled={locked || modeLocked}
          placeholder={copy.base}
          maxLength={64}
          onChange={(e) => onMode(e.target.value.trim() || undefined)}
        />
      </label>
      <p className="text-xs text-muted-foreground">{copy.previewHint}</p>
      {!!keys.length && (
        <p className="break-all text-xs">
          {copy.previewInputs} · {keys.join(", ")}
        </p>
      )}
      {masked && <p className="text-xs text-muted-foreground">{copy.previewMasked}</p>}
      <Button
        type="button"
        onClick={preview}
        disabled={
          locked || !id || busy || !!(mode && !/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,63}$/.test(mode))
        }
        aria-busy={busy}
      >
        {copy.preview}
      </Button>
      {error && (
        <p className="text-danger" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
