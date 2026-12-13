"use client";

import { useEffect, useState } from "react";
import type { CloudflareInventory, CloudflareInventoryRequest } from "@repo/contracts";
import { reportClientError } from "@/lib/error-reporting";
import { credentialsApi } from "@/lib/api/credentials";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { workerOwnerLabel } from "./worker-ownership";
import { ProviderSection } from "./ProviderLayout";

type Kind = CloudflareInventoryRequest["kind"];
const kinds = {
  Worker: "Workers",
  D1: "D1",
  KV: "Workers KV",
  R2: "R2",
  Queue: "Queues",
  DurableObject: "Durable Objects",
  Hyperdrive: "Hyperdrive",
  Vectorize: "Vectorize",
  Workflow: "Workflows",
  Domain: "Workers · Custom Domains",
  Zone: "DNS · Zones",
} satisfies Record<Kind, string>;

export function CloudflareResources({ credentialId }: { credentialId: string }) {
  const copy = useI18n().t.deploy.workerPlan;
  const [kind, select] = useState<Kind>("Worker");
  return (
    <ProviderSection title={copy.inventory}>
      <div className="space-y-3 px-5 py-4">
        <select
          aria-label={copy.inventory}
          className="h-11 w-full rounded-xl border border-input bg-background px-3 text-sm"
          value={kind}
          onChange={(event) => select(event.target.value as Kind)}
        >
          {Object.entries(kinds).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <Resources key={credentialId + ":" + kind} credentialId={credentialId} kind={kind} />
      </div>
    </ProviderSection>
  );
}

function Resources({ credentialId, kind }: { credentialId: string; kind: Kind }) {
  const copy = useI18n().t.deploy.workerPlan;
  const [query, search] = useState("");
  const [version, refresh] = useState(0);
  const [items, show] = useState<CloudflareInventory["items"] | null>();
  useEffect(() => {
    let active = true;
    credentialsApi.cloudflareInventory(credentialId, { kind }).then(
      ({ data }) => {
        if (active) show(data.items);
      },
      (error) => {
        reportClientError(error);
        if (active) show(null);
      },
    );
    return () => {
      active = false;
    };
  }, [credentialId, kind, version]);

  const matches = items?.filter((row) =>
    [row.name, row.worker, row.id].some((value) =>
      value?.toLowerCase().includes(query.trim().toLowerCase()),
    ),
  );
  return (
    <div className="space-y-2 text-sm" aria-busy={items === undefined}>
      <div className="flex items-center gap-2">
        <Input
          className="min-w-0"
          aria-label={copy.filter}
          placeholder={copy.filter}
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <Button
          type="button"
          variant="secondary"
          disabled={items === undefined}
          onClick={() => {
            show(undefined);
            refresh((v) => v + 1);
          }}
        >
          {copy.refresh}
        </Button>
      </div>
      {items === null && (
        <p role="alert" className="text-danger">
          {copy.inventoryError}
        </p>
      )}
      {matches?.length === 0 && <p>{copy.empty}</p>}
      {items === undefined && (
        <div aria-hidden className="space-y-2 motion-safe:animate-pulse">
          {[1, 2, 3].map((row) => (
            <div key={row} className="h-9 rounded-lg bg-muted" />
          ))}
        </div>
      )}
      <ul className="max-h-80 divide-y divide-border overflow-auto">
        {matches?.map((row) => (
          <li key={row.id} className="py-2.5 [overflow-wrap:anywhere]">
            <div className="flex flex-wrap items-baseline justify-between gap-1">
              <span>
                {row.name}
                {row.worker && " · " + row.worker}
              </span>
              {(row.managed || row.ownership) && (
                <span className="text-xs font-medium">{workerOwnerLabel(row, copy)}</span>
              )}
            </div>
            {row.id !== row.name && <code className="text-xs text-muted-foreground">{row.id}</code>}
          </li>
        ))}
      </ul>
    </div>
  );
}
