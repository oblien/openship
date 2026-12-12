import { googleMachineProvider } from "@repo/adapters/compute";
import type { AccountOptions } from "../cloud-account";

export function gcpAccount({ fields, secrets, region, administratorAccess }: AccountOptions) {
  const machines = googleMachineProvider({
    project: fields.projectId,
    serviceAccountKey: secrets.serviceAccountKey,
    administratorAccess,
    region,
  });
  return {
    verify: machines.verify,
    compute: { kind: "vm" as const, ...machines },
    dns: undefined,
    billing: undefined,
  };
}
