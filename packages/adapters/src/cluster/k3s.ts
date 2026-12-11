import {
  KubernetesRemovedError,
  type ClusterRuntimeHost,
  type ClusterRuntimePlan,
} from "@repo/core";
import type { CommandExecutor, LogEntry } from "../types";

export interface K3sHostContext {
  id: string;
  generation: number;
  plan: ClusterRuntimePlan;
  host: ClusterRuntimeHost;
}
export interface K3sHostInspection {
  interfaceName: string;
  ranges: string[];
  installed: boolean;
}
export interface K3sReadiness {
  ready: boolean;
  message?: string;
  clusterUid?: string;
}
interface K3sNode {
  metadata: { name: string; labels?: Record<string, string> };
  status: {
    addresses?: { type: string; address: string }[];
    conditions?: { type: string; status: string; message?: string }[];
    nodeInfo?: { kubeletVersion?: string };
  };
}

const removed = (): never => {
  throw new KubernetesRemovedError();
};

/**
 * Kubernetes access is removed from this build. The K3s installer, its host
 * script and every kubectl invocation are gone; each tool fails closed before
 * contacting a host.
 */
export const k3sTools = {
  async resolveVersion(_signal?: AbortSignal): Promise<string> {
    return removed();
  },
  async prepare(
    _executor: CommandExecutor,
    _onLog: (entry: LogEntry) => void,
    _signal?: AbortSignal,
  ): Promise<void> {
    return removed();
  },
  async inspect(_executor: CommandExecutor, _ctx: K3sHostContext): Promise<K3sHostInspection> {
    return removed();
  },
  async install(
    _executor: CommandExecutor,
    _ctx: K3sHostContext,
    _joinToken?: string,
  ): Promise<{ installed: boolean }> {
    return removed();
  },
  async token(_executor: CommandExecutor): Promise<string> {
    return removed();
  },
  async ready(_executor: CommandExecutor, _ctx: K3sHostContext): Promise<K3sReadiness> {
    return removed();
  },
  async nodes(_executor: CommandExecutor, _ctx: K3sHostContext): Promise<{ items: K3sNode[] }> {
    return removed();
  },
  async assertEmpty(
    _executor: CommandExecutor,
    _ctx: K3sHostContext,
  ): Promise<{ empty: boolean; clusterUid: string }> {
    return removed();
  },
  async hasState(_executor: CommandExecutor, _ctx: K3sHostContext): Promise<{ hasState: boolean }> {
    return removed();
  },
  async remove(_executor: CommandExecutor, _ctx: K3sHostContext): Promise<{ removed: boolean }> {
    return removed();
  },
  async verifyNetworking(_executor: CommandExecutor, _ctx: K3sHostContext): Promise<void> {
    return removed();
  },
};
