"use client";

import type { DeploymentConfig } from "@/context/deployment/types";
import { pendingWorkerChange, workerChanges } from "@/context/deployment/worker-changes";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";

export function WorkerChangeReview({ config, ready, update }: {
  config: DeploymentConfig;
  ready: boolean;
  update(value: Partial<DeploymentConfig>): void;
}) {
  const copy = useI18n().t.deploy.workerPlan;
  const pending = pendingWorkerChange(config);
  const release = config.cloudflareRelease;
  const reset = () => update({ workerApproval: undefined, cloudflareRelease: release && {
    ...release, storage: undefined, events: undefined, wranglerEnv: config.workerPlan ? release.wranglerEnv : undefined,
  } });
  return (
    <div className="space-y-2 text-sm">
      {(release?.storage || release?.events || (!config.workerPlan && release?.wranglerEnv)) && (
        <Button type="button" variant="secondary" onClick={reset}>{copy.clearChoices}</Button>
      )}
      {pending && (
        <>
          <p>{copy.changeWarning}</p>
          <ul className="divide-y">
            {workerChanges(pending.change.previous, pending.change.next).map(row => (
              <li key={row.name} className="break-all py-2">
                <strong>{row.name}</strong>
                {row.before && <code className="block text-danger" dir="ltr">− {row.before}</code>}
                {row.after && <code className="block" dir="ltr">+ {row.after}</code>}
              </li>
            ))}
          </ul>
          <Button type="button" disabled={!ready || pending.approved}
            onClick={() => update({ workerApproval: pending.key })}>
            {pending.approved ? copy.approved : copy.approveChanges}
          </Button>
          <Button type="button" variant="secondary"
            onClick={() => update({ workerApproval: undefined, cloudflareRelease: config.workerBaseline })}>
            {copy.undoChanges}
          </Button>
        </>
      )}
    </div>
  );
}
