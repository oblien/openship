"use client";

import { useState } from "react";
import {
  duplicateWorkerQueues,
  queueNames,
  validEventApproval,
  type WorkerEventApproval,
  type WorkerEvents,
} from "@repo/core";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { WorkerStoragePicker } from "./WorkerStoragePicker";

export function WorkerEventReview({
  config,
  credentialId,
  approved,
  locked,
  onChange,
}: {
  config: WorkerEvents;
  credentialId?: string;
  approved?: WorkerEventApproval;
  locked: boolean;
  onChange?(value?: WorkerEventApproval): void;
}) {
  const copy = useI18n().t.deploy.workerPlan;
  const [choices, setChoices] = useState<WorkerEventApproval["queues"]>(approved?.queues ?? []);
  const queues = approved?.queues ?? choices;
  const duplicate = duplicateWorkerQueues(queues);
  return (
    <div className="space-y-3">
      {queueNames(config).map((source) => {
        const current = queues.find((row) => row.source === source);
        return (
          <div key={source} className="space-y-2">
            <p dir="ltr" className="[overflow-wrap:anywhere]">
              Queue <code>{source}</code>
              {current && (
                <>
                  {" "}
                  → <code>{current.name}</code>
                </>
              )}
            </p>
            {!locked && !approved && credentialId && (
              <WorkerStoragePicker
                credentialId={credentialId}
                kind="Queue"
                binding={source}
                sourceName={source}
                target={current?.id}
                onSelect={(id, name) =>
                  setChoices((prev) => [
                    ...prev.filter((q) => q.source !== source),
                    { source, id, name },
                  ])
                }
              />
            )}
          </div>
        );
      })}
      {duplicate && (
        <p role="alert" className="text-danger">
          {copy.duplicateQueue}
        </p>
      )}
      <details>
        <summary className="cursor-pointer">{copy.eventDetails}</summary>
        <pre className="max-h-60 overflow-auto text-xs" dir="ltr">
          {JSON.stringify(config, null, 2)}
        </pre>
      </details>
      <p className="text-muted-foreground">{copy.eventWarning}</p>
      {!locked && onChange && (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={!approved && (!credentialId || !validEventApproval({ config, queues }))}
          onClick={() => onChange(approved ? undefined : { config, queues })}
        >
          {approved ? copy.editEvents : copy.approveEvents}
        </Button>
      )}
    </div>
  );
}
