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

type Kind = Exclude<CloudflareInventoryRequest["kind"], "Account">;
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

const categories = Object.keys(kinds) as Kind[];
type Results = Partial<Record<Kind, CloudflareInventory["items"] | null>>;

export function CloudflareResources({ credentialId }: { credentialId: string }) {
  // Remount the entire view on account changes, including any in-flight refresh.
  return <AccountResources key={credentialId} credentialId={credentialId} />;
}

function AccountResources({ credentialId }: { credentialId: string }) {
  const copy = useI18n().t.deploy.workerPlan;
  const [kind, select] = useState<Kind>("Worker");
  const [query, search] = useState("");
  const [version, refresh] = useState(0);
  const [results, setResults] = useState<Results>({});
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    let timer: number;
    const queue = [...categories];
    async function load() {
      while (active) {
        const next = queue.shift();
        if (!next) return;
        let items: Results[Kind];
        try {
          items = (await credentialsApi.cloudflareInventory(credentialId, { kind: next })).data
            .items;
        } catch (error) {
          if (!active) return;
          reportClientError(error);
          items = null;
        }
        if (active) setResults((previous) => ({ ...previous, [next]: items }));
      }
    }
    setLoading(true);
    // Keep requests bounded. Refresh only after all products have settled.
    // A discarded render must not start requests for an old account.
    void Promise.resolve()
      .then(() => Promise.all([load(), load(), load()]))
      .then(() => {
        if (!active) return;
        setLoading(false);
        timer = window.setInterval(() => {
          if (!document.hidden) refresh((value) => value + 1);
        }, 300_000);
      });
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [credentialId, version]);

  const items = results[kind];
  const term = query.trim().toLowerCase();
  const matches = items?.filter((row) =>
    [row.name, row.worker, row.id].some((value) => value?.toLowerCase().includes(term)),
  );
  return (
    <ProviderSection
      title={copy.inventory}
      action={
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={loading}
          onClick={() => refresh((value) => value + 1)}
        >
          {copy.refresh}
        </Button>
      }
    >
      <div className="space-y-4 p-5" aria-busy={loading}>
        <div role="group" aria-label={copy.inventory} className="flex flex-wrap gap-1.5">
          {categories.map((category) => {
            const rows = results[category];
            return (
              <button
                key={category}
                type="button"
                aria-pressed={category === kind}
                className="inline-flex items-center gap-2 rounded-lg bg-muted/50 px-2.5 py-2 text-xs text-muted-foreground hover:text-foreground aria-pressed:bg-foreground aria-pressed:text-background"
                onClick={() => {
                  select(category);
                  search("");
                }}
              >
                {kinds[category]}
                {rows === undefined ? (
                  <span className="h-3 w-4 rounded bg-current opacity-20 motion-safe:animate-pulse" />
                ) : rows === null ? (
                  <span aria-label={copy.inventoryError} title={copy.inventoryError}>
                    —
                  </span>
                ) : (
                  <span className="font-medium tabular-nums">{rows.length}</span>
                )}
              </button>
            );
          })}
        </div>
        <Input
          aria-label={copy.filter}
          placeholder={copy.filter}
          value={query}
          onChange={(event) => search(event.target.value)}
        />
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
        <ul className="max-h-80 divide-y divide-border/50 overflow-auto">
          {matches?.map((row) => (
            <li key={row.id} className="py-2.5 text-sm [overflow-wrap:anywhere]">
              <div className="flex flex-wrap items-baseline justify-between gap-1">
                <span>
                  {row.name}
                  {row.worker && " · " + row.worker}
                </span>
                {(row.managed || row.ownership) && (
                  <span className="text-xs font-medium">{workerOwnerLabel(row, copy)}</span>
                )}
              </div>
              {row.id !== row.name && (
                <code className="text-xs text-muted-foreground">{row.id}</code>
              )}
            </li>
          ))}
        </ul>
      </div>
    </ProviderSection>
  );
}
