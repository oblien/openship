"use client";

import { MailPricingDialog } from "./mail-pricing-dialog";
import type { UpgradeReason } from "./mail-sending-context";
import Link from "next/link";
import type { ManagedMailSummary } from "@repo/contracts/managed-mail";
import { EmailPlans } from "@/components/billing/EmailPlans";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";

export function MailPlanUpgradeDialog({
  summary,
  reservation,
  reason,
  onClose,
}: {
  summary?: ManagedMailSummary;
  reservation: boolean;
  reason: UpgradeReason;
  onClose(): void;
}) {
  const { t } = useI18n();
  const c = t.emails.cloudClient;
  const inbox = reason === "inboxPlans" || reason === "mailboxes" || reason === "inboxDomains";
  const product = summary?.product === "dedicated" ? "dedicated"
    : inbox ? "mailboxes" : summary?.subscriptionPlan?.product ?? summary?.product ?? "mailboxes";
  const filter = reason === "inboxPlans" || reason === "plans" ? undefined : reason === "mailboxes"
    ? { field: "mailboxes" as const, limit: summary?.limits?.mailboxes }
    : { field: "domains" as const, limit: reason === "inboxDomains" ? summary?.limits?.domains : summary?.sendingDomainLimit ?? summary?.limits?.domains };
  const target = summary?.subscriptionTarget;
  const canSubscribe = (summary?.mailboxPlan === "included" || summary?.plan === "included") && summary?.product !== "dedicated";
  const showPlans = !reservation && !!summary && (!filter || filter.limit != null) && (canSubscribe || !!target);
  const title = reason === "senderDomains" ? c.addMoreSendingDomains : reason === "mailboxes" ? c.mailboxesLabel
    : reason === "inboxDomains" ? c.domainsLabel : c.plans;

  return (
    <MailPricingDialog
      title={title}
      description={reason === "senderDomains" ? c.sendingDomainsFull : undefined}
      width={showPlans ? "80rem" : "28rem"}
      onClose={onClose}
    >
      {showPlans ? (
        <EmailPlans
          changeTarget={target}
          requestedProduct={product}
          upgradeCapacity={filter && filter.limit != null ? { field: filter.field, limit: filter.limit } : "all"}
        />
      ) : (
        <Button asChild>
          <Link href="/support?new=1&topic=billing">{t.billing.checkout.support}</Link>
        </Button>
      )}
    </MailPricingDialog>
  );
}
