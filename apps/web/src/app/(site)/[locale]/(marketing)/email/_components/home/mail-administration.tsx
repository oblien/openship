import Image from 'next/image';
import { Icon } from '@repo/ui/icons';
import { useLocale } from 'next-intl';
import { Link } from '@/i18n/Link';
import { useCopy } from '@/i18n/use-copy';
import { MAIL_FEATURES } from '@/lib/mail-features';

export function MailHosting() {
  const copy = useCopy();
  return (
    <section id="mail-hosting" aria-labelledby="mail-hosting-title" className="mail-showcase-width mt-16 grid scroll-mt-24 items-center gap-8 md:mt-24 md:grid-cols-2 lg:gap-12">
      <div>
        <h2 id="mail-hosting-title" className="mail-heading mail-delivery-title">
          {copy("Your inbox on your server.")}
          <span className="block text-white/45">{copy("Send with OpenShip.")}</span>
        </h2>
        <p className="mt-4 max-w-md text-pretty leading-relaxed text-[#b7b7b7]">
          {copy("Keep messages and attachments on your hardware. OpenShip’s relay delivers outgoing mail from your verified domain.")}
        </p>
        <Link href="/docs/guides/email-webmail" className="mail-primary-link mt-6">{copy("Set up a mail server")}</Link>
      </div>
      <Image
        src="/compose.png"
        width={4354}
        height={2716}
        sizes="(min-width: 1282px) 601px, (min-width: 768px) 48vw, 96vw"
        alt={copy("Draft a reply")}
        className="block h-auto w-full"
      />
    </section>
  );
}

export function MailAdministration() {
  const copy = useCopy();
  const locale = useLocale();

  const screenshot = `/screenshots/${locale}/mail-overview.webp`;

  return (
    <section id="control-panel" aria-labelledby="control-panel-title" className="mail-wide-section mail-admin">
      <div className="mail-admin-copy">
        <h2 id="control-panel-title" className="mail-heading mail-delivery-title">{copy("Your team’s mail, in one place.")}</h2>
        <p>{copy("Add an address, forward mail to a teammate, or back up your mail server.")}</p>
        <details className="mail-admin-guides">
          <summary>{copy("Setup guides")} <Icon name='chevron-down' size={15} aria-hidden="true" /></summary>
          <ul>
            {MAIL_FEATURES.map(({ id, title, href }) => (
              <li key={id}>
                <Link href={href}>{copy(title)} <Icon name='arrow-up-right' size={13} aria-hidden="true" /></Link>
              </li>
            ))}
          </ul>
        </details>
      </div>
      <a className="mail-admin-capture" href={screenshot} aria-label={copy("Preview the mail control panel")}>
        <Image
          src={screenshot}
          alt={copy("OpenShip Mail control panel showing mailbox accounts, quotas, and administration tabs.")}
          width={2560}
          height={1480}
          sizes="(max-width: 520px) 480px, (max-width: 760px) 91vw, (min-width: 1282px) 685px, 55vw"
        />
        <span className="mail-admin-expand"><Icon name='expand' size={16} aria-hidden="true" /></span>
      </a>
    </section>
  );
}
