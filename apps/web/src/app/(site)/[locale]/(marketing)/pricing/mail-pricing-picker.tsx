import { Icon } from "@repo/ui/icons";
import type { MailProduct } from "@repo/core/managed-mail";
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
  choices,
  includedFeatures,
}: {
  choices: ReadonlyArray<{ id: MailProduct; name: string }>;
  includedFeatures: MailPricing["features"];
}) {
  const copy = useCopy();
  return (
    <section id="compare-features" className="mail-compare" aria-labelledby="mail-compare-title">
      <h3 id="mail-compare-title" className="mail-heading mail-delivery-title">
        {copy("Compare features")}
      </h3>
      <table aria-labelledby="mail-compare-title">
        <colgroup>
          <col className="mail-compare-label" />
          {choices.map(({ id }) => (
            <col key={id} />
          ))}
        </colgroup>
        <thead>
          <tr>
            <th scope="col">{copy("Features")}</th>
            {choices.map(({ id, name }) => (
              <th key={id} scope="col" data-product={id}>
                <label htmlFor={`mail-product-${id}`}>
                  <strong>{name}</strong>
                </label>
              </th>
            ))}
          </tr>
        </thead>
        {features.map(({ group, rows }) => (
          <tbody key={group}>
            <tr className="mail-compare-group">
              <th scope="rowgroup">{copy(group)}</th>
              {choices.map(({ id }) => (
                <td key={id} aria-hidden="true" data-product={id} />
              ))}
            </tr>
            {rows.map(({ id, name }) => (
              <tr key={id}>
                <th scope="row">{copy(name)}</th>
                {choices.map(({ id: product }) => {
                  const included = includedFeatures[featureKeys[product]].includes(id);
                  return (
                    <td key={product} data-product={product}>
                      {included ? (
                        <span className="mail-compare-check">
                          <Icon name="check" size={14} aria-hidden="true" />
                        </span>
                      ) : (
                        <Icon name="minus" aria-hidden="true" className="mail-compare-minus" size={14} />
                      )}
                      <span className="sr-only">
                        {included ? copy("Included") : copy("Not included")}
                      </span>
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
