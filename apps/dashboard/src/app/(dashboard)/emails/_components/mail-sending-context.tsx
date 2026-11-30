"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { createManagedMailApi, managedMailApi } from "@/lib/api/managed-mail";

const SendingApi = createContext(managedMailApi);
export const useSendingApi = () => useContext(SendingApi);
export const SendingApiProvider = SendingApi.Provider;

export function MailPlanScope({ serviceId, children }: { serviceId?: string; children: ReactNode }) {
  const api = useMemo(() => serviceId ? createManagedMailApi(serviceId) : managedMailApi, [serviceId]);
  return <SendingApiProvider value={api}>{children}</SendingApiProvider>;
}
