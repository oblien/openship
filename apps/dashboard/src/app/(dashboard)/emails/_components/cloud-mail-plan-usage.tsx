import { useCallback } from "react";
import type { ManagedMailSummary } from "@repo/contracts/managed-mail";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { Icon, type IconName } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { ResourceRing } from "@/components/billing/ResourceMeter";
import { useScopedResource } from "@/hooks/use-scoped-resource";
import { mailAdminApi } from "@/lib/api";
import { formatBytes } from "@/lib/formatBytes";
import { useSenderDomains } from "./admin/sender-domain-form";
import { useSendingUsage } from "./admin/sending-usage";

function Count({ label, icon, used, limit, loading }: {
  label: string; icon: IconName; used?: number; limit?: number | null; loading: boolean;
}) {
  const { locale } = useI18n();
  return (
    <div className="min-w-0">
      <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon name={icon} className="size-3.5 shrink-0" />{label}
      </dt>
      <dd className="mt-1 flex flex-wrap items-baseline gap-x-1.5 tabular-nums" aria-busy={loading}>
        {loading ? <span className="my-1 block h-5 w-10 animate-pulse rounded bg-muted" /> :
          <span className="text-xl font-medium">{used?.toLocaleString(locale) ?? "—"}</span>}
        {limit != null && <span className="text-xs text-muted-foreground">/ {limit.toLocaleString(locale)}</span>}
      </dd>
    </div>
  );
}

export function MailboxPlanSetup() {
  const { t } = useI18n();
  return (
    <div className="flex items-center gap-4 rounded-xl bg-muted/40 p-4">
      <FeatureIllustration name="domains-ssl" className="illustration-color w-12 shrink-0" />
      <div className="min-w-0 space-y-1">
        <p className="text-sm font-medium">{t.emails.cloudClient.connectYourDomain}</p>
        <p className="text-xs leading-relaxed text-muted-foreground">{t.emails.cloudClient.inboxSetupDescription}</p>
      </div>
    </div>
  );
}

export function MailboxCardUsage({ serviceId, limits, storageGB }: {
  serviceId: string; limits?: ManagedMailSummary["limits"]; storageGB?: number;
}) {
  const { t, locale } = useI18n();
  const copy = t.emailsAdmin.overview;
  const { data, loading, error } = useScopedResource(useCallback(() => mailAdminApi.stats.get(serviceId), [serviceId]));
  if (error) return <p className="text-sm text-muted-foreground">{t.billing.resourceOverview.unavailable}</p>;
  if (data?.domains.total === 0 && data.mailboxes.total === 0) return <MailboxPlanSetup />;
  const capacityGB = storageGB ?? (limits ? limits.storageMB / 1024 : undefined);
  return (
    <dl className="grid grid-cols-2 gap-4 rounded-xl bg-muted/40 p-4" aria-label={copy.mailStats}>
      <Count icon="globe" label={copy.domains} used={data?.domains.total} limit={limits?.domains} loading={loading} />
      <Count icon="inbox" label={copy.mailboxes} used={data?.mailboxes.total} limit={limits?.mailboxes} loading={loading} />
      <div className="col-span-2 flex items-center gap-3 border-t border-border/50 pt-3">
        <div className="min-w-0 flex-1">
          <dt className="text-xs text-muted-foreground">{copy.storage}</dt>
          <dd className="mt-1 text-sm font-medium tabular-nums" aria-busy={loading}>
            {data ? formatBytes(data.storageBytes) : "—"}
            {capacityGB != null && <span className="font-normal text-muted-foreground"> / {capacityGB.toLocaleString(locale)} GB</span>}
          </dd>
        </div>
        {capacityGB != null && capacityGB > 0 && (
          <ResourceRing label={copy.storage} used={data?.storageBytes ?? null} max={capacityGB * 1024 ** 3}>
            <Icon name="hard-drive" className="size-4 text-muted-foreground" />
          </ResourceRing>
        )}
      </div>
    </dl>
  );
}

export function SendingCardUsage({ configured, allowance }: { configured?: boolean; allowance?: number }) {
  const { t } = useI18n();
  const copy = t.emails.cloudClient;
  const domains = useSenderDomains(configured !== false);
  const usage = useSendingUsage(configured !== false);
  return (
    <div className="space-y-2 rounded-xl bg-muted/40 p-4">
      <dl className="grid grid-cols-2 gap-4">
        <Count icon="globe" label={copy.senderDomains} used={domains.data?.length} loading={domains.loading} />
        <Count icon="send" label={copy.monthlySending} used={usage.data?.usedPeriod ?? (configured === false ? 0 : undefined)}
          limit={usage.data?.policy.period ?? allowance} loading={usage.loading} />
      </dl>
      <p className="text-xs text-muted-foreground">{copy.workspaceAllowance}</p>
      {(domains.error || usage.error) && <p className="text-xs text-muted-foreground">{t.billing.resourceOverview.unavailable}</p>}
    </div>
  );
}
