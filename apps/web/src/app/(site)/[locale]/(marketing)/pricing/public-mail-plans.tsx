"use client";

import { useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { useFormatter } from "next-intl";
import { Icon } from "@repo/ui/icons";
import { mailTierRecipients, mailTierPrice, type MailProduct } from "@repo/core/managed-mail";
import { useCopy } from "@/i18n/use-copy";
import { cloudEmailPlanHref } from "@/lib/cloud-links";
import type { MailPricing } from "@/lib/pricing";
import { PlanCard, PlanFacts } from "./plan-card";
import { MailFeatureComparison } from "./mail-pricing-picker";

export function PublicMailPlans({
  catalog,
  compare = false,
  children,
}: {
  catalog: MailPricing;
  compare?: boolean;
  children?: ReactNode;
}) {
  const [product, select] = useState<MailProduct>("mailboxes");
  const tabsId = useId();
  const panelId = `${tabsId}-plans`;
  const storage = catalog.dedicatedStorage[0]!;
  const copy = useCopy();
  const choices = [
    {
      id: "mailboxes",
      icon: "inbox",
      name: copy("With an inbox"),
      description: copy("Send from your app and receive mail in team inboxes hosted by OpenShip."),
    },
    {
      id: "sending",
      icon: "send",
      name: copy("Without an inbox"),
      description: copy("Send receipts and alerts from your domain through the Sending API."),
    },
    {
      id: "dedicated",
      icon: "server",
      name: copy("Dedicated"),
      description: copy("Get your own mail server. Your AI assistant summarizes threads and drafts replies."),
    },
  ] as const;
  const choice = choices.find(({ id }) => id === product)!;
  function navigateTabs(event: KeyboardEvent<HTMLDivElement>) {
    const index = choices.indexOf(choice);
    const last = choices.length - 1;
    let next: number;
    switch (event.key) {
      case "Home": next = 0; break;
      case "End": next = last; break;
      case "ArrowLeft":
      case "ArrowRight": {
        const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
        const forward = (event.key === "ArrowRight") !== rtl;
        next = (index + (forward ? 1 : -1) + choices.length) % choices.length;
        break;
      }
      default: return;
    }
    event.preventDefault();
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next].focus();
    select(choices[next].id);
  }
  const format = useFormatter();
  const usd = (cents: number) =>
    format.number(cents / 100, {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    });
  const sending = product === "sending";
  const benefits = sending ? ["Send-only keys per domain"] : ["Webmail and IMAP access"];
  if (product === "dedicated" && catalog.features.dedicated.includes("mail-assistant")) {
    benefits.push("AI summaries and reply drafts");
  }
  return (
    <>
      <div className="pp-mail-picker">
        <div className="pp-mail-tabs" role="tablist" aria-label={copy("OpenShip Mail plans")} onKeyDown={navigateTabs}>
          {choices.map(({ id, name, icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`${tabsId}-${id}`}
              aria-selected={product === id}
              aria-controls={panelId}
              tabIndex={product === id ? 0 : -1}
              onClick={() => select(id)}
            >
              <Icon name={icon} size={16} />
              {name}
            </button>
          ))}
        </div>
        <p id={`${tabsId}-description`} aria-live="polite">{choice.description}</p>
      </div>
      <div className="pp-plans" id={panelId} role="tabpanel" aria-labelledby={`${tabsId}-${product}`} aria-describedby={`${tabsId}-description`}>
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
              benefits={benefits}
              support={sending ? "Track sending usage" : "Email API included"}
            >
              <PlanFacts
                checked
                facts={[
                  { label: "Monthly sends", value: format.number(mailTierRecipients(tier, product)) },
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
      <div className="pp-mail-plan-footer">
        <p className="pp-mail-pack-note">
          {copy("Each recipient uses 1 send plus 10 extra sends per MB of attachments, rounded up.")}
          {catalog.recipientPacks && <> {copy("Extra sends cost {rate} per 1,000. One-time packs start at {minimum}.", {
            rate: format.number(catalog.recipientPacks.centsPerThousand / 100, { style: "currency", currency: "USD" }),
            minimum: usd(Math.min(...catalog.recipientPacks.thousands) * catalog.recipientPacks.centsPerThousand),
          })}</>}
        </p>
        {children}
      </div>
      {compare && <MailFeatureComparison mode={product} choices={choices} onSelect={select} includedFeatures={catalog.features} />}
    </>
  );
}
