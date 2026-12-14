import { cloudAccountDnsEnabled } from "@repo/core";
import { azureMachineProvider, azureBilling, azureDnsClient } from "@repo/adapters/compute";
import type { AccountOptions } from "../cloud-account";

export function azureAccount({
  fields,
  secrets,
  billingAccess,
  administratorAccess,
}: AccountOptions) {
  const options = {
    administratorAccess,
    tenant: fields.tenantId,
    subscription: fields.subscriptionId,
    group: fields.resourceGroup,
    client: fields.clientId,
    secret: secrets.clientSecret,
  };
  const machines = azureMachineProvider(options);
  return {
    verify: machines.verify,
    compute: { kind: "vm" as const, ...machines },
    billing:
      billingAccess === "resource-group" || billingAccess === "subscription"
        ? () => azureBilling(options, billingAccess === "subscription")
        : undefined,
    dns: cloudAccountDnsEnabled(fields) ? () => azureDnsClient(options) : undefined,
  };
}
