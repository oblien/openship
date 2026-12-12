"use client";

import { Check, Minus } from "lucide-react";
import { MAIL_PRODUCTS, type MailProduct } from "@repo/core/managed-mail";
import { useCopy } from "@/i18n/use-copy";
import type { MailPricing } from "@/lib/pricing";

const featureKeys = {
  mailboxes: "shared",
  dedicated: "dedicated",
  sending: "relay",
} satisfies Record<MailProduct, keyof MailPricing["features"]>;

const features = [
  {
    group: "Mailboxes",
    rows: [
      { id: "webmail-imap", name: "Webmail and IMAP access" },
      { id: "aliases", name: "Aliases and forwarding" },
      { id: "private-storage", name: "Private mailbox storage" },
      { id: "mail-assistant", name: "AI summaries and reply drafts" },
    ],
  },
  {
    group: "Sending",
    rows: [
      { id: "sending-api", name: "Send from your app via API" },
      { id: "domain-keys", name: "Send-only keys per domain" },
      { id: "sending-usage", name: "Track sending usage" },
    ],
  },
] as const;

export function MailFeatureComparison({
  mode,
  choices,
  onSelect,
  includedFeatures,
}: {
  mode: MailProduct;
  choices: Record<MailProduct, { name: string; description: string }>;
  onSelect: (product: MailProduct) => void;
  includedFeatures: MailPricing["features"];
}) {
  const copy = useCopy();
  return (
    <section id="compare-features" className="mail-compare" aria-labelledby="mail-compare-title">
      <h3 id="mail-compare-title" className="mail-heading mail-delivery-title">{copy("Compare features")}</h3>
      <table aria-labelledby="mail-compare-title">
        <colgroup><col className="mail-compare-label" />{MAIL_PRODUCTS.map(id => <col key={id} />)}</colgroup>
        <thead>
          <tr>
            <th scope="col">{copy("Features")}</th>
            {MAIL_PRODUCTS.map(id => (
              <th key={id} scope="col" data-selected={mode === id || undefined}>
                <button type="button" aria-pressed={mode === id} onClick={() => onSelect(id)}>
                  <strong>{choices[id].name}</strong>
                  <span>{choices[id].description}</span>
                </button>
              </th>
            ))}
          </tr>
        </thead>
        {features.map(({ group, rows }) => (
          <tbody key={group}>
            <tr className="mail-compare-group">
              <th scope="rowgroup">{copy(group)}</th>
              {MAIL_PRODUCTS.map(product => (
                <td key={product} aria-hidden="true" data-selected={mode === product || undefined} />
              ))}
            </tr>
            {rows.map(({ id, name }) => (
              <tr key={id}>
                <th scope="row">{copy(name)}</th>
                {MAIL_PRODUCTS.map(product => {
                  const included = includedFeatures[featureKeys[product]].includes(id);
                  return (
                    <td key={product} data-selected={mode === product || undefined}>
                      {included ? <span className="mail-compare-check" aria-hidden="true"><Check size={14} strokeWidth={2.5} /></span>
                        : <Minus className="mail-compare-minus" size={14} aria-hidden="true" />}
                      <span className="sr-only">{included ? copy("Included") : copy("Not included")}</span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        ))}
      </table>
    </section>
  );
}
