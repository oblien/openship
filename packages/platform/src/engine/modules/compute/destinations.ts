import { createHash, randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import {
  AppError,
  COMPUTE_PROVIDERS,
  VM_PROVISION_STEPS,
  providesVirtualMachines,
  isComputeOperationActive,
  infrastructureCidr,
  type ComputeAction,
  type VmPowerAction,
  type ComputePortRule,
  type ComputeSpec,
} from "@repo/core";
import { repos, type ComputeDestination } from "@repo/db";
import { assertNativeJobs } from "../../native/execution-policy";
import { ensureSystemJob, hasRecurringSchedule } from "../jobs/job.service";
import {
  machineKeys,
  validateWorkerBundle,
  validateWorkerDomain,
  type WorkerDomain,
} from "@repo/adapters/compute";
import { isPrivateIp } from "@repo/adapters/outbound-target";
import type {
  ComputeDestinationCreateInput,
  ComputeDestinationSummary,
  WorkerBundle,
} from "@repo/contracts";
import type { ProviderDependencies } from "../../../providers";
import type { ExecutionContext } from "../../../context";
import { requireOrganizationAdmin } from "../../lib/organization-authorization";
import { authorization } from "../../lib/authorization";
import { audit, operationAuditContext } from "../../lib/audit-emitter";
import { createProvisionLock, tryWithProvisionLock } from "../../lib/provision-lock";
import { withServerInventoryLock } from "../../lib/server-inventory-lock";
import { deferBackgroundWork } from "../../lib/background-work";
import { decryptSecretField, encryptSecretField } from "../../lib/credential-encryption";
import { detectPublicIp } from "../../lib/server-target";
import { verifyCustomerSshConnection } from "../../lib/customer-ssh";
import { mapWithLimit } from "../../lib/map-with-limit";
import { assertManagementAccess } from "../billing/management.service";
import { resolveCloudAccount } from "../credentials/cloud-account";
import { invalidateRemovedServer } from "../../lib/server-cache";
import { invalidateHostCapacity } from "../../lib/host-capacity";
import { CloudflareApiError } from "../../lib/cloudflare-api";

const lockKey = (id: string) => "compute:destination:" + id;
const publicIPv4 = (ip?: string | null): ip is string => !!ip && isIPv4(ip) && !isPrivateIp(ip);

async function managementAddress(saved?: string): Promise<string> {
  const address = saved || process.env.OPENSHIP_COMPUTE_MANAGEMENT_IP || (await detectPublicIp());
  if (!publicIPv4(address))
    throw new AppError(
      "Set OPENSHIP_COMPUTE_MANAGEMENT_IP to the controller’s public outbound IPv4 address.",
      409,
      "COMPUTE_MANAGEMENT_IP",
    );
  return address;
}
// Before a provider returns a binding the create request may still be in flight.
function canRemove(row: ComputeDestination) {
  return (
    row.action !== "delete" &&
    (row.state === "ready" ||
      row.state === "failed" ||
      (row.state === "creating" && providesVirtualMachines(row.provider) && !!row.resourceId))
  );
}

const summary = (row: ComputeDestination): ComputeDestinationSummary => ({
  id: row.id,
  name: row.name ?? row.id,
  provider: row.provider,
  credentialId: row.credentialId ?? row.sourceCredentialId,
  canRemove: canRemove(row),
  deleting: row.action === "delete" && row.state !== "deleted",
  registeredServerId: row.registeredServerId ?? undefined,
  region: row.spec?.region ?? "",
  size: row.spec?.size ?? "",
  ports: row.spec?.ports ?? [],
  diskGiB: row.spec?.diskGiB ?? 0,
  revision: row.revision,
  state: row.state,
  serverId: row.serverId,
  url: row.url,
  domains: row.domains,
  error: row.error,
  updatedAt: row.updatedAt.toISOString(),
  nextCheckAt: isComputeOperationActive(row.state) ? row.retryAt.toISOString() : undefined,
  ...(providesVirtualMachines(row.provider) &&
    row.action === "create" &&
    row.state !== "ready" &&
    row.state !== "deleted" && {
      provisionStep:
        row.provisionStep ??
        (row.resourceId || row.attempts || row.state === "failed" ? "provisioning" : "queued"),
    }),
  ...(row.resourceId &&
    row.spec &&
    providesVirtualMachines(row.provider) && {
      providerConsoleUrl: COMPUTE_PROVIDERS[row.provider].resourceConsoleUrl(
        row.resourceId,
        row.spec.region,
      ),
    }),
  canPublish:
    row.provider === "cloudflare" &&
    !!row.resourceId &&
    row.action !== "delete" &&
    ["ready", "failed"].includes(row.state),
});
async function accountFor(org: string, credentialId: string | null, region: string) {
  const { provider, capabilities } = await resolveCloudAccount(org, credentialId, region);
  return { provider, api: capabilities.compute };
}
async function authorize(ctx: ExecutionContext) {
  await authorization.authorize(ctx, { resourceType: "server", resourceId: "*", action: "admin" });
  await requireOrganizationAdmin(ctx);
}
async function machineAccount(
  ctx: ExecutionContext,
  input: { credentialId: string; region: string; provider: string },
) {
  await authorize(ctx);
  const { api, provider } = await accountFor(ctx.organizationId, input.credentialId, input.region);
  if (provider !== input.provider)
    throw new AppError("Select a connection for this provider.", 409);
  if (api.kind !== "vm")
    throw new AppError("This connection does not provide virtual machines.", 400);
  return api;
}

async function readMachineInventory(
  ctx: ExecutionContext,
  input: {
    credentialId: string;
    region: string;
    provider: string;
    machineId?: string;
    cursor?: string;
  },
) {
  const api = await machineAccount(ctx, input);
  if (input.machineId && input.cursor)
    throw new AppError("Select a machine or an inventory page.", 400);
  try {
    return await api.inventory(input);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      "Could not read the machine inventory. Check the connection’s read permissions and region, then retry.",
      502,
      "COMPUTE_INVENTORY",
    );
  }
}

export async function verifyDiscoveredHost(
  ctx: ExecutionContext,
  source: { credentialId: string; region: string; provider: string; machineId: string },
  host: string,
) {
  const { machines } = await readMachineInventory(ctx, source);
  if (
    !machines.some(
      (vm) => vm.id === source.machineId && vm.region === source.region && vm.sshHost === host,
    )
  )
    throw new AppError(
      "This address no longer matches the selected machine. Refresh the inventory.",
      409,
    );
}

function auditChange(ctx: ExecutionContext, row: ComputeDestination) {
  audit.recordAsync(operationAuditContext(ctx), {
    eventType: "server:admin",
    resourceType: "server",
    resourceId: row.serverId ?? row.id,
    after: {
      destinationId: row.id,
      provider: row.provider,
      operation: row.action,
      revision: row.revision,
    },
  });
  return row;
}

/** Schedule only after the transaction and its advisory locks have been released. */
function resumeOperation(row: ComputeDestination) {
  if (isComputeOperationActive(row.state))
    void deferBackgroundWork(() => reconcileComputeDestination(row.organizationId, row.id));
  return summary(row);
}

async function requireVmRecovery() {
  assertNativeJobs();
  const job =
    (await repos.job.findByKey("compute:recovery")) ?? (await ensureSystemJob("compute:recovery"));
  if (!hasRecurringSchedule(job))
    throw new AppError(
      "Enable a recurring schedule for Compute destination operations in Jobs before managing a VM.",
      409,
      "COMPUTE_RECOVERY_DISABLED",
    );
}

async function create(ctx: ExecutionContext, input: ComputeDestinationCreateInput) {
  await authorize(ctx);
  const name = input.name.trim();
  if (!name) throw new AppError("Enter a destination name.", 400);
  const hash = createHash("sha256")
    .update(JSON.stringify([input.credentialId, name, input.region, input.size, input.diskGiB]))
    .digest("hex");
  const existing = async () => {
    const row = await repos.computeDestination.byRequest(ctx.organizationId, input.requestId);
    if (row && row.requestHash !== hash)
      throw new AppError("This request was already used for another destination.", 409);
    return row;
  };
  const previous = await existing();
  if (previous) return summary(previous);
  const { api, provider } = await accountFor(ctx.organizationId, input.credentialId, input.region);
  const spec: ComputeSpec = {
    region: input.region,
    size: input.size,
    diskGiB: input.diskGiB,
  };
  let keys: Awaited<ReturnType<typeof machineKeys>> | undefined;
  if (api.kind === "vm") {
    await requireVmRecovery();
    spec.bootstrap = "ssh-only";
    spec.availabilityZone = await api.selectAvailabilityZone?.(spec.size);
    spec.managementIp = await managementAddress();
    keys = await machineKeys();
  } else if (spec.region !== "global" || spec.size !== "worker")
    throw new AppError("Workers use the global region and worker size.", 400);
  const destination = await createProvisionLock(
    `connection:token:${ctx.organizationId}:${input.credentialId}`,
  ).run(() =>
    withServerInventoryLock(ctx.organizationId, async () => {
      await authorize(ctx);
      const duplicate = await existing();
      if (duplicate) return duplicate;
      const current = await accountFor(ctx.organizationId, input.credentialId, input.region);
      if (current.api.account !== api.account)
        throw new AppError("The compute connection changed. Review and retry.", 409);
      if (api.kind === "vm") await assertManagementAccess(ctx.organizationId);
      const row = await repos.computeDestination.create(ctx.userId, {
        id: randomUUID(),
        organizationId: ctx.organizationId,
        credentialId: input.credentialId,
        provider,
        account: api.account,
        name,
        requestId: input.requestId,
        requestHash: hash,
        spec,
        action: "create",
        state: "creating",
        publicKey: keys?.public.trim(),
        privateKeyEnc: encryptSecretField(keys?.private),
      });
      return auditChange(ctx, row);
    }),
  );
  return resumeOperation(destination);
}

type Change =
  | { action: "resize"; size: string; ports?: ComputePortRule[]; refreshManagementIp?: boolean }
  | { action: VmPowerAction | "delete" | "retry" }
  | { action: "publish"; bundle: WorkerBundle }
  | { action: "route"; domain: WorkerDomain };
async function change(
  ctx: ExecutionContext,
  input: { destinationId: string; revision: number },
  change: Change,
) {
  await authorize(ctx);
  const destination = await createProvisionLock(lockKey(input.destinationId)).run(async () => {
    await authorize(ctx);
    const row = await repos.computeDestination.get(ctx.organizationId, input.destinationId);
    if (!row || row.state === "deleted" || !row.spec)
      throw new AppError("Destination not found.", 404);
    if (row.revision !== input.revision)
      throw new AppError(
        "The destination changed. Refresh and review the current state.",
        409,
        "COMPUTE_CHANGED",
      );
    let action: ComputeAction,
      spec = row.spec,
      payload: string | null = null;
    if (change.action === "retry") {
      if (row.state !== "failed") throw new AppError("Only failed operations can be retried.", 409);
      if (row.provisionStep === "cleanup_required" && row.action === "create")
        throw new AppError(
          "Inspect the remaining resources in the provider console before removing this destination.",
          409,
          "COMPUTE_CLEANUP_REQUIRED",
        );
      if (row.provisionStep === "rolling_back" && row.action === "create")
        throw new AppError(
          "The provider rolled back this VM. Start a new creation request.",
          409,
          "COMPUTE_CREATE_ROLLED_BACK",
        );
      action = row.action;
      payload = row.payloadEnc;
    } else {
      if (
        row.state !== "ready" &&
        !(change.action === "delete" && canRemove(row)) &&
        !(
          row.state === "failed" &&
          ((row.serverId &&
            ["resize", "start", "stop"].includes(row.action) &&
            ["resize", "start", "stop"].includes(change.action)) ||
            (row.resourceId &&
              row.action !== "delete" &&
              ["route", "publish"].includes(change.action)))
        )
      )
        throw new AppError("Wait for the current operation to finish.", 409);
      action = change.action;
      if (change.action === "start" || change.action === "stop" || change.action === "resize") {
        if (!providesVirtualMachines(row.provider) || !row.resourceId || !row.serverId)
          throw new AppError("This action requires a managed VM.", 409);
      }
      if (change.action === "resize") {
        const { machine } = await getComputeMachine(ctx, { destinationId: row.id });
        if (machine?.state !== "running")
          throw new AppError(
            "Start the VM before updating its configuration.",
            409,
            "COMPUTE_POWER_STATE",
          );
        const ports = change.ports ?? spec.ports ?? [];
        for (const rule of ports) {
          if (
            (rule.source !== "0.0.0.0/0" && !infrastructureCidr(rule.source)) ||
            ([22, 80, 443].includes(rule.port) && rule.protocol === "tcp")
          )
            throw new AppError(
              "Enter an IPv4 network in CIDR notation. SSH and Edge ports are managed automatically.",
              400,
            );
        }
        if (
          new Set(ports.map((p) => [p.protocol, p.port, p.source].join(":"))).size !== ports.length
        )
          throw new AppError("Remove the duplicate firewall rule.", 400);
        const managementIp = await managementAddress(
          change.refreshManagementIp ? undefined : spec.managementIp,
        );
        if (
          machine.size === change.size &&
          row.state === "ready" &&
          spec.size === change.size &&
          spec.managementIp === managementIp &&
          JSON.stringify(ports) === JSON.stringify(spec.ports ?? [])
        )
          return row;
        spec = { ...spec, size: change.size, ports, managementIp };
      }
      if (change.action === "publish" || change.action === "route") {
        if (row.provider !== "cloudflare")
          throw new AppError("This operation requires a Workers destination.", 400);
        if (change.action === "publish") validateWorkerBundle(change.bundle);
        else validateWorkerDomain(change.domain);
        payload = encryptSecretField(
          JSON.stringify(change.action === "publish" ? change.bundle : change.domain),
        );
      }
    }
    if (providesVirtualMachines(row.provider)) await requireVmRecovery();
    return withServerInventoryLock(ctx.organizationId, async () => {
      if (
        row.provider !== "cloudflare" &&
        (action === "create" || action === "resize" || action === "start")
      ) {
        await assertManagementAccess(ctx.organizationId, row.serverId ?? row.id);
      }
      if (action === "delete") {
        if (
          row.domains.length ||
          (row.serverId &&
            (await repos.project.listActiveByServer(ctx.organizationId, row.serverId)).length)
        )
          throw new AppError(
            "Move the projects and detach the domains using this destination first.",
            409,
            "COMPUTE_IN_USE",
          );
      }
      const updated = await repos.computeDestination.request(
        ctx.userId,
        row,
        action,
        spec,
        payload,
      );
      if (action === "delete" && row.serverId)
        await invalidateRemovedServer(ctx.organizationId, row.serverId);
      return auditChange(ctx, updated);
    });
  });
  return resumeOperation(destination);
}

export async function reconcileComputeDestination(org: string, id: string) {
  return tryWithProvisionLock(lockKey(id), async () => {
    const row = await repos.computeDestination.get(org, id);
    if (!row || !row.spec || !isComputeOperationActive(row.state) || row.retryAt > new Date())
      return;
    const attempts = row.attempts + 1;
    const delayMs = Math.min(attempts <= 12 ? 15_000 : 60_000, attempts * 5_000);
    const nextCheck = () => ({ attempts, retryAt: new Date(Date.now() + delayMs) });
    const creatingVm = row.action === "create" && providesVirtualMachines(row.provider);
    let step = row.provisionStep;
    try {
      if (creatingVm && !step)
        await repos.computeDestination.progress(row, { provisionStep: "provisioning" });
      const { provider, api } = await accountFor(org, row.credentialId, row.spec.region);
      if (provider !== row.provider || api.account !== row.account)
        throw new AppError("The bound provider account changed.", 409, "COMPUTE_OWNERSHIP");
      if (api.kind === "worker") {
        let url = row.url,
          domains = row.domains;
        const payload = () => JSON.parse(decryptSecretField(row.payloadEnc) ?? "null");
        if (row.action === "delete") {
          await api.remove(id);
          await repos.computeDestination.deleted(row);
          return;
        }
        let resource = row.resourceId;
        if (row.action === "create") resource = await api.ensure(id);
        if (row.action === "publish") url = await api.publish(id, payload(), row.revision);
        if (row.action === "route") {
          const domain: WorkerDomain = payload();
          domains = await createProvisionLock(
            "compute:worker-domain:" + api.account + ":" + domain.hostname,
          ).run(() => api.route(id, domain));
        }
        if (!resource) throw new AppError("The Worker destination has no resource binding.", 409);
        return await repos.computeDestination.ready(row, resource, undefined, { url, domains });
      }
      if (row.action === "start" || row.action === "stop") {
        if (!row.resourceId || !row.serverId)
          throw new AppError(
            "The managed VM has no resource binding.",
            409,
            "COMPUTE_RESOURCE_MISSING",
          );
        if (await api.reconcilePower(id, row.resourceId, row.action, row.revision)) {
          await invalidateHostCapacity(org, row.serverId);
          return await repos.computeDestination.ready(row, row.resourceId);
        }
        if (row.attempts >= 89)
          throw new AppError(
            "The provider has not confirmed the power change. Check the VM and retry.",
            409,
            "COMPUTE_POWER_TIMEOUT",
          );
        return await repos.computeDestination.progress(row, { ...nextCheck(), error: null });
      }
      const server = row.serverId
        ? await repos.server.getInOrganization(row.serverId, org)
        : undefined;
      const request = {
        id,
        revision: row.revision,
        spec: row.spec,
        resourceId: row.resourceId,
        publicKey: row.publicKey!,
        existingHostKey: server?.sshHostKey ?? undefined,
      };
      const observed =
        row.action === "delete" ? await api.remove(request) : await api.ensure(request);
      if (observed.state === "deleted") return await repos.computeDestination.deleted(row);
      if (observed.state === "ready") {
        if (creatingVm && step !== "connecting") {
          step = "connecting";
          await repos.computeDestination.progress(row, {
            provisionStep: step,
            resourceId: observed.resourceId,
          });
        }
        if (row.action === "resize") {
          const vm = await api.readMachine(row.id, observed.resourceId);
          if (!vm || vm.size !== row.spec.size)
            throw new AppError(
              "The provider has not confirmed the requested machine size. Check the VM configuration.",
              503,
              "COMPUTE_SIZE_UNCONFIRMED",
            );
        }
        if (!publicIPv4(observed.ip))
          throw new AppError(
            "The provider returned an invalid public management address.",
            409,
            "COMPUTE_UNSAFE_ADDRESS",
          );
        if (server && (server.sshHost !== observed.ip || server.sshHostKey !== observed.hostKey))
          throw new AppError("Machine identity changed.", 409, "COMPUTE_HOST_CHANGED");
        await verifyCustomerSshConnection(
          {
            sshHost: observed.ip,
            sshUser: "root",
            sshAuthMethod: "key",
            sshPrivateKey: server?.sshPrivateKey ?? row.privateKeyEnc,
          },
          "deployment",
          observed.hostKey,
        );
        if (server) await invalidateHostCapacity(org, server.id);
        return await repos.computeDestination.ready(row, observed.resourceId, {
          ip: observed.ip,
          hostKey: observed.hostKey,
        });
      }
      const timedOut = observed.state === "pending" && row.attempts >= 89;
      const stalledRollback = timedOut && observed.step === "rolling_back";
      if (
        creatingVm &&
        observed.step &&
        (!step || VM_PROVISION_STEPS.indexOf(observed.step) >= VM_PROVISION_STEPS.indexOf(step))
      )
        step = stalledRollback ? "cleanup_required" : observed.step;
      await repos.computeDestination.progress(row, {
        ...nextCheck(),
        ...(creatingVm && step && { provisionStep: step }),
        resourceId: observed.resourceId ?? row.resourceId,
        ...(observed.state === "failed" || timedOut ? { state: "failed" } : {}),
        error:
          observed.error ??
          (timedOut
            ? row.action === "delete"
              ? "Provider deletion is unconfirmed. Inspect the resource in your account and retry cleanup."
              : "Provisioning timed out. Inspect the resource in your provider account, then retry or remove it."
            : null),
      });
    } catch (error) {
      // diagnostics-ignore: Persist the sanitized provider failure on this operation or schedule its next retry.
      const known = error instanceof AppError && error.code?.startsWith("COMPUTE_");
      const awsStatus =
        error && typeof error === "object" && "$metadata" in error
          ? (error.$metadata as { httpStatusCode?: number } | undefined)?.httpStatusCode
          : undefined;
      const status =
        error instanceof CloudflareApiError
          ? error.providerStatus
          : known
            ? error.statusCode
            : awsStatus;
      const providerDenied =
        status !== undefined &&
        [400, 401, 403, 413, 422].includes(status) &&
        !(
          error instanceof Error &&
          /Throttl|LimitExceeded|AlreadyExists|OperationInProgress/i.test(error.name)
        );
      const terminal =
        (known && error.statusCode < 500 && error.statusCode !== 429) ||
        providerDenied ||
        row.attempts >= 89;
      // Provider error bodies, boot logs, uploaded modules and account credentials are never persisted or returned.
      const message = known
        ? error.message
        : step === "connecting" && row.attempts >= 89
          ? "OpenShip could not verify SSH access to the new VM. Check that port 22 allows the controller’s outbound IP, then retry."
          : `${COMPUTE_PROVIDERS[row.provider].label} could not complete this operation. Check account permissions, quota and provider events, then retry.`;
      await repos.computeDestination.progress(row, {
        ...nextCheck(),
        ...(terminal
          ? {
              state: "failed",
              error: message,
              ...(step === "rolling_back" && {
                provisionStep: "cleanup_required" as const,
              }),
            }
          : {
              error:
                step === "connecting"
                  ? "SSH is not ready yet. OpenShip will check the connection again."
                  : "The provider check could not finish. OpenShip will check again automatically.",
            }),
      });
    }
  });
}

export async function runComputeRecovery() {
  const due = await repos.computeDestination.due(new Date());
  await mapWithLimit(due, 4, (row) => reconcileComputeDestination(row.organizationId, row.id));
  return { inspected: due.length };
}
async function getComputeMachine(
  ctx: ExecutionContext,
  { destinationId }: { destinationId: string },
) {
  await authorize(ctx);
  const row = await repos.computeDestination.get(ctx.organizationId, destinationId);
  if (
    !row ||
    !row.spec ||
    row.state === "deleted" ||
    !row.resourceId ||
    !providesVirtualMachines(row.provider)
  )
    throw new AppError("Managed VM unavailable in this workspace.", 404);
  const { provider, api } = await accountFor(ctx.organizationId, row.credentialId, row.spec.region);
  if (provider !== row.provider || api.account !== row.account || api.kind !== "vm")
    throw new AppError("The compute connection no longer owns this VM.", 409, "COMPUTE_OWNERSHIP");
  try {
    return { machine: await api.readMachine(row.id, row.resourceId) };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      "Could not read the VM from the provider. Check the connection and retry.",
      502,
      "COMPUTE_INVENTORY",
    );
  }
}

export const computeOperations = {
  estimateComputeDestination: async (ctx, input) => {
    const api = await machineAccount(ctx, input);
    if (!api.estimate) throw new AppError("Use the provider pricing calculator for this VM.", 422, "COMPUTE_PRICE_UNAVAILABLE");
    try {
      return await api.estimate(input.region, input.size, input.diskGiB);
    } catch {
      throw new AppError(
        "Regional pricing is unavailable for this configuration.",
        502,
        "COMPUTE_PRICE_UNAVAILABLE",
      );
    }
  },
  listComputeSizes: async (ctx, input) => {
    const api = await machineAccount(ctx, input);
    try {
      return await api.sizes(input.region);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        "Could not load the regional VM sizes from the provider.",
        502,
        "COMPUTE_SIZE_CATALOG",
      );
    }
  },
  getComputeMachine,
  listComputeMachines: readMachineInventory,
  listComputeDestinations: async (ctx, input) => {
    await requireOrganizationAdmin(ctx);
    return (
      await repos.computeDestination.list(ctx.organizationId, input?.history === "include", input)
    ).map(summary);
  },
  createComputeDestination: create,
  setComputePower: (ctx, input) => change(ctx, input, { action: input.power }),
  resizeComputeDestination: (ctx, input) =>
    change(ctx, input, {
      action: "resize",
      size: input.size,
      ports: input.ports,
      refreshManagementIp: input.refreshManagementIp,
    }),
  retryComputeDestination: (ctx, input) => change(ctx, input, { action: "retry" }),
  removeComputeDestination: (ctx, input) => change(ctx, input, { action: "delete" }),
  publishComputeWorker: (ctx, input) =>
    change(ctx, input, { action: "publish", bundle: input.bundle }),
  setComputeWorkerDomain: (ctx, input) =>
    change(ctx, input, {
      action: "route",
      domain: { hostname: input.hostname, zoneId: input.zoneId, enabled: input.enabled },
    }),
} satisfies Pick<
  ProviderDependencies,
  keyof typeof import("@repo/contracts").ComputeDestinationOperations
>;
