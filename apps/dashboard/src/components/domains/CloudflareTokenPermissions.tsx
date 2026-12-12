"use client";

import type { ApiTokenOwner } from "@repo/core";
import { CloudflareTokenLinks } from "@/components/credentials/CloudflareTokenLinks";
import { Icon } from "@repo/ui/icons";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";

export function CloudflareTokenPermissions({
  owner, accountId, zone, manageRecords, recordsDenied, onManageConnection, onRetry, onUseManual,
}: {
  owner?: ApiTokenOwner;
  accountId?: string;
  zone?: string;
  manageRecords: boolean;
  recordsDenied?: boolean;
  onManageConnection: () => void;
  onRetry: () => void;
  onUseManual?: () => void;
}) {
  const { t } = useI18n();
  const copy = t.autoDns.zonePicker;
  return (
    <div className="space-y-3 rounded-xl bg-muted/40 p-3.5">
      <div className="flex items-start gap-2.5">
        <Icon name="lock" aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 space-y-1">
          <p role="alert" className="break-words text-sm font-medium">
            {zone ? interpolate(recordsDenied ? copy.recordsDenied : copy.zoneDenied, { zone }) : copy.zoneListDenied}
          </p>
          <p className="text-sm text-muted-foreground">{manageRecords ? copy.editZonePolicy : copy.editListingPolicy}</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <CloudflareTokenLinks accountId={accountId} showUserTokens={owner !== "account"} />
        <Button type="button" variant="secondary" size="sm" onClick={onManageConnection}>
          {t.actions.completion.manageConnection}
        </Button>
        <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
          <Icon name="refresh" aria-hidden className="size-4" />
          {t.autoDns.checkAgain}
        </Button>
        {onUseManual && (
          <Button type="button" variant="ghost" size="sm" onClick={onUseManual}>
            {t.autoDns.manualSetup}
          </Button>
        )}
      </div>
    </div>
  );
}
