"use client";

import { useState, type ReactNode } from "react";
import type { ProviderBillingReport as Report } from "@repo/contracts";
import type { BillingAccessStatus, ProviderCharge } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { Card } from "@/components/ui/card";
import { Tabs } from "@/components/ui/Tabs";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { cn } from "@/lib/utils";

type Section = "overview" | "usage" | "invoices";
type Money = (charge: ProviderCharge) => string;

function Access({
  label,
  status,
  previous,
}: {
  label: string;
  status?: BillingAccessStatus;
  previous?: string;
}) {
  const { t, locale } = useI18n();
  const copy = t.billing.providerReports;
  if (!status) return null;
  const ok = status === "available";
  return (
    <div className="flex min-w-0 flex-col gap-1 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <span className="inline-flex items-center gap-1.5 font-medium">
        <Icon
          name={ok ? "check-circle" : status === "portal" ? "arrow-up-right" : "alert-circle"}
          className={cn(
            "size-3.5 shrink-0",
            ok ? "text-success" : status !== "portal" && "text-warning",
          )}
        />
        {status === "portal" ? copy.portalOnly : copy[status]}
      </span>
      {previous && (
        <span className="text-muted-foreground">
          {interpolate(copy.lastGood, { date: new Date(previous).toLocaleString(locale) })}
        </span>
      )}
    </div>
  );
}

function Amounts({ items, money }: { items: ProviderCharge[]; money: Money }) {
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-1 text-2xl font-semibold tracking-tight tabular-nums">
      {items.map((item, i) => (
        <bdi key={i}>{money(item)}</bdi>
      ))}
    </div>
  );
}

function Rows<T>({
  items,
  render,
  limit = 6,
}: {
  items: T[];
  render: (item: T, index: number) => ReactNode;
  limit?: number;
}) {
  const { t } = useI18n();
  const copy = t.billing.providerReports;
  return (
    <>
      {items.slice(0, limit).map(render)}
      {items.length > limit && (
        <details className="group pt-1">
          <DisclosureSummary className="text-xs text-muted-foreground">
            <span className="group-open:hidden">
              {interpolate(copy.more, { count: String(items.length) })}
            </span>
            <span className="hidden group-open:inline">{copy.less}</span>
          </DisclosureSummary>
          <div className="mt-3 max-h-96 space-y-3 overflow-y-auto pe-2">
            {items.slice(limit).map((item, i) => render(item, i + limit))}
          </div>
        </details>
      )}
    </>
  );
}

// Scale each currency separately and draw credits below the zero line.
// Missing days remain gaps. They are not observations of zero spend.
function DailySpend({
  rows,
  money,
  month,
}: {
  rows: NonNullable<Report["daily"]>;
  money: Money;
  month: string;
}) {
  const { t, locale } = useI18n();
  const copy = t.billing.providerReports;
  const [hover, setHover] = useState<string | null>(null);
  const [year, m] = month.split("-").map(Number);
  const days = new Date(Date.UTC(year, m, 0)).getUTCDate();
  const dateLabel = (date: string) =>
    new Date(date + "T00:00:00Z").toLocaleDateString(locale, {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    });
  return (
    <div className="space-y-5">
      {Array.from(new Set(rows.map((row) => row.amount.currency))).map((currency) => {
        const series = rows.filter((row) => row.amount.currency === currency);
        const lookup = new Map(series.map((row) => [row.date, row.amount]));
        const values = series.map((row) => Number(row.amount.amount));
        const high = Math.max(0, ...values),
          low = Math.min(0, ...values);
        const width = high - low || 1;
        const base = (-low / width) * 100;
        const active = hover && lookup.get(hover);
        return (
          <div key={currency} className="min-w-0">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-1 text-xs text-muted-foreground">
              <span>
                {copy.daily} · {currency}
              </span>
              {hover && active && (
                <span className="font-medium tabular-nums text-foreground">
                  {dateLabel(hover)} · {money(active)}
                </span>
              )}
            </div>
            <div
              className="relative flex h-28 items-stretch gap-0.5 sm:gap-1"
              dir="ltr"
              onMouseLeave={() => setHover(null)}
            >
              <div
                className="pointer-events-none absolute inset-x-0 border-t border-border"
                style={{ bottom: base + "%" }}
              />
              {Array.from({ length: days }, (_, i) => {
                const date = month + "-" + String(i + 1).padStart(2, "0");
                const value = lookup.get(date);
                if (!value) return <div key={date} className="flex-1" />;
                const n = Number(value.amount);
                const ratio = (Math.abs(n) / width) * 100;
                const label = dateLabel(date) + " · " + money(value);
                return (
                  <button
                    key={date}
                    type="button"
                    aria-label={label}
                    onClick={() => setHover(date)}
                    onFocus={() => setHover(date)}
                    onBlur={() => setHover(null)}
                    onMouseEnter={() => setHover(date)}
                    className="relative min-w-0 flex-1 rounded-md hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span
                      className={cn(
                        "absolute inset-x-0 min-h-px rounded-sm",
                        n < 0 ? "bg-muted-foreground/60" : "bg-primary",
                        hover && hover !== date && "opacity-45",
                      )}
                      style={{ height: ratio + "%", bottom: (n < 0 ? base - ratio : base) + "%" }}
                    />
                  </button>
                );
              })}
            </div>
            <div className="mt-2 flex justify-between text-xs text-muted-foreground" dir="ltr">
              {[1, Math.ceil(days / 2), days].map((day) => (
                <span key={day}>{dateLabel(month + "-" + String(day).padStart(2, "0"))}</span>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function ServiceCosts({ rows, money }: { rows: NonNullable<Report["services"]>; money: Money }) {
  const { t } = useI18n();
  const byCurrency = new Map<string, number>();
  for (const { amount } of rows)
    byCurrency.set(
      amount.currency,
      Math.max(byCurrency.get(amount.currency) ?? 0, Math.abs(Number(amount.amount))),
    );
  const sorted = [...rows].sort(
    (a, b) =>
      a.amount.currency.localeCompare(b.amount.currency) ||
      Math.abs(Number(b.amount.amount)) - Math.abs(Number(a.amount.amount)),
  );
  return (
    <section className="min-w-0 space-y-3">
      <h3 className="text-sm font-semibold">{t.billing.providerReports.services}</h3>
      <Rows
        items={sorted}
        limit={5}
        render={({ name, amount }, index) => (
          <div key={index} className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-x-2 text-sm">
              <span className="min-w-0 break-words">{name}</span>
              <bdi className="font-medium tabular-nums">{money(amount)}</bdi>
            </div>
            <div className="h-1 overflow-hidden rounded-full bg-foreground/[0.06]">
              <div
                className="h-full rounded-full bg-foreground/45"
                style={{
                  width:
                    (Math.abs(Number(amount.amount)) / (byCurrency.get(amount.currency) || 1)) *
                      100 +
                    "%",
                }}
              />
            </div>
          </div>
        )}
      />
    </section>
  );
}

export function AccountReport({ report, otherSource }: { report: Report; otherSource?: boolean }) {
  const { t, locale } = useI18n();
  const copy = t.billing.providerReports;
  const [view, setView] = useState<Section>("overview");
  const {
    costAccess,
    invoiceAccess,
    usageAccess,
    charges,
    usage,
    services,
    daily,
    activity,
    invoices,
  } = report;
  const money: Money = ({ currency, amount }) => {
    const value = Number(amount);
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      currencyDisplay: "code",
      ...(value !== 0 && Math.abs(value) < 0.01 && { maximumSignificantDigits: 4 }),
    }).format(value);
  };
  const date = (value: string) =>
    new Date(value).toLocaleDateString(locale, { timeZone: "UTC", dateStyle: "medium" });
  const empty = (status: BillingAccessStatus | undefined, fallback: string) =>
    status === "permission"
      ? copy.checkSettings
      : status === "unavailable"
        ? copy.missing
        : status === "portal"
          ? copy.portalHelp
          : fallback;
  const overview = view === "overview";
  const costTitle =
    report.provider === "cloudflare"
      ? copy.metered
      : report.provisional
        ? copy.spendToDate
        : copy.spend;
  const hasDenied = [costAccess, usageAccess, invoiceAccess].includes("permission");
  const cf = report.provider === "cloudflare";
  return (
    <Card className="@container/report min-w-0 divide-y divide-border/50 border-0 shadow-none">
      <section className="space-y-4 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              {costTitle}
              {report.provisional && charges.length > 0 && (
                <span className="rounded-full bg-foreground/[0.05] px-2 py-1 text-xs">
                  {copy.estimated}
                </span>
              )}
            </div>
            {charges.length ? (
              <Amounts items={charges} money={money} />
            ) : (
              <p className="text-sm">{empty(costAccess, copy.noCharges)}</p>
            )}
            {cf && charges.length > 0 && (
              <p className="text-xs text-muted-foreground">{copy.cfMetered}</p>
            )}
          </div>
          <div className="max-w-full text-xs text-muted-foreground">
            {otherSource && (
              <p className="mb-1 font-medium text-foreground">
                {copy.saved} · {report.accountName}
              </p>
            )}
            <span>
              {interpolate(copy.imported, {
                date: new Date(report.importedAt).toLocaleString(locale),
              })}
            </span>
            <p title={copy.scope} className="mt-1 max-w-64 truncate">
              {report.scope}
            </p>
          </div>
        </div>
        <div className="grid gap-3 rounded-xl bg-foreground/[0.035] p-3 @min-[24rem]/report:grid-cols-3">
          <Access
            label={copy.costs}
            status={costAccess ?? (charges.length ? "available" : undefined)}
            previous={report.previousCostsAt}
          />
          <Access label={copy.usage} status={usageAccess} previous={report.previousUsageAt} />
          <Access
            label={cf ? copy.activity : copy.invoices}
            status={invoiceAccess}
            previous={report.previousInvoicesAt}
          />
        </div>
        {hasDenied && !otherSource && charges.length > 0 && (
          <p className="text-xs text-muted-foreground">{copy.checkSettings}</p>
        )}
      </section>
      <div className="px-5">
        <Tabs<Section>
          idPrefix="provider-report"
          value={view}
          onChange={setView}
          ariaLabel={copy.details}
          tabs={[
            { key: "overview", label: copy.overview, icon: "chart-bar" },
            { key: "usage", label: copy.usage, icon: "activity" },
            { key: "invoices", label: copy.invoices, icon: "receipt", count: invoices.length },
          ]}
        />
      </div>
      <div
        id={"provider-report-panel-" + view}
        aria-labelledby={"provider-report-tab-" + view}
        role="tabpanel"
        className="divide-y divide-border/50"
      >
        {overview && (!!daily?.length || !!services?.length) && (
          <div
            className={cn(
              "grid min-w-0 gap-6 p-5",
              daily?.length && services?.length ? "@min-[40rem]/report:grid-cols-2" : "",
            )}
          >
            {!!daily?.length && <DailySpend rows={daily} month={report.month} money={money} />}
            {!!services?.length && <ServiceCosts rows={services} money={money} />}
          </div>
        )}
        {(view === "usage" || (overview && !!usage?.length)) && (
          <section className="space-y-3 p-5">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">{copy.usage}</h3>
              {overview && usage && usage.length > 3 && (
                <button
                  className="text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => setView("usage")}
                >
                  {interpolate(copy.more, { count: String(usage.length) })}
                </button>
              )}
            </div>
            {usage?.length ? (
              <Rows
                items={overview ? usage.slice(0, 3) : usage}
                limit={25}
                render={(item, i) => (
                  <div
                    key={i}
                    className="flex flex-wrap items-center justify-between gap-x-3 text-sm"
                  >
                    <span className="min-w-0 break-all text-muted-foreground">{item.name}</span>
                    <bdi className="font-medium tabular-nums">
                      {Number(item.value).toLocaleString(locale, { maximumSignificantDigits: 9 })}{" "}
                      {item.unit}
                    </bdi>
                  </div>
                )}
              />
            ) : (
              <p className="text-sm text-muted-foreground">{empty(usageAccess, copy.noUsage)}</p>
            )}
          </section>
        )}
        {view !== "usage" && (
          <section className="space-y-3 p-5">
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-sm font-semibold">{copy.invoices}</h3>
              {overview && invoices.length > 3 && (
                <button
                  className="text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => setView("invoices")}
                >
                  {copy.viewInvoices}
                </button>
              )}
            </div>
            <Rows
              items={overview ? invoices.slice(0, 3) : invoices}
              limit={15}
              render={(invoice) => (
                <div
                  key={invoice.id}
                  className="flex flex-wrap items-center justify-between gap-2 text-sm"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Icon name="receipt" className="size-4 shrink-0 text-muted-foreground" />
                    <bdi className="break-all">{invoice.id}</bdi>
                  </span>
                  {invoice.issued && (
                    <span className="text-xs text-muted-foreground">{date(invoice.issued)}</span>
                  )}
                  {invoice.total && (
                    <bdi className="font-medium tabular-nums">{money(invoice.total)}</bdi>
                  )}
                </div>
              )}
            />
            {!invoices.length && (
              <p className="text-sm text-muted-foreground">
                {invoiceAccess === "portal"
                  ? copy.portal
                  : invoiceAccess === "permission"
                    ? copy.denied
                    : empty(invoiceAccess, copy.noInvoices)}
              </p>
            )}
          </section>
        )}
        {view !== "usage" && activity && (
          <section className="space-y-3 p-5">
            <h3 className="text-sm font-semibold">{copy.activity}</h3>
            {!activity.length && <p className="text-sm text-muted-foreground">{copy.noActivity}</p>}
            <Rows
              items={activity}
              limit={overview ? 3 : 15}
              render={(event) => (
                <div key={event.id} className="flex items-center justify-between gap-3 text-sm">
                  <div className="min-w-0">
                    <p className="break-words">{event.kind}</p>
                    <p className="text-xs text-muted-foreground">
                      {date(event.date)} {event.invoiceId && " · " + event.invoiceId}
                    </p>
                  </div>
                  <bdi className="font-medium tabular-nums">{money(event.amount)}</bdi>
                </div>
              )}
            />
          </section>
        )}
      </div>
    </Card>
  );
}
