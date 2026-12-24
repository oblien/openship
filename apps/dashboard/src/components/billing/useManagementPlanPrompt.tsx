"use client";

import { useCallback, useEffect, useState } from "react";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { PlanChangeModal } from "./PlanChangeModal";
import { useResourceScope } from "@/hooks/use-scoped-resource";
import { ApiError, getApiErrorCode } from "@/lib/api/client";
import { ManagementPlan } from "./ManagementPlan";
import { useManagementPlan } from "./useManagementPlan";

function PlanPrompt({ close, continueSetup }: { close: () => void; continueSetup?: () => void }) {
  const { t } = useI18n();
  const resource = useManagementPlan({ refreshIdle: false });
  const { data, error, loading } = resource;
  const [busy, setBusy] = useState(false);
  // Opening setup is available to members without billing:read. The server
  // checks the allowance again when it admits the actual connection.
  const hasSlot = data && data.active && data.connectedServers < data.serverLimit;
  const proceed = !!continueSetup && !loading && (!!error || !!hasSlot);
  useEffect(() => {
    if (proceed) continueSetup?.();
  }, [proceed, continueSetup]);
  if (continueSetup && loading) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {t.billing.managementPlans.checkingAccess}
      </p>
    );
  }
  if (proceed) return null;
  return (
    <PlanChangeModal
      title={t.servers.list.addServer}
      width={880}
      zIndex={10600}
      busy={busy}
      onClose={close}
    >
      {continueSetup && (
        <div className="mb-4 flex items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground">
            {t.servers.providerPicker.includedManagement}
          </p>
          <Button variant="secondary" disabled={busy} onClick={continueSetup}>
            {t.servers.providerPicker.viewOptions}
          </Button>
        </div>
      )}
      <ManagementPlan resource={resource} embedded onBusyChange={setBusy} />
    </PlanChangeModal>
  );
}

/** Fetch pricing only after an Add action or an authoritative plan refusal. */
export function useManagementPlanPrompt() {
  const scope = useResourceScope();
  const [request, setRequest] = useState<{ scope: string; continueSetup?: () => void } | null>(
    null,
  );
  const close = useCallback(() => setRequest(null), []);
  useEffect(close, [scope, close]);
  const continueSetup = useCallback(() => {
    close();
    request?.continueSetup?.();
  }, [request, close]);
  function onRefusal(error: unknown) {
    if (
      !(error instanceof ApiError) ||
      error.status !== 402 ||
      getApiErrorCode(error) !== "MANAGEMENT_PLAN_REQUIRED"
    )
      return false;
    setRequest({ scope });
    return true;
  }
  return {
    checkAdd: (continueSetup: () => void) => setRequest({ scope, continueSetup }),
    onRefusal,
    dialog: request?.scope === scope && (
      <PlanPrompt close={close} continueSetup={request.continueSetup ? continueSetup : undefined} />
    ),
  };
}
