"use client";

import { observedAllSettled } from "@repo/core/diagnostics";
import { useCallback, useEffect, useRef, useState } from "react";
import { getApiErrorMessage } from "@/lib/api/client";
import { servicesApi, type ServiceContainer } from "@/lib/api/services";
import { CONNECTIONS_CHANGED, connectionsApi, type ProjectConnection } from "@/lib/api/connections";
import { projectsApi } from "@/lib/api/projects";
import type { DeliveryTopology, ProjectCluster } from "@repo/contracts";
import { projectClusterApi } from "@/lib/api/project-cluster";
import { useRuntimeRoles } from "@/hooks/useRuntimeRoles";

/** Status and bindings are refreshed separately from the shared service definitions. */
export function useTopologyData(
  projectId: string,
  refreshServices: () => Promise<unknown>,
  deployed: boolean,
  clusterTarget = false,
  activeDeploymentId?: string | null,
  managed = false,
  hasPublicRoutes = false,
  imported = false,
) {
  const roles = useRuntimeRoles(projectId, activeDeploymentId, deployed && !clusterTarget && !managed);
  const [containers, setContainers] = useState<ServiceContainer[] | null>(null);
  const [connections, setConnections] = useState<ProjectConnection[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [ready, setReady] = useState(false);
  const [cluster, setCluster] = useState<ProjectCluster | null>(null);
  const [delivery, setDelivery] = useState<DeliveryTopology | null>(null);
  const [deliveryError, setDeliveryError] = useState<string | null>(null);
  const request = useRef(0);
  const inFlight = useRef(false);

  const refresh = useCallback(async (inspectDelivery = true) => {
    const revision = ++request.current;
    inFlight.current = true;
    setLoading(true);
    const results = await observedAllSettled([
      deployed && !clusterTarget && !managed
        ? servicesApi.containers(projectId)
        : Promise.resolve({ success: true, containers: [] as ServiceContainer[] }),
      imported ? Promise.resolve({ data: [] as ProjectConnection[] }) : connectionsApi.list(projectId),
      managed ? Promise.resolve() : refreshServices(),
      clusterTarget ? projectClusterApi.get(projectId) : Promise.resolve(null),
      deployed && (managed || hasPublicRoutes) && inspectDelivery ? projectsApi.deliveryTopology(projectId) : Promise.resolve(null),
    ], "dashboard/components/topology/useTopologyData");
    if (revision !== request.current) return;
    const problems: string[] = [];
    const runtime = results[0];
    if (runtime.status === "fulfilled" && runtime.value.success !== false) {
      setContainers(runtime.value.containers);
    } else {
      setContainers(null);
      problems.push(
        getApiErrorMessage(
          runtime.status === "rejected" ? runtime.reason : undefined,
          "Runtime status could not be loaded.",
        ),
      );
    }
    const bindings = results[1];
    if (bindings.status === "fulfilled") setConnections(bindings.value.data);
    else problems.push(getApiErrorMessage(bindings.reason, "Connections could not be loaded."));
    if (results[2].status === "rejected")
      problems.push(getApiErrorMessage(results[2].reason, "Services could not be loaded."));
    const workload = results[3];
    if (workload.status === "fulfilled") {
      setCluster(workload.value);
      if (workload.value?.error) problems.push(workload.value.error);
    } else {
      setCluster(null);
      problems.push(getApiErrorMessage(workload.reason, "Cluster status could not be loaded."));
    }
    if (inspectDelivery) {
      const observed = results[4];
      setDelivery(observed.status === "fulfilled" ? observed.value : null);
      setDeliveryError(observed.status === "rejected" ? getApiErrorMessage(observed.reason, "Could not load the delivery topology.") : null);
    }
    setErrors(problems);
    setLoading(false);
    setReady(true);
    inFlight.current = false;
  }, [projectId, refreshServices, deployed, clusterTarget, activeDeploymentId, managed, hasPublicRoutes, imported]);

  useEffect(() => {
    setDelivery(null);
    void refresh();
    const timer = clusterTarget || managed
      ? null
      : window.setInterval(() => {
          if (document.visibilityState === "visible" && !inFlight.current) void refresh(false);
        }, 15_000);
    const changed = () => {
      void refresh();
    };
    window.addEventListener(CONNECTIONS_CHANGED, changed);
    return () => {
      request.current += 1;
      if (timer !== null) window.clearInterval(timer);
      window.removeEventListener(CONNECTIONS_CHANGED, changed);
    };
  }, [refresh, clusterTarget, managed]);
  const refreshAll = useCallback(
    () => Promise.all([refresh(), roles.refresh()]),
    [refresh, roles.refresh],
  );
  return {
    containers,
    connections,
    delivery,
    errors: [...errors, ...(deliveryError ? [deliveryError] : []), ...(delivery?.warnings ?? []), ...(roles.error ? [roles.error] : [])],
    loading: loading || roles.loading,
    ready,
    refresh: refreshAll,
    cluster,
    setCluster,
    roles: roles.data,
  };
}
