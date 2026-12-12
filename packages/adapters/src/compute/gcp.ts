import { AppError, COMPUTE_PROVIDERS, vmPowerActions } from "@repo/core";
import {
  checkGoogleOperation,
  googleProject,
  gcpName,
  type GoogleProjectOptions,
} from "./gcp-account";
import { googleCatalog, lastSegment, type GoogleVm } from "./gcp-catalog";
import {
  googleFirewalls,
  googleOperations,
  googleResources,
  ownershipError,
} from "./gcp-resources";
import {
  hostKeyFromBoot,
  machineBootstrap,
  machineName,
  type MachineProvider,
  type MachineRequest,
  type MachineObservation,
} from "./machine";

const linuxImage = "projects/ubuntu-os-cloud/global/images/family/ubuntu-2404-lts-amd64";
type Instance = GoogleVm & { description: string };
const powerState = (status: string) => (status === "TERMINATED" ? "stopped" : status.toLowerCase());

export function googleMachineProvider(options: GoogleProjectOptions): MachineProvider {
  const api = googleProject(options);
  const { project, region } = options;
  const catalog = googleCatalog(api, region);
  const regional = "regions/" + region;
  function scope(dest: string, zone?: string) {
    if (!zone || !gcpName.test(zone) || zone.slice(0, -2) !== region) ownershipError();
    const name = machineName(dest);
    const path = `zones/${zone}/instances/${name}`;
    return { name, path, zone, ref: `projects/${project}/${path}` };
  }
  function decode(dest: string, bound: string) {
    const [ref, numericId] = bound.split("#");
    const vm = scope(dest, ref.split("/")[3]);
    if (!/^\d+$/.test(numericId) || bound !== vm.ref + "#" + numericId) ownershipError();
    return vm;
  }
  // A network binding lets the user cancel while the VM and its boot disk are still pending.
  function networkRef(id: string) {
    return `projects/${project}/global/networks/${machineName(id)}#`;
  }
  function isNetworkBinding(id: string, bound: string | null) {
    const prefix = networkRef(id);
    return Boolean(bound?.startsWith(prefix) && /^\d+$/.test(bound.slice(prefix.length)));
  }
  async function instance(dest: string, path: string, bound: string | null) {
    const vm = await api.request<Instance>(path);
    if (
      vm &&
      (vm.name !== machineName(dest) ||
        vm.labels?.["openship-destination"] !== dest ||
        vm.description !== "openship-destination/" + dest ||
        !/^\d+$/.test(vm.id) ||
        (bound && bound !== `projects/${project}/${path}#${vm.id}`))
    )
      ownershipError();
    return vm;
  }
  async function readProject() {
    const p = await api.request<{
      name: string;
      commonInstanceMetadata?: { items?: { key: string; value: string }[] };
    }>("");
    if (!p || p.name !== project)
      throw new AppError(
        "Check the project ID and enable the Compute Engine API.",
        400,
        "COMPUTE_GCP_PROJECT",
      );
    return p;
  }
  async function checkSshAccess() {
    const p = await readProject();
    if (
      p.commonInstanceMetadata?.items?.some(
        (i) => i.key.toLowerCase() === "enable-oslogin" && i.value.toLowerCase() === "true",
      )
    )
      throw new AppError(
        "This project uses OS Login. OpenShip's managed VM connection requires an SSH-key-enabled project.",
        409,
        "COMPUTE_GCP_OS_LOGIN",
      );
  }
  async function ensure(request: MachineRequest): Promise<MachineObservation> {
    const vm = scope(request.id, request.spec.availabilityZone);
    const networkBound = isNetworkBinding(request.id, request.resourceId);
    if (
      request.resourceId &&
      !networkBound &&
      decode(request.id, request.resourceId).ref !== vm.ref
    )
      ownershipError();
    const ops = await googleOperations(api, request.id);
    const r = googleResources(api, request.id, request.revision, ops);
    if (networkBound) {
      const network = await r.owned("global/networks/" + vm.name);
      if (!network || networkRef(request.id) + network.id !== request.resourceId) ownershipError();
    }
    const current = await instance(request.id, vm.path, networkBound ? null : request.resourceId);
    if (current && !request.existingHostKey) {
      // A VM may be visible before its asynchronous insert finishes.
      checkGoogleOperation(
        ops.find((op) => op.operationType === "insert" && op.targetId === current.id && op.error),
      );
    }
    if (!current && request.resourceId && !networkBound)
      throw new AppError(
        "The bound Compute Engine VM was removed.",
        409,
        "COMPUTE_RESOURCE_MISSING",
      );
    let bound = current ? vm.ref + "#" + current.id : (request.resourceId ?? undefined);
    const pending = (step: "allocating" | "booting" | "provisioning"): MachineObservation => ({
      state: "pending",
      resourceId: bound,
      step,
    });
    if (ops.some((op) => op.status !== "DONE"))
      return pending(current ? "booting" : "provisioning");
    if (!current) {
      const network = r.ref("global/networks/" + vm.name);
      const vpc = await r.ensure("global/networks", vm.name, { autoCreateSubnetworks: false });
      if (!vpc) return pending("provisioning");
      if (!/^\d+$/.test(vpc.id)) ownershipError();
      bound = networkRef(request.id) + vpc.id;
      const subnet = await r.ensure(regional + "/subnetworks", vm.name, {
        network,
        ipCidrRange: "10.81.0.0/24",
      });
      const firewallReady = await googleFirewalls(api, r, request.spec);
      const address = await r.ensure<{
        name: string;
        description: string;
        id: string;
        address: string;
      }>(regional + "/addresses", vm.name, { addressType: "EXTERNAL", networkTier: "PREMIUM" });
      if (!subnet || !firewallReady || !address?.address) return pending("provisioning");
      if (await api.request(`zones/${vm.zone}/disks/${vm.name}`)) ownershipError();
      await r.mutate("zones/" + vm.zone + "/instances", "POST", {
        name: vm.name,
        description: r.description,
        labels: { "openship-destination": request.id },
        machineType: `zones/${vm.zone}/machineTypes/${request.spec.size}`,
        tags: { items: [vm.name] },
        serviceAccounts: [],
        disks: [
          {
            boot: true,
            autoDelete: true,
            initializeParams: {
              diskName: vm.name,
              sourceImage: linuxImage,
              diskType: `zones/${vm.zone}/diskTypes/pd-balanced`,
              diskSizeGb: String(request.spec.diskGiB),
              labels: { "openship-destination": request.id },
            },
          },
        ],
        networkInterfaces: [
          {
            subnetwork: r.ref(regional + "/subnetworks/" + vm.name),
            accessConfigs: [
              {
                name: "External NAT",
                type: "ONE_TO_ONE_NAT",
                natIP: address.address,
                networkTier: "PREMIUM",
              },
            ],
          },
        ],
        metadata: {
          items: [
            { key: "block-project-ssh-keys", value: "TRUE" },
            { key: "user-data", value: machineBootstrap(request) },
          ],
        },
      });
      return pending("allocating");
    }
    if (request.existingHostKey) {
      if (!(await googleFirewalls(api, r, request.spec))) return pending("provisioning");
      if (lastSegment(current.machineType) !== request.spec.size) {
        if (!(await catalog.supportsSize(vm.zone, request.spec.size)))
          throw new AppError("This size is unavailable in the VM's zone.", 400, "COMPUTE_GCP_SIZE");
        if (current.status === "RUNNING") {
          await r.mutate(vm.path + "/stop", "POST");
        } else if (current.status === "TERMINATED") {
          await r.mutate(vm.path + "/setMachineType", "POST", {
            machineType: `zones/${vm.zone}/machineTypes/${request.spec.size}`,
          });
        }
        return pending("allocating");
      }
      if (current.status === "TERMINATED") await r.mutate(vm.path + "/start", "POST");
    }
    if (current.status !== "RUNNING") return pending("booting");
    const ip = current.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP;
    const hostKey =
      request.existingHostKey ??
      hostKeyFromBoot(
        (await api.request<{ contents: string }>(vm.path + "/serialPort"))?.contents ?? "",
      );
    return ip && hostKey ? { state: "ready", resourceId: bound!, ip, hostKey } : pending("booting");
  }
  return {
    account: project,
    verify: async () => {
      await readProject();
      if (options.administratorAccess !== undefined) await api.verifyOwner(options.administratorAccess);
    },
    sizes: catalog.sizes,
    inventory: catalog.inventory,
    async selectAvailabilityZone(size) {
      await checkSshAccess();
      return catalog.selectAvailabilityZone(size);
    },
    ensure,
    async readMachine(id, bound) {
      if (isNetworkBinding(id, bound)) return null;
      const vm = await instance(id, decode(id, bound).path, bound);
      return vm
        ? {
            id: vm.id,
            size: lastSegment(vm.machineType),
            state: powerState(vm.status),
            consoleUrl: COMPUTE_PROVIDERS.gcp.resourceConsoleUrl(bound),
          }
        : null;
    },
    async reconcilePower(id, bound, action, revision) {
      const { path } = decode(id, bound);
      const ops = await googleOperations(api, id);
      const vm = await instance(id, path, bound);
      if (!vm)
        throw new AppError(
          "The bound Compute Engine VM was removed.",
          409,
          "COMPUTE_RESOURCE_MISSING",
        );
      if (ops.some((op) => op.status !== "DONE")) return false;
      const state = powerState(vm.status);
      if (state === (action === "start" ? "running" : "stopped")) return true;
      if (vmPowerActions("gcp", state).includes(action))
        await googleResources(api, id, revision, ops).mutate(path + "/" + action, "POST");
      return false;
    },
    async remove(request) {
      const vm = scope(request.id, request.spec.availabilityZone);
      const networkBound = isNetworkBinding(request.id, request.resourceId);
      if (
        request.resourceId &&
        !networkBound &&
        decode(request.id, request.resourceId).ref !== vm.ref
      )
        ownershipError();
      const ops = await googleOperations(api, request.id);
      const pending = { state: "pending" as const };
      if (ops.some((op) => op.status !== "DONE")) return pending;
      const r = googleResources(api, request.id, request.revision, ops);
      if (networkBound) {
        const network = await r.owned("global/networks/" + vm.name);
        if (network && networkRef(request.id) + network.id !== request.resourceId) ownershipError();
      }
      if (await instance(request.id, vm.path, networkBound ? null : request.resourceId)) {
        await r.mutate(vm.path, "DELETE");
        return pending;
      }
      const diskPath = `zones/${vm.zone}/disks/${vm.name}`;
      const disk = await api.request<{ labels?: Record<string, string>; users?: string[] }>(
        diskPath,
      );
      if (disk?.labels?.["openship-destination"] === request.id) {
        if (disk.users?.length) ownershipError();
        await r.mutate(diskPath, "DELETE");
        return pending;
      }
      if (!(await googleFirewalls(api, r))) return pending;
      for (const path of [
        regional + "/addresses/",
        regional + "/subnetworks/",
        "global/networks/",
      ]) {
        if (await r.owned(path + vm.name)) {
          await r.mutate(path + vm.name, "DELETE");
          return pending;
        }
      }
      return { state: "deleted" };
    },
  };
}
