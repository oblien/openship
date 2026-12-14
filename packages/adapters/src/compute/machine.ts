import ssh2 from "ssh2";
import { legacyDockerBootCommand } from "../system/environment-ops";
import {
  AppError,
  type ComputeSpec,
  vmPowerActions,
  type VmComputeProvider,
  type VmPowerAction,
  type VmProvisionStep,
} from "@repo/core";
import type {
  ManagedMachine,
  ComputeMachineSize,
  ComputePriceEstimate,
  MachineInventoryPage,
  MachineInventorySelection,
} from "@repo/contracts";

export interface MachineRequest {
  id: string;
  revision: number;
  spec: ComputeSpec;
  publicKey: string;
  existingHostKey?: string;
  resourceId: string | null;
}
type ProviderStep = Exclude<VmProvisionStep, "queued" | "connecting">;
export type MachineObservation =
  | { state: "pending"; resourceId?: string; step?: ProviderStep; error?: string }
  | { state: "failed"; resourceId: string; step?: ProviderStep; error: string }
  | { state: "ready"; resourceId: string; ip: string; hostKey: string }
  | { state: "deleted" };

/** VM providers hand a verified Linux host to the ordinary OpenShip server setup. */
export interface MachineProvider {
  account: string;
  verify(): Promise<void>;
  /** Read the instance identified by this destination’s provider binding. */
  readMachine(destinationId: string, boundResourceId: string): Promise<ManagedMachine | null>;
  reconcilePower(id: string, bound: string, action: VmPowerAction, revision: number): Promise<boolean>;
  /** Selecting an existing machine never adopts its cloud resources. */
  inventory(query: MachineInventorySelection): Promise<MachineInventoryPage>;
  estimate?(region: string, size: string, diskGiB: number): Promise<ComputePriceEstimate>;
  sizes(region: string): Promise<ComputeMachineSize[]>;
  /** Providers with zonal instance offerings resolve placement before the operation is accepted. */
  selectAvailabilityZone?(size: string): Promise<string>;
  ensure(request: MachineRequest): Promise<MachineObservation>;
  remove(request: MachineRequest): Promise<MachineObservation>;
}

/** Re-observe on every worker pass, including after a lost response or process restart. */
export function machinePower(
  provider: VmComputeProvider,
  read: MachineProvider["readMachine"],
  submit: (machineId: string, action: VmPowerAction) => Promise<void>,
): MachineProvider["reconcilePower"] {
  return async (id, bound, action) => {
    const vm = await read(id, bound);
    if (!vm) throw new AppError("The bound VM no longer exists.", 409, "COMPUTE_RESOURCE_MISSING");
    const target =
      action === "start" ? "running" : provider === "azure" ? "deallocated" : "stopped";
    if (vm.state === target) return true;
    if (vmPowerActions(provider, vm.state).includes(action)) await submit(vm.id, action);
    return false;
  };
}

export function machineName(id: string) {
  if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
    throw new AppError("Invalid compute destination ID", 400);
  return "os-" + id.replaceAll("-", "");
}

export function machineKeys() {
  // Azure's Linux VM API accepts RSA OpenSSH authorized keys.
  return new Promise<{ public: string; private: string }>((resolve, reject) =>
    ssh2.utils.generateKeyPair("rsa", { bits: 3072, comment: "openship" }, (error, pair) =>
      error ? reject(error) : resolve(pair),
    ),
  );
}

export function hostKeyFromBoot(output: string): string | undefined {
  const data = output.match(/(?:^|\s)OPENSHIP_SSH_HOST_KEY=(ssh-ed25519 [A-Za-z0-9+/=]+)/m)?.[1];
  if (!data) return;
  const key = ssh2.utils.parseKey(data);
  if (key instanceof Error || Array.isArray(key) || key.type !== "ssh-ed25519") return;
  return key.getPublicSSH().toString("base64");
}

/** Only the client PUBLIC key is delivered through cloud-init. The guest creates its own host key. */
export function machineBootstrap({ publicKey, spec }: Pick<MachineRequest, "publicKey" | "spec">) {
  if (!/^ssh-rsa [A-Za-z0-9+/=]+ openship$/.test(publicKey.trim()))
    throw new Error("Invalid provisioning public key");
  // Updates resubmit the template. Keep legacy VM user data byte-for-byte identical.
  const legacy = spec.bootstrap === undefined;
  return [
    "#cloud-config",
    "disable_root: false",
    "ssh_pwauth: false",
    ...(legacy
      ? ["package_update: true", "packages: [docker.io, docker-compose-v2, git, ca-certificates]"]
      : []),
    "runcmd:",
    "  - |",
    "    set -eu",
    "    install -d -m 700 /root/.ssh",
    "    touch /root/.ssh/authorized_keys",
    `    printf '%s\\n' '${publicKey.trim()}' >> /root/.ssh/authorized_keys`,
    "    chmod 600 /root/.ssh/authorized_keys",
    ...(legacy
      ? [
          `    ${legacyDockerBootCommand}`,
          "    docker info >/dev/null",
          "    docker compose version >/dev/null",
        ]
      : []),
    "    printf 'OPENSHIP_SSH_HOST_KEY=%s\\n' \"$(cat /etc/ssh/ssh_host_ed25519_key.pub)\" >/dev/console",
    "    touch /var/lib/cloud/openship-ready",
    "",
  ].join("\n");
}
