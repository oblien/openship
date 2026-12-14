"use client";

import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/components/i18n-provider";
import { useWorkspaceConnections } from "@/hooks/use-workspace-connections";
import { getApiErrorMessage, getApiRequestScopeVersion } from "@/lib/api/client";
import type { Credential } from "@/lib/api/credentials";
import { systemApi, type ServerInfo } from "@/lib/api/system";
import { authorizeConnection } from "@/lib/authorize-connection";
import type { ServerAcquisition } from "./ServerAcquisitionPanel";

function isVmGrant(credential: Credential) {
  return (
    credential.provider === "oblien" &&
    credential.status === "active" &&
    credential.publicFields.authorization === "oauth" &&
    !!credential.publicFields.vmId
  );
}

export function useOblienServerConnection(onConnected: (server: ServerInfo) => void) {
  const { t } = useI18n();
  const copy = t.servers.providerPicker;
  const connections = useWorkspaceConnections();
  const available = connections.data?.providers.some(
    (provider) => provider.id === "oblien" && provider.authorization?.available,
  );
  const saved = (connections.byProvider.get("oblien") ?? []).filter(isVmGrant);
  const [error, setError] = useState<string>();
  const [phase, setPhase] = useState<"authorize" | "attach">();
  const [retryGrant, setRetryGrant] = useState<Credential>();
  const operation = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      operation.current?.abort();
      operation.current = null;
    },
    [],
  );

  function cancel() {
    if (phase === "authorize") operation.current?.abort();
    setRetryGrant(undefined);
    setError(undefined);
  }

  async function connect(intent: ServerAcquisition, existing?: Credential) {
    if (operation.current) return;
    const controller = new AbortController();
    const version = getApiRequestScopeVersion();
    const current = () => version === getApiRequestScopeVersion() && !controller.signal.aborted;
    operation.current = controller;
    setError(undefined);
    setPhase(existing ? "attach" : "authorize");
    let grant = existing;
    try {
      // New VMs are priced, created and approved by the owner on Oblien.
      // A saved VM grant can only ever be used to attach that exact machine.
      grant ??= await authorizeConnection(
        "oblien",
        `Oblien VM ${crypto.randomUUID()}`,
        controller.signal,
        copy.expired,
        intent === "create" ? "new" : undefined,
      );
      if (!current()) return;
      if (!isVmGrant(grant)) {
        grant = undefined;
        throw new Error(copy.connectFailed);
      }
      setPhase("attach");
      const server = await systemApi.createServerEntry({ oblienCredentialId: grant.id });
      if (current()) onConnected(server);
    } catch (cause) {
      if (!current()) return;
      // Checkout may already have completed. Retrying the server registration
      // must never send the owner back to checkout.
      if (grant) {
        setRetryGrant(grant);
        connections.refresh();
      }
      setError(getApiErrorMessage(cause, copy.connectFailed));
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setPhase(undefined);
      }
    }
  }

  return {
    available,
    saved,
    phase,
    error,
    retryGrant,
    connect,
    cancel,
    loading: connections.loading,
    loadError: connections.error,
    refresh: connections.refresh,
  };
}
