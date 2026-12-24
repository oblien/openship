"use client";

import { useEffect, useId, useState } from "react";
import Link from "next/link";
import type { ManagementState } from "@repo/contracts";
import { MANAGEMENT_TRIAL_NOTICE_DAYS } from "@repo/core";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/Modal";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import { scopedBillingHref } from "@/lib/billing-links";
import { managementTrialTitle } from "./plan-presentation";
import { useBillingNotice } from "./useBillingNotice";

/** Only the billing overview offers a reminder. Never launch checkout from here. */
export function ManagementTrialReminder({
  management, organizationId, contextKey,
}: {
  management: ManagementState;
  organizationId: string;
  contextKey: string;
}) {
  const { trial } = management;
  if (trial?.status !== "active" || !management.active || !management.purchasesAvailable ||
      management.subscription || management.cloudIncluded || management.pendingCheckout || management.change)
    return null;
  return (
    <TrialNotice
      key={`${contextKey}:${trial.endsAt}`}
      endsAt={trial.endsAt}
      storageKey={`openship:manage-trial:${contextKey}`}
      href={scopedBillingHref("/billing/manage", { organizationId })}
    />
  );
}

function TrialNotice({ endsAt, storageKey, href }: { endsAt: string; storageKey: string; href: string }) {
  const { t, locale } = useI18n();
  const copy = t.billing.managementPlans;
  const { open, dismiss } = useBillingNotice(storageKey, endsAt);
  const [due, setDue] = useState(false);
  const title = useId();
  const description = useId();
  const { dialog, onKeyDown } = useDialogFocus(dismiss, open && due);

  useEffect(() => {
    const remaining = Date.parse(endsAt) - Date.now();
    if (!(remaining > 0 && remaining <= MANAGEMENT_TRIAL_NOTICE_DAYS * 86_400_000)) return;
    setDue(true);
    const expiry = setTimeout(() => setDue(false), remaining);
    return () => clearTimeout(expiry);
  }, [endsAt]);

  return (
    <Modal isOpen={open && due} onClose={dismiss} showCloseButton={false} width="100%" maxWidth="460px">
      <div ref={dialog} role="dialog" aria-modal="true" tabIndex={-1} onKeyDown={onKeyDown}
        aria-labelledby={title} aria-describedby={description} className="p-6 outline-none sm:p-8">
        <div className="flex items-center gap-3 text-sm font-medium">
          <FeatureIllustration name="server-management" className="illustration-color h-auto w-12" />
          OpenShip Manage
        </div>
        <h2 id={title} className="mt-5 text-xl font-semibold tracking-tight text-foreground">
          {managementTrialTitle({ status: "active", endsAt }, copy, locale)}
        </h2>
        <p id={description} className="mt-2 text-sm leading-6 text-muted-foreground">{copy.trialReminder}</p>
        <div className="mt-6 flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={dismiss}>{copy.trialLater}</Button>
          <Button asChild><Link href={href} onClick={dismiss}>{t.billing.onboarding.choosePlan}</Link></Button>
        </div>
      </div>
    </Modal>
  );
}
