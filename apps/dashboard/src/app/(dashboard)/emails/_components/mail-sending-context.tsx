"use client";

import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import type { ManagedMailSummary, SendingDomainStatus } from "@repo/contracts/managed-mail";
import { getApiErrorCode } from "@/lib/api/client";
import { createManagedMailApi, managedMailApi } from "@/lib/api/managed-mail";
import { useResourceScope } from "@/hooks/use-scoped-resource";
import { MailPlanUpgradeDialog } from "./mail-plan-upgrade-dialog";

export type UpgradeReason = "plans" | "inboxPlans" | "senderDomains" | "inboxDomains" | "mailboxes";

type SendingClient = Omit<typeof managedMailApi, "domain"> & {
  canManageMailBilling?: boolean;
  showUpgrade?(reason: UpgradeReason): void;
  domain(name: string): Promise<SendingDomainStatus | null>;
};
const SendingApi = createContext<SendingClient>(managedMailApi);
export const useSendingApi = () => useContext(SendingApi);
export const SendingApiProvider = SendingApi.Provider;

type ScopeProps = {
  serviceId?: string;
  summary?: ManagedMailSummary;
  onSendingLimit?: () => void;
  children: ReactNode;
};

export function MailPlanScope(props: ScopeProps) {
  const scope = useResourceScope();
  return <ScopedSending key={JSON.stringify([scope, props.serviceId])} {...props} />;
}

function ScopedSending({ serviceId, summary, onSendingLimit, children }: ScopeProps) {
  const [upgrade, setUpgrade] = useState<UpgradeReason | null>(null);
  const canManageMailBilling = summary?.canManageMailBilling !== false;
  const canChangePlan = canManageMailBilling && !(
    summary?.subscriptionTarget === "account" && summary.subscriptionPlan?.renewalGrace
  );
  const api = useMemo(() => {
    const client = serviceId ? createManagedMailApi(serviceId) : managedMailApi;
    return {
      ...client,
      canManageMailBilling,
      showUpgrade: canChangePlan && summary?.plan ? setUpgrade : undefined,
      async domain(name: string) {
        try {
          return await client.domain(name);
        } catch (error) {
          if (!canChangePlan || getApiErrorCode(error) !== "MAIL_SENDING_DOMAIN_LIMIT") throw error;
          if (onSendingLimit) onSendingLimit();
          else setUpgrade("senderDomains");
          return null;
        }
      },
    };
  }, [serviceId, summary?.plan, canManageMailBilling, canChangePlan, onSendingLimit]);
  return (
    <SendingApiProvider value={api}>
      {children}
      {canChangePlan && upgrade && (
        <MailPlanUpgradeDialog
          reason={upgrade}
          summary={summary}
          reservation={serviceId === "reservation"}
          onClose={() => setUpgrade(null)}
        />
      )}
    </SendingApiProvider>
  );
}
