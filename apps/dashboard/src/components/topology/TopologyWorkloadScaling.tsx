"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Icon } from "@repo/ui/icons";
import type { WorkloadScaling } from "@repo/contracts";
import type { ProjectResources } from "@repo/core";
import { useI18n } from "@/components/i18n-provider";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { Button } from "@/components/ui/button";
import { getApiErrorMessage } from "@/lib/api";
import { workloadScalingApi } from "@/lib/api/workload-scaling";
import type { Service } from "@/lib/api/services";
import type { TopologyProject } from "./model";
import { useResourceScope } from "@/hooks/use-scoped-resource";
import {
  ReplicaCountInput,
  ReplicaScaleReview,
  validReplicaCount,
  type ReplicaReview,
} from "./ReplicaControls";

type Props = {
  project: TopologyProject;
  service?: Service;
  disabled: boolean;
  resources?: ProjectResources["production"];
};

export function TopologyWorkloadScaling(props: Props) {
  const scope = useResourceScope();
  return (
    <WorkloadScaling
      key={`${scope}:${props.project.id}:${props.service?.id ?? "app"}`}
      {...props}
    />
  );
}

function WorkloadScaling({ project, service, disabled, resources }: Props) {
  const router = useRouter();
  const { t } = useI18n();
  const text = t.projects.quickScale;
  const [view, setView] = useState<WorkloadScaling | null>(null);
  const [instances, setInstances] = useState("1");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [review, setReview] = useState<ReplicaReview | null>(null);
  const pending = useRef(false);
  useEffect(() => {
    let current = true;
    setLoading(true);
    setReview(null);
    setError(null);
    void workloadScalingApi
      .get(project.id, service?.id)
      .then((next) => {
        if (!current) return;
        setView(next);
        setInstances(String(next.replicas));
        setError(next.error);
      })
      .catch((reason) => {
        if (current) {
          setView(null);
          setError(getApiErrorMessage(reason, "Scaling settings could not be loaded."));
        }
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [project.id, project.activeDeploymentId, service?.id, revision]);
  const count = Number(instances);
  const blocked =
    disabled ||
    busy ||
    loading ||
    !view ||
    !!view.unavailableReason ||
    !!error ||
    !view.activeDeploymentId ||
    !validReplicaCount(instances);
  const changed = view && (count !== view.replicas || count !== view.activeReplicas);
  const stale =
    !!review &&
    (review.to !== count ||
      review.updatedAt !== view?.updatedAt ||
      review.deploymentId !== view?.activeDeploymentId);
  const apply = async () => {
    if (!view || !review || blocked || stale || pending.current) return;
    pending.current = true;
    setBusy(true);
    let navigating = false;
    try {
      const result = await workloadScalingApi.scale(project.id, {
        ...(service ? { serviceId: service.id } : {}),
        replicas: review.to,
        expectedDeploymentId: review.deploymentId,
        expectedUpdatedAt: review.updatedAt,
      });
      router.push(`/build/${result.deploymentId}`);
      navigating = true;
    } catch (reason) {
      setReview(null);
      setError(
        getApiErrorMessage(reason, "Instances could not be changed. Refresh before trying again."),
      );
    } finally {
      if (!navigating) {
        pending.current = false;
        setBusy(false);
      }
    }
  };
  return (
    <section className="space-y-3" aria-label="Application instances">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-medium">
            {view?.unavailableReason ? text.instances : "On this server"}
          </h3>
          {project.serverName && (
            <p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
              <Icon name="server" className="size-3.5 shrink-0" />
              <span className="truncate">{project.serverName}</span>
            </p>
          )}
        </div>
        {(error || view?.status) && (
          <Button
            size="icon"
            variant="ghost"
            className="size-8 shrink-0"
            aria-label="Refresh instance status"
            title="Refresh instance status"
            disabled={busy || loading}
            onClick={() => setRevision((value) => value + 1)}
          >
            <Icon name="refresh" className={loading ? "animate-spin" : undefined} />
          </Button>
        )}
      </div>
      {loading && !view && (
        <div
          role="status"
          className="h-10 animate-pulse rounded-xl bg-muted/40"
          aria-label="Loading scaling settings"
        />
      )}
      {view?.unavailableReason && (
        <p className="text-xs leading-relaxed text-muted-foreground">{view.unavailableReason}</p>
      )}
      {view && !view.unavailableReason && (
        <>
          <ReplicaCountInput
            value={instances}
            onChange={setInstances}
            disabled={disabled || busy || loading}
          />
          {view.status && (
            <div className="space-y-1.5">
              <details className="rounded-xl bg-muted/40">
                <DisclosureSummary className="px-3 py-2 text-xs">
                  <span
                    className={`font-medium tabular-nums ${view.status.ready < view.status.desired ? "text-warning" : ""}`}
                  >
                    {view.status.ready} / {view.status.desired}
                  </span>{" "}
                  ready
                </DisclosureSummary>
                <div className="space-y-2 px-3 pb-3 text-xs text-muted-foreground">
                  <ul className="max-h-40 space-y-1 overflow-y-auto">
                    {view.status.pods.map((pod) => (
                      <li key={pod.name} className="flex items-center justify-between gap-2">
                        <span>{pod.name}</span>
                        <span className={pod.ready ? undefined : "text-warning"}>
                          {pod.ready ? "Ready" : pod.phase}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <p className="leading-relaxed">
                    Web instances share traffic. Workers process jobs independently. All instances
                    share this server’s capacity and follow the workload’s Docker restart policy.
                  </p>
                </div>
              </details>
              {view.status.message && <p className="text-xs text-warning">{view.status.message}</p>}
            </div>
          )}
          <Button
            size="sm"
            className="w-full"
            disabled={blocked || !changed}
            onClick={() => {
              if (view.activeDeploymentId)
                setReview({
                  from: view.activeReplicas,
                  to: count,
                  deploymentId: view.activeDeploymentId,
                  updatedAt: view.updatedAt,
                });
            }}
          >
            {text.review}
          </Button>
        </>
      )}
      {error && (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
      {review && (
        <ReplicaScaleReview
          review={review}
          name={service?.name || project.name || "Application"}
          destination={project.serverName || "Current server"}
          notice="This deploys the current image with the new instance count. The workload may be briefly unavailable during replacement."
          resources={resources}
          busy={busy}
          disabled={blocked}
          stale={stale}
          onClose={() => setReview(null)}
          onApply={() => void apply()}
        />
      )}
    </section>
  );
}
