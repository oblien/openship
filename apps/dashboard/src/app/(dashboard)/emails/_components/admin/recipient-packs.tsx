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
      <p className="text-sm text-muted-foreground">{c.packTerms}</p>
      <div className="flex flex-wrap gap-2">
        <select
          aria-label={c.extraRecipients}
          value={thousands}
          disabled={busy}
          className="rounded-xl bg-muted px-3 py-2 text-sm"
          onChange={(e) => {
            select(Number(e.target.value));
            intent.current = null;
          }}
        >
          {pricing.thousands.map((n) => (
            <option key={n} value={n}>
              {(n * 1000).toLocaleString(locale)} · {price(n)}
            </option>
          ))}
        </select>
        <Button
          size="sm"
          disabled={busy}
          onClick={async () => {
            intent.current ??= crypto.randomUUID();
            const result = await execute(() => api.buyRecipientPack(thousands, intent.current!));
            if (result) window.location.assign(result.url);
          }}
        >
          {t.billing.topups.buy}
        </Button>
      </div>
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
