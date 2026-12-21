import type { ReactNode } from "react";
import { Icon } from "@repo/ui/icons";
import { useFormatter } from "next-intl";
import { getLocale } from "next-intl/server";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { mailTierRecipients, mailTierPrice, type MailProduct } from "@repo/core/managed-mail";
import { getCopy } from "@/i18n/copy-server";
import { Link } from "@/i18n/Link";
import { useCopy } from "@/i18n/use-copy";
import { cloudEmailPlanHref } from "@/lib/cloud-links";
import { getCloudPricing, type MailPricing } from "@/lib/pricing";
import { PlanCard, PlanFacts } from "./plan-card";
import { MailFeatureComparison } from "./mail-pricing-picker";

const products = [
  { id: "mailboxes", icon: "inbox" },
  { id: "sending", icon: "send" },
  { id: "dedicated", icon: "server" },
] as const;

function MailPlanCards({ catalog, compare, faq }: { catalog: MailPricing; compare: boolean; faq?: ReactNode }) {
  const copy = useCopy();
  const format = useFormatter();
  const usd = (cents: number) =>
    format.number(cents / 100, {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    });
  const packs = catalog.recipientPacks;
  return (
    <>
      {products.map(({ id }) => (
        <MailPlanGrid key={id} catalog={catalog} product={id} usd={usd} />
      ))}
      <div className="pp-mail-plan-footer">
        <p className="pp-mail-pack-note">
          {copy(
            "Each recipient uses 1 send plus 10 extra sends per MB of attachments, rounded up.",
          )}
          {!!packs?.thousands.length && (
            <>
              {" "}
              {copy("Extra sends cost {rate} per 1,000. One-time packs start at {minimum}.", {
                rate: format.number(packs.centsPerThousand / 100, {
                  style: "currency",
                  currency: "USD",
                }),
                minimum: usd(Math.min(...packs.thousands) * packs.centsPerThousand),
              })}
            </>
          )}
        </p>
        <div className={faq ? "pp-plan-tools" : "pp-mail-compare-link"}>
          <Link className="pp-text-link" href={compare ? "#compare-features" : "/email#compare-features"}>
            {copy("Compare features")}{" "}
            <Icon name="arrow-right" size={16} aria-hidden="true" />
          </Link>
          {faq}
        </div>
      </div>
    </>
  );
}

function MailPlanGrid({
  catalog,
  product,
  usd,
}: {
  catalog: MailPricing;
  product: MailProduct;
  usd: (cents: number) => string;
}) {
  const copy = useCopy();
  const format = useFormatter();
  const storage = catalog.dedicatedStorage[0]!;
  const dedicated = product === "dedicated";
  const sending = product === "sending";
  const benefits = sending ? ["Send-only keys per domain"] : ["Webmail and IMAP access"];
  if (dedicated && catalog.features.dedicated.includes("mail-assistant")) {
    benefits.push("AI summaries and reply drafts");
  }
  return (
    <div
      className="pp-plans"
      data-product={product}
      id={`mail-plans-${product}`}
      role="group"
      aria-labelledby={`mail-label-${product}`}
    >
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
              dedicated ? (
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
              facts={[
                { label: "Monthly sends", value: format.number(mailTierRecipients(tier, product)) },
                ...(tier.recipientsPerMinute == null
                  ? []
                  : [{ label: "Recipients/min", value: format.number(tier.recipientsPerMinute) }]),
                {
                  label: sending || dedicated ? "Sending domains" : "Mail domains",
                  value: format.number(tier.domains),
                },
                ...(sending
                  ? []
                  : [
                      {
                        label: "Mailboxes",
                        value: dedicated ? "VM capacity" : format.number(tier.mailboxes),
                      },
                      {
                        label: "Storage",
                        value: format.number(
                          dedicated ? storage.storageGB : tier.storageMB / 1024,
                          { style: "unit", unit: "gigabyte" },
                        ),
                      },
                    ]),
              ]}
            />
          </PlanCard>
        ))}
    </div>
  );
}

export async function PublicMailPlans({
  compare = false,
  faq,
}: {
  compare?: boolean;
  faq?: ReactNode;
}) {
  const copy = await getCopy();
  const { mail } = await getCloudPricing(await getLocale());
  const id = compare ? "mail-pricing" : "email-plans";
  const catalog = mail?.tiers.some((tier) => tier.checkoutPlan) ? mail : null;
  const choices = catalog
    ? products.map(({ id, icon }) => ({ id, icon, ...catalog.products[id] }))
    : [];
  const initialProduct = compare ? "mailboxes" : "sending";
  const description = catalog && (
    <div className="pp-mail-description" aria-live="polite">
      {choices.map(({ id, description }) => (
        <p key={id} data-product={id}>
          {description}
        </p>
      ))}
    </div>
  );

  return (
    <section
      id={id}
      className={
        compare
          ? "mail-wide-section pp-mail-panel"
          : "site-container pp-mail-panel pp-mail-offering scroll-mt-28"
      }
      aria-labelledby={`${id}-title`}
    >
      <header className={compare ? "pp-mail-heading" : "pp-section-heading"}>
        <div>
          <h2 className="pp-offering-title" id={`${id}-title`}>
            {compare && <FeatureIllustration name="mail" aria-hidden="true" className="pp-mail-mark" />}
            {copy("OpenShip Mail plans")}
          </h2>
          {!compare && description}
        </div>
        {catalog && (
          <fieldset className="pp-mail-picker">
            <legend className="sr-only">{copy("OpenShip Mail plans")}</legend>
            <div className="pp-mail-tabs">
              {choices.map(({ id, name, icon }) => (
                <label key={id}>
                  <input
                    type="radio"
                    className="sr-only"
                    name="mail-product"
                    value={id}
                    id={`mail-product-${id}`}
                    aria-labelledby={`mail-label-${id}`}
                    aria-controls={`mail-plans-${id}`}
                    defaultChecked={id === initialProduct}
                  />
                  <Icon name={icon} size={16} aria-hidden="true" />
                  <span id={`mail-label-${id}`}>{name}</span>
                </label>
              ))}
            </div>
            {compare && description}
          </fieldset>
        )}
      </header>
      {catalog ? (
        <>
          <MailPlanCards catalog={catalog} compare={compare} faq={faq} />
          {compare && <MailFeatureComparison choices={choices} includedFeatures={catalog.features} />}
        </>
      ) : (
        <div className="pp-unavailable" role="status">
          <p>{copy("Current plans are temporarily unavailable.")}</p>
          <a href={cloudEmailPlanHref()} className="pp-solid-cta">
            {copy("View dashboard plans")}
          </a>
        </div>
      )}
      {!catalog && faq && <div className="pp-plan-tools">{faq}</div>}
    </section>
  );
}
