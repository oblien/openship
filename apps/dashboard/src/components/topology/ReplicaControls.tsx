"use client";

import {
  MAX_CLUSTER_REPLICAS,
  isValidClusterReplicaCount,
  formatCpuCores,
  formatMemoryMb,
  type ProjectResources,
} from "@repo/core";
import { useId } from "react";
import { NumberStepper } from "@/components/ui/NumberStepper";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/Modal";

export type ReplicaReview = {
  from: number;
  to: number;
  deploymentId: string;
  updatedAt: string;
  migration?: { clusterId: string; imageRepository?: string };
};

export function ReplicaCountInput({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const id = useId();
  const valid = isValidClusterReplicaCount(Number(value));
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={id} className="text-sm font-medium">
          {t.projects.quickScale.instances}
        </label>
        <div className="w-32">
          <NumberStepper
            id={id}
            label={t.projects.quickScale.instances}
            value={value}
            min={1}
            max={MAX_CLUSTER_REPLICAS}
            disabled={disabled}
            errorId={valid ? undefined : `${id}-error`}
            onChange={onChange}
          />
        </div>
      </div>
      {!valid && (
        <p id={`${id}-error`} role="alert" className="text-xs text-danger">
          Choose between 1 and {MAX_CLUSTER_REPLICAS} instances.
        </p>
      )}
    </div>
  );
}

export function ReplicaLimits({
  resources,
  count,
  className,
}: {
  resources?: ProjectResources["production"];
  count: number;
  className?: string;
}) {
  if (!resources || resources.cpuCores <= 0 || resources.memoryMb <= 0) return null;
  const capacity = (instances: number) =>
    `${formatCpuCores(resources.cpuCores * instances)} · ${formatMemoryMb(resources.memoryMb * instances)}`;
  return (
    <p className={className}>
      {capacity(1)} per instance{count > 1 && ` · ${capacity(count)} total`}
    </p>
  );
}

export function ReplicaScaleReview({
  review,
  name,
  destination,
  resources,
  busy,
  disabled,
  stale,
  onClose,
  onApply,
}: {
  review: ReplicaReview;
  name: string;
  destination: string;
  resources?: ProjectResources["production"];
  busy: boolean;
  disabled: boolean;
  stale: boolean;
  onClose: () => void;
  onApply: () => void;
}) {
  const { t } = useI18n();
  const text = t.projects.quickScale;
  const title = review.migration ? "Move this app to Docker Swarm?" : text.review;
  return (
    <Modal
      isOpen
      onClose={() => {
        if (!busy) onClose();
      }}
      width="480px"
      maxWidth="96vw"
      showCloseButton={false}
      closable={!busy}
    >
      <div role="dialog" aria-modal="true" aria-label={title} className="space-y-5 p-6">
        <h2 className="text-lg font-medium">{title}</h2>
        <div className="rounded-xl bg-muted/40 p-4 text-sm">
          <p className="font-medium">{name}</p>
          <p className="mt-2">
            {review.from} → {review.to} {text.instances.toLowerCase()}
          </p>
          <p className="mt-1 text-muted-foreground">
            {destination} · {text.currentRelease}
          </p>
        </div>
        {review.migration ? (
          <div className="space-y-2 text-sm text-muted-foreground">
            <p>
              OpenShip starts the current image on Swarm, checks the new instances and switches
              your domains. The original container is removed after the switch. Your project and
              deployment history stay together.
            </p>
            {review.migration.imageRepository && (
              <p className="break-words">Image repository: {review.migration.imageRepository}</p>
            )}
            <p className="font-medium text-foreground">
              Traffic may be interrupted. Local files are not copied. You can only roll back to
              releases deployed on this cluster.
            </p>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {review.to > review.from ? text.appScaleUp : text.appScaleDown}
          </p>
        )}
        <ReplicaLimits
          resources={resources}
          count={review.to}
          className="text-sm text-muted-foreground"
        />
        {stale && (
          <p role="alert" className="text-sm text-warning">
            {text.settingsChanged}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t.settings.common.back}
          </Button>
          <Button disabled={disabled || stale} onClick={onApply}>
            {busy && <Icon name="spinner" className="size-4 animate-spin" />}
            {review.migration ? "Move to Swarm" : text.apply}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
