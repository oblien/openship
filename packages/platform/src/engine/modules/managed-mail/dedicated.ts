import { dedicated, dedicatedCoverageEnd, dedicatedOffer, verifiedDedicatedResources, type Binding, type Order } from "./dedicated-contract";
export { dedicated, dedicatedOffer } from "./dedicated-contract";
import { assertHostedMailEnrollment, dedicatedMailEnrollmentEnabled, reservedMailGrant } from "./billing";
import { createHash } from "node:crypto";
import { AppError, isValidCustomHostname, mailMonthlyCents, PRICING } from "@repo/core";
import { CLOUD_DOCKER_IMAGE, cloudWorkspaceCreationFailure, OblienError } from "@repo/adapters";
import { dedicatedMailMonthlyCents, dedicatedVmNamespace, type PaidMailPlan, type WebmailAddress } from "@repo/core/managed-mail";
import { repos, type DedicatedMailOrder } from "@repo/db";
import { env, runtimeTarget } from "../../config/env";
import { getOblienBillingApi, getOblienClient } from "../../lib/oblien-client";
import { assertOblienEntitlementMatchesSubscription } from "../../lib/oblien-billing-api";
import { ensureCloudNamespace } from "../../lib/oblien-namespace";
import { findOwnedWorkspaceBySlug } from "../../lib/cloud-docker-workspace";
import { createProvisionLock } from "../../lib/provision-lock";
import { isExpiredCheckout } from "../billing/workspace-checkout";

function returnUrl(row: Order) {
  const url = new URL("/emails", runtimeTarget.dashboard);
  url.search = new URLSearchParams({
    organizationId: row.organizationId,
    serviceId: row.id,
  }).toString();
  return url.href;
}

async function session(row: Order) {
  const provider = getOblienBillingApi();
  const offer = dedicatedOffer(row);
  const { max_workspaces, ...limits } = offer.resourceLimits;
  await ensureCloudNamespace({
    name: offer.name,
    slug: row.billingNamespace,
    resource_limits: { ...limits, max_vms: max_workspaces },
  });
  const result = await provider.createCheckout({
    kind: "subscription",
    billingInterval: "monthly",
    namespace: row.billingNamespace,
    idempotencyKey: row.id,
    offer,
    metadata: {
      openship_product: "dedicated_mail",
      openship_organization: row.organizationId,
      openship_namespace: row.billingNamespace,
      openship_mail_service: row.id,
    },
    successUrl: returnUrl(row),
    cancelUrl: returnUrl(row),
  });
  if (row.checkoutId && row.checkoutId !== result.checkoutId)
    throw new AppError("The dedicated checkout identity changed.", 502);
  if (!row.checkoutId)
    await repos.managedMail.updateOrder(row.organizationId, row.id, {
      checkoutId: result.checkoutId,
    });
  return result;
}

export const orderLock = (org: string) => createProvisionLock("managed-mail:orders:" + org);

function orderIdentity(org: string, purchaseKey: string) {
  const digest = createHash("sha256").update(JSON.stringify([org, purchaseKey])).digest("hex").slice(0, 32);
  return { id: "managed-mail-" + digest, billingNamespace: "openship-mail-vm-" + digest };
}

async function pendingState(row: Order) {
  if (!row.checkoutId) return "open";
  try {
    const { checkout } = await getOblienBillingApi().getCheckout(
      row.billingNamespace,
      row.checkoutId,
    );
    return checkout.status;
  } catch (error) {
    if (isExpiredCheckout(error)) return "expired";
    throw error;
  }
}

export function dedicatedOrderTerms(
  plan: PaidMailPlan,
  storageGB: number,
  current?: DedicatedMailOrder,
) {
  const catalog = PRICING.mail.dedicated;
  const storage =
    current?.storageGB === storageGB
      ? current
      : catalog.storage.find((size) => size.storageGB === storageGB);
  if (!storage || !PRICING.mail.plans[plan].checkoutAvailable)
    throw new AppError("Choose an available dedicated mail plan and storage size.", 400);
  const { recipients, dailyRecipients, domains } = PRICING.mail.plans[plan];
  return {
    plan,
    storageGB,
    vmMonthlyCents: storage.vmMonthlyCents,
    sendingMonthlyCents:
      current?.plan === plan ? current.sendingMonthlyCents : mailMonthlyCents(plan, "sending"),
    allowance:
      current?.plan === plan && current.allowance
        ? current.allowance
        : { recipients, dailyRecipients, domains },
    cpuCores: current?.cpuCores ?? catalog.cpuCores,
    memoryMB: current?.memoryMB ?? catalog.memoryMB,
    diskGB: storageGB + (current ? current.diskGB - current.storageGB : catalog.systemDiskGB),
  };
}

export async function dedicatedCheckout(
  org: string,
  plan: PaidMailPlan,
  storageGB: number,
  purchaseId: string,
  expectedMonthlyCents: number,
) {
  if (!env.BILLING_ENABLED) throw new AppError("Email checkout is unavailable.", 503);
  const { id, billingNamespace } = orderIdentity(org, purchaseId);
  return orderLock(org).run(async () => {
    const provider = getOblienBillingApi();
    const existing = await repos.managedMail.service(org, id);
    if (existing?.orderState === "funded") {
      dedicated(existing);
      const original = existing.order.purchase ?? {
        plan: existing.order.plan,
        storageGB: existing.order.storageGB,
        monthlyCents: dedicatedOffer(existing).unitAmount,
      };
      if (
        original.plan !== plan ||
        original.storageGB !== storageGB ||
        original.monthlyCents !== expectedMonthlyCents
      )
        throw new AppError("This purchase ID belongs to a different mail order.", 409);
      return { url: returnUrl(existing) };
    }
    assertHostedMailEnrollment(org);
    await provider.assertMonthlyCapacitySupport();
    const order = dedicatedOrderTerms(plan, storageGB);
    if (
      dedicatedMailMonthlyCents(order.vmMonthlyCents, order.sendingMonthlyCents) !==
      expectedMonthlyCents
    )
      throw new AppError("The price changed. Refresh and review the new total.", 409);
    if (existing?.orderState === "closed")
      throw new AppError("This checkout has ended. Review a new plan.", 409);
    let row: Binding | undefined =
      existing ??
      (await repos.managedMail.orders(org)).find((item) => item.orderState === "checkout");
    if (row) {
      dedicated(row);
      const state = await pendingState(row);

      if (state === "expired") {
        await repos.managedMail.updateOrder(org, row.id, { orderState: "closed" });
        if (row.id === id) throw new AppError("This checkout expired. Review a new plan.", 409);
        row = undefined;
      } else if (
        row.id !== id ||
        row.order.plan !== plan ||
        row.order.storageGB !== storageGB ||
        dedicatedOffer(row).unitAmount !== expectedMonthlyCents
      ) {
        throw new AppError(
          "Finish or cancel the pending dedicated checkout before choosing another plan.",
          409,
        );
      } else if (state === "complete") return { url: returnUrl(row) };
    }
    row ??= await repos.managedMail.createOrder({
      id,
      organizationId: org,
      placement: "dedicated",
      provisioning: true,
      billingNamespace,
      orderState: "checkout",
      order: { ...order, webmailOwner: "customer" },
    });
    dedicated(row);
    return { url: (await session(row)).url };
  });
}

export async function manageDedicatedOrder(
  org: string,
  id: string,
  action: "resume" | "cancel" | "portal",
) {
  return orderLock(org).run(async () => {
    const row = await repos.managedMail.service(org, id);
    dedicated(row);
    const provider = getOblienBillingApi();
    if (row.order.reservedGrant) throw new AppError("This plan is managed by your grant.", 409);
    if (action === "portal")
      return provider.createPortal({ namespace: row.billingNamespace, returnUrl: returnUrl(row) });
    if (row.orderState !== "checkout") throw new AppError("This checkout has finished.", 409);
    const state = await pendingState(row);
    if (state === "complete") {
      if (action === "resume") return { url: returnUrl(row) };
      throw new AppError("Payment is being reconciled.", 409);
    }
    if (action === "resume" && state === "open") {
      assertHostedMailEnrollment(org);
      if (!env.BILLING_ENABLED) throw new AppError("Email checkout is unavailable.", 503);
      return { url: (await session(row)).url };
    }
    if (state !== "expired") {
      const checkoutId = row.checkoutId ?? (await session(row)).checkoutId;
      const result = await provider.cancelCheckout(row.billingNamespace, checkoutId, {
        idempotencyKey: "cancel-" + row.id,
      });
      if (result.checkout.status !== "expired")
        throw new AppError("Checkout could not be canceled.", 409);
    }
    await repos.managedMail.updateOrder(org, row.id, { orderState: "closed" });
    if (action === "resume") throw new AppError("This checkout expired. Choose a new plan.", 409);
    return { canceled: true };
  });
}

export async function requireDedicatedSetupPlan(row: Order) {
  if (row.orderState !== "funded" || !row.provisioning || row.order.webmailOwner !== "customer" ||
      (row.order.reservedGrant ? reservedMailGrant(row.organizationId)?.plan !== row.order.plan : !await dedicatedCoverage(row)))
    throw new AppError("An active dedicated mail plan is required.", 409);
}

export function reservedMailIdentity(org: string) {
  return orderIdentity(org, "reserved-mail");
}

/** The caller holds orderLock(org). Domain-first and address-first setup use the same reservation. */
export async function ensureReservedMailOrder(org: string) {
  const identity = reservedMailIdentity(org);
  const grant = reservedMailGrant(org);
  if (!grant || await repos.managedMail.forOrganization(org, "dedicated"))
    throw new AppError("This reservation is no longer available for setup.", 409);
  const row = await repos.managedMail.service(org, identity.id);
  if (row) return row;
  const storage = grant.fundedVm?.storageGB ?? PRICING.mail.dedicated.storage[0]!.storageGB;
  return repos.managedMail.createOrder({
    ...identity, organizationId: org, placement: "dedicated", provisioning: true, orderState: "funded",
    order: { ...dedicatedOrderTerms(grant.plan, storage), reservedGrant: true, webmailOwner: "customer" },
  });
}

/** Save setup independently of VM enrollment. A grant has one stable service per organization. */
export async function saveWebmailAddress(org: string, serviceId: string | null, address: WebmailAddress) {
  if (address.mode === "custom") {
    const host = address.customDomain.trim().toLowerCase();
    if (host.startsWith("*") || !isValidCustomHostname(host)) throw new AppError("Enter a valid webmail hostname.", 400);
    address = { mode: "custom", customDomain: host };
  }
  return orderLock(org).run(async () => {
    const row = serviceId === null ? await ensureReservedMailOrder(org) : await repos.managedMail.service(org, serviceId);
    dedicated(row);
    await requireDedicatedSetupPlan(row);
    if (row.engine && !(row.order.worker?.technicalDomain && row.order.webmailDraft))
      throw new AppError("Setup has advanced. Refresh to manage the Webmail App address.", 409);
    if (row.order.webmailProjectId) {
      const { configureDraftWebmailRoute } = await import("./customer-webmail");
      await configureDraftWebmailRoute(row, address);
    }
    await repos.managedMail.updateOrder(org, row.id, { order: { ...row.order, webmailAddress: address } });
    return { serviceId: row.id, address };
  });
}

/** A reservation grants the mail plan. Only the operator-designated, wallet-covered VM can run it. */
export async function grantCapacity(row: Order) {
  const grant = reservedMailGrant(row.organizationId);
  const vm = grant?.fundedVm;
  if (!grant || grant.plan !== row.order.plan || !vm || (row.cloudServerId &&
      (row.cloudServerId !== vm.id || dedicatedVmNamespace(row.order, row.billingNamespace) !== vm.namespace || row.order.storageGB !== vm.storageGB))) return null;
  const entitlement = await getOblienBillingApi().getEntitlement(vm.namespace);
  const capacity = entitlement.capacity;
  const until = new Date(entitlement.periodEnd ?? "");
  const terms = dedicatedOrderTerms(grant.plan, vm.storageGB);
  if (entitlement.namespace !== vm.namespace || entitlement.status !== "active" || !entitlement.computeCovered ||
      !capacity || capacity.namespace !== vm.namespace || capacity.provider !== "wallet" || capacity.status !== "active" ||
      capacity.billingMode !== "monthly" || !capacity.computeCovered || !(until.getTime() > Date.now()) ||
      capacity.capacity.workspaces !== 1 || capacity.capacity.vcpus < terms.cpuCores ||
      capacity.capacity.memoryMb < terms.memoryMB || capacity.capacity.diskGb < terms.diskGB) return null;
  return { entitlement, vm, terms, until: new Date(Math.min(grant.until.getTime(), until.getTime())) };
}

/** The saved order owns the namespace, financial terms and VM size for every renewal. */
export async function dedicatedCoverage(row: Binding) {
  dedicated(row);
  if (row.order.reservedGrant) {
    if (!row.cloudServerId) return null;
    const coverage = await grantCapacity(row);
    return coverage ? { plan: row.order.plan, until: coverage.until, dedicated: true, allowance: coverage.terms.allowance } : null;
  }
  if (!row.checkoutId) return null;
  const provider = getOblienBillingApi();
  const { subscription } = await provider.getSubscription(row.billingNamespace);
  if (!subscription || !["active", "trialing", "past_due"].includes(subscription.status))
    return null;
  verifiedDedicatedResources(row, subscription);
  const entitlement = await provider.getEntitlement(row.billingNamespace);
  if (entitlement.namespace !== row.billingNamespace)
    throw new AppError("Unexpected dedicated mail entitlement.", 502);
  assertOblienEntitlementMatchesSubscription(entitlement, subscription);
  const until = dedicatedCoverageEnd(entitlement, subscription);
  if (!until) return null;
  return {
    plan: row.order.plan,
    until,
    dedicated: true,
    allowance: row.order.allowance ?? PRICING.mail.plans[row.order.plan],
  };
}

/** Called under the organization order lock by both checkout return and the fleet. */
async function confirmOrderFunding(row: Order) {
  if (!await dedicatedCoverage(row)) return false;
  if (row.orderState === "checkout")
    await repos.managedMail.updateOrder(row.organizationId, row.id, { orderState: "funded" });
  return true;
}

/** Checkout returns before the fleet's next pass. Confirm payment without waiting for VM creation. */
export async function confirmDedicatedPurchase(org: string, id: string) {
  return orderLock(org).run(async () => {
    const row = await repos.managedMail.service(org, id);
    dedicated(row);
    if (row.orderState === "checkout" && await confirmOrderFunding(row)) {
      return { ...row, orderState: "funded" as const };
    }
    return row;
  });
}

export async function provisionDedicatedOrder(org: string, id: string) {
  return orderLock(org).run(async () => {
    const row = await repos.managedMail.service(org, id);
    if (!row || row.orderState === "closed" || row.cloudServerId) return;
    dedicated(row);
    if (row.order.reservedGrant) {
      if (!dedicatedMailEnrollmentEnabled(org)) return;
      const coverage = await grantCapacity(row);
      if (!coverage) return;
      const { vm: pin, terms } = coverage;
      const [vm, workspace, previousOrder] = await Promise.all([
        getOblienClient().vms.get(pin.id),
        repos.cloudWorkspace.findByNamespace(pin.namespace),
        repos.managedMail.orderByNamespace(pin.namespace),
      ]);
      if (previousOrder && previousOrder.id !== row.id &&
          (previousOrder.organizationId !== org || previousOrder.orderState !== "closed" || previousOrder.cloudServerId || previousOrder.engine))
        throw new AppError("The funded mail VM namespace belongs to another mail order.", 409);
      if (vm.id !== pin.id || vm.namespace !== pin.namespace || !vm.resources ||
          (vm.resources.cpus ?? 0) < terms.cpuCores || (vm.resources.memory_mb ?? 0) < terms.memoryMB || (vm.resources.disk_size_mb ?? 0) < terms.diskGB * 1024 ||
          (workspace && (workspace.organizationId !== org || workspace.remote || workspace.deletionInProgress)))
        throw new AppError("The funded mail VM could not be verified for this organization.", 409);
      if (workspace) {
        const binding = await repos.cloudDockerWorkspace.find({ ownerWorkspaceId: workspace.id }, org);
        if (binding?.workspaceId !== vm.id || binding.namespace !== pin.namespace)
          throw new AppError("The funded VM does not match the workspace.", 409);
      }
      await repos.managedMail.updateOrder(org, id, {
        cloudServerId: vm.id, order: { ...row.order, ...terms, fundedVmNamespace: pin.namespace },
      });
      return;
    }
    if (!row.checkoutId) return;
    if (!(await confirmOrderFunding(row))) {
      if (row.orderState === "checkout" && (await pendingState(row)) === "expired")
        await repos.managedMail.updateOrder(org, id, { orderState: "closed" });
      return;
    }
    const slug = row.billingNamespace;
    const client = getOblienClient();
    const vm = await client.vms
      .create({
        name: "OpenShip Mail · " + row.order.plan,
        slug,
        namespace: slug,
        image: CLOUD_DOCKER_IMAGE,
        mode: "permanent",
        wait_ready: false,
        idempotency_key: row.id,
        config: {
          cpus: row.order.cpuCores,
          memory_mb: row.order.memoryMB,
          disk_size_mb: row.order.diskGB * 1024,
          wait_for_init: true,
          network_config: { allow_internet: true, public_ingress: true },
        },
      })
      .catch(async (error) => {
        const failure = cloudWorkspaceCreationFailure(error);
        if (failure.workspaceId) return client.vms.get(failure.workspaceId);
        if (failure.capacityRejected || (error instanceof OblienError && error.status === 409)) {
          const recovered = await findOwnedWorkspaceBySlug(client, slug, slug);
          if (recovered) return recovered;
        }
        throw error;
      });
    if (!vm.id || vm.namespace !== slug || vm.slug !== slug)
      throw new AppError("Unexpected dedicated mail VM.", 502);
    await repos.managedMail.updateOrder(org, id, { cloudServerId: vm.id });
  });
}
