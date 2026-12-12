import { AppError } from "@repo/core";
import { repos } from "@repo/db";
import { mailEntitlement, reservedMailGrant, sendingNamespace, type MailEntitlement } from "./billing";
import { dedicatedCoverage, reservedMailIdentity } from "./dedicated";
import type { Binding } from "./dedicated-contract";

/** One provider namespace per organization. OpenShip owns the service assignments within it. */
export interface SendingOwner {
  org: string;
  namespace: string;
  serviceId?: string;
  enabled: boolean;
  reservation?: boolean;
}

export function independentSendingService(row: Binding) {
  if (row.placement !== "dedicated") return false;
  if (row.order || !row.cloudServerId || row.sendingEnabled) return true;
  // Older installations on an existing VM use the account allowance until they receive a dedicated grant.
  return !!(row.organizationId && reservedMailGrant(row.organizationId));
}

export async function sendingOwner(org: string, serviceId?: string): Promise<SendingOwner> {
  if (serviceId !== undefined) {
    const reservation = serviceId === "reservation";
    const id = reservation ? reservedMailIdentity(org).id : serviceId;
    const row = await repos.managedMail.service(org, id) ?? (reservation ? await repos.managedMail.forOrganization(org, "dedicated") : undefined);
    if (reservation && !row && reservedMailGrant(org))
      return { org, serviceId: id, namespace: sendingNamespace(org), enabled: false, reservation: true };
    if (!row || row.orderState === "closed" || row.orderState === "checkout")
      throw new AppError("Mail service not found.", 404);
    if (independentSendingService(row)) return dedicatedSendingOwner(org, row);
  }
  return { org, namespace: sendingNamespace(org), enabled: !!(await repos.managedMail.account(org))?.sendingEnabled };
}

export function dedicatedSendingOwner(org: string, row: Binding): SendingOwner {
  return { org, serviceId: row.id, namespace: sendingNamespace(org), enabled: row.sendingEnabled };
}

export async function sendingEntitlement(owner: SendingOwner): Promise<MailEntitlement | null> {
  if (!owner.serviceId) return mailEntitlement(owner.org);
  if (owner.reservation) return reservedMailGrant(owner.org);
  const row = await repos.managedMail.service(owner.org, owner.serviceId);
  return row ? dedicatedSendingEntitlement(row) : null;
}

export async function dedicatedSendingEntitlement(row: Binding): Promise<MailEntitlement | null> {
  if (!row.organizationId || (row.orderState !== null && row.orderState !== "funded")) return null;
  if (row.order && !row.order.reservedGrant) return dedicatedCoverage(row);
  const grant = reservedMailGrant(row.organizationId);
  return grant && (!row.order || row.order.plan === grant.plan) ? grant : null;
}
