import { isIPv6 } from "node:net";
import type { Oblien } from "@repo/adapters";
import { AppError, mailHostname } from "@repo/core";
import { dedicatedVmNamespace } from "@repo/core/managed-mail";
import { repos } from "@repo/db";
import { z } from "zod";
import { createProvisionLock, tryWithProvisionLock } from "../../lib/provision-lock";
import { env } from "../../config/env";
import { temporarySshConnection } from "../../lib/oblien-ssh";
import { getOblienClient } from "../../lib/oblien-client";
import { resolveDnsProvider } from "../dns/registry";
import { dedicatedCoverage, orderLock } from "./dedicated";
import { customerOwnsWebmail } from "./dedicated-contract";
import type { MailEngine } from "./service";
import {
  listDedicatedWorkerServers,
  parseDedicatedMailFleet,
  connectDedicatedWorkerServer,
  type DedicatedMailFleet,
} from "./dedicated-worker";

type Service = NonNullable<Awaited<ReturnType<typeof repos.managedMail.service>>>;
type VmNetwork = ReturnType<Oblien["vm"]>["network"];
type PublicIPv6 = Awaited<ReturnType<VmNetwork["getPublicIPv6"]>>;

const mailPorts = [25, 80, 443, 465, 587, 993];

function missingMailPorts(state: PublicIPv6) {
  if (state.tcp_allow_all) return [];
  return mailPorts.filter(port => !state.tcp_ports.includes(port) &&
    !state.tcp_port_ranges?.some(({ start, end }) => start <= port && port <= end));
}

async function dedicatedMailAddress(network: VmNetwork) {
  let state = await network.getPublicIPv6();
  if (!state.supported)
    throw new AppError("This node requires an operator-routed mail worker.", 503);

  const missing = missingMailPorts(state);
  if (missing.length) {
    const firewall = await network.getFirewall();
    if (firewall.revision !== state.revision) return;
    const saved = await network.setFirewall({
      expected_revision: firewall.revision,
      private_ports: firewall.private_ports,
      public_tcp_ports: [...firewall.public_tcp_ports, ...missing],
    });
    state = await network.getPublicIPv6();
    if (state.revision !== saved.revision || missingMailPorts(state).length) return;
  }
  // The provider may save the rules even when applying them on the node fails.
  // A later provisioning pass must retry activation using the current revision.
  if (!state.enabled || !state.active) {
    state = await network.setPublicIPv6({ enabled: true, expected_revision: state.revision });
  }
  if (state.active && state.enabled && state.address && isIPv6(state.address) && !missingMailPorts(state).length)
    return state.address;
}

export function dedicatedFleet() {
  return parseDedicatedMailFleet(env.OPENSHIP_MAIL_DEDICATED_FLEET);
}

export function enrolledMailEngine(row: Service, fleet = dedicatedFleet()): MailEngine | undefined {
  if (
    !fleet ||
    !row.cloudServerId ||
    !row.order?.worker ||
    row.order.worker.origin !== fleet.origin
  )
    return;
  const customerDns = row.order.worker.customerDns;
  const domain = row.order.worker.technicalDomain ?? (customerDns ? customerDns.domain : row.hostname?.replace(/^mail\./, "") ??
    (fleet.dns ? row.id + "." + fleet.dns.domain : undefined));
  if (!domain) return;
  const hostname = mailHostname(domain);
  const expiry = row.order.worker.sshExpiresAt;
  return {
    ...(expiry && { dedicatedServiceId: row.id, ensureInstallerAccess: installerAccess(row, fleet, expiry) }),
    origin: fleet.origin,
    token: fleet.token,
    serverId: row.order.worker.id,
    hostname,
    // Existing worker-owned installations keep their original login address.
    webmailUrl: customerOwnsWebmail(row.order) ? null : "https://webmail." + domain,
    customerDomain: customerDns?.domain,
    customerIpv6: customerDns?.ipv6,
    placement: "dedicated",
    prepare: true,
    providerVmId: row.cloudServerId,
    mailboxStorageMB: row.order.storageGB * 1024,
  };
}

/** Operator DNS is confined to this service's technical domain. Customer DNS uses the normal domain flow. */
export async function publishDedicatedDkim(engine: MailEngine, record: unknown) {
  const fleet = dedicatedFleet();
  if (!fleet || !fleet.dns || engine.customerDomain || engine.origin !== fleet.origin || !engine.providerVmId) return;
  const domain = engine.hostname.replace(/^mail\./, "");
  if (!domain.endsWith("." + fleet.dns.domain)) return;
  const key = z
    .object({
      type: z.literal("TXT"),
      name: z.literal("dkim._domainkey." + domain),
      value: z.string().min(1).max(8192),
    })
    .parse(record);
  await resolveDnsProvider(fleet.dns.provider).upsertRecord(
    { apiToken: fleet.dns.token },
    fleet.dns.zoneId,
    { type: "TXT", name: key.name, content: key.value },
  );
}

async function fundedMailVm(row: Service) {
  if (!row.organizationId || !row.order || row.orderState !== "funded" || !row.cloudServerId ||
      !row.billingNamespace || !(await dedicatedCoverage(row))) return;
  const client = getOblienClient();
  const owned = await client.vms.get(row.cloudServerId);
  if (owned.id !== row.cloudServerId || owned.namespace !== dedicatedVmNamespace(row.order, row.billingNamespace) ||
      (!row.order.reservedGrant && owned.slug !== row.billingNamespace))
    throw new AppError("The mail VM identity could not be verified.", 409);
  return { client, owned, vm: client.vm(owned.id) };
}

const leaseKey = (row: Service) => "managed-mail:ssh-lease:" + row.id;

function installerAccess(row: Service, fleet: DedicatedMailFleet, initialExpiry: string) {
  const lock = createProvisionLock(leaseKey(row));
  let expiry = initialExpiry;
  return async (signal: AbortSignal, failedLease?: string) => {
    if (!failedLease && Date.parse(expiry) > Date.now()) return expiry;
    // Compare the lease each request used. A concurrent replacement can expire sooner.
    const due = (current: string) => current === failedLease || Date.parse(current) <= Date.now();
    expiry = await lock.run(() => renewWorkerLease(row, fleet, due, signal), signal);
    return expiry;
  };
}

/** Scheduled maintenance skips busy services and renews tickets nearing expiry. */
export function renewDedicatedWorkerAccess(row: Service, fleet: DedicatedMailFleet, before: Date) {
  return tryWithProvisionLock(leaseKey(row), () =>
    renewWorkerLease(row, fleet, current => Date.parse(current) <= before.getTime()));
}

async function renewWorkerLease(
  row: Service,
  fleet: DedicatedMailFleet,
  due: (current: string) => boolean,
  signal?: AbortSignal,
) {
  const org = row.organizationId;
  const assigned = row.order?.worker;
  if (!org || !assigned?.sshExpiresAt) throw new AppError("Dedicated worker access is unavailable.", 409);
  signal?.throwIfAborted();
  const latest = await repos.managedMail.service(org, row.id);
  const worker = latest?.order?.worker;
  if (!latest || latest.orderState !== "funded" || latest.cloudServerId !== row.cloudServerId ||
      !worker?.sshExpiresAt || worker.id !== assigned.id || worker.origin !== fleet.origin)
    throw new AppError("The dedicated VM assignment has changed.", 409);
  if (!due(worker.sshExpiresAt)) return worker.sshExpiresAt;
  const target = await fundedMailVm(latest);
  if (!target) throw new AppError("The dedicated mail VM is no longer covered.", 409);
  signal?.throwIfAborted();
  const ticket = await temporarySshConnection(target.vm.ssh);
  // The gateway may return the current ticket until it expires. Keep live connections in that case.
  const expiry = Date.parse(worker.sshExpiresAt);
  if (ticket.ssh.username === target.owned.id && Date.parse(ticket.expires_at) === expiry && expiry > Date.now())
    return worker.sshExpiresAt;
  // Once a worker update starts, keep the lock through recording the matching expiry.
  signal?.throwIfAborted();
  const renewed = await connectDedicatedWorkerServer(fleet, row.id, target.owned.id, ticket, worker.id);
  if (!await repos.managedMail.recordWorkerSshExpiry(org, row.id, target.owned.id, worker, renewed.expiresAt))
    throw new AppError("The dedicated VM assignment changed during renewal.", 409);
  return renewed.expiresAt;
}

export async function enrollDedicatedVm(row: Service, fleet: DedicatedMailFleet) {
  if (row.order?.worker || !row.organizationId) return;
  const target = await fundedMailVm(row);
  if (!target) return;
  const { client, owned, vm } = target;
  if ((owned.provisioning as { state?: string } | undefined)?.state === "failed") {
    await client.vms.retryCreation(owned.id);
    return;
  }
  const address = await dedicatedMailAddress(vm.network);
  if (!address) return;
  const servers = await listDedicatedWorkerServers(fleet);
  const existing = servers.find(server => server.name === row.id);
  // A newly funded Docker VM can be ready before the provider runtime has been initialized.
  if (!existing && !(await vm.apiAccess.status()).enabled && !(await vm.apiAccess.enable()).enabled)
    throw new AppError("The dedicated VM runtime is not ready for installer access.", 503);
  const status = await vm.ssh.status();
  if (!status.ssh_enabled) await vm.ssh.enable({ path: "gateway" });
  let workerId: string;
  let sshExpiresAt: string | undefined;
  if (existing?.sshJumpHost) {
    // Resume an existing operator-managed registration only on its original route.
    const connection = (await vm.ssh.status()).connection;
    if (!connection || connection.host !== owned.id || connection.user !== "root" ||
        !z.hostname().safeParse(connection.bastion).success || existing.sshHost !== owned.id ||
        existing.sshUser !== connection.user || existing.sshJumpHost !== "root@" + connection.bastion)
      throw new AppError("Mail worker registration belongs to a different VM.", 409);
    workerId = existing.id;
  } else {
    const saved = await connectDedicatedWorkerServer(fleet, row.id, owned.id, await temporarySshConnection(vm.ssh), existing?.id);
    workerId = saved.id;
    sshExpiresAt = saved.expiresAt;
  }
  const org = row.organizationId;
  await orderLock(org).run(async () => {
    const current = await repos.managedMail.service(org, row.id);
    if (current?.order && !current.order.worker && current.cloudServerId === owned.id && current.orderState === "funded") {
      let technicalDomain: string | undefined;
      if (fleet.dns?.provisionTechnicalDomains && customerOwnsWebmail(current.order) && (current.order.webmailAddress || current.order.webmailProjectId) && !current.order.inboxDomainDraft) {
        technicalDomain = z.hostname().parse(row.id + "." + fleet.dns.domain);
        const provider = resolveDnsProvider(fleet.dns.provider);
        const auth = { apiToken: fleet.dns.token };
        const host = mailHostname(technicalDomain);
        await provider.upsertRecord(auth, fleet.dns.zoneId, { type: "AAAA", name: host, content: address, proxied: false });
        await provider.upsertRecord(auth, fleet.dns.zoneId, { type: "MX", name: technicalDomain, content: host, priority: 10 });
      }
      await repos.managedMail.updateOrder(org, row.id, {
        order: {
          ...current.order,
          workerAccessDenied: undefined,
          worker: { id: workerId, origin: fleet.origin, ...(sshExpiresAt && { sshExpiresAt }), ...(technicalDomain ? { technicalDomain } : { customerDns: { ipv6: address } }) },
        },
      });
    }
  });
}
