import type { ReactNode } from "react";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";

/** Keep the domain, its verification state and the next action together. */
export function DnsReviewHeader({ title, domain, verified, status, actions }: {
  title: string;
  domain: ReactNode;
  verified?: boolean;
  status?: ReactNode;
  actions: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <header className="@container/review min-w-0 rounded-2xl bg-card p-4">
      <div className="flex flex-col gap-4 @min-[42rem]/review:flex-row @min-[42rem]/review:items-center">
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
            <h2 className="text-base font-semibold tracking-tight">{title}</h2>
            {domain}
            {verified && (
              <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                <Icon name="check-circle" className="size-4 text-success" />
                {t.emails.cloudClient.ownershipVerified}
              </span>
            )}
          </div>
          {status}
        </div>
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
      </div>
    </header>
  );
}
