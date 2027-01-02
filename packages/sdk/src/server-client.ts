import {
  ResourceIdSchema,
  ServerMonitorFormatSchema,
  parseInput,
  ServerCollectionSchemas,
  ServerResourceSchemas,
  ServerInstallSessionSchemas,
  InstallServerComponentsInputSchema,
  ServerInstallSessionInputSchema,
  ApplyServerContainerInputSchema,
  ServerContainerInputSchema,
  type ServerOperations,
} from "@repo/contracts";
import type { HttpClient } from "./http";
import { createRemoteResourceOperations, createRemoteScopedOperations } from "./resource-client";

export function createRemoteServerOperations(http: HttpClient): ServerOperations {
  const path = (id: string) => `/system/servers/${encodeURIComponent(id)}`;
  const installSessionQuery = (command: unknown) => {
    const input = parseInput(ServerInstallSessionInputSchema, command ?? {});
    const params = new URLSearchParams();
    // Released servers read `id`; keep that wire alias while the shared public
    // contract uses sessionId. New servers accept both without ambiguity.
    if (input.sessionId) params.set("id", input.sessionId);
    if (input.serverId) params.set("serverId", input.serverId);
    return params.size ? `?${params}` : "";
  };
  const clusterPath = (input?: unknown) =>
    `/system/clusters/${encodeURIComponent((input as { clusterId: string }).clusterId)}`;
  const networkPath = (input?: unknown) =>
    `/system/networks/${encodeURIComponent((input as { networkId: string }).networkId)}`;
  const networkBody = (input?: unknown) => {
    const { networkId: _id, ...body } = input as Record<string, unknown>;
    return body;
  };
  const computePath = (input?: unknown) =>
    `/system/compute-clusters/${encodeURIComponent((input as { clusterId: string }).clusterId)}`;
  const clusterBody = (input?: unknown) => {
    const { clusterId: _id, ...body } = input as Record<string, unknown>;
    return body;
  };
  const tunnelPath = (id: string, input: unknown) =>
    path(id) + `/tunnels/${encodeURIComponent((input as { tunnelId: string }).tunnelId)}`;
  return Object.freeze({
    async *securityRunEvents(id, runId, options = {}) {
      parseInput(ResourceIdSchema, id);
      parseInput(ResourceIdSchema, runId);
      yield* http.events(path(id) + `/security/runs/${encodeURIComponent(runId)}/stream`, { signal: options.signal });
    },
    ...createRemoteScopedOperations(http, ServerCollectionSchemas, {
      networkCapabilities: { method: "GET", path: () => "/system/networks/capabilities" },
      listNetworks: { method: "GET", path: () => "/system/networks" },
      getNetwork: { method: "GET", path: networkPath, inputLocation: "path" },
      createNetwork: { method: "POST", path: () => "/system/networks" },
      updateNetwork: { method: "PATCH", path: networkPath, body: networkBody },
      verifyNetwork: {
        method: "POST",
        path: (input) => networkPath(input) + "/verify",
        body: networkBody,
      },
      removeNetwork: { method: "DELETE", path: networkPath, body: networkBody },
      listComputeClusters: { method: "GET", path: () => "/system/compute-clusters" },
      getComputeCluster: { method: "GET", path: computePath, inputLocation: "path" },
      createComputeCluster: { method: "POST", path: () => "/system/compute-clusters" },
      updateComputeCluster: { method: "PATCH", path: computePath, body: clusterBody },
      removeComputeCluster: { method: "DELETE", path: computePath, body: clusterBody },
      getClusterRuntime: {
        method: "GET",
        path: (input) => computePath(input) + "/runtime",
        inputLocation: "path",
      },
      getClusterStorage: {
        method: "GET",
        path: (input) =>
          computePath(input) +
          "/storage" +
          ((input as { observe?: boolean }).observe ? "?observe=true" : ""),
        inputLocation: "path",
      },
      setupClusterStorage: {
        method: "POST",
        path: (input) => computePath(input) + "/storage",
        body: clusterBody,
      },
      retryClusterStorage: {
        method: "POST",
        path: (input) => computePath(input) + "/storage/retry",
        body: clusterBody,
      },
      configureClusterStorageBackup: {
        method: "PATCH",
        path: (input) => computePath(input) + "/storage/backup",
        body: clusterBody,
      },
      removeClusterStorage: {
        method: "DELETE",
        path: (input) => computePath(input) + "/storage",
        body: clusterBody,
      },
      setupClusterRuntime: {
        method: "POST",
        path: (input) => computePath(input) + "/runtime",
        body: clusterBody,
      },
      retryClusterRuntime: {
        method: "POST",
        path: (input) => computePath(input) + "/runtime/retry",
        body: clusterBody,
      },
      removeClusterRuntime: {
        method: "DELETE",
        path: (input) => computePath(input) + "/runtime",
        body: clusterBody,
      },
      clusterCapabilities: { method: "GET", path: () => "/system/clusters/capabilities" },
      planManagedNetwork: { method: "POST", path: () => "/system/networks/plans" },
      prepareManagedNetwork: { method: "POST", path: () => "/system/networks/preparations" },
      reviseManagedNetworkAccess: {
        method: "PATCH",
        path: (input) =>
          `/system/networks/preparations/${encodeURIComponent((input as { preparationId: string }).preparationId)}/connections`,
        body: (input) => {
          const { preparationId: _id, ...body } = input as Record<string, unknown>;
          return body;
        },
      },
      listManagedNetworkPreparations: {
        method: "GET",
        path: () => "/system/networks/preparations",
      },
      getManagedNetworkPreparation: {
        method: "GET",
        path: (input) =>
          `/system/networks/preparations/${encodeURIComponent((input as { preparationId: string }).preparationId)}`,
        inputLocation: "path",
      },
      discardManagedNetworkPreparation: {
        method: "DELETE",
        path: (input) =>
          `/system/networks/preparations/${encodeURIComponent((input as { preparationId: string }).preparationId)}`,
        body: (input) => {
          const { preparationId: _id, ...body } = input as Record<string, unknown>;
          return body;
        },
      },
      discardManagedNetworkPlan: {
        method: "DELETE",
        path: (input) =>
          `/system/networks/operations/${encodeURIComponent((input as { operationId: string }).operationId)}`,
        body: (input) => {
          const { operationId: _id, ...body } = input as Record<string, unknown>;
          return body;
        },
      },
      removeManagedNetworkPreparationMember: {
        method: "DELETE",
        path: (input) => {
          const { preparationId, serverId } = input as { preparationId: string; serverId: string };
          return `/system/networks/preparations/${encodeURIComponent(preparationId)}/members/${encodeURIComponent(serverId)}`;
        },
        body: (input) => {
          const {
            preparationId: _id,
            serverId: _server,
            ...body
          } = input as Record<string, unknown>;
          return body;
        },
      },
      removeManagedNetworkOperationMember: {
        method: "DELETE",
        path: (input) => {
          const { operationId, serverId } = input as { operationId: string; serverId: string };
          return `/system/networks/operations/${encodeURIComponent(operationId)}/members/${encodeURIComponent(serverId)}`;
        },
        body: (input) => {
          const { operationId: _id, serverId: _server, ...body } = input as Record<string, unknown>;
          return body;
        },
      },
      getManagedNetworkOperation: {
        method: "GET",
        path: (input) =>
          `/system/networks/operations/${encodeURIComponent((input as { operationId: string }).operationId)}`,
        inputLocation: "path",
      },
      applyManagedNetwork: {
        method: "POST",
        path: (input) =>
          `/system/networks/operations/${encodeURIComponent((input as { operationId: string }).operationId)}/apply`,
        body: (input) => {
          const { operationId: _id, ...body } = input as Record<string, unknown>;
          return body;
        },
      },
      listClusters: { method: "GET", path: () => "/system/clusters" },
      getCluster: { method: "GET", path: clusterPath, inputLocation: "path" },
      createCluster: { method: "POST", path: () => "/system/clusters" },
      updateCluster: { method: "PATCH", path: clusterPath, body: clusterBody },
      verifyCluster: {
        method: "POST",
        path: (input) => clusterPath(input) + "/verify",
        body: clusterBody,
      },
      removeCluster: { method: "DELETE", path: clusterPath, body: clusterBody },
      listAllContainers: { method: "GET", path: () => "/system/containers" },
      scanAllContainers: { method: "POST", path: () => "/system/containers/scan" },
      containersBehind: { method: "GET", path: () => "/system/containers/behind" },
      containerIssues: { method: "GET", path: () => "/system/containers/issues" },
      applyingContainers: { method: "GET", path: () => "/system/containers/applying" },
      applyAllContainers: { method: "POST", path: () => "/system/containers/apply-all" },
      list: { method: "GET", path: () => "/system/servers" },
      buildServers: { method: "GET", path: () => "/system/servers/build-only" },
      destinations: { method: "GET", path: () => "/system/servers/destinations" },
      create: { method: "POST", path: () => "/system/servers" },
      createManaged: { method: "POST", path: () => "/system/servers/managed" },
      availableManaged: { method: "GET", path: () => "/system/servers/managed/available" },
      connectManaged: { method: "POST", path: () => "/system/servers/managed/connect" },
      testConnection: {
        method: "POST",
        path: () => "/system/test-connection",
        resultStatuses: [400, 502],
      },
    }),
    ...createRemoteResourceOperations(http, ServerResourceSchemas, {
      getFirewall: { method: "GET", path: id => path(id) + "/firewall", envelope: "data" },
      security: { method: "GET", path: id => path(id) + "/security", envelope: "data" },
      checkSecurity: { method: "POST", path: id => path(id) + "/security/check", envelope: "data" },
      planSecurityPatch: { method: "POST", path: id => path(id) + "/security/plan", envelope: "data" },
      applySecurityPatch: { method: "POST", path: id => path(id) + "/security/apply", envelope: "data" },
      securityRuns: { method: "GET", path: id => path(id) + "/security/runs", envelope: "data" },
      infrastructure: { method: "GET", path: (id) => path(id) + "/infrastructure" },
      inspectSwarm: { method: "GET", path: (id) => path(id) + "/swarm", inputLocation: "query" },
      connectSwarm: { method: "POST", path: (id) => path(id) + "/swarm/connect" },
      inspectNetwork: { method: "POST", path: (id) => path(id) + "/network/inspect" },
      githubStatus: {
        method: "GET",
        path: (id) => `/system/servers/${encodeURIComponent(id)}/github`,
      },
      connectGitHub: {
        method: "POST",
        path: (id) => `/system/servers/${encodeURIComponent(id)}/github/connect`,
      },
      pollGitHubConnection: {
        method: "GET",
        path: (id) => `/system/servers/${encodeURIComponent(id)}/github/connect/poll`,
        envelope: "data",
      },
      setGitHubToken: {
        method: "PUT",
        path: (id) => `/system/servers/${encodeURIComponent(id)}/github/token`,
      },
      generateGitHubKey: {
        method: "POST",
        path: (id) => `/system/servers/${encodeURIComponent(id)}/github/ssh-key`,
      },
      useGitHubDeployKeys: {
        method: "PUT",
        path: (id) => `/system/servers/${encodeURIComponent(id)}/github/deploy-key-mode`,
      },
      disconnectGitHub: {
        method: "DELETE",
        path: (id) => `/system/servers/${encodeURIComponent(id)}/github`,
      },
      listTunnels: { method: "GET", path: (id) => path(id) + "/tunnels" },
      saveTunnel: { method: "POST", path: (id) => path(id) + "/tunnels" },
      startTunnel: {
        method: "POST",
        inputLocation: "path",
        path: (id, input) => tunnelPath(id, input) + "/start",
      },
      stopTunnel: {
        method: "POST",
        inputLocation: "path",
        path: (id, input) => tunnelPath(id, input) + "/stop",
      },
      removeTunnel: { method: "DELETE", inputLocation: "path", path: tunnelPath },
      listContainers: { method: "GET", path: (id) => path(id) + "/containers" },
      scanContainers: { method: "POST", path: (id) => path(id) + "/containers/scan" },
      containerApplySession: {
        method: "GET",
        inputLocation: "path",
        path: (id, input) =>
          path(id) +
          `/containers/${encodeURIComponent((input as { component: string }).component)}/apply/session`,
      },
      usage: { method: "GET", path: id => path(id) + "/usage" },
      usageConsumers: { method: "GET", path: id => path(id) + "/usage/consumers", inputLocation: "query" },
      usageHistory: { method: "GET", path: id => path(id) + "/usage/history", inputLocation: "query" },
      managedInfo: { method: "GET", path: id => path(id) + "/managed/info" },
      managedOutbound: { method: "GET", path: id => path(id) + "/managed/outbound", redactInvalidResponse: true },
      managedOutboundOptions: { method: "GET", path: id => path(id) + "/managed/outbound/options", redactInvalidResponse: true },
      setManagedOutbound: { method: "PATCH", path: id => path(id) + "/managed/outbound", redactInvalidResponse: true },
      managedBootLogs: { method: "POST", path: id => path(id) + "/managed/boot-logs" },
      managedSshStatus: { method: "GET", path: id => path(id) + "/managed/ssh" },
      setManagedSsh: { method: "PATCH", path: id => path(id) + "/managed/ssh", redactInvalidResponse: true },
      setManagedSshKey: { method: "PUT", path: id => path(id) + "/managed/ssh/key" },
      setManagedSshPassword: { method: "PUT", path: id => path(id) + "/managed/ssh/password" },
      managedSshConnection: { method: "POST", path: id => path(id) + "/managed/ssh/connection", redactInvalidResponse: true },
      managedRuntimeStatus: { method: "GET", path: id => path(id) + "/managed/runtime-api" },
      enableManagedRuntime: { method: "POST", path: id => path(id) + "/managed/runtime-api/enable" },
      managedRuntimeCredential: { method: "POST", path: id => path(id) + "/managed/runtime-api/credential", redactInvalidResponse: true },
      rotateManagedRuntimeCredential: { method: "POST", path: id => path(id) + "/managed/runtime-api/rotate", redactInvalidResponse: true },
      managedWorkloads: { method: "GET", path: id => path(id) + "/managed/workloads" },
      managedWorkloadLogs: { method: "POST", path: id => path(id) + "/managed/workloads/logs" },
      createManagedWorkload: { method: "POST", path: id => path(id) + "/managed/workloads" },
      controlManagedWorkload: { method: "POST", path: id => path(id) + "/managed/workloads/control" },
      getNetworkSettings: { method: "GET", path: id => path(id) + "/network-settings" },
      updateNetworkSettings: { method: "PATCH", path: id => path(id) + "/network-settings" },
      ensure: { method: "POST", path: id => path(id) + "/ensure" },
      previewResize: { method: "GET", path: id => path(id) + "/resize" },
      resize: { method: "POST", path: id => path(id) + "/resize" },
      retry: { method: "POST", path: id => path(id) + "/retry" },
      removeManaged: { method: "DELETE", path: id => path(id) + "/managed" },
      get: { method: "GET", path },
      designateBuildServer: { method: "POST", path: id => path(id) + "/build-only" },
      buildServerStatus: { method: "GET", path: id => path(id) + "/build-status" },
      reachability: { method: "GET", path: (id) => path(id) + "/reachability" },
      update: { method: "PATCH", path },
      deletionPreview: { method: "GET", path: (id) => path(id) + "/deletion-preview" },
      remove: { method: "DELETE", path, inputLocation: "query", resultStatuses: [409] },
      exec: { method: "POST", path: (id) => path(id) + "/exec", envelope: "data" },
      listModules: { method: "GET", path: (id) => path(id) + "/modules" },
      scanModules: { method: "POST", path: (id) => path(id) + "/modules/scan" },
      applyModule: {
        method: "POST",
        inputLocation: "path",
        path: (id, input) =>
          path(id) + `/modules/${encodeURIComponent((input as { module: string }).module)}/apply`,
      },
      getEdgePages: { method: "GET", path: (id) => path(id) + "/edge-pages" },
      updateEdgePages: { method: "PUT", path: (id) => path(id) + "/edge-pages" },
      getRateLimit: { method: "GET", path: (id) => path(id) + "/rate-limit" },
      updateRateLimit: { method: "PATCH", path: (id) => path(id) + "/rate-limit" },
      check: {
        method: "POST",
        path: () => "/system/check",
        body: (serverId, input) => ({ ...(input as object), serverId }),
      },
      installComponent: {
        method: "POST",
        path: () => "/system/install",
        body: (serverId, input) => ({ ...(input as object), serverId }),
      },
      removeComponent: {
        method: "POST",
        path: () => "/system/remove",
        body: (serverId, input) => ({ ...(input as object), serverId }),
      },
      scanPorts: { method: "POST", path: (id) => path(id) + "/ports/scan" },
    }),
    ...createRemoteScopedOperations(http, ServerInstallSessionSchemas, {
      getInstallSession: {
        method: "GET",
        inputLocation: "path",
        path: (input) => "/system/install/session" + installSessionQuery(input),
      },
      respondToInstall: { method: "POST", path: () => "/system/install/respond" },
    }),
    async *applyContainer(value, command, options = {}) {
      const id = parseInput(ResourceIdSchema, value);
      const input = parseInput(ApplyServerContainerInputSchema, command);
      yield* http.events(
        path(id) + `/containers/${input.component}/apply/stream?intent=${input.intent ?? "update"}`,
        { method: "POST", signal: options.signal },
      );
    },
    async *managedNetworkPreparationEvents(value, options = {}) {
      const id = parseInput(ResourceIdSchema, value);
      yield* http.events(`/system/networks/preparations/${encodeURIComponent(id)}/stream`, {
        signal: options.signal,
      });
    },
    async *managedNetworkOperationEvents(value, options = {}) {
      const id = parseInput(ResourceIdSchema, value);
      yield* http.events(`/system/networks/operations/${encodeURIComponent(id)}/stream`, {
        signal: options.signal,
      });
    },
    async *clusterEvents(options = {}) {
      yield* http.events("/system/networks/stream", { signal: options.signal });
    },
    async *clusterStorageEvents(value, options = {}) {
      const id = parseInput(ResourceIdSchema, value);
      yield* http.events(`/system/compute-clusters/${encodeURIComponent(id)}/storage/stream`, {
        signal: options.signal,
      });
    },
    async *clusterRuntimeEvents(value, options = {}) {
      const id = parseInput(ResourceIdSchema, value);
      yield* http.events(`/system/compute-clusters/${encodeURIComponent(id)}/runtime/stream`, {
        signal: options.signal,
      });
    },
    async *containerApplyEvents(value, command, options = {}) {
      const id = parseInput(ResourceIdSchema, value);
      const input = parseInput(ServerContainerInputSchema, command);
      yield* http.events(path(id) + `/containers/${input.component}/apply/stream`, {
        signal: options.signal,
      });
    },
    async *installComponents(value, command, options = {}) {
      const serverId = parseInput(ResourceIdSchema, value);
      const input = parseInput(InstallServerComponentsInputSchema, command);
      yield* http.events("/system/install/stream", {
        method: "POST",
        body: JSON.stringify({ ...input, serverId }),
        signal: options.signal,
      });
    },
    async *installEvents(command = {}, options = {}) {
      yield* http.events(
        "/system/install/stream" + installSessionQuery(command),
        { signal: options.signal },
      );
    },
    async *monitor(value, options = {}) {
      const id = parseInput(ResourceIdSchema, value);
      const format = options.format === undefined ? "" : `&format=${parseInput(ServerMonitorFormatSchema, options.format)}`;
      yield* http.events(`/system/monitor/stream?serverId=${encodeURIComponent(id)}${format}`, {
        signal: options.signal,
      });
    },
  } satisfies ServerOperations);
}
