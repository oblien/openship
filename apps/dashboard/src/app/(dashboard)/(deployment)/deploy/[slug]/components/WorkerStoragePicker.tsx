"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { validWorkerStorageTarget, type WorkerStorageBinding } from "@repo/core";
import type { WorkerStorageOption, WorkerStorageRequest } from "@repo/contracts";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { Input } from "@/components/ui/input";
import { getApiErrorMessage } from "@/lib/api/client";
import { credentialsApi } from "@/lib/api/credentials";

export function WorkerStoragePicker({
  credentialId,
  kind,
  binding,
  sourceName,
  target,
  onSelect,
}: {
  credentialId: string;
  kind: WorkerStorageBinding["kind"] | "Queue";
  binding: string;
  sourceName?: string;
  target?: string;
  onSelect(id: string, name: string, createdAt?: string): void;
}) {
  const copy = useI18n().t.deploy.workerPlan;
  const [items, setItems] = useState<WorkerStorageOption[]>();
  const [created, setCreated] = useState<WorkerStorageOption>();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState(sourceName ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  // Another binding may be selected during the request. Apply the result to the
  // current draft only, and ignore it after switching accounts or environments.
  const select = useRef<typeof onSelect | null>(null);
  useLayoutEffect(() => {
    select.current = onSelect;
    return () => {
      select.current = null;
    };
  }, [onSelect]);

  async function request(input: WorkerStorageRequest) {
    setPending(true);
    setError("");
    try {
      const { data } = await credentialsApi.workerStorage(credentialId, input);
      if (input.action === "list") setItems(data);
      else {
        select.current?.(data[0].id, data[0].name, data[0].createdAt);
        setCreated(data[0]);
        setItems(undefined);
        setCreating(false);
      }
    } catch (err) {
      setError(getApiErrorMessage(err, copy.failed));
    } finally {
      setPending(false);
    }
  }
  const valid =
    kind === "R2"
      ? validWorkerStorageTarget(kind, name)
      : /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(name);
  return (
    <div className="w-full space-y-2" aria-busy={pending}>
      {created &&
        created.id === target &&
        kind !== "Queue" &&
        created.name !== target &&
        created.name !== sourceName &&
        !items && (
          <p className="font-medium" dir="auto">
            {created.name}
          </p>
        )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={pending}
          onClick={() => {
            setCreating(false);
            void request({ action: "list", kind });
          }}
        >
          {items && !creating ? copy.refresh : copy.existing}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={pending}
          onClick={() => {
            setCreating(!creating);
            setError("");
          }}
        >
          {copy.newResource}
        </Button>
      </div>
      {creating ? (
        <div className="space-y-2">
          <Input
            variant="filled"
            aria-label={copy.name + " · " + binding}
            placeholder={copy.name}
            value={name}
            maxLength={63}
            disabled={pending}
            onChange={(e) => setName(e.target.value)}
          />
          {name && !valid && (
            <p className="text-xs text-danger" dir="ltr">
              {kind === "R2" ? "a–z, 0–9, - (3–63)" : "a–z, A–Z, 0–9, _, - (1–63)"}
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            {kind === "Queue" ? copy.queueWarning : copy.warning}
          </p>
          <Button
            type="button"
            size="sm"
            disabled={pending || !valid}
            onClick={() => void request({ action: "create", kind, name })}
          >
            {copy.create} {kind}
          </Button>
        </div>
      ) : (
        items &&
        (items.length ? (
          <CustomSelect
            variant="filled"
            aria-label={copy.existing + " · " + binding}
            value={target ?? ""}
            placeholder={copy.existing}
            disabled={pending}
            options={items.map((item) => ({
              label: item.name,
              value: item.id,
              description: item.id !== item.name ? item.id : undefined,
            }))}
            onChange={(id) => {
              const item = items.find((item) => item.id === id);
              if (item) onSelect(id, item.name, item.createdAt);
            }}
          />
        ) : (
          <p className="text-muted-foreground">{copy.empty}</p>
        ))
      )}
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
