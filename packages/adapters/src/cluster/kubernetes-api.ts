import type { Duplex } from "node:stream";
import { AppError, KubernetesRemovedError } from "@repo/core";

export interface KubernetesObject {
  apiVersion?: string;
  kind?: string;
  metadata: {
    name?: string;
    namespace?: string;
    uid?: string;
    resourceVersion?: string;
    generation?: number;
    creationTimestamp?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    deletionTimestamp?: string;
    ownerReferences?: Array<{ apiVersion: string; kind: string; name: string; uid: string }>;
  };
  [key: string]: any;
}

export interface KubernetesApi {
  request<T = KubernetesObject>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T>;
  watch(
    path: string,
    signal: AbortSignal,
  ): AsyncIterable<{ type: string; object: KubernetesObject }>;
  logs(path: string, signal: AbortSignal): AsyncIterable<string>;
  dispose(): Promise<void>;
}

export class KubernetesApiError extends AppError {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(
      message,
      statusCode === 404 ? 404 : statusCode === 409 ? 409 : 502,
      "KUBERNETES_API_ERROR",
    );
  }
}

/**
 * Kubernetes access is removed from this build. The TLS/SSH transport that
 * used the cluster admin certificate no longer exists; every caller fails closed.
 */
export function createKubernetesApi(_options: {
  host: string;
  ca: string;
  cert: string;
  key: string;
  connect: () => Promise<Duplex>;
}): KubernetesApi {
  throw new KubernetesRemovedError();
}
