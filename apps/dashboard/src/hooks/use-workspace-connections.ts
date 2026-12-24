import { cloudAccountProviderForCredential } from "@repo/core";
import { useMemo } from "react";
import { credentialsApi, type Credential } from "@/lib/api/credentials";
import { useScopedResource } from "./use-scoped-resource";

export async function loadWorkspaceConnections() {
  const [providers, credentials] = await Promise.all([
    credentialsApi.providers(),
    credentialsApi.list(),
  ]);
  return { providers: providers.data, credentials: credentials.data };
}

export function useWorkspaceConnections() {
  const connections = useScopedResource(loadWorkspaceConnections);
  const cloudAccounts = (connections.data?.credentials ?? []).flatMap((account) => {
    const provider = cloudAccountProviderForCredential(account.provider);
    return provider ? [{ account, provider }] : [];
  });
  const byProvider = useMemo(() => {
    const map = new Map<string, Credential[]>();
    for (const row of connections.data?.credentials ?? []) {
      const list = map.get(row.provider) ?? [];
      list.push(row);
      map.set(row.provider, list);
    }
    return map;
  }, [connections.data]);

  return { ...connections, byProvider, cloudAccounts };
}
