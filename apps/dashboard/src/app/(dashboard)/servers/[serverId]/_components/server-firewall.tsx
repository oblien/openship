"use client";

import { SkeletonList } from "@/components/ui/Skeleton";
import { useCallback } from "react";
import { useScopedResource } from "@/hooks/use-scoped-resource";
import { systemApi } from "@/lib/api/system";
import { Button } from "@/components/ui/button";

export function ServerFirewall({ serverId }: { serverId: string }) {
  const load = useCallback(() => systemApi.serverFirewall(serverId), [serverId]);
  const { data, error, loading, refresh } = useScopedResource(load);
  const rows = data && [
    {
      label: data.edgeSeparated ? "Private VM network" : "Private VM network and Oblien Edge",
      policy: data.private,
    },
    ...(data.edgeSeparated ? [{ label: "Oblien Edge", policy: data.edge }] : []),
    { label: "Direct public TCP", policy: data.publicTcp },
  ];
  return (
    <section className="space-y-4 rounded-2xl bg-card p-5">
      <header className="flex items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold">VM firewall</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Inbound ports allowed by the provider. OpenShip Edge runs inside this VM.
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={refresh} disabled={loading}>
          Refresh
        </Button>
      </header>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : !rows ? (
        <SkeletonList label="Loading rules…" />
      ) : (
        <dl className="divide-y divide-border">
          {rows.map(({ label, policy }) => (
            <div key={label} className="flex flex-wrap items-baseline justify-between gap-2 py-3">
              <dt className="text-sm font-medium">{label}</dt>
              <dd className="text-sm text-muted-foreground">
                {policy.all
                  ? policy === data?.publicTcp
                    ? "All except reserved management ports"
                    : "All ports"
                  : policy.ranges
                      .map((r) => (r.start === r.end ? r.start : `${r.start}–${r.end}`))
                      .join(", ") || "No ports allowed"}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}
