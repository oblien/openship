"use client";

import { useCallback, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import {
  billingProviderForCredential,
  billingScopeForConnection,
  cloudAccountBillingAccess,
  providerBillingPortal,
  CLOUD_ACCOUNTS,
  type BillingProvider,
} from "@repo/core";
import type { ProviderBillingReport } from "@repo/contracts";
import { Icon } from "@repo/ui/icons";
import { AccountSummary } from "@/components/credentials/AccountIdentity";
import { BillingSections } from "@/components/billing/BillingSections";
import {
  useResourceScope,
  useScopedMutation,
  useScopedResource,
} from "@/hooks/use-scoped-resource";
import { useWorkspaceConnections } from "@/hooks/use-workspace-connections";
import { billingApi } from "@/lib/api/billing";
import type { Credential } from "@/lib/api/credentials";
import {
  CLOUD_ACCOUNTS_HREF,
  integrationAccountHref,
  providerHref,
} from "@/lib/integration-navigation";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { FormSkeleton } from "@/components/ui/Skeleton";
import { PageContainer } from "@/components/ui/PageContainer";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import { useI18n } from "@/components/i18n-provider";
import { cn } from "@/lib/utils";
import { ReportSkeleton } from "./ReportSkeleton";
import { AccountReport } from "./AccountReport";

function providerLabel(provider: BillingProvider) {
  return provider === "digitalocean" ? "DigitalOcean" : CLOUD_ACCOUNTS[provider].label;
}

type Account = { provider: BillingProvider; account: Credential };
type Entry = {
  key: string;
  provider: BillingProvider;
  name: string;
  account?: Credential;
  report?: ProviderBillingReport;
};

// Multiple verified connections can have the same payer. Always match the
// billing scope first, and never associate a snapshot by display name.
function matches({ provider, account }: Account, report: ProviderBillingReport) {
  if (report.provider !== provider) return false;
  const scope = billingScopeForConnection(provider, account.publicFields);
  if (scope) return scope === report.scope;
  // DigitalOcean resolves the payer from the token at import time. An edited
  // connection may now represent another team, even with the same ID.
  return (
    report.credentialId === account.id &&
    (!account.updatedAt || Date.parse(account.updatedAt) <= Date.parse(report.importedAt))
  );
}

function accountEntries(credentials: Credential[], reports: ProviderBillingReport[]): Entry[] {
  const accounts = credentials.flatMap((account) => {
    const provider = billingProviderForCredential(account.provider);
    return provider ? [{ provider, account }] : [];
  });
  const entries: Entry[] = accounts.map((row) => ({
    key: row.account.id,
    name: row.account.name,
    ...row,
    report: reports.find((report) => matches(row, report)),
  }));
  for (const report of reports) {
    if (!entries.some((entry) => entry.report === report)) {
      entries.push({
        key: "saved:" + report.provider + ":" + report.scope,
        name: report.accountName,
        provider: report.provider,
        report,
      });
    }
  }
  return entries;
}

export default function ProviderBillingPage() {
  const scope = useResourceScope();
  const requested = useSearchParams().get("account");
  return <ProviderReports key={scope + ":" + requested} requested={requested} />;
}

function ProviderReports({ requested }: { requested: string | null }) {
  const { locale, t } = useI18n();
  const copy = t.billing.providerReports;
  const now = new Date();
  const months = Array.from({ length: 13 }, (_, i) => {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    return {
      value: date.toISOString().slice(0, 7),
      label: date.toLocaleDateString(locale, { timeZone: "UTC", month: "long", year: "numeric" }),
    };
  });
  const [month, setMonth] = useState(months[0].value);
  const [selection, setSelection] = useState(requested ?? "");
  const reports = useScopedResource(
    useCallback(async () => (await billingApi.listProviderBilling(month)).data, [month]),
  );
  const connections = useWorkspaceConnections();
  const mutation = useScopedMutation();
  const entries = accountEntries(connections.data?.credentials ?? [], reports.data ?? []);
  const selected = selection ? entries.find((entry) => entry.key === selection) : entries[0];
  const { provider, account, report } = selected ?? {};
  const access = account && provider && cloudAccountBillingAccess(provider, account.publicFields);
  const active = account?.status === "active";
  const portalOnly = access === "portal";
  const otherSource = !!(report?.credentialId && account && report.credentialId !== account.id);
  const locked = mutation.busy || reports.refreshing;
  const canImport = active && !portalOnly && access !== "off";

  async function refresh() {
    if (!account || !canImport) return;
    if (await mutation.execute(() => billingApi.importProviderBilling(account.id, month)))
      reports.refresh();
  }

  return (
    <PageContainer className="space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-medium tracking-tight">{t.billing.home.plansAndBilling}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{copy.summary}</p>
        </div>
        <CustomSelect
          aria-label={copy.month}
          className="w-full sm:w-52"
          variant="filled"
          value={month}
          disabled={locked}
          options={months.map((option) => ({
            ...option,
            icon: <Icon name="calendar" className="size-4" />,
          }))}
          onChange={(value) => {
            setMonth(value);
            mutation.setError(null);
            if (selection.startsWith("saved:")) setSelection("");
          }}
        />
      </header>
      <BillingSections view="providers" />
      {[connections, reports].map(
        (resource, i) =>
          resource.error && (
            <div
              key={i}
              role="alert"
              className="flex items-center justify-between gap-4 rounded-2xl bg-card p-4 text-sm text-danger"
            >
              {resource.error}
              <Button variant="secondary" size="sm" onClick={resource.refresh}>
                {t.servers.networks.retry}
              </Button>
            </div>
          ),
      )}
      <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(15rem,17rem)_minmax(0,1fr)]">
        <aside className="min-w-0 space-y-3">
          {connections.loading && !connections.data && (
            <FormSkeleton fields={1} label={copy.account} className="rounded-2xl bg-card p-5" />
          )}
          {(connections.data || (connections.error && entries.length > 0)) && (
            <Card className="min-w-0 space-y-1 border-0 p-2 shadow-none">
              <div className="flex items-center justify-between gap-2 px-3 py-2">
                <h2 className="text-sm font-semibold">{copy.accounts}</h2>
                <Button asChild size="icon" variant="secondary" className="size-7">
                  <Link href={CLOUD_ACCOUNTS_HREF} aria-label={copy.connect}>
                    <Icon name="plus" className="size-4" />
                  </Link>
                </Button>
              </div>
              {!entries.some((entry) => entry.account) && (
                <Link
                  href={CLOUD_ACCOUNTS_HREF}
                  className="block px-3 pb-3 text-sm text-muted-foreground hover:underline"
                >
                  {copy.connect}
                </Link>
              )}
              <div className="flex gap-1 overflow-x-auto lg:max-h-[65vh] lg:flex-col lg:overflow-y-auto">
                {entries.map((entry, index) => {
                  const label = providerLabel(entry.provider);
                  const current = entry.key === selected?.key;
                  return (
                    <div key={entry.key} className="w-56 shrink-0 lg:w-auto">
                      {!entry.account && (index === 0 || entries[index - 1].account) && (
                        <h3 className="px-3 py-2 text-xs text-muted-foreground">{copy.archive}</h3>
                      )}
                      <button
                        type="button"
                        aria-pressed={current}
                        disabled={locked}
                        onClick={() => {
                          setSelection(entry.key);
                          mutation.setError(null);
                        }}
                        className={cn(
                          "flex w-full items-center gap-3 rounded-xl p-3 text-start transition-colors disabled:opacity-70",
                          current ? "bg-foreground/[0.08]" : "hover:bg-foreground/[0.04]",
                        )}
                      >
                        <InfrastructureProviderLogo
                          providerId={entry.provider}
                          className="size-9 rounded-xl"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium">{entry.name}</span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {entry.account?.publicFields.email ||
                              (entry.account ? label : entry.report?.scope)}
                          </span>
                        </span>
                        {current && <Icon name="check" className="size-4 shrink-0" />}
                      </button>
                    </div>
                  );
                })}
              </div>
            </Card>
          )}
        </aside>
        <section className="min-w-0 space-y-4">
          {connections.data && !selected && !reports.loading && !reports.error && (
            <Card className="border-0 p-6 shadow-none">
              <p className="text-sm text-muted-foreground" role="status">
                {selection && t.servers.accountInventory.unavailable}{" "}
                {(!selection || reports.data?.length === 0) && copy.empty}
              </p>
            </Card>
          )}
          {selected && provider && (
            <Card className="min-w-0 divide-y divide-border/50 border-0 shadow-none">
              <header className="flex flex-wrap items-center justify-between gap-4 p-5">
                <div className="flex min-w-0 items-center gap-3">
                  <InfrastructureProviderLogo providerId={provider} large />
                  <div className="min-w-0">
                    <h2 className="truncate text-base font-semibold">{selected.name}</h2>
                    <p className="text-xs text-muted-foreground">{providerLabel(provider)}</p>
                    {account && <AccountSummary account={account} compact />}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {account &&
                    !portalOnly &&
                    (canImport ? (
                      <Button
                        size="sm"
                        aria-busy={locked}
                        disabled={locked || (!reports.data && reports.loading)}
                        onClick={() => void refresh()}
                      >
                        <Icon
                          name={locked ? "spinner" : report ? "refresh" : "shield-check"}
                          className={cn("size-4", locked && "motion-safe:animate-spin")}
                        />
                        {locked
                          ? copy.refreshing
                          : report && !otherSource
                            ? copy.refresh
                            : copy.import}
                      </Button>
                    ) : (
                      <Button asChild size="sm">
                        <Link href={integrationAccountHref(provider, account.id)}>
                          {copy.access}
                        </Link>
                      </Button>
                    ))}
                  <Button variant="secondary" size="sm" asChild>
                    <a
                      href={providerBillingPortal(
                        provider,
                        report?.scope ?? account?.publicFields.accountId,
                      )}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {copy.open}
                      <Icon name="arrow-up-right" className="size-4" />
                    </a>
                  </Button>
                </div>
              </header>
              {account && (
                <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 text-xs text-muted-foreground">
                  <Link
                    className="inline-flex items-center gap-1 hover:text-foreground"
                    href={providerHref(provider, account.id)}
                  >
                    {t.servers.accountInventory.resources}
                    <Icon name="arrow-right" className="size-3.5" />
                  </Link>
                  {(canImport || portalOnly) && (
                    <Link
                      className="hover:text-foreground"
                      href={integrationAccountHref(provider, account.id)}
                    >
                      {copy.access}
                    </Link>
                  )}
                </div>
              )}
              {mutation.error && (
                <p role="alert" className="px-5 py-3 text-sm text-danger">
                  {mutation.error}
                </p>
              )}
              {account &&
                (!report || !canImport || otherSource) &&
                !reports.loading &&
                !reports.error && (
                  <div className="space-y-1 p-5">
                    {!report && <h3 className="text-sm font-medium">{copy.empty}</h3>}
                    <p className="text-sm text-muted-foreground">
                      {!active
                        ? t.servers.accountInventory.unavailable
                        : portalOnly
                          ? copy.portalHelp
                          : !canImport
                            ? copy.off
                            : copy.pending}
                    </p>
                  </div>
                )}
            </Card>
          )}
          {reports.loading && !reports.data && <ReportSkeleton label={copy.reports} />}
          {report && (
            <AccountReport key={selected!.key + month} report={report} otherSource={otherSource} />
          )}
          {canImport && (
            <p className="px-1 text-xs leading-relaxed text-muted-foreground">
              {copy.snapshot} {provider === "aws" && copy.autoCost}
            </p>
          )}
        </section>
      </div>
    </PageContainer>
  );
}
