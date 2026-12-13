"use client";

import type { WorkerPlan } from "@repo/contracts";
import { useI18n } from "@/components/i18n-provider";
import { CustomSelect } from "@/components/ui/CustomSelect";
import type { WorkerStorageBinding, WorkerEventApproval } from "@repo/core";
import { WorkerEventReview } from "./WorkerEventReview";
import { isStorage, selection, workerReview } from "./worker-review";
import { WorkerStoragePicker } from "./WorkerStoragePicker";

export function WorkerResourceReview({
  plan,
  environment = "",
  locked,
  onChange,
  credentialId,
  storage = [],
  onStorageChange,
  events,
  onEventsChange,
}: {
  events?: WorkerEventApproval;
  onEventsChange?(value?: WorkerEventApproval): void;
  credentialId?: string;
  storage?: WorkerStorageBinding[];
  onStorageChange?(value: WorkerStorageBinding[]): void;
  plan?: WorkerPlan;
  environment?: string;
  locked: boolean;
  onChange(value?: string): void;
}) {
  const { t } = useI18n();
  const copy = t.deploy.workerPlan;
  const { selected, blocked, error, incompatible, eventsPending } = workerReview(
    plan,
    environment,
    storage,
    events,
  );
  const cli = plan?.file === "cloudflare.config.ts";
  if ((!plan && !blocked) || (cli && !selected)) return null;
  const options = plan?.environments.map((item) => ({
    label: item.environment || copy.base,
    value: item.environment,
  })) ?? [{ label: copy.base, value: "" }];

  return (
    <section className="space-y-3 text-sm [overflow-wrap:anywhere]" aria-label={copy.title}>
      <div className="flex flex-wrap items-baseline justify-between gap-1">
        <h3 className="font-medium">{copy.title}</h3>
        {plan?.file && <code className="text-xs text-muted-foreground">{plan.file}</code>}
      </div>
      {!cli && options.length > 0 && (options.length > 1 || environment) && (
        <CustomSelect
          aria-label={"Wrangler · " + t.deploy.checklist.environment}
          variant="filled"
          value={environment}
          placeholder={environment || copy.base}
          options={options}
          disabled={locked}
          onChange={(name) => onChange(name || undefined)}
        />
      )}
      <div className="space-y-2" aria-live="polite">
        {error && (
          <p role="alert" className="text-danger">
            {copy[error]}
          </p>
        )}
        {error === "missingConfig" && storage.length > 0 && (
          <ul>
            {storage.map((row) => (
              <li key={row.binding}>
                {row.kind} <code>{row.binding}</code>
              </li>
            ))}
          </ul>
        )}
        {selected && (
          <>
            {!!selected.requiredSecrets?.length && (
              <p className="text-muted-foreground">
                {copy.secrets} <code>{selected.requiredSecrets.join(", ")}</code>
              </p>
            )}
            {!!selected.resources.length && (
              <>
                {selected.resources.some(isStorage) && (
                  <p className="text-muted-foreground">{copy.scope}</p>
                )}
                <ul className="divide-y divide-border">
                  {selected.resources.map((row, index) => (
                    <li
                      key={JSON.stringify([credentialId, environment, index, row])}
                      className="flex flex-wrap items-start justify-between gap-2 py-2"
                    >
                      <div className="min-w-0 [overflow-wrap:anywhere]">
                        <span className="font-medium">{row.kind}</span>
                        {row.binding && <code className="ms-2">{row.binding}</code>}
                        {row.name && <p dir="auto">{row.name}</p>}
                        {row.id && (
                          <code className="block text-xs text-muted-foreground">{row.id}</code>
                        )}
                      </div>
                      <span className="break-all text-muted-foreground">
                        {selection(row, storage) ? (
                          <>
                            {copy.selected} <code dir="ltr">{selection(row, storage)?.target}</code>
                          </>
                        ) : (
                          copy[row.action]
                        )}
                      </span>
                      {!locked &&
                        !incompatible &&
                        credentialId &&
                        onStorageChange &&
                        isStorage(row) && (
                          <WorkerStoragePicker
                            credentialId={credentialId}
                            kind={row.kind}
                            binding={row.binding}
                            sourceName={row.name}
                            target={selection(row, storage)?.target}
                            onSelect={(target, _name, createdAt) =>
                              onStorageChange([
                                ...storage.filter((item) => item.binding !== row.binding),
                                {
                                  kind: row.kind,
                                  binding: row.binding,
                                  target,
                                  createdAt,
                                  sourceId: row.id,
                                  sourceName: row.name,
                                },
                              ])
                            }
                          />
                        )}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {selected.events && !incompatible && (
              <WorkerEventReview
                key={JSON.stringify([credentialId, environment, selected.events])}
                config={selected.events}
                approved={eventsPending ? undefined : events}
                credentialId={credentialId}
                locked={locked}
                onChange={onEventsChange}
              />
            )}
            {(["invalid", "conflicts", "unsupported"] as const).map(
              (key) =>
                selected[key].length > 0 && (
                  <p key={key} className="break-words text-danger">
                    {copy[key]} <code>{selected[key].join(", ")}</code>
                  </p>
                ),
            )}
            <p
              className={
                blocked && (incompatible || locked) ? "text-danger" : "text-muted-foreground"
              }
            >
              {blocked
                ? incompatible || locked
                  ? copy.blocked
                  : eventsPending
                    ? copy.pendingEvents
                    : copy.choose
                : selected.events
                  ? copy.approved
                  : selected.resources.length
                    ? copy.ready
                    : copy.clear}
            </p>
          </>
        )}
      </div>
    </section>
  );
}
