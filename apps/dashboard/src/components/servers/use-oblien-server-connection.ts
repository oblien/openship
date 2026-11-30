"use client";

import { useEffect, useRef, useState } from "react";
import { reportCaughtError } from "@repo/core/diagnostics";
import { useToast } from "@/context/ToastContext";
import { useI18n } from "@/components/i18n-provider";
import { getApiErrorMessage, getApiRequestScopeVersion } from "@/lib/api/client";
import { credentialsApi, type Credential } from "@/lib/api/credentials";
import { systemApi, type ServerInfo } from "@/lib/api/system";
import { authorizeConnection } from "@/lib/authorize-connection";

export function useOblienServerConnection(onConnected: (server: ServerInfo) => void) {
  const { showToast } = useToast();
  const { t } = useI18n();
  const [available, setAvailable] = useState<boolean | null>(null);
  const [saved, setSaved] = useState<Credential[]>([]);
  const [busy, setBusy] = useState(false);
  const operation = useRef<AbortController | null>(null);

  useEffect(() => {
    let active = true;
    void credentialsApi
      .providers()
      .then(async ({ data }) => {
        if (!active) return;
        const enabled = data.some((p) => p.id === "oblien" && p.authorization?.available);
        setAvailable(enabled);
        if (!enabled) return;
        const list = await credentialsApi.list();
        if (active)
          setSaved(list.data.filter((c) => c.provider === "oblien" && c.status === "active"));
      })
      .catch((error) => {
        if (active) {
          setAvailable((previous) => previous ?? false);
          reportCaughtError(error, "dashboard/servers/connection-providers");
        }
      });
    return () => {
      active = false;
      operation.current?.abort();
      operation.current = null;
    };
  }, []);

  async function connect(setup?: "new", existing?: Credential) {
    if (operation.current) return;
    const controller = new AbortController();
    const version = getApiRequestScopeVersion();
    operation.current = controller;
    setBusy(true);
    try {
      const credential =
        existing ??
        (await authorizeConnection(
          "oblien",
          `Oblien VM ${crypto.randomUUID()}`,
          controller.signal,
          t.servers.providerPicker.expired,
          setup,
        ));
      if (version !== getApiRequestScopeVersion() || controller.signal.aborted) return;
      if (!existing)
        setSaved((list) => [...list.filter((c) => c.id !== credential.id), credential]);
      const server = await systemApi.createServerEntry({ oblienCredentialId: credential.id });
      if (version === getApiRequestScopeVersion() && !controller.signal.aborted)
        onConnected(server);
    } catch (error) {
      if (!controller.signal.aborted && version === getApiRequestScopeVersion())
        showToast(
          getApiErrorMessage(error, t.servers.providerPicker.connectFailed),
          "error",
          "Oblien",
        );
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setBusy(false);
      }
    }
  }
  return { available, saved, busy, connect };
}
