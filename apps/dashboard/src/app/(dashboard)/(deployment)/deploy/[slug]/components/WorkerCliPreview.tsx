"use client";

import { useEffect, useRef, useState } from "react";
import { DEFAULT_GIT_PROVIDER } from "@repo/core";
import type { WorkerPlan } from "@repo/contracts";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { DeploymentConfig } from "@/context/deployment/types";
import { credentialsApi } from "@/lib/api/credentials";
import { getApiErrorMessage } from "@/lib/api/client";

export function WorkerCliPreview({ config, locked, onMode, onPreview, onStart }: {
  config: DeploymentConfig;
  locked: boolean;
  onMode(mode?: string): void;
  onStart?(): void;
  onPreview(plan: WorkerPlan): void;
}) {
  const { t } = useI18n();
  const copy = t.deploy.workerPlan;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const id = config.cloudflareRelease?.credentialId;
  const mode = config.cloudflareRelease?.wranglerEnv;
  const { owner, repo, gitProvider, branch, options } = config;
  const { rootDirectory, installCommand, buildCommand, hasBuild } = options;
  useEffect(() => {
    setBusy(false);
    setError("");
    return () => { generation.current++; };
  }, [id, owner, repo, gitProvider, branch, mode, rootDirectory, installCommand, buildCommand, hasBuild]);

  async function preview() {
    if (!id || busy) return;
    const current = ++generation.current;
    onStart?.();
    setBusy(true);
    setError("");
    try {
      const { data } = await credentialsApi.workerPreview(id, {
        provider: gitProvider || DEFAULT_GIT_PROVIDER, owner, repo, branch, mode,
        root: rootDirectory || ".", install: installCommand || "", build: hasBuild ? buildCommand || "" : "",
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
        <Input value={mode ?? ""} disabled={locked} placeholder={copy.base} maxLength={64}
          onChange={e => onMode(e.target.value.trim() || undefined)} />
      </label>
      <p className="text-xs text-muted-foreground">{copy.previewHint}</p>
      <Button type="button" onClick={preview} disabled={!id || busy || !!(mode && !/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,63}$/.test(mode))}
        aria-busy={busy}>{copy.preview}</Button>
      {error && <p className="text-danger" role="alert">{error}</p>}
    </section>
  );
}
