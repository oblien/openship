import { useCallback } from "react";
import { useDeployment } from "@/context/DeploymentContext";
import type { ComposeServiceInfo } from "./types";

/** Apply to the latest draft, including when a saved environment finishes loading. */
export function useUpdateComposeService() {
  const { updateConfig } = useDeployment();
  return useCallback(
    (name: string, changes: Partial<ComposeServiceInfo>) => {
      updateConfig(({ services }) => ({
        services: services.map((service) =>
          service.name === name ? { ...service, ...changes } : service,
        ),
      }));
    },
    [updateConfig],
  );
}
