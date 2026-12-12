import { CloudServerConnection, Oblien } from "@repo/adapters";
import { z } from "zod";
import { AppError } from "@repo/core";
import { getConnectionAccess } from "../modules/credentials/connection-authorization";
import { createProvisionLock } from "./provision-lock";

const isOblien = (provider: string): provider is "oblien" => provider === "oblien";

export async function connectedOblienVmGrant(
  org: string,
  credentialId: string,
  boundVmId?: string,
) {
  const load = () => getConnectionAccess(org, credentialId, isOblien);
  const access = await load();
  const { vmId, namespace, authorization } = access.publicFields;
  if (
    !vmId ||
    typeof namespace !== "string" ||
    authorization !== "oauth" ||
    (boundVmId && vmId !== boundVmId)
  )
    throw new AppError("Reconnect this VM through Oblien.", 409, "OBLIEN_VM_BINDING_INVALID");
  const client = new Oblien({
    token: access.secrets.apiToken,
    baseUrl: "https://api.oblien.com/v2",
    tokenRefresh: {
      expiresAt: new Date(Number(access.secrets._expiresAt)).toISOString(),
      async refresh() {
        const next = await load();
        if (next.publicFields.vmId !== vmId || next.publicFields.namespace !== namespace)
          throw new AppError(
            "The authorized VM changed. Reconnect the server.",
            409,
            "OBLIEN_VM_BINDING_INVALID",
          );
        return {
          token: next.secrets.apiToken,
          expiresAt: new Date(Number(next.secrets._expiresAt)).toISOString(),
        };
      },
    },
  });
  const connection = new CloudServerConnection(client, {
    customerOwned: true,
    workspaceId: vmId,
    namespace: namespace || null,
    bridgeLock: createProvisionLock(`cloud:docker-bridge:${vmId}`),
    provisionLock: createProvisionLock(`cloud:server:${vmId}`),
  });
  return { connection, canPower: access.secrets._vmPower === "on" };
}

export async function connectedOblienVm(org: string, credentialId: string, boundVmId?: string) {
  return (await connectedOblienVmGrant(org, credentialId, boundVmId)).connection;
}

/** Read the provider-authorized inbound address. Guest egress and private VM addresses cannot serve as public origins. */
export async function oblienEdgeAddress(org: string, credentialId: string, vmId: string) {
  const connection = await connectedOblienVm(org, credentialId, vmId);
  try {
    // vm.read returns the VM's assigned ingress address. The shared Edge still
    // requires its ordinary HTTP ownership challenge before publishing a route.
    const vm = await connection.inspect();
    const config = z
      .object({ public_ipv6: z.object({ address: z.string(), enabled: z.boolean() }) })
      .safeParse(vm.config);
    return config.success && config.data.public_ipv6.enabled
      ? config.data.public_ipv6.address
      : null;
  } finally {
    await connection.dispose();
  }
}

export async function inspectOblienVm(org: string, credentialId: string) {
  const connection = await connectedOblienVm(org, credentialId);
  try {
    const vm = await connection.inspect();
    await (await connection.runtime()).info();
    return vm;
  } finally {
    await connection.dispose();
  }
}
