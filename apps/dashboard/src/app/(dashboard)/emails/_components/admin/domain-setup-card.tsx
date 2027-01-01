import { useId, type ReactNode } from "react";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { useI18n } from "@/components/i18n-provider";

type DomainMode = "hosted" | "self-hosted" | "sending";

export function DomainSetupCard({ mode, description, children }: {
  mode: DomainMode;
  description: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <DomainSetupLayout mode={mode}>
      <section className="flex min-w-0 flex-col items-start justify-center rounded-2xl bg-card p-6 sm:p-8">
        <FeatureIllustration name="domains-ssl" className="illustration-color mb-4 h-auto w-16" />
        <h2 className="text-xl font-medium tracking-tight">{t.emails.cloudClient.connectYourDomain}</h2>
        <p className="mt-2 max-w-md text-sm leading-relaxed text-muted-foreground">{description}</p>
        {children}
      </section>
    </DomainSetupLayout>
  );
}

export function DomainSetupLayout({ mode, sending = true, children }: {
  mode: DomainMode;
  sending?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="@container">
      <div className="grid gap-4 @min-[44rem]:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        {children}
        <DomainDnsGuide mode={mode} sending={sending} />
      </div>
    </div>
  );
}

function DomainDnsGuide({ mode, sending }: { mode: DomainMode; sending: boolean }) {
  const { t } = useI18n();
  const guideId = useId();
  const copy = t.emails.cloudClient.domainDnsGuide;
  const records = [
    { label: "TXT", purpose: copy.ownership, visible: mode !== "self-hosted" },
    { label: "MX", purpose: copy.receiving, visible: mode !== "sending" },
    { label: "DKIM", purpose: copy.signing, visible: sending },
    { label: "MX + SPF", purpose: t.emails.cloudClient.verification.records.bounceMx, visible: sending && mode !== "self-hosted" },
  ];
  return (
    <aside aria-labelledby={guideId} className="min-w-0 rounded-2xl border border-border/60 p-6">
      <h2 id={guideId} className="text-base font-medium">{t.emailsAdmin.dns.heading}</h2>
      <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{copy.intro}</p>
      <dl className="mt-4 divide-y divide-border/60">
        {records.filter(record => record.visible).map(({ label, purpose }) => (
          <div key={label} className="grid grid-cols-[4.75rem_1fr] items-baseline gap-3 py-2.5 first:pt-0 last:pb-0">
            <dt dir="ltr" className="w-fit rounded-md bg-muted px-2 py-1 font-mono text-xs">{label}</dt>
            <dd className="text-sm leading-relaxed text-muted-foreground">{purpose}</dd>
          </div>
        ))}
      </dl>
    </aside>
  );
}
