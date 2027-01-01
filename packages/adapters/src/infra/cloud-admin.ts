import type { Oblien } from "oblien";

/** Organization-authorized provider operations delegated through the control plane. */
export interface CloudAdminProxy {
  /** SaaS delegates only after verifying each resource belongs to its namespace. */
  pages?: Pick<Oblien["pages"], "list" | "get" | "create" | "deploy" | "delete" | "enable" | "disable" | "getDomain" | "connectDomain" | "disconnectDomain" | "checkDNS" | "renewSSL">;
  setRoutes?: Oblien["routes"]["set"];
  domainRoutes?: () => ReturnType<Oblien["domain"]["routes"]>;
  domainSsls?: () => ReturnType<Oblien["domain"]["ssls"]>;
}

/** Use the same namespace inventory for hostname ownership and port allocation. */
export async function listCloudDomainRoutes(
  client: Oblien,
  namespace: string | undefined,
  domainRoutes?: CloudAdminProxy["domainRoutes"],
) {
  if (!namespace) throw new Error("Cloud infrastructure requires an organization-scoped platform");
  const result = await (domainRoutes ? domainRoutes() : client.domain.routes({ namespace }));
  if (!result.success || !Array.isArray(result.data)) throw new Error("Could not verify managed server routes");
  return result.data.filter(route => route.namespace === namespace);
}
