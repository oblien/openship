"use client";

import type { DeploymentConfig } from "@/context/deployment/types";
import {
  pendingWorkerChange,
  workerChanges,
  workerSecretConflicts,
} from "@/context/deployment/worker-changes";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";

export function WorkerChangeReview({
  config,
  ready,
  update,
}: {
  config: DeploymentConfig;
  ready: boolean;
  update(value: Partial<DeploymentConfig>): void;
}) {
  const copy = useI18n().t.deploy.workerPlan;
  const pending = pendingWorkerChange(config);
  const conflicts = workerSecretConflicts(config);
  const release = config.cloudflareRelease;
  const actions = config.workerSecretActions ?? [];
  const inherited = config.workerBaseline?.linkedWorker?.secrets ?? [];
  function choose(name: string, action: string) {
    const next = actions.filter((row) => row.name !== name);
    if (action === "manage" || action === "remove") next.push({ name, action });
    update({ workerApproval: undefined, workerSecretActions: next.length ? next : undefined });
  }
  const reset = () =>
    update({
      workerApproval: undefined,
      cloudflareRelease: release && {
        ...release,
        storage: undefined,
        events: undefined,
        wranglerEnv: config.workerPlan ? release.wranglerEnv : undefined,
      },
    });
  return (
    <div className="space-y-2 text-sm">
      {(release?.storage || release?.events || (!config.workerPlan && release?.wranglerEnv)) && (
        <Button type="button" variant="secondary" onClick={reset}>
          {copy.clearChoices}
        </Button>
      )}
      {!!inherited.length && (
        <fieldset className="space-y-2">
          <legend className="font-medium">{copy.inherited}</legend>
          <p className="text-muted-foreground">{copy.secretHint}</p>
          {!!conflicts.length && (
            <p role="alert" className="text-danger">
              {copy.secretConflict} · {conflicts.join(", ")}
            </p>
          )}
          {inherited.map((name) => (
            <label key={name} className="flex flex-wrap items-center justify-between gap-2">
              <code className="break-all">{name}</code>
              <select
                className="max-w-full rounded-xl border border-input bg-background p-2"
                value={actions.find((row) => row.name === name)?.action ?? "keep"}
                onChange={(event) => choose(name, event.target.value)}
              >
                <option value="keep">{copy.keepSecret}</option>
                <option value="manage">{copy.manageSecret}</option>
                <option value="remove">{copy.removeSecret}</option>
              </select>
            </label>
          ))}
        </fieldset>
      )}
      {pending && (
        <>
          <p>{copy.changeWarning}</p>
          <ul className="divide-y divide-border">
            {actions.map((row) => (
              <li key={"secret-" + row.name} className="break-all py-2">
                <strong>{row.name}</strong> ·{" "}
                {row.action === "manage" ? copy.manageSecret : copy.removeSecret}
              </li>
            ))}
            {workerChanges(pending.change.previous, pending.change.next).map((row) => (
              <li key={row.name} className="break-all py-2">
                <strong>{row.name}</strong>
                {row.before && (
                  <code className="block text-danger" dir="ltr">
                    − {row.before}
                  </code>
                )}
                {row.after && (
                  <code className="block" dir="ltr">
                    + {row.after}
                  </code>
                )}
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              disabled={!ready || !!conflicts.length || pending.approved}
              onClick={() => update({ workerApproval: pending.key })}
            >
              {pending.approved ? copy.approved : copy.approveChanges}
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={() =>
                update({
                  workerApproval: undefined,
                  workerSecretActions: undefined,
                  cloudflareRelease: config.workerBaseline,
                })
              }
            >
              {copy.undoChanges}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
