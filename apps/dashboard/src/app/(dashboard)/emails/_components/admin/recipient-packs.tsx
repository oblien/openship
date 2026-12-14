"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Icon } from "@repo/ui/icons";
import { PricingCard, PricingCardRow } from "@/components/billing/PricingCard";
import { MailPricingDialog } from "../mail-pricing-dialog";
import type { MailPricing } from "@repo/contracts";
import { Button } from "@/components/ui/button";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { useScopedMutation, useScopedResource } from "@/hooks/use-scoped-resource";
import { useSendingApi } from "../mail-sending-context";

const receiptInterval = (receipt: { state: string } | null) =>
  receipt?.state === "processing" ? 10000 : 0;

export function RecipientPacks({
  pricing,
  onFunded,
}: {
  pricing: NonNullable<MailPricing["recipientPacks"]>;
  onFunded(): void;
}) {
  const api = useSendingApi();
  const { locale, t } = useI18n();
  const c = t.emails.cloudClient;
  const [open, setOpen] = useState(false);
  const intents = useRef(new Map<number, string>());
  const confirmed = useRef<string | null>(null);
  const purchaseId = useSearchParams().get("mailPack");
  const receipt = useScopedResource(
    useCallback(
      () => (purchaseId ? api.recipientPack(purchaseId) : Promise.resolve(null)),
      [api, purchaseId],
    ),
    receiptInterval,
  );
  const { execute, busy, error, setError } = useScopedMutation();
  useEffect(() => {
    if (receipt.data?.granted && confirmed.current !== purchaseId) {
      confirmed.current = purchaseId;
      onFunded();
    }
  }, [onFunded, purchaseId, receipt.data?.granted]);
  const price = (n: number) =>
    new Intl.NumberFormat(locale, { style: "currency", currency: "USD" }).format(
      (n * pricing.centsPerThousand) / 100,
    );
  const state = receipt.data?.state;
  const payment = t.billing.checkout;
  const status = receipt.data?.granted
    ? interpolate(c.packAdded, { amount: receipt.data.granted.toLocaleString(locale) })
    : state === "expired"
      ? t.billing.sidebar.statuses.incomplete_expired
      : state === "failed"
        ? payment.paidFailed
        : state === "reversed"
          ? payment.reversed
          : state === "processing"
            ? payment.paidPending
            : c.packCheck;
  async function buy(thousands: number) {
    const result = await execute(() => {
      const intent = intents.current.get(thousands) ?? crypto.randomUUID();
      intents.current.set(thousands, intent);
      return api.buyRecipientPack(thousands, intent);
    });
    if (result) window.location.assign(result.url);
  }

  return (
    <>
      {pricing.thousands.length > 0 && (
        <Button size="sm" variant="secondary" aria-haspopup="dialog" onClick={() => { setError(null); setOpen(true); }}>
          <Icon name="plus" />{c.extraRecipients}
        </Button>
      )}
      {open && (
        <MailPricingDialog title={c.extraRecipients} description={c.packTerms} width="56rem" onClose={() => setOpen(false)} busy={busy}>
          <PricingCardRow count={pricing.thousands.length}>
            {pricing.thousands.map(thousands => {
              const amount = (thousands * 1000).toLocaleString(locale);
              const name = interpolate(c.packRecipients, { amount });
              return (
                <PricingCard key={thousands} name={name} icon={<Icon name="send" className="size-5" />}>
                  <p className="text-2xl font-medium tracking-tight tabular-nums">{price(thousands)}</p>
                  <p className="mt-1 text-xs text-muted-foreground">{t.billing.topups.oneTime}</p>
                  <Button className="mt-5 w-full" variant="secondary" disabled={busy} onClick={() => buy(thousands)}
                    aria-label={`${t.billing.topups.buy} · ${name} · ${price(thousands)}`}>
                    {t.billing.topups.buy}<Icon name="arrow-right" className="size-3.5 rtl:rotate-180" />
                  </Button>
                </PricingCard>
              );
            })}
          </PricingCardRow>
          {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        </MailPricingDialog>
      )}
      {purchaseId && (
        <p role="status" className="order-last basis-full text-sm">
          {status}
          {(!state || state === "processing" || state === "open") && (
            <Button variant="link" size="sm" disabled={receipt.loading} onClick={receipt.refresh}>
              {t.actions.refresh}
            </Button>
          )}
        </p>
      )}
      {receipt.error && (
        <p role="alert" className="order-last basis-full text-sm text-danger">
          {receipt.error}
        </p>
      )}
    </>
  );
}
