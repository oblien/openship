import { ServiceStatusIndicator } from "@/components/services/ServiceStatusBadge";
import { useI18n } from "@/components/i18n-provider";
import type { Credential } from "@/lib/api/credentials";

export function ConnectionStatus({
  accounts,
  detail = false,
}: {
  accounts: readonly Credential[];
  detail?: boolean;
}) {
  const { t } = useI18n();
  const copy = t.settings.credentials;
  const invalid = accounts.some((row) => row.status === "invalid");
  const verified = accounts.some((row) => row.status === "active" && row.lastVerifiedAt);
  const status = invalid ? "failed" : verified ? "running" : "unknown";
  const label = invalid
    ? copy.badgeInvalid
    : verified
      ? detail
        ? copy.badgeActive
        : t.settings.cloud.connected
      : accounts.length
        ? copy.badgeSaved
        : copy.notConnected;
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
      <ServiceStatusIndicator status={status} />
      {label}
    </span>
  );
}
