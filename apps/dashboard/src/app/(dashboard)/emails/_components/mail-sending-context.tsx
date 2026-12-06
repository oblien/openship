"use client";

import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import type { ManagedMailSummary, SendingDomainStatus } from "@repo/contracts/managed-mail";
import { getApiErrorCode } from "@/lib/api/client";
import { createManagedMailApi, managedMailApi } from "@/lib/api/managed-mail";
import { useResourceScope } from "@/hooks/use-scoped-resource";
import { SendingDomainUpgradeDialog } from "./sending-domain-upgrade-dialog";

type SendingClient = Omit<typeof managedMailApi, "domain"> & {
  domain(name: string): Promise<SendingDomainStatus | null>;
};
const SendingApi = createContext<SendingClient>(managedMailApi);
export const useSendingApi = () => useContext(SendingApi);
export const SendingApiProvider = SendingApi.Provider;

type ScopeProps = { serviceId?: string; summary?: ManagedMailSummary; children: ReactNode };

export function MailPlanScope(props: ScopeProps) {
  const scope = useResourceScope();
  return <ScopedSending key={JSON.stringify([scope, props.serviceId])} {...props} />;
}

function ScopedSending({ serviceId, summary, children }: ScopeProps) {
  const [limited, setLimited] = useState(false);
  const api = useMemo(() => {
    const client = serviceId ? createManagedMailApi(serviceId) : managedMailApi;
    return {
      ...client,
      async domain(name: string) {
        try {
          return await client.domain(name);
        } catch (error) {
          if (getApiErrorCode(error) !== "MAIL_SENDING_DOMAIN_LIMIT") throw error;
          setLimited(true);
          return null;
        }
      },
    };
  }, [serviceId]);
  return (
    <SendingApiProvider value={api}>
      {children}
      {limited && (
        <SendingDomainUpgradeDialog
          summary={summary}
          reservation={serviceId === "reservation"}
          onClose={() => setLimited(false)}
        />
      )}
    </SendingApiProvider>
  );
}
