import { Fragment } from "react";
import { Icon } from "@repo/ui/icons";
import Image from "next/image";
import { useLocale } from "next-intl";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { Link } from "@/i18n/Link";
import { useCopy } from "@/i18n/use-copy";

function MailActivity() {
  const copy = useCopy();
  const messages = [
    { icon: "receipt", subject: copy("Your order receipt"), recipient: "maya@example.com" },
    { icon: "key", subject: copy("Reset your password"), recipient: "sam@example.com" },
    { icon: "mail-check", subject: copy("Welcome to Storefront"), recipient: "alex@example.com" },
  ] as const;

  return (
    <div className="ms-activity">
      <div className="ms-activity-head">
        <h3>{copy("Send from your code")}</h3>
        <Link href="/docs/api/mail">
          {copy("API docs")} <Icon name="arrow-up-right" size={15} aria-hidden="true" />
        </Link>
      </div>
      <ul>
        {messages.map(({ icon, subject, recipient }) => (
          <li key={recipient}>
            <Icon name={icon} size={19} aria-hidden="true" />
            <div>
              <strong>{subject}</strong>
              <bdi>{recipient}</bdi>
            </div>
            <span>{copy("Sent")}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function MailServer() {
  const copy = useCopy();
  const locale = useLocale();
  const views = [
    {
      id: "inbox",
      label: copy("Webmail"),
      icon: "inbox",
      content: (
        <picture>
          <source
            media="(max-width: 639px)"
            srcSet="/screenshots/mail-inbox-mobile.webp"
            width={780}
            height={1040}
          />
          <Image
            src="/screenshots/mail-inbox.webp"
            width={2464}
            height={1360}
            loading="lazy"
            unoptimized
            alt={copy("OpenShip Mail showing a team inbox.")}
          />
        </picture>
      ),
    },
    {
      id: "accounts",
      label: copy("Mailboxes"),
      icon: "users",
      content: (
        <Image
          src={`/screenshots/${locale}/mail-control-panel.webp`}
          width={2400}
          height={1520}
          loading="lazy"
          unoptimized
          alt={copy(
            "OpenShip Mail control panel showing mailbox accounts, quotas, and administration tabs.",
          )}
        />
      ),
    },
    {
      id: "api",
      label: copy("Mail API"),
      icon: "send",
      content: <MailActivity />,
    },
  ] as const;

  return (
    <section id="mail" className="site-container ms-section" aria-labelledby="mail-spotlight-title">
      <div className="ms-copy">
        <div className="ms-brand">
          <FeatureIllustration name="mail" className="ms-art" />
          OpenShip Mail
        </div>
        <h2 id="mail-spotlight-title" className="spotlight-title">
          {copy("Your domain.")}
          <br />
          <em>{copy("Your inbox.")}</em>
        </h2>
        <p>
          {copy(
            "Give your team mailboxes and send receipts or password resets from your app. Run mail on your server or let OpenShip Cloud host it.",
          )}
        </p>
        <div className="ms-actions">
          <Link href="/email" className="spotlight-cta">
            {copy("Explore Mail")} <Icon name="arrow-right" size={16} aria-hidden="true" />
          </Link>
          <Link href="/docs/guides/email-webmail">
            {copy("Read the guide")} <Icon name="arrow-right" size={16} aria-hidden="true" />
          </Link>
        </div>
      </div>
      <fieldset className="ms-stage">
        <legend className="sr-only">{copy("OpenShip Mail")}</legend>
        <div className="ms-views">
          {views.map(({ id, label, icon, content }, i) => (
            <Fragment key={id}>
              <label>
                <input
                  type="radio"
                  className="sr-only"
                  name="mail-view"
                  defaultChecked={i === 0}
                  value={id}
                  aria-controls={`mail-${id}`}
                />
                <Icon name={icon} size={16} aria-hidden="true" />
                {label}
              </label>
              <div className="ms-window" id={`mail-${id}`}>
                {content}
              </div>
            </Fragment>
          ))}
        </div>
      </fieldset>
    </section>
  );
}
