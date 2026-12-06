"use client";

import { useId } from "react";
import Link from "next/link";
import type { ManagedMailSummary } from "@repo/contracts/managed-mail";
import { Icon } from "@repo/ui/icons";
import { EmailPlans } from "@/components/billing/EmailPlans";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/Modal";
import { useDialogFocus } from "@/hooks/useDialogFocus";

export function SendingDomainUpgradeDialog({
  summary,
  reservation,
  onClose,
}: {
  summary?: ManagedMailSummary;
  reservation: boolean;
  onClose(): void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const { dialog, onKeyDown } = useDialogFocus(onClose);
  const target = summary?.subscriptionTarget;
  const domainLimit = summary?.sendingDomainLimit ?? summary?.limits?.domains;
  const canSubscribe = summary?.plan === "included" && summary.product !== "dedicated";
  const showPlans =
    !reservation && !!summary && domainLimit !== undefined && (canSubscribe || !!target);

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
        aria-describedby={titleId + "-description"}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="min-w-0 space-y-4 p-5 outline-none"
      >
        <header className="flex items-center justify-between gap-4">
          <h2 id={titleId} className="text-lg font-semibold">
            {t.emails.cloudClient.addMoreSendingDomains}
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
        <p id={titleId + "-description"} className="text-sm text-muted-foreground">
          {t.emails.cloudClient.sendingDomainsFull}
        </p>
        {showPlans ? (
          <EmailPlans
            changeTarget={target}
            requestedProduct={summary.subscriptionPlan?.product ?? summary.product ?? "mailboxes"}
            aboveDomainLimit={domainLimit}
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
