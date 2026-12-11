"use client";

import type { UpgradeReason } from "./mail-sending-context";
import { useId } from "react";
import Link from "next/link";
import type { ManagedMailSummary } from "@repo/contracts/managed-mail";
import { Icon } from "@repo/ui/icons";
import { EmailPlans } from "@/components/billing/EmailPlans";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/Modal";
import { useDialogFocus } from "@/hooks/useDialogFocus";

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
  const titleId = useId();
  const { dialog, onKeyDown } = useDialogFocus(onClose);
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
    <Modal
      isOpen
      onClose={onClose}
      showCloseButton={false}
      width={showPlans ? "72rem" : "28rem"}
      maxWidth="100%"
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={reason === "senderDomains" ? titleId + "-description" : undefined}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="min-w-0 space-y-4 p-5 outline-none"
      >
        <header className="flex items-center justify-between gap-4">
          <h2 id={titleId} className="text-lg font-semibold">
            {title}
          </h2>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            onClick={onClose}
            aria-label={t.billing.planChange.close}
          >
            <Icon name="close" />
          </Button>
        </header>
        {reason === "senderDomains" && <p id={titleId + "-description"} className="text-sm text-muted-foreground">
          {t.emails.cloudClient.sendingDomainsFull}
        </p>}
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
      </div>
    </Modal>
  );
}
