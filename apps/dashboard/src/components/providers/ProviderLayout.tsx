import type { ReactNode } from "react";
import Link from "next/link";
import { Icon, type IconName } from "@repo/ui/icons";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useI18n } from "@/components/i18n-provider";
import type { ProviderServiceItem } from "./provider-services";
import { ProviderIconTile } from "./ProviderIconTile";

export function ProviderLayout({
  children,
  summary,
  links,
  services = [],
}: {
  children: ReactNode;
  summary: { label: string; value: ReactNode }[];
  links: { label: string; href: string }[];
  services?: ProviderServiceItem[];
}) {
  const { t, locale } = useI18n();
  return (
    <ProviderColumns
      sidebarHeading={
        summary.length
          ? "provider-overview-heading"
          : services.length
            ? "provider-services-heading"
            : undefined
      }
      sidebar={
        <>
          {summary.length > 0 && (
            <div className="p-5">
              <h2 id="provider-overview-heading" className="text-sm font-semibold">
                {t.billing.tabs.overview}
              </h2>
              <dl className="mt-4 space-y-3">
                {summary.map(({ label, value }) => (
                  <div key={label} className="flex items-baseline justify-between gap-3 text-sm">
                    <dt className="shrink-0 text-muted-foreground">{label}</dt>
                    <dd className="min-w-0 break-words text-end font-medium tabular-nums">
                      {typeof value === "number" ? value.toLocaleString(locale) : value}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
          {services.length > 0 && (
            <section className="border-t border-border/50 px-5 py-4 first:border-0">
              <h2 id="provider-services-heading" className="text-sm font-semibold">
                {t.deploy.buildSummary.services}
              </h2>
              <ul className="mt-2 divide-y divide-border/50">
                {services.map(({ label, action, icon }) => (
                  <li
                    key={label}
                    className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2.5">
                      <ProviderIconTile icon={icon} />
                      {label}
                    </span>
                    {action && (
                      <Button asChild size="sm" variant="secondary">
                        <Link href={action.href}>
                          {action.label}
                          <Icon
                            name="arrow-right"
                            aria-hidden
                            className="size-3.5 rtl:rotate-180"
                          />
                        </Link>
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {links.length > 0 && (
            <div className="divide-y divide-border/50 border-t border-border/50 px-5">
              {links.map(({ label, href }) => (
                <Link
                  key={href}
                  href={href}
                  className="flex items-center justify-between gap-2 py-3 text-sm text-muted-foreground hover:text-foreground focus-visible:outline-ring"
                >
                  {label}
                  <Icon
                    name="arrow-right"
                    aria-hidden="true"
                    className="size-4 shrink-0 rtl:rotate-180"
                  />
                </Link>
              ))}
            </div>
          )}
        </>
      }
    >
      {children}
    </ProviderColumns>
  );
}

export function ProviderColumns({
  children,
  sidebar,
  sidebarHeading,
}: {
  children: ReactNode;
  sidebar: ReactNode;
  sidebarHeading?: string;
}) {
  return (
    <div className="@container/providers">
      <div className="grid grid-cols-1 items-start gap-6 @min-[60rem]/providers:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-4">{children}</div>
        <aside
          aria-labelledby={sidebarHeading}
          className="min-w-0 rounded-2xl bg-card @min-[60rem]/providers:sticky @min-[60rem]/providers:top-6"
        >
          {sidebar}
        </aside>
      </div>
    </div>
  );
}

export function ProviderSection({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card className="divide-y divide-border/50 overflow-hidden border-0 shadow-none">
      <header className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
        <h2 className="text-base font-semibold">{title}</h2>
        {action}
      </header>
      {children}
    </Card>
  );
}

export function ProviderRow({
  href,
  icon,
  title,
  detail,
  status,
  error,
}: {
  href: string;
  icon: IconName;
  title: string;
  detail?: ReactNode;
  status?: ReactNode;
  error?: string | null;
}) {
  return (
    <Link
      href={href}
      className="group flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-4 hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
    >
      <ProviderIconTile icon={icon} />
      <div className="min-w-0 flex-1">
        <span className="block break-words text-sm font-medium">{title}</span>
        {detail && (
          <span className="block break-words text-xs text-muted-foreground">{detail}</span>
        )}
        {error && <span className="block break-words text-xs text-danger">{error}</span>}
      </div>
      {status && <span className="text-xs text-muted-foreground">{status}</span>}
      <Icon
        aria-hidden="true"
        name="chevron-right"
        className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground rtl:rotate-180"
      />
    </Link>
  );
}

export function ProviderLoadError({ message, retry }: { message: string; retry: () => void }) {
  const { t } = useI18n();
  return (
    <div role="alert" className="flex items-center gap-3 text-sm text-danger">
      {message}
      <Button size="sm" variant="secondary" onClick={retry}>
        {t.servers.networks.retry}
      </Button>
    </div>
  );
}

export function ProviderGallery({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label} className="@container/gallery min-w-0">
      <ul className="grid auto-rows-fr grid-cols-1 gap-3 @min-[29rem]/gallery:grid-cols-2 @min-[45rem]/gallery:grid-cols-3">
        {children}
      </ul>
    </section>
  );
}
