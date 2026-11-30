import { AppError } from "@repo/core";
import { OblienError } from "@repo/adapters";
import { diagnostics } from "@repo/core/diagnostics";
import {
  dedicatedFleet,
  enrolledMailEngine,
  enrollDedicatedVm,
  publishDedicatedDkim,
} from "./dedicated-fleet";
import { prepareCustomerWebmail, prepareCustomerWebmailDraft, webmailContext } from "./customer-webmail";
import { connectHostedSending } from "./hosted-sending";
import { customerOwnsWebmail, dedicated, type Binding } from "./dedicated-contract";
import { orderLock, provisionDedicatedOrder } from "./dedicated";
import { sendingNamespace } from "./billing";
import { repos } from "@repo/db";
import { tryWithProvisionLock } from "../../lib/provision-lock";
import { engineRequest, engineResponse, workerStatus, bindReadyMailEngine } from "./engine-client";
import {
  engineIdentity,
  mailEngines,
  requireMailEntitlement,
  requireMailVm,
  type MailEngine,
} from "./service";

/** The pool operator supplies isolated Linux targets. One pass advances the
 * existing resumable installer. DNS, certificate and webmail readiness are
 * observed on the owning worker and survive a SaaS process restart. */
export async function prepareMailEngine(engine: MailEngine, customerOwnsApp = false) {
  const id = engine.serverId;
  const domain = engine.hostname.replace(/^mail\./, "");
  const status = await workerStatus(engine);
  if (status.serverId !== id || (status.domain && status.domain !== domain))
    throw new AppError("A mail slot points to a different installation.", 409);
  if (status.active || status.observationError) return;
  if (status.finishedAt) {
    if (
      !customerOwnsApp &&
      engine.webmailUrl &&
      !status.webmail?.projectId &&
      !status.webmail?.installed &&
      !status.webmail?.routingUnknown
    ) {
      await engineRequest(engine, "/webmail/deploy-project", "POST", {
        mailServerId: id,
        hostname: new URL(engine.webmailUrl).hostname,
        target: { kind: "self", serverId: id },
        dedicatedAssistant: engine.placement === "dedicated" && !engine.shared,
      });
    }
    return status;
  }
  if (!status.domain) {
    const scanned = await engineRequest<{ iredmailInstalled: boolean; hasState: boolean }>(
      engine,
      "/scan",
      "POST",
      { serverId: id },
    );
    if (scanned.iredmailInstalled || scanned.hasState)
      throw new AppError("Inspect the existing mail installation before adding this slot.", 409);
  }
  if (status.dnsRecords && !status.dnsAcknowledged) {
    if (!engine.customerDomain) {
      if (engine.providerVmId && status.dnsRecords.dkim)
        await publishDedicatedDkim(engine, status.dnsRecords.dkim);
      const { checks } = await engineRequest<{ checks: Array<{ key: string; status: string }> }>(
        engine,
        "/admin/" + id + "/dns-scan",
      );
      const passes = (key: string) => checks.some((row) => row.key === key && row.status === "pass");
      if (!passes("mx") || !passes("dkim")) return;
    }
    // For a customer domain the service-specific TXT and VM address were verified
    // before setup. The customer can cut over MX after creating their inboxes.
    await engineRequest(engine, "/setup/dns-ack", "POST", { serverId: id });
  }
  const response = await engineResponse(
    engine,
    "/setup",
    "POST",
    {
      serverId: id,
      domain,
      outboundDelivery: "relay",
      config: { compose: true },
      startStep: status.resumeStep ?? 1,
    },
    30 * 60_000,
  );
  if (!response.headers.get("content-type")?.includes("text/event-stream") || !response.body)
    throw new AppError("The worker did not start the mail installer.", 502);
  // A disconnected dashboard must never cancel the install. Consume its
  // progress without saving logs or credentials in the Cloud control plane.
  await response.body.pipeTo(new WritableStream({ write() {} }));
}

/** The clean, running worker has been observed under its slot lock. Expose IMAP
 * and SMTP as soon as they are usable, independently of the optional client. */
async function prepareMailClient(row: Binding, engine: MailEngine) {
  dedicated(row);
  if (row.order.webmailOwner === "customer" && row.order.readyMailHost !== engine.hostname) {
    let keyId: string | undefined;
    if (row.order.inboxSenderId) {
      const domain = row.order.worker?.customerDns?.domain;
      if (!domain || engine.hostname !== "mail." + domain) return null;
      const smtp = await connectHostedSending(await webmailContext(row.organizationId), row.id,
        row.order.inboxSenderId, { ...engine, customerDomain: domain }, "connect", "smtp");
      if (!smtp.configured) return null;
      keyId = smtp.keyId;
    }
    const assigned = await orderLock(row.organizationId).run(async () => {
      const current = await repos.managedMail.service(row.organizationId, row.id);
      if (!current?.order || !current.provisioning || current.orderState !== "funded" ||
          current.engine !== engineIdentity(engine) || current.hostname !== engine.hostname ||
          current.cloudServerId !== engine.providerVmId || current.order.inboxSenderId !== row.order.inboxSenderId)
        return false;
      await repos.managedMail.updateOrder(row.organizationId, row.id, {
        order: { ...current.order, readyMailHost: engine.hostname, bootstrapRelayKeyId: keyId },
      });
      return true;
    });
    if (!assigned) return null;
  }
  return prepareCustomerWebmail({ ...row, hostname: engine.hostname });
}

export async function warmMailFleet() {
  for (const row of await repos.managedMail.unprovisionedOrders()) {
    try {
      await provisionDedicatedOrder(row.organizationId!, row.id);
    } catch {
      diagnostics.warn("managed-mail", "Dedicated mail provisioning will retry.", {
        serviceId: row.id,
      });
    }
  }
  const inventory: MailEngine[] = mailEngines();
  const profile = dedicatedFleet();
  for (const row of await repos.managedMail.preparingOrders()) {
    // The catalog draft only needs the customer's funded Apps destination.
    if (customerOwnsWebmail(row.order) && row.order && row.order.webmailDraft !== "apps" &&
        (row.order.webmailDraft || (!row.order.webmailProjectId && row.order.webmailAddress))) {
      try {
        await prepareCustomerWebmailDraft(row.organizationId!, row.id);
      } catch {
        diagnostics.warn("managed-mail", "Dedicated Webmail App setup will retry.", { serviceId: row.id });
      }
    }
    if (profile && !inventory.some((slot) => slot.providerVmId === row.cloudServerId)) {
      try {
        const enrolled = enrolledMailEngine(row, profile);
        if (enrolled) inventory.push(enrolled);
        else
          await tryWithProvisionLock("managed-mail:enroll:" + row.id, async () => {
            const latest = await repos.managedMail.service(row.organizationId!, row.id);
            if (latest) await enrollDedicatedVm(latest, profile);
          });
      } catch (error) {
        if (error instanceof AppError && error.code === "MAIL_WORKER_ACCESS_DENIED" && !row.order?.workerAccessDenied) {
          await orderLock(row.organizationId!).run(async () => {
            const current = await repos.managedMail.service(row.organizationId!, row.id);
            if (current?.order && !current.order.worker && current.orderState === "funded" && current.cloudServerId === row.cloudServerId)
              await repos.managedMail.updateOrder(row.organizationId!, row.id, { order: { ...current.order, workerAccessDenied: true } });
          });
        }
        diagnostics.warn("managed-mail", "Dedicated worker enrollment will retry.", {
          serviceId: row.id,
          ...(error instanceof OblienError && { providerCode: error.code, requestId: error.requestId }),
        });
      }
    }
  }
  for (const engine of inventory.filter(
    (row) => row.prepare || row.cloudServerId || row.providerVmId,
  )) {
    const slot = engineIdentity(engine);
    try {
      await tryWithProvisionLock("managed-mail:slot:" + slot, async () => {
        const vmId = engine.providerVmId ?? engine.cloudServerId;
        if (vmId) {
          const pending = await repos.managedMail.pendingVm(vmId);
          if (!pending?.organizationId) return;
          // The mail service works on its own. Resume Webmail fulfillment when its owner opens Apps.
          if (pending.order?.readyMailHost === engine.hostname && pending.order.webmailOwner === "customer" &&
              !pending.order.webmailProjectId) return;
          if (pending.engine && (pending.engine !== slot || pending.hostname !== engine.hostname))
            return;
          if (Boolean(pending.order) !== Boolean(engine.providerVmId)) return;
          if (!pending.order) await requireMailVm(pending.organizationId, vmId);
          if (
            pending.order &&
            engine.mailboxStorageMB !== undefined &&
            engine.mailboxStorageMB < pending.order.storageGB * 1024
          )
            return;
          await requireMailEntitlement(pending.organizationId, pending.id);
          if (
            !pending.engine &&
            !(await repos.managedMail.attachVm(
              pending.id,
              pending.organizationId,
              slot,
              engine.hostname,
            ))
          )
            return;
          const observed = (engine.prepare || pending.order) ? await prepareMailEngine(engine, !!pending.order) : undefined;
          const ready = await bindReadyMailEngine(engine, sendingNamespace(pending.organizationId), {
            observed,
            requireCustomerApp: customerOwnsWebmail(pending.order),
            dedicatedMailAlreadyAssigned: pending.order?.readyMailHost === engine.hostname,
            prepareCustomerApp: pending.order
              ? () => prepareMailClient(pending, engine)
              : undefined,
          });
          if (ready) {
            if (pending.order?.inboxSenderId) {
              const current = await repos.managedMail.service(pending.organizationId, pending.id);
              const projectId = current?.order?.webmailProjectId;
              if (!projectId || current?.order?.worker?.customerDns?.domain !== engine.hostname.replace(/^mail\./, "")) return;
              await connectHostedSending(await webmailContext(pending.organizationId), pending.id, pending.order.inboxSenderId,
                { ...engine, customerProjectId: projectId }, "connect", "webmail");
            }
            await repos.managedMail.finishProvisioning(pending.id, pending.organizationId);
          }
          return;
        }
        if (!(await repos.managedMail.occupied(slot, engine.hostname)))
          await prepareMailEngine(engine);
      });
    } catch {
      diagnostics.warn("managed-mail", "Mail slot preparation will retry.", { slot });
    }
  }
}
