import { AppError, COMPUTE_PROVIDERS } from "@repo/core";
import { azureResourceGroup, type AzureAccountOptions } from "./azure-account";
import { azureMachineEstimate } from "./azure-retail-prices";
import { collectMachineSizes } from "./machine-sizes";
import { azureInventory } from "./azure-inventory";
import { azureMachineTemplate } from "./azure-template";
import { hostKeyFromBoot, machineName, machinePower, type MachineProvider } from "./machine";

const apiVersion = "api-version=2024-03-01";
interface Stack {
  id: string;
  tags?: Record<string, string>;
  properties: { provisioningState: string; error?: { code?: string } };
}

// Deployment stacks also have validating, waiting and cleanup states. Only settled stacks accept a write.
const settledStack = (stack: Stack) =>
  ["succeeded", "failed", "canceled"].includes(stack.properties.provisioningState.toLowerCase());

export function azureMachineProvider(options: AzureAccountOptions): MachineProvider {
  const { account, arm, groupPath, verify, listSkus } = azureResourceGroup(options);
  const path = (id: string) => "/providers/Microsoft.Resources/deploymentStacks/" + machineName(id);
  async function inspect(id: string, bound: string | null) {
    const current = await arm<Stack>(path(id) + "?" + apiVersion);
    if (
      current &&
      (current.tags?.["openship-destination"] !== id ||
        (bound && current.id.toLowerCase() !== bound.toLowerCase()))
    )
      throw new AppError(
        "The Azure deployment stack belongs to another destination.",
        409,
        "COMPUTE_OWNERSHIP",
      );
    return current;
  }
  async function inspectVm(id: string) {
    const name = machineName(id);
    const vm = await arm<{
      name: string;
      tags?: Record<string, string>;
      properties: {
        provisioningState?: string;
        hardwareProfile?: { vmSize?: string };
        instanceView?: { statuses?: { code?: string }[] };
      };
    }>(
      `/providers/Microsoft.Compute/virtualMachines/${name}?api-version=2024-07-01&$expand=instanceView`,
    );
    if (vm && (vm.name?.toLowerCase() !== name || vm.tags?.["openship-destination"] !== id))
      throw new AppError("Azure VM identity has changed.", 409, "COMPUTE_OWNERSHIP");
    return vm;
  }
  async function readMachine(id: string, bound: string) {
    if (!(await inspect(id, bound))) return null;
    const vm = await inspectVm(id);
    if (!vm) return null;
    const power = vm.properties.instanceView?.statuses?.find((s) =>
      s.code?.startsWith("PowerState/"),
    );
    return {
      id: vm.name,
      consoleUrl: COMPUTE_PROVIDERS.azure.resourceConsoleUrl(
        groupPath + "/providers/Microsoft.Compute/virtualMachines/" + vm.name,
      ),
      size: vm.properties.hardwareProfile?.vmSize,
      state: power?.code?.slice("PowerState/".length),
    };
  }
  return {
    account,
    verify,
    estimate: azureMachineEstimate,
    readMachine,
    reconcilePower: machinePower("azure", readMachine, async (name, action) => {
      const command = action === "start" ? "start" : "deallocate";
      await arm(
        `/providers/Microsoft.Compute/virtualMachines/${encodeURIComponent(name)}/${command}?api-version=2024-07-01`,
        "POST",
      );
    }),
    inventory: azureInventory(arm, groupPath),
    sizes(region) {
      return collectMachineSizes(async (cursor) => {
        const page = await listSkus(region, cursor);
        if (!page) throw new AppError("Azure VM size catalog is unavailable.", 502);
        return {
          next: page.nextLink,
          sizes: page.value.flatMap((sku) => {
            if (
              sku.resourceType !== "virtualMachines" ||
              !sku.name ||
              !sku.locations?.some((loc) => loc.toLowerCase() === region) ||
              sku.restrictions?.some((rule) => {
                if (rule.type !== "Location") return false;
                const locations = [
                  ...(rule.values ?? []),
                  ...(rule.restrictionInfo?.locations ?? []),
                ];
                return !locations.length || locations.some((loc) => loc.toLowerCase() === region);
              })
            )
              return [];
            const caps = Object.fromEntries((sku.capabilities ?? []).map((c) => [c.name, c.value]));
            const vcpus = Number(caps.vCPUsAvailable || caps.vCPUs);
            const memoryGiB = Number(caps.MemoryGB);
            if (
              (caps.CpuArchitectureType &&
                !["x64", "x86_64"].includes(caps.CpuArchitectureType.toLowerCase())) ||
              (caps.HyperVGenerations &&
                !caps.HyperVGenerations.split(",").some((g) => g.trim() === "V2")) ||
              !Number.isInteger(vcpus) ||
              vcpus < 1 ||
              !Number.isFinite(memoryGiB) ||
              memoryGiB <= 0
            )
              return [];
            return [{ id: sku.name, vcpus, memoryGiB }];
          }),
        };
      });
    },
    async ensure(request) {
      const current = await inspect(request.id, request.resourceId);
      const state = current?.properties.provisioningState.toLowerCase();
      if (current && !settledStack(current)) {
        // The stack owns creation. A VM read only refines progress while ARM materializes its resources.
        const vm = request.existingHostKey
          ? undefined
          : await inspectVm(request.id).catch(() => {
            // diagnostics-ignore: ARM may not have created the VM yet. Stack state drives provisioning.
            return undefined;
          });
        const step =
          vm?.properties.provisioningState?.toLowerCase() === "succeeded"
            ? "booting"
            : vm
              ? "allocating"
              : undefined;
        return { state: "pending", resourceId: current.id, step };
      }
      if (
        current &&
        state !== "succeeded" &&
        current.tags?.["openship-revision"] === String(request.revision)
      ) {
        const code = current.properties.error?.code;
        const detail = code && /^[A-Za-z][A-Za-z0-9.]{0,80}$/.test(code) ? " (" + code + ")" : "";
        return {
          state: "failed",
          resourceId: current.id,
          error: `Azure provisioning ${state}${detail}. Open the deployment stack in your resource group for details.`,
        };
      }
      if (!current && request.resourceId && !request.existingHostKey)
        return { state: "pending", resourceId: request.resourceId };
      if (!current && request.resourceId)
        throw new AppError(
          "The bound Azure stack no longer exists.",
          409,
          "COMPUTE_RESOURCE_MISSING",
        );
      if (!current || current.tags?.["openship-revision"] !== String(request.revision)) {
        const template = azureMachineTemplate(request);
        if (!current) {
          // ARM PUT can adopt resources with matching names. A newly generated stack must own a fresh inventory.
          const resources = template.resources
            .filter((resource) => resource.type.split("/").length === 2)
            .map((resource) => ({
              type: resource.type,
              name: resource.name,
              apiVersion: resource.apiVersion,
            }));
          resources.push({
            type: "Microsoft.Compute/disks",
            name: machineName(request.id) + "-os",
            apiVersion: "2024-03-02",
          });
          const existing = await Promise.all(
            resources.map((resource) =>
              arm(
                "/providers/" +
                  resource.type +
                  "/" +
                  resource.name +
                  "?api-version=" +
                  resource.apiVersion,
              ),
            ),
          );
          if (existing.some(Boolean))
            throw new AppError(
              "An Azure resource already uses this destination’s generated name. Review the resource group before retrying.",
              409,
              "COMPUTE_OWNERSHIP",
            );
        }
        await arm(path(request.id) + "?" + apiVersion, "PUT", {
          location: request.spec.region,
          tags: {
            "openship-destination": request.id,
            "openship-revision": String(request.revision),
          },
          properties: {
            actionOnUnmanage: {
              resources: "delete",
              resourceGroups: "detach",
              managementGroups: "detach",
            },
            denySettings: { mode: "none" },
            template,
          },
        });
        return { state: "pending", resourceId: groupPath + path(request.id) };
      }
      const name = machineName(request.id);
      const [address, command] = await Promise.all([
        arm<{ properties: { ipAddress?: string } }>(
          `/providers/Microsoft.Network/publicIPAddresses/${name}?api-version=2024-05-01`,
        ),
        arm<{ properties: { instanceView?: { output?: string } } }>(
          `/providers/Microsoft.Compute/virtualMachines/${name}/runCommands/host-identity?api-version=2024-07-01&$expand=instanceView`,
        ),
      ]);
      const hostKey = hostKeyFromBoot(command?.properties.instanceView?.output ?? "");
      const ip = address?.properties.ipAddress;
      return hostKey && ip
        ? { state: "ready", ip, hostKey, resourceId: current.id }
        : { state: "pending", step: "booting", resourceId: current.id };
    },
    async remove(request) {
      const current = await inspect(request.id, request.resourceId);
      if (!current) return { state: "deleted" };
      if (settledStack(current))
        await arm(
          path(request.id) +
            "?" +
            apiVersion +
            "&unmanageAction.Resources=delete&unmanageAction.ResourceGroups=detach&unmanageAction.ManagementGroups=detach",
          "DELETE",
        );
      return { state: "pending", resourceId: current.id };
    },
  };
}
