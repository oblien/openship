import { AppError } from "@repo/core";
import type { MachineInventoryPage, MachineInventorySelection } from "@repo/contracts";
import { collectMachineSizes } from "./machine-sizes";
import { gcpName, type GoogleProject } from "./gcp-account";

export interface GoogleVm {
  id: string;
  name: string;
  description?: string;
  status: string;
  machineType: string;
  labels?: Record<string, string>;
  networkInterfaces?: { networkIP?: string; accessConfigs?: { natIP?: string }[] }[];
  disks?: { licenses?: string[] }[];
}
interface MachineType {
  name: string;
  guestCpus: number;
  memoryMb: number;
  deprecated?: { state?: string };
}
export const lastSegment = (path: string) => path.split("/").at(-1)!;
// These general-purpose x86 families all support the shared Ubuntu image and balanced persistent disk.
const compatible = (type: MachineType) =>
  /^(?:e2|n1|n2|n2d)-/.test(type.name) &&
  !type.deprecated?.state &&
  type.guestCpus > 0 &&
  type.memoryMb > 0;
export function googleCatalog(api: GoogleProject, region: string) {
  if (!/^[a-z]+(?:-[a-z]+)+\d+$/.test(region))
    throw new AppError(
      "Enter a Compute Engine region such as us-central1.",
      400,
      "COMPUTE_GCP_REGION",
    );
  async function zones() {
    const result = await api.request<{ zones: string[] }>("regions/" + region);
    const names = result?.zones
      .map(lastSegment)
      .filter((z) => gcpName.test(z) && z.slice(0, -2) === region);
    if (!names?.length)
      throw new AppError(
        "Google Cloud has no available zones in this region.",
        400,
        "COMPUTE_GCP_REGION",
      );
    return names;
  }
  async function supportsSize(zone: string, size: string) {
    if (!gcpName.test(size)) return false;
    const type = await api.request<MachineType>(`zones/${zone}/machineTypes/${size}`);
    return !!type && compatible(type);
  }
  return {
    supportsSize,
    async selectAvailabilityZone(size: string) {
      if (gcpName.test(size)) {
        for (const zone of await zones()) {
          if (await supportsSize(zone, size)) return zone;
        }
      }
      throw new AppError(
        "Choose a compatible Compute Engine size available in this region.",
        400,
        "COMPUTE_GCP_SIZE",
      );
    },
    async sizes() {
      const catalogs = await Promise.all(
        (await zones()).map((zone) =>
          collectMachineSizes(async (cursor) => {
            const query = new URLSearchParams({ maxResults: "500" });
            if (cursor) query.set("pageToken", cursor);
            const page = await api.request<{ items?: MachineType[]; nextPageToken?: string }>(
              `zones/${zone}/machineTypes`,
              "GET",
              undefined,
              query,
            );
            if (!page) throw new AppError("Compute Engine size catalog unavailable.", 502);
            return {
              next: page.nextPageToken,
              sizes: (page.items ?? []).filter(compatible).map((type) => ({
                id: type.name,
                vcpus: type.guestCpus,
                memoryGiB: type.memoryMb / 1024,
              })),
            };
          }),
        ),
      );
      return collectMachineSizes(async () => ({ sizes: catalogs.flat() }));
    },
    async inventory({
      cursor,
      machineId,
    }: MachineInventorySelection): Promise<MachineInventoryPage> {
      const query = new URLSearchParams({
        maxResults: "100",
        returnPartialSuccess: "true",
        filter: `zone eq ".*/zones/${region}-[a-z]"`,
      });
      if (cursor) query.set("pageToken", cursor);
      if (machineId) {
        if (!/^\d+$/.test(machineId)) return { machines: [] };
        query.set("filter", "id = " + machineId);
      }
      const page = await api.request<{
        items?: Record<string, { instances?: GoogleVm[] }>;
        unreachables?: string[];
        nextPageToken?: string;
      }>("aggregated/instances", "GET", undefined, query);
      if (!page || page.unreachables?.some((scope) => lastSegment(scope).slice(0, -2) === region))
        throw new AppError("Compute Engine inventory unavailable in this region.", 502);
      return {
        nextCursor: page.nextPageToken,
        machines: Object.entries(page.items ?? {}).flatMap(([scope, value]) =>
          lastSegment(scope).slice(0, -2) !== region
            ? []
            : (value.instances ?? []).flatMap((vm) => {
                if (
                  vm.labels?.["openship-destination"] ||
                  (machineId && vm.id !== machineId) ||
                  vm.disks?.some((disk) =>
                    disk.licenses?.some((license) => /windows/i.test(license)),
                  )
                )
                  return [];
                const nic = vm.networkInterfaces?.[0];
                return [
                  {
                    id: vm.id,
                    name: vm.name,
                    region,
                    size: lastSegment(vm.machineType),
                    sshHost: nic?.accessConfigs?.[0]?.natIP ?? nic?.networkIP,
                  },
                ];
              }),
        ),
      };
    },
  };
}
