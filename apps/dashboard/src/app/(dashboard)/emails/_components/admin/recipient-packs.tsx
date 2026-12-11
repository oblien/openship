"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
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
  const [thousands, select] = useState(pricing.thousands[0]!);
  const intent = useRef<string | null>(null);
  const confirmed = useRef<string | null>(null);
  const purchaseId = useSearchParams().get("mailPack");
  const receipt = useScopedResource(
    useCallback(
      () => (purchaseId ? api.recipientPack(purchaseId) : Promise.resolve(null)),
      [api, purchaseId],
    ),
    receiptInterval,
  );
  const { execute, busy, error } = useScopedMutation();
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
  return (
    <section className="space-y-3 rounded-2xl bg-card p-5">
      <h3 className="text-base font-medium">{c.extraRecipients}</h3>
      <fieldset disabled={busy} className="grid grid-cols-[repeat(auto-fit,minmax(min(5.5rem,100%),1fr))] gap-2">
        <legend className="sr-only">{c.extraRecipients}</legend>
        {pricing.thousands.map(n => (
          <label key={n} className="relative min-w-0 cursor-pointer">
            <input type="radio" name="recipient-pack" value={n} checked={thousands === n}
              className="peer sr-only" onChange={() => { select(n); intent.current = null; }} />
            <span className="flex h-full flex-col gap-1 rounded-xl bg-muted/60 px-3 py-2.5 text-start ring-1 ring-transparent peer-checked:bg-secondary peer-checked:ring-foreground/50 peer-focus-visible:outline-2 peer-focus-visible:outline-ring">
              <span className="font-medium tabular-nums">{(n * 1000).toLocaleString(locale)}</span>
              <span className="text-xs text-muted-foreground tabular-nums">{price(n)}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <p className="text-xs leading-relaxed text-muted-foreground">{c.packTerms}</p>
      <Button size="sm" disabled={busy} onClick={async () => {
        intent.current ??= crypto.randomUUID();
        const result = await execute(() => api.buyRecipientPack(thousands, intent.current!));
        if (result) window.location.assign(result.url);
      }}>
        {t.billing.topups.buy} · {price(thousands)}
      </Button>
      {purchaseId && (
        <p role="status" className="text-sm">
          {status}
          {(!state || state === "processing" || state === "open") && (
            <Button variant="link" size="sm" disabled={receipt.loading} onClick={receipt.refresh}>
              {t.actions.refresh}
            </Button>
          )}
        </p>
      )}
      {(error || receipt.error) && (
        <p role="alert" className="text-sm text-danger">
          {error || receipt.error}
        </p>
      )}
    </section>
  );
}
