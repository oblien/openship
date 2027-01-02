"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { SkeletonBlock, SkeletonRegion } from "@/components/ui/Skeleton";
import { useScopedMutation, useScopedResource } from "@/hooks/use-scoped-resource";
import { systemApi, type ServerInfo } from "@/lib/api/system";
import { formatBytes } from "@/lib/formatBytes";
import { BuildCacheCard } from "../[serverId]/_components/build-cache-card";

export function BuildServerConfirm({
  server,
  convert,
  onDone,
  onClose,
}: {
  server: Pick<ServerInfo, "id" | "name">;
  convert?: boolean;
  onDone: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const s = t.servers.builder;
  const ref = useRef<HTMLDialogElement>(null);
  const { execute, busy, error } = useScopedMutation();
  const action = convert ? s.convert : t.servers.detail.removeServer;
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby="builder-action"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      style={{ backgroundColor: "var(--th-card-bg-solid, var(--card))" }}
      className="m-auto w-[min(28rem,92vw)] rounded-2xl p-5 text-foreground backdrop:bg-black/40"
    >
      <h2 id="builder-action" className="font-medium break-words">
        {action} · {server.name || server.id}
      </h2>
      <p className="my-4 text-sm text-muted-foreground">{convert ? s.trust : s.disconnect}</p>
      {error && (
        <p role="alert" className="mb-3 text-sm text-danger">
          {error}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="secondary" disabled={busy} onClick={onClose}>
          {t.servers.detail.cancel}
        </Button>
        <Button
          disabled={busy}
          aria-busy={busy}
          onClick={async () => {
            const done = await execute(async () => {
              if (convert) await systemApi.designateBuildServer(server.id);
              else await systemApi.deleteServerEntry(server.id);
              return true;
            });
            if (done) onDone();
          }}
        >
          {action}
        </Button>
      </div>
    </dialog>
  );
}

export function BuildServerCard({
  server,
  canManage,
  refresh,
}: {
  server: ServerInfo;
  canManage: boolean;
  refresh: () => void;
}) {
  const { t } = useI18n();
  const s = t.servers.builder;
  const [remove, setRemove] = useState(false);
  const read = useCallback(() => systemApi.buildServerStatus(server.id), [server.id]);
  const { data, error, loading, refreshing, refresh: probe } = useScopedResource(read);
  const state = (value: boolean | null) =>
    value === null ? s.unknown : value ? s.ready : s.unavailable;
  return (
    <section className="mb-5 min-w-0 space-y-3 rounded-2xl bg-card p-5 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="min-w-0 font-medium [overflow-wrap:anywhere]">
          {server.name || server.sshHost} · {s.title}
        </h2>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" disabled={loading || refreshing} onClick={probe}>
            {t.servers.networks.refresh}
          </Button>
          {canManage && (
            <Button size="sm" variant="ghost" onClick={() => setRemove(true)}>
              {t.servers.detail.removeServer}
            </Button>
          )}
        </div>
      </div>
      <p className="text-muted-foreground">{s.notice}</p>
      {loading && (
        <SkeletonRegion label={s.title} className="space-y-2">
          <SkeletonBlock className="h-4 w-2/3" />
          <SkeletonBlock className="h-4 w-1/2" />
        </SkeletonRegion>
      )}
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
      {data && !error && (
        <div
          aria-live="polite"
          aria-busy={refreshing}
          className="space-y-2 [overflow-wrap:anywhere]"
        >
          <p>
            {data.online ? t.servers.list.online : t.servers.list.offline} · {server.sshHost} ·{" "}
            {data.os ?? s.unknown} / {data.architecture ?? s.unknown}
          </p>
          <p className="font-mono text-xs text-muted-foreground">SSH {data.fingerprint}</p>
          <p>
            Docker · {state(data.docker)} · BuildKit ({data.driver}) · {state(data.buildKit)}
          </p>
          <p>
            {data.cpus ?? s.unknown} CPU · {s.free} · RAM{" "}
            {data.freeMemoryBytes === null ? s.unknown : formatBytes(data.freeMemoryBytes)} ·{" "}
            {s.disk} {data.freeDiskBytes === null ? s.unknown : formatBytes(data.freeDiskBytes)}
          </p>
          {data.reason && <p className="text-muted-foreground">{s.reasons[data.reason]}</p>}
        </div>
      )}
      {canManage && (
        <BuildCacheCard
          key={server.buildCacheBudgetBytes ?? "auto"}
          server={server}
          onChanged={refresh}
        />
      )}
      {remove && (
        <BuildServerConfirm
          server={server}
          onClose={() => setRemove(false)}
          onDone={() => {
            setRemove(false);
            refresh();
          }}
        />
      )}
    </section>
  );
}
