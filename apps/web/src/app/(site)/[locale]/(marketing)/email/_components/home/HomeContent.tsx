import { Icon } from '@repo/ui/icons';
import { CLOUD_DASHBOARD_URL } from '@repo/core';
import { Link } from '@/i18n/Link';
import { useCopy } from '@/i18n/use-copy';
import { ArrowRight, GmailColor, Mail, OutlookColor } from '../icons';
import MailFooter from './footer';
import { MailAdministration, MailHosting } from './mail-administration';
import { MailAssistantPreview } from './mail-assistant-preview';
import { MailAgents, MailNotifications } from './mail-integrations';
import { PublicMailPlans } from '../../../pricing/public-mail-plans';
import { PixelatedBackground, PixelatedLeft, PixelatedRight } from './pixelated-bg';
import '../../mail.css';

const guides = [
  {
    title: 'Setup guides',
    links: [
      { title: 'iOS & macOS Mail', href: '/email/setup-guide/ios', icon: <Icon name="mail" size={20} /> },
      { title: 'Android Gmail app', href: '/email/setup-guide/android', icon: <GmailColor className="size-5 fill-white" /> },
      { title: 'Desktop clients', href: '/email/setup-guide/desktop', icon: <OutlookColor className="size-5 fill-white" /> },
    ],
  },
  {
    title: 'Send from your code',
    links: [
      { title: 'Mail API', href: '/docs/api/mail', icon: <Icon name="send" size={20} /> },
      { title: 'TypeScript SDK', href: '/docs/api/mail#sdk-example', icon: <Icon name="code" size={20} /> },
      { title: 'Nodemailer', href: '/email/setup-guide/nodemailer', icon: <Icon name="file-code" size={20} /> },
    ],
  },
] as const;

export default function HomeContent() {
  const copy = useCopy();
  return (
    <main data-section="dark" className="mail-home mail-page relative overflow-x-hidden bg-[#0f0f0f] px-4 text-white">
      <PixelatedBackground
        aria-hidden="true"
        className="pointer-events-none absolute -top-10 left-1/2 h-auto w-screen min-w-[1440px] -translate-x-1/2 mix-blend-screen"
        style={{ maskImage: 'linear-gradient(to bottom, black, transparent)' }}
      />
      <header className="relative mx-auto max-w-4xl pt-28 text-center md:pt-36">
        <p className="mb-4 text-sm text-[#b7b7b7]">{copy("OpenShip Mail")}</p>
        <h1 className="text-balance text-5xl font-medium tracking-tight md:text-7xl">
          {copy("Email on your own domain.")}
        </h1>
        <p className="mail-intro">
          {copy("Keep your team’s mail on your server and let OpenShip handle delivery. For a fully hosted inbox, choose OpenShip Cloud.")}
        </p>
        <div className="mt-6 flex flex-wrap items-center justify-center gap-x-6 gap-y-3 text-sm">
          <Link href="/docs/guides/email-webmail" className="mail-primary-link">
            {copy("Use my server")}
          </Link>
          <a href="#mail-pricing" className="mail-inline-link">
            {copy("View email plans")} <ArrowRight className="size-4 fill-current rtl:rotate-180" />
          </a>
        </div>
      </header>

      <figure className="mail-window">
        <PixelatedLeft aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-full hidden h-full w-auto opacity-50 mix-blend-screen lg:block" />
        <PixelatedRight aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-full hidden h-full w-auto opacity-50 mix-blend-screen lg:block" />
        <picture className="mail-preview">
          <source media="(max-width: 639px)" srcSet="/screenshots/mail-inbox-mobile.webp" width={780} height={1040} />
          <img src="/screenshots/mail-inbox.webp" width={2464} height={1360} fetchPriority="high"
            alt={copy("OpenShip Mail showing a team inbox.")} />
        </picture>
      </figure>

      <MailHosting />
      <MailAssistantPreview />
      <MailAgents />

      <section id="newsletters" aria-labelledby="newsletters-title" className="mail-wide-section mail-split">
        <div className="mail-split-copy">
          <h2 id="newsletters-title" className="mail-heading mail-delivery-title">
            {copy("Send newsletters from your inbox.")}
          </h2>
          <p>{copy("Choose a subscriber group and send an update now or schedule it for later. Track each campaign in the queue.")}</p>
          <Link className="mail-primary-link" href="/docs/guides/email-webmail/newsletters">
            {copy("Read the guide")} <Icon name="arrow-right" size={16} aria-hidden="true" />
          </Link>
        </div>
        <a href="/screenshots/mail-newsletters.webp" className="block cursor-zoom-in rounded-xl">
          <picture className="mail-preview">
            <source media="(max-width: 639px)" srcSet="/screenshots/mail-newsletters-mobile.webp" width={780} height={1540} />
            <img src="/screenshots/mail-newsletters.webp" width={2464} height={1460} loading="lazy" decoding="async"
              alt={copy("OpenShip Mail showing two newsletters sending, one scheduled and two completed.")} />
          </picture>
        </a>
      </section>

      <MailNotifications />
      <MailAdministration />
      <PublicMailPlans compare />

      <section id="mail-clients" aria-labelledby="mail-clients-title" className="mail-section">
        <div id="setup-guides" className="scroll-mt-24">
          <h2 id="mail-clients-title" className="mail-heading">{copy("Use the mail app you already know.")}</h2>
          <p className="mail-intro">{copy("Read mail in your browser or connect Apple Mail, Gmail or Outlook with IMAP and SMTP.")}</p>
          <div className="bg-panelDark mx-auto mt-8 grid max-w-[920px] overflow-hidden rounded-2xl text-start shadow-md md:grid-cols-2">
            {guides.map(({ title, links }) => (
              <div key={title} className="flex flex-col gap-1 p-4 first:border-b first:border-[#303030] md:first:border-b-0 md:first:border-e">
                <h3 className="px-2 pb-2 text-sm text-[#aaa]">{copy(title)}</h3>
                {links.map(({ title, href, icon }) => (
                  <Link key={href} href={href} className="flex items-center gap-3 rounded-lg px-2 py-2 hover:bg-white/5">
                    <span className="grid size-9 place-items-center rounded-lg bg-[#242424]">
                      {icon}
                    </span>
                    {copy(title)} <ArrowRight className="ms-auto size-3.5 fill-[#999] rtl:rotate-180" />
                  </Link>
                ))}
              </div>
            ))}
          </div>
          <a href={new URL('/apps/new/webmail', CLOUD_DASHBOARD_URL).href} className="mail-inline-link mt-5 text-sm text-[#b7b7b7]">
            {copy("Connect an existing inbox")} <ArrowRight className="size-3.5 fill-current rtl:rotate-180" />
          </a>
        </div>
      </section>

      <MailFooter />
    </main>
  );
}
