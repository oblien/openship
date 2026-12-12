import { AppError } from "@repo/core";
import { azureContinuation, type azureResourceGroup } from "./azure-account";
import type { MachineProvider } from "./machine";

type Arm = ReturnType<typeof azureResourceGroup>["arm"];
type NicReference = { id?: string; properties?: { primary?: boolean } };
interface VirtualMachine {
  name: string;
  location: string;
  tags?: Record<string, string>;
  properties: {
    storageProfile?: { osDisk?: { osType?: string } };
    hardwareProfile?: { vmSize?: string };
    osProfile?: { adminUsername?: string };
    networkProfile?: { networkInterfaces?: NicReference[] };
  };
}
const collection = "/providers/Microsoft.Compute/virtualMachines";
const version = "2024-07-01";

function primary<T extends { properties?: { primary?: boolean } }>(items: T[] = []) {
  return items.find((item) => item.properties?.primary) ?? items[0];
}

/** Resolve network references only in the resource group this connection is authorized to browse. */
function networkPath(group: string, type: string, id?: string) {
  const prefix = group + "/providers/Microsoft.Network/" + type + "/";
  if (!id?.toLowerCase().startsWith(prefix.toLowerCase())) return;
  const name = id.slice(prefix.length);
  if (/^[a-z0-9_-][a-z0-9_.-]*$/i.test(name))
    return (
      "/providers/Microsoft.Network/" +
      type +
      "/" +
      encodeURIComponent(name) +
      "?api-version=2024-05-01"
    );
}
async function address(arm: Arm, group: string, vm: VirtualMachine) {
  const nicPath = networkPath(
    group,
    "networkInterfaces",
    primary(vm.properties.networkProfile?.networkInterfaces)?.id,
  );
  if (!nicPath) return;
  type Config = {
    properties: { primary?: boolean; privateIPAddress?: string; publicIPAddress?: { id: string } };
  };
  const nic = await arm<{ properties: { ipConfigurations: Config[] } }>(nicPath);
  const config = primary(nic?.properties.ipConfigurations)?.properties;
  const ipPath = networkPath(group, "publicIPAddresses", config?.publicIPAddress?.id);
  const ip = ipPath && (await arm<{ properties: { ipAddress?: string } }>(ipPath));
  return (ip && ip.properties.ipAddress) || config?.privateIPAddress;
}

export function azureInventory(arm: Arm, group: string): MachineProvider["inventory"] {
  return async ({ machineId, cursor }) => {
    const query = new URLSearchParams({ "api-version": version });
    if (cursor) query.set("$skiptoken", cursor);
    const vm = machineId
      ? await arm<VirtualMachine>(collection + "/" + encodeURIComponent(machineId) + "?" + query)
      : undefined;
    const page = machineId
      ? { value: vm ? [vm] : [] }
      : await arm<{ value: VirtualMachine[]; nextLink?: string }>(collection + "?" + query);
    if (!page)
      throw new AppError(
        "The Azure resource group is unavailable to this connection.",
        404,
        "COMPUTE_INVENTORY",
      );
    const machines = page.value
      .filter(
        (vm) =>
          vm.properties.storageProfile?.osDisk?.osType === "Linux" &&
          !vm.tags?.["openship-destination"],
      )
      .map((vm) => ({
        id: vm.name,
        name: vm.name,
        region: vm.location,
        size: vm.properties.hardwareProfile?.vmSize,
        sshUser: vm.properties.osProfile?.adminUsername,
      }));
    const sshHost = vm && machines.length ? await address(arm, group, vm) : undefined;
    let nextCursor: string | undefined;
    if (page.nextLink) {
      const params = azureContinuation(page.nextLink, group, collection);
      nextCursor = [...params].find(([key]) => key.toLowerCase() === "$skiptoken")?.[1];
      if (!nextCursor) throw new Error("Missing Azure inventory continuation token.");
    }
    return {
      machines: sshHost ? machines.map((machine) => ({ ...machine, sshHost })) : machines,
      nextCursor,
    };
  };
}
