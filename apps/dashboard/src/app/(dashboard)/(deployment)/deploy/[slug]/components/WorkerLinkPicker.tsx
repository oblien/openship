"use client";

import { useEffect, useState } from "react";
import {
  hasWorkerObjects,
  LINKABLE_WORKER_NAME,
  type CloudflareReleaseDestination,
} from "@repo/core";
import { workerOwnerLabel } from "@/components/providers/worker-ownership";
import type { CloudflareInventory, ExistingWorkerReview, WorkerPlan } from "@repo/contracts";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { getApiErrorMessage } from "@/lib/api/client";
import { credentialsApi } from "@/lib/api/credentials";

type Link = CloudflareReleaseDestination["linkedWorker"];
const pending = { name: "", fingerprint: "", version: "" };
const types = { D1: "d1", KV: "kv_namespace", R2: "r2_bucket" };

export function WorkerLinkPicker({
  release,
  locked,
  renewProjectId,
  ready,
  bindings,
  runtimeNames,
  onChange,
}: {
  release: CloudflareReleaseDestination;
  locked: boolean;
  renewProjectId?: string;
  ready: boolean;
  bindings?: WorkerPlan["environments"][number]["bindings"];
  runtimeNames?: string[];
  onChange(value?: Link): void;
}) {
  const copy = useI18n().t.deploy.workerPlan;
  const { credentialId, linkedWorker: link, storage } = release;
  const [workers, setWorkers] = useState<CloudflareInventory["items"]>();
  const [review, show] = useState<ExistingWorkerReview>();
  const [acknowledged, acknowledge] = useState(false);
  const [failed, fail] = useState(false);
  const [refresh, reload] = useState(0);
  const [reviewError, setReviewError] = useState("");
  const picking = !!link && !link.fingerprint && !locked;
  const renewing = !!renewProjectId && !!link && !link.fingerprint;
  const name = link?.name;
  useEffect(() => {
    if (!picking) return;
    let current = true;
    const error = () => {
      if (current) fail(true);
    };
    credentialsApi.cloudflareInventory(credentialId, { kind: "Worker" }).then(({ data }) => {
      if (current)
        setWorkers(data.items.filter((row) => row.managed || LINKABLE_WORKER_NAME.test(row.name)));
    }, error);
    return () => {
      current = false;
    };
  }, [credentialId, picking, refresh]);

  const candidate = workers?.find((row) => row.name === name);
  const eligible = !!candidate && !candidate.managed && !candidate.ownership;
  useEffect(() => {
    if (!name || (!renewing && !(picking && eligible))) return;
    let current = true;
    credentialsApi
      .workerReview(credentialId, { name, ...(renewing && { projectId: renewProjectId }) })
      .then(
        ({ data }) => {
          if (current) show(data);
        },
        (error) => {
          if (current) setReviewError(getApiErrorMessage(error, copy.inventoryError));
        },
      );
    return () => {
      current = false;
    };
  }, [
    credentialId,
    name,
    picking,
    eligible,
    renewing,
    renewProjectId,
    refresh,
    copy.inventoryError,
  ]);

  function select(value?: Link) {
    fail(false);
    setReviewError("");
    acknowledge(false);
    show(undefined);
    if (!value || value.fingerprint) setWorkers(undefined);
    onChange(value);
  }
  if (!link)
    return locked ? null : (
      <Button type="button" variant="secondary" onClick={() => select(pending)}>
        {copy.linkWorker}
      </Button>
    );
  const live = (renewing || (picking && eligible)) && review?.name === name ? review : undefined;
  const taken =
    picking &&
    workers &&
    workers.length > 0 &&
    (candidate
      ? candidate.ownership === "import"
      : workers.every((row) => row.ownership === "import"));
  const hasObjects = hasWorkerObjects(release);
  const mismatch = live?.bindings.filter((row) => {
    const runtime = runtimeNames?.includes(row.name);
    if (row.type === "secret_text")
      return (
        runtime ||
        bindings?.some((item) => item.name === row.name) ||
        storage?.some((item) => item.binding === row.name)
      );
    if (["assets", "json", "plain_text"].includes(row.type))
      return runtime || !bindings?.some((item) => item.name === row.name && item.type === row.type);
    return (
      row.type !== "queue" &&
      row.target &&
      (runtime ||
        !storage?.some(
          (item) =>
            item.binding === row.name &&
            types[item.kind] === row.type &&
            item.target === row.target,
        ))
    );
  });
  return (
    <div className="space-y-3 rounded-xl border border-border p-4 text-sm [overflow-wrap:anywhere]">
      {picking ? (
        <select
          disabled={!workers}
          aria-busy={!workers && !failed}
          aria-label={copy.linkWorker}
          className="h-11 w-full rounded-xl border border-input bg-background px-3"
          value={name}
          onChange={(event) => select({ ...pending, name: event.target.value })}
        >
          <option value="">{workers?.length === 0 ? copy.empty : copy.linkWorker}</option>
          {workers?.map((row) => {
            const owner = workerOwnerLabel(row, copy);
            return (
              <option key={row.id} value={row.name} disabled={!!owner}>
                {row.name}
                {owner && " · " + owner}
              </option>
            );
          })}
        </select>
      ) : (
        <p className="break-all">
          {name} · {link.version}
        </p>
      )}
      {taken && (
        <p role="status" className="text-muted-foreground">
          {copy.takenHint}
        </p>
      )}
      {picking && name && workers && !candidate && <p role="alert">{copy.empty}</p>}
      {reviewError && <p role="alert">{reviewError}</p>}
      {failed && (
        <p role="alert">
          {copy.inventoryError} Zone Read · Workers Routes Read · Workflows Read · Queues Read
        </p>
      )}
      {live && (
        <>
          <code dir="ltr" className="block text-xs text-muted-foreground">
            {live.version}
          </code>
          <p>
            workers.dev {live.workersDev ? "✓" : "–"} · Preview URLs {live.previews ? "✓" : "–"}
          </p>
          <ul className="space-y-1 rounded-lg bg-muted/50 p-3 text-sm empty:hidden">
            {live.customDomains.map((row) => (
              <li key={row.hostname}>
                {row.hostname} · HTTP {row.enabled === undefined ? "?" : row.enabled ? "✓" : "–"}
                {" · Preview "}
                {row.previews === undefined ? "?" : row.previews ? "✓" : "–"}
              </li>
            ))}
            {[
              ...live.domains.filter(
                (name) => !live.customDomains.some((row) => row.hostname === name),
              ),
              ...live.schedules,
              ...live.queues,
            ].map((value) => (
              <li key={value}>{value}</li>
            ))}
            {live.bindings.map((row) => (
              <li key={row.name}>
                {row.name} · {row.type} {row.target}
                {row.type !== "queue" && row.target && (
                  <> → {storage?.find((item) => item.binding === row.name)?.target ?? "–"}</>
                )}
              </li>
            ))}
          </ul>
          {hasObjects && <p role="alert">{copy.unsupported} · Durable Objects</p>}
          {!!live.blocked.length && (
            <p role="alert">
              {copy.unsupported} · {live.blocked.join(", ")}
            </p>
          )}
          {!!mismatch?.length && (
            <p role="alert">
              {copy.matchBindings} {mismatch.map((row) => row.name).join(", ")}
            </p>
          )}
          <p className="rounded-lg border border-danger-border bg-danger-bg p-3 text-foreground">
            {copy.linkWarning}
          </p>
          <label className="flex items-start gap-2">
            <input
              className="mt-1 shrink-0"
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => acknowledge(e.target.checked)}
            />
            {copy.routeCoverage}
          </label>
        </>
      )}
      <div className="flex flex-wrap gap-2 empty:hidden [&>button]:h-auto [&>button]:min-h-10 [&>button]:whitespace-normal max-sm:[&>button]:w-full">
        {live && (
          <Button
            type="button"
            disabled={
              hasObjects ||
              !acknowledged ||
              !ready ||
              !!mismatch?.length ||
              !!live.blocked.length ||
              failed
            }
            onClick={() => {
              const secrets = live.bindings
                .filter((row) => row.type === "secret_text")
                .map((row) => row.name);
              select({
                name: live.name,
                fingerprint: live.fingerprint,
                version: live.version,
                ...(secrets.length && { secrets }),
              });
            }}
          >
            {copy.approveLink}
          </Button>
        )}
        {(picking || renewProjectId) && (
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              if (renewProjectId && name) select({ ...link, ...pending, name });
              else {
                fail(false);
                setReviewError("");
                acknowledge(false);
                show(undefined);
                setWorkers(undefined);
              }
              reload((r) => r + 1);
            }}
          >
            {copy.refresh}
          </Button>
        )}
        {!locked && (
          <Button type="button" variant="secondary" onClick={() => select()}>
            {copy.newWorker}
          </Button>
        )}
      </div>
    </div>
  );
}
