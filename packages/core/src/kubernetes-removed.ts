import { AppError } from "./errors";

/**
 * This build has no Kubernetes access path: no API client, no kubectl and no
 * K3s installer. Server clusters remain available through connected Swarm only.
 */
export const KUBERNETES_REMOVED_CODE = "KUBERNETES_REMOVED";
export const KUBERNETES_REMOVED_MESSAGE =
  "Kubernetes support is removed from this OpenShip build. Deploy to Docker servers or a connected Swarm instead.";

export class KubernetesRemovedError extends AppError {
  constructor() {
    super(KUBERNETES_REMOVED_MESSAGE, 410, KUBERNETES_REMOVED_CODE);
    this.name = "KubernetesRemovedError";
  }
}

/** Fail closed: Swarm is the only cluster provider that may still run work. */
export function assertClusterProviderAvailable(provider: string | null | undefined): void {
  if (provider !== "swarm") throw new KubernetesRemovedError();
}
