"use client";

import { useEffect, useRef, useState } from "react";
import { serverCheckoutLink, type ServerPurchaseProvider } from "@repo/core";
import { useI18n } from "@/components/i18n-provider";
import { useSession } from "@/lib/auth-client";
import { useToast } from "@/context/ToastContext";
import { getApiErrorMessage, getApiRequestScopeVersion } from "@/lib/api/client";
import { systemApi } from "@/lib/api/system";

export function useServerPurchase() {
  const { data: session } = useSession();
  const { showToast } = useToast();
  const { t } = useI18n();
  const lock = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [busy, setBusy] = useState(false);
  async function buy(provider: ServerPurchaseProvider, regionId: string) {
    const organization = session?.session.activeOrganizationId;
    if (!organization || lock.current) return;
    const version = getApiRequestScopeVersion();
    lock.current = true;
    setBusy(true);
    try {
      const data = await systemApi.openServerPurchase({ provider: provider.id, region: regionId });
      if (!mounted.current || getApiRequestScopeVersion() !== version) return;
      if (
        data.organizationId !== organization ||
        data.provider !== provider.id ||
        data.region !== regionId
      )
        throw new Error(t.servers.providerPicker.changed);
      const link = serverCheckoutLink(provider.checkout, data.url);
      location.assign(link.href);
    } catch (error) {
      if (mounted.current && getApiRequestScopeVersion() === version)
        showToast(
          getApiErrorMessage(error, t.servers.providerPicker.buyFailed),
          "error",
          provider.label,
        );
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return { buy, busy, signedIn: !!session?.session.activeOrganizationId };
}
