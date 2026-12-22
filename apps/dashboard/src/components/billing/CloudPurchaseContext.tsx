"use client";

import { createContext, useCallback, useContext, useId, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/components/i18n-provider";
import { cn } from "@/lib/utils";
import { Tabs } from "@/components/ui/Tabs";

export type PurchaseMode = "monthly" | "manage" | "email";
type PurchaseContext = {
  mode: PurchaseMode;
  management: boolean;
  email: boolean;
  intro: { title: string; description: string };
  selectMode: (mode: PurchaseMode) => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  id: string;
  tabs: "header" | "inline" | "none";
  detailsTarget: HTMLDivElement | null;
  setDetailsTarget: (target: HTMLDivElement | null) => void;
  controlsTarget: HTMLElement | null;
  setControlsTarget: (target: HTMLElement | null) => void;
};

const CloudPurchaseContext = createContext<PurchaseContext | null>(null);

/** View selection only. Checkout terms always come from the billing API. */
export function CloudPurchaseProvider({
  children,
  tabs = "inline",
  scopeKey = "",
  management = false,
  product,
  navigateProduct,
}: {
  children: ReactNode;
  tabs?: PurchaseContext["tabs"];
  scopeKey?: string;
  /** Billing can also offer management of customer-owned servers. */
  management?: boolean;
  product?: PurchaseMode;
  navigateProduct?: (mode: PurchaseMode) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const defaultMode = product ?? "monthly";
  const [selection, setSelection] = useState({ scopeKey, mode: defaultMode });
  const [pending, setPending] = useState({ scopeKey, busy: false });
  const [detailsTarget, setDetailsTarget] = useState<HTMLDivElement | null>(null);
  const [controlsTarget, setControlsTarget] = useState<HTMLElement | null>(null);
  const canRestore = tabs !== "none" && selection.scopeKey === scopeKey && (selection.mode !== "manage" || management);
  const mode = canRestore ? selection.mode : defaultMode;
  const busy = pending.scopeKey === scopeKey && pending.busy;
  const setBusy = useCallback(
    (busy: boolean) => {
      setPending((previous) =>
        !busy && previous.scopeKey !== scopeKey ? previous : { scopeKey, busy },
      );
    },
    [scopeKey],
  );

  return (
    <CloudPurchaseContext.Provider
      value={{
        mode,
        management,
        email: !!navigateProduct,
        intro:
          mode === "email" ? { title: t.emails.cloudClient.plans, description: t.emails.cloudClient.pricingIntro } : mode === "manage"
            ? { title: t.billing.purchase.manage, description: t.billing.managementPlans.description }
            : {
                title: t.billing.onboarding.compareTitle,
                description: t.billing.workspaces.description,
              },
        id,
        tabs,
        busy,
        setBusy,
        detailsTarget,
        setDetailsTarget,
        controlsTarget,
        setControlsTarget,
        selectMode: (mode) => {
          if (busy) return;
          if (mode === "email" || product === "email") { navigateProduct?.(mode); return; }
          if (mode !== "manage" || management) setSelection({ scopeKey, mode });
        },
      }}
    >
      {children}
    </CloudPurchaseContext.Provider>
  );
}

/** Standalone server setup and destination dialogs reuse the same purchase view. */
export function CloudPurchaseScope({ children }: { children: ReactNode }) {
  const parent = useContext(CloudPurchaseContext);
  return parent ? children : <CloudPurchaseProvider>{children}</CloudPurchaseProvider>;
}

export function useOptionalCloudPurchase() {
  return useContext(CloudPurchaseContext);
}

export function useCloudPurchase() {
  const context = useOptionalCloudPurchase();
  if (!context) throw new Error("Cloud purchase controls require CloudPurchaseProvider");
  return context;
}

export function CloudPurchaseTabs({ children }: { children?: ReactNode }) {
  const { t } = useI18n();
  const purchase = useCloudPurchase();
  const tabControls = purchase.tabs === "header" && purchase.mode !== "monthly";
  return (
    <div className="space-y-4">
      {purchase.tabs === "inline" && (
        <div ref={purchase.setDetailsTarget} hidden={purchase.mode === "manage"} className="empty:hidden" />
      )}
      <fieldset disabled={purchase.busy} aria-busy={purchase.busy} className="@container/purchase min-w-0">
        <div
          className={cn(
            "flex min-w-0 items-center gap-3",
            purchase.management ? "border-b border-border/50" : "justify-between",
            children && "flex-wrap",
            tabControls && "@max-[52rem]/purchase:flex-col @max-[52rem]/purchase:items-stretch @max-[52rem]/purchase:border-b-0",
          )}
        >
          {purchase.management && <Tabs
            tabs={[
              { key: "monthly", label: t.billing.purchase.monthly },
              { key: "manage", label: t.billing.purchase.manage },
              ...(purchase.email ? [{ key: "email" as const, label: t.emails.cloudClient.plans }] : []),
            ]}
            value={purchase.mode}
            size={purchase.email ? "sm" : "md"}
            onChange={purchase.selectMode}
            idPrefix={purchase.id}
            ariaLabel={t.billing.purchase.mode}
            className={cn(
              "flex-1",
              children && "basis-64",
              tabControls ? "@min-[52rem]/purchase:border-b-0" : "border-b-0",
            )}
          />}
          {(purchase.tabs === "inline" || tabControls) && (
            <div
              ref={purchase.setControlsTarget}
              className={tabControls
                ? "flex min-w-0 justify-end empty:hidden @min-[52rem]/purchase:max-w-[60%] @min-[52rem]/purchase:pb-1.5"
                : "max-w-full shrink-0 empty:hidden"}
            />
          )}
          {children}
        </div>
      </fieldset>
    </div>
  );
}

/** Keep the picker and its form state in one place while sharing the page's purchase header. */
export function CloudPurchaseHeaderContent({
  mode,
  details,
  controls,
}: {
  mode: PurchaseMode;
  details?: ReactNode;
  controls: ReactNode;
}) {
  const purchase = useOptionalCloudPurchase();
  if (!purchase || purchase.tabs === "none") return controls;
  // Compute stays mounted to preserve drafts while Manage owns the header.
  if (purchase.mode !== mode) return null;
  return (
    <>
      {details && purchase.detailsTarget && createPortal(details, purchase.detailsTarget)}
      {purchase.controlsTarget && createPortal(controls, purchase.controlsTarget)}
    </>
  );
}
