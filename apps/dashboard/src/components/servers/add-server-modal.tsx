"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { systemApi, type ServerInfo } from "@/lib/api/system";
import { usePlatform } from "@/context/PlatformContext";
import {
  ManagedServerSetup,
  ServerAcquisitionAction,
  type ServerAcquisitionMode,
} from "./ServerAcquisition";
import type { CloudWorkspaceSummary } from "@repo/contracts";
import { useResourceScope } from "@/hooks/use-scoped-resource";
import { getApiRequestScopeVersion } from "@/lib/api/client";
import { CloudDeployPlanModal } from "@/components/billing/CloudDeployPlanModal";
import { CloudPurchaseProvider } from "@/components/billing/CloudPurchaseContext";
import { useI18n } from "@/components/i18n-provider";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import { useModal } from "@/context/ModalContext";
import { ServerProviderPicker } from "./ServerProviderPicker";
import { ServerForm } from "./server-form";
import { Button } from "@/components/ui/button";
import { Icon } from "@repo/ui/icons";

function AddServerDialog({
  onCancel,
  onManaged,
  onConnected,
  connectedOnly = false,
  migrationSource = false,
  initialMode,
}: {
  onCancel: () => void;
  onManaged: (
    server: CloudWorkspaceSummary,
    needsPlan: boolean,
    checkoutUrl?: string,
  ) => Promise<void>;
  onConnected: (server: ServerInfo) => void;
  connectedOnly?: boolean;
  migrationSource?: boolean;
  initialMode?: ServerAcquisitionMode;
}) {
  const { t } = useI18n();
  const { selfHosted } = usePlatform();
  const [mode, setMode] = useState<ServerAcquisitionMode>(
    initialMode ?? (selfHosted ? "connected" : "managed"),
  );
  const managed = !connectedOnly && mode === "managed";
  const { dialog, onKeyDown } = useDialogFocus(onCancel);
  const sshForm = (
    <ServerForm
      variant="modal"
      migrationSource={migrationSource}
      onCancel={onCancel}
      onSaved={({ server }) => onConnected(server)}
    />
  );
  return (
    <div
      ref={dialog}
      role="dialog"
      aria-modal="true"
      aria-label={managed ? t.billing.workspaces.create : t.servers.acquire.connected.label}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className={`flex max-h-[calc(100dvh-2rem)] min-h-0 flex-col outline-none ${
        managed ? "rounded-2xl bg-linear-to-br from-white/35 via-white/5 to-transparent inset-ring inset-ring-white/40 dark:from-white/8 dim:from-white/8 dark:via-white/2 dim:via-white/2 dark:inset-ring-white/10 dim:inset-ring-white/10" : ""
      }`}
      style={{ width: `min(${managed ? "1440px" : "720px"}, calc(100vw - 2rem))` }}
    >
      {managed && (
        <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 px-5 py-4">
          <h2 className="me-auto text-lg font-semibold tracking-tight">{t.billing.workspaces.create}</h2>
          <div className="order-last flex w-full sm:order-none sm:w-auto">
            <ServerAcquisitionAction value={mode} onChange={setMode} />
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onCancel}
            aria-label={t.billing.workspaces.returnToSetup}
          >
            <Icon name="close" className="size-4" />
          </Button>
        </header>
      )}
      <div className={`min-h-0 space-y-4 overflow-y-auto ${managed ? "px-5 pb-5" : ""}`}>
        {!managed && !connectedOnly && (
          <div className="flex justify-end">
            <ServerAcquisitionAction value={mode} onChange={setMode} />
          </div>
        )}
        {managed ? (
          <ManagedServerSetup onReady={onManaged} preserveProject />
        ) : (
          <>
            {sshForm}
            {!migrationSource && <ServerProviderPicker onConnected={onConnected} />}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Open the add-server panel as a modal from anywhere a server is required.
 *
 * Every flow that needs a server (deploy, app install, mail setup, backup
 * destinations, jobs, migrations) used to dead-end at "connect a server first"
 * plus a link to /servers/new — a full navigation that threw away whatever the
 * user had configured. Adding a server is a 30-second credentials form, so it
 * belongs on top of the flow, not instead of it.
 *
 * The panel is the same ServerForm the /servers routes render, in its modal
 * chrome: credentials only, no component-install step (that can be finished on
 * the server detail page later).
 *
 * `onCreated` receives the saved server so the caller can select it right away.
 */
export function useAddServerModal({
  connectedOnly = false,
  migrationSource = false,
  initialMode,
}: {
  connectedOnly?: boolean;
  migrationSource?: boolean;
  initialMode?: ServerAcquisitionMode;
} = {}) {
  const { showModal, hideModal } = useModal();
  const contextKey = useResourceScope();
  const openDialogs = useRef(new Set<string>());
  useEffect(
    () => () => {
      for (const id of openDialogs.current) hideModal(id);
      openDialogs.current.clear();
    },
    [contextKey, hideModal],
  );

  return useCallback(
    (onCreated?: (server: ServerInfo) => void) => {
      let id = "";
      let active = true;
      const scope = getApiRequestScopeVersion();
      const isCurrent = () => active && scope === getApiRequestScopeVersion();
      id = showModal({
        width: "auto",
        surface: connectedOnly ? "default" : "frosted",
        maxWidth: "calc(100vw - 2rem)",
        maxHeight: "calc(100dvh - 2rem)",
        overflow: "hidden",
        showCloseButton: false,
        onClose: () => {
          active = false;
          openDialogs.current.delete(id);
        },
        // Pickers live inside other modals (backup destination, adopt mail,
        // the migration wizard), and a plain <Modal> defaults to z-10000 — the
        // same value ModalContext hands out first, which would leave this panel
        // tied with its own host. Sit deliberately above it.
        zIndex: 10500,
        customContent: (
          <CloudPurchaseProvider>
            <AddServerDialog
              initialMode={initialMode}
              connectedOnly={connectedOnly}
              migrationSource={migrationSource}
              onCancel={() => hideModal(id)}
              onManaged={async (managed, needsPlan, checkoutUrl) => {
                if (!isCurrent()) return;
                const server = await systemApi.getServerById(managed.serverId);
                if (!isCurrent()) return;
                onCreated?.(server);
                hideModal(id);
                if (!needsPlan) return;
                let plansId = "";
                plansId = showModal({
                  width: "100%",
                  surface: "frosted",
                  maxWidth: checkoutUrl ? "560px" : "1440px",
                  maxHeight: "calc(100dvh - 2rem)",
                  overflow: "hidden",
                  showCloseButton: false,
                  zIndex: 10500,
                  onClose: () => {
                    openDialogs.current.delete(plansId);
                  },
                  customContent: (
                    <CloudDeployPlanModal
                      workspaceId={managed.id}
                      serverName={managed.name}
                      initialCheckoutUrl={checkoutUrl}
                      onClose={() => hideModal(plansId)}
                    />
                  ),
                });
                openDialogs.current.add(plansId);
              }}
              onConnected={(server) => {
                if (!isCurrent()) return;
                hideModal(id);
                onCreated?.(server);
              }}
            />
          </CloudPurchaseProvider>
        ),
      });
      openDialogs.current.add(id);
      return id;
    },
    [showModal, hideModal, contextKey, connectedOnly, migrationSource, initialMode],
  );
}
