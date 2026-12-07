"use client";

import { useId, useState } from "react";
import { useFormatter } from "next-intl";
import { MAIL_PRODUCTS, mailTierRecipients, mailTierPrice, type MailProduct } from "@repo/core/managed-mail";
import { useCopy } from "@/i18n/use-copy";
import { cloudEmailPlanHref } from "@/lib/cloud-links";
import type { MailPricing } from "@/lib/pricing";
import { PlanCard, PlanFacts } from "./plan-card";
import { MailFeatureComparison } from "./mail-pricing-picker";

export function PublicMailPlans({
  catalog,
  compare = false,
}: {
  catalog: MailPricing;
  compare?: boolean;
}) {
  const [product, select] = useState<MailProduct>("mailboxes");
  const pickerId = useId();
  const storage = catalog.dedicatedStorage[0]!;
  const copy = useCopy();
  const choices = {
    mailboxes: { name: copy("Shared"), description: copy("Hosted inboxes") },
    dedicated: { name: copy("Dedicated"), description: copy("Your own VM") },
    sending: { name: catalog.products.sending.name, description: copy("Outbound only") },
  };
  const format = useFormatter();
  const usd = (cents: number) =>
    format.number(cents / 100, {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    });
  const sending = product === "sending";
  return (
    <>
      <fieldset className="pp-mail-products">
        <legend className="sr-only">{copy("OpenShip Mail plans")}</legend>
        {MAIL_PRODUCTS.map((id) => {
          const choice = choices[id];
          const nameId = `${pickerId}-${id}`;
          const descriptionId = `${nameId}-description`;
          return (
            <label key={id} className="pp-mail-choice">
              <input
                type="radio"
                name={pickerId}
                value={id}
                checked={product === id}
                onChange={() => select(id)}
                aria-labelledby={nameId}
                aria-describedby={descriptionId}
              />
              <span className="pp-mail-choice-name" id={nameId}>{choice.name}</span>
              <span className="pp-mail-choice-description" id={descriptionId}>{choice.description}</span>
            </label>
          );
        })}
      </fieldset>
      <div className="pp-plans">
        {catalog.tiers
          .filter((tier) => tier.checkoutPlan)
          .map((tier) => (
            <PlanCard
              key={tier.id}
              name={tier.name}
              description={tier.description}
              popular={tier.popular}
              amount={usd(mailTierPrice(tier, product, storage))}
              per="/ month"
              billingNote={
                product === "dedicated" ? (
                  <>
                    {usd(storage.vmMonthlyCents)} VM · {usd(tier.sendingMonthlyCents)}{" "}
                    {catalog.products.sending.name}
                  </>
                ) : (
                  "Billed monthly"
                )
              }
              href={cloudEmailPlanHref(tier.id, product, storage.storageGB)}
              cta={copy("Choose {name}", { name: tier.name })}
              benefits={sending ? ["Send-only keys per domain"] : ["Webmail and IMAP access"]}
              support={sending ? "Track sending usage" : "Email API included"}
            >
              <PlanFacts
                checked
                facts={[
                  { label: "Monthly recipients", value: format.number(mailTierRecipients(tier, product)) },
                  { label: sending || product === "dedicated" ? "Sending domains" : "Mail domains", value: format.number(tier.domains) },
                  ...(sending
                    ? []
                    : [
                        {
                          label: "Mailboxes",
                          value: product === "dedicated" ? "VM capacity" : format.number(tier.mailboxes),
                        },
                        {
                          label: "Storage",
                          value: format.number(
                            product === "dedicated" ? storage.storageGB : tier.storageMB / 1024,
                            {
                              style: "unit",
                              unit: "gigabyte",
                            },
                          ),
                        },
                      ]),
                ]}
              />
            </PlanCard>
          ))}
      </div>
      {catalog.recipientPacks && (
        <p className="mt-5 text-center text-sm text-muted-foreground">{copy("Extra recipients cost {rate} per 1,000. One-time packs start at {minimum}.", {
          rate: format.number(catalog.recipientPacks.centsPerThousand / 100, { style: "currency", currency: "USD" }),
          minimum: usd(Math.min(...catalog.recipientPacks.thousands) * catalog.recipientPacks.centsPerThousand),
        })}</p>
      )}
      {compare && <MailFeatureComparison mode={product} choices={choices} onSelect={select} includedFeatures={catalog.features} />}
    </>
  );
}
