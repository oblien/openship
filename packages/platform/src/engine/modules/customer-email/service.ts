import { createHash, randomUUID } from "node:crypto";
import { MANAGEMENT_TRIAL_NOTICE_DAYS, SUPPORT_EMAIL } from "@repo/core";
import { z } from "zod";
import type {
  CloudCustomerEmailRepo,
  CustomerEmail,
  CustomerPaymentEmail,
} from "@repo/db/repos";
import type { OblienSubscription } from "../../lib/oblien-billing-api";
import type { SendMailOptions } from "../../lib/mail";
import {
  signupWelcome,
  purchaseWelcome,
  invoiceEmail,
  cancellationEmail,
  manageTrialReminder,
} from "./templates";
import { subscriptionCancellation } from "./cancellation";

export const customerEmailId = (key: string) => createHash("sha256").update(key).digest("hex");
// Most recent deadline first. A delayed worker should send only the latest due reminder.
export function managementTrialReminders(organizationId: string, endsAt: Date) {
  return [1, MANAGEMENT_TRIAL_NOTICE_DAYS].map((days) => ({
    id: customerEmailId(`manage-trial:${organizationId}:${days}`),
    nextAttemptAt: new Date(endsAt.getTime() - days * 86_400_000),
  }));
}

export function customerBillingPath(
  payment: Pick<CustomerPaymentEmail, "scope" | "serviceId" | "workspaceId">,
  organizationId: string,
  tab: "payment" | "overview" = "payment",
) {
  if (payment.scope === "mail") {
    const query = new URLSearchParams({ product: "email" });
    if (payment.serviceId) query.set("serviceId", payment.serviceId);
    query.set("organizationId", organizationId);
    if (tab === "payment") query.set("tab", tab);
    return `/resources?${query}`;
  }
  const query = new URLSearchParams({ organizationId });
  if (payment.workspaceId) query.set("workspaceId", payment.workspaceId);
  return `/billing/${payment.scope === "management" ? "manage" : tab}?${query}`;
}

export class CustomerEmailService {
  private flushing?: Promise<{ sent: number; failed: number; canceled: number }>;
  constructor(
    private readonly options: {
      enabled: () => boolean;
      repo: CloudCustomerEmailRepo;
      send: (input: SendMailOptions) => Promise<boolean>;
      dashboardUrl: string;
      now?: () => Date;
      readSubscription?: (namespace: string) => Promise<OblienSubscription>;
    },
  ) {}

  private now() {
    return this.options.now?.() ?? new Date();
  }
  private url(path: string) {
    return new URL(path, this.options.dashboardUrl).toString();
  }

  private async render(row: CustomerEmail): Promise<SendMailOptions | null | "unverified"> {
    const recipient = await this.options.repo.recipient(row.userId, row.organizationId);
    // Recheck ownership and verification immediately before sending. Deleting an
    // account, leaving an organization or changing email must not leak billing mail.
    if (recipient && !recipient.verified) return "unverified";
    if (
      !recipient ||
      recipient.autoProvisioned ||
      !recipient.role.split(",").includes("owner") ||
      !z.email().safeParse(recipient.email).success ||
      /@(?:users\.)?noreply\.github\.com$/i.test(recipient.email)
    )
      return null;
    const base = {
      to: recipient.email,
      cloudOnly: true as const,
      messageId: `<customer-${customerEmailId(row.id)}@openship.io>`,
    };
    if (row.kind === "signup")
      return {
        ...base,
        sender: "support",
        replyTo: SUPPORT_EMAIL,
        ...signupWelcome(
          recipient.name,
          this.url("/"),
          this.url(
            `/billing/plans?newServer=1&organizationId=${encodeURIComponent(row.organizationId)}`,
          ),
        ),
      };
    if (row.kind === "manage_trial") {
      const endsAt = await this.options.repo.managementTrialEnd(row.organizationId, row.userId);
      const now = this.now();
      if (!endsAt || endsAt <= now) return null;
      const reminders = managementTrialReminders(row.organizationId, endsAt);
      const due = reminders.find((reminder) => reminder.nextAttemptAt <= now);
      if (due?.id !== row.id) return null;
      return {
        ...base,
        sender: "support",
        fromName: "Osama from OpenShip",
        replyTo: SUPPORT_EMAIL,
        ...manageTrialReminder(
          recipient.name,
          endsAt,
          this.url(customerBillingPath({ scope: "management" }, row.organizationId)),
          due === reminders[0],
        ),
      };
    }
    if (row.kind === "cancellation") {
      if (!row.cancellation || !this.options.readSubscription)
        throw new Error("Cancellation email verification is unavailable");
      const current = subscriptionCancellation(
        await this.options.readSubscription(row.cancellation.namespace),
      );
      if (!current || current.canceledAt !== row.cancellation.canceledAt) return null;
      return {
        ...base,
        fromName: "OpenShip Billing",
        replyTo: SUPPORT_EMAIL,
        ...cancellationEmail(
          recipient.name,
          { ...row.cancellation, ...current },
          this.url(customerBillingPath(row.cancellation, row.organizationId)),
          this.now(),
        ),
      };
    }
    if (!row.payment) throw new Error("Payment email is missing its receipt");
    const billingUrl = this.url(
      customerBillingPath(
        row.payment,
        row.organizationId,
        row.kind === "purchase" ? "overview" : "payment",
      ),
    );
    return row.kind === "purchase"
      ? {
          ...base,
          sender: "support",
          replyTo: SUPPORT_EMAIL,
          ...purchaseWelcome(recipient.name, row.payment, billingUrl),
        }
      : {
          ...base,
          fromName: "OpenShip Billing",
          ...invoiceEmail(recipient.name, row.payment, billingUrl),
        };
  }

  flush() {
    if (!this.options.enabled()) return Promise.resolve({ sent: 0, failed: 0, canceled: 0 });
    if (this.flushing) return this.flushing;
    this.flushing = this.deliver().finally(() => {
      this.flushing = undefined;
    });
    return this.flushing;
  }

  private async deliver() {
    const result = { sent: 0, failed: 0, canceled: 0 };
    for (let count = 0; count < 20; count++) {
      const leaseId = randomUUID();
      const row = await this.options.repo.claim(leaseId, this.now());
      if (!row) break;
      try {
        const mail = await this.render(row);
        if (mail === "unverified") {
          await this.options.repo.deferVerification(row.id, leaseId, this.now());
          continue;
        }
        if (!mail) {
          await this.options.repo.finish(row.id, leaseId, "canceled", this.now());
          result.canceled++;
          continue;
        }
        if (!(await this.options.send(mail))) throw new Error("Cloud email is unavailable");
        await this.options.repo.finish(row.id, leaseId, "sent", this.now());
        result.sent++;
      } catch {
        // diagnostics-ignore: only normalized delivery state is persisted, never
        // credentials, payment links, addresses or provider error bodies.
        const next =
          row.attempts >= 12
            ? null
            : new Date(
                this.now().getTime() + Math.min(6 * 3600_000, 30_000 * 2 ** (row.attempts - 1)),
              );
        await this.options.repo.failed(row.id, leaseId, next);
        result.failed++;
      }
    }
    return result;
  }
}
