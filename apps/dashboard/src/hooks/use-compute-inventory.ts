import { useCallback, useEffect, useRef } from "react";
import { isComputeOperationActive, type ComputeProvider } from "@repo/core";
import type { ComputeDestinationSummary } from "@repo/contracts";
import { listComputeDestinations } from "@/lib/api/compute-destinations";
import { useI18n } from "@/components/i18n-provider";
import { useToast } from "@/components/toast";
import { useScopedResource } from "./use-scoped-resource";

const poll = (rows: ComputeDestinationSummary[]) =>
  rows.some((row) => isComputeOperationActive(row.state)) ? 4000 : 0;

export function useComputeInventory(
  provider: ComputeProvider | undefined,
  credentialId?: string,
  resourceId?: string | null,
) {
  const { t } = useI18n();
  const { toast } = useToast();
  const pending = useRef<Pick<ComputeDestinationSummary, "id" | "name" | "credentialId"> | null>(
    null,
  );
  const inventory = useScopedResource(
    useCallback(async () => {
      if (!provider) return [];
      const filter = { provider, credentialId };
      const active = await listComputeDestinations(filter);
      if (
        !resourceId ||
        pending.current?.id !== resourceId ||
        active.some((item) => item.id === resourceId)
      )
        return active;
      // Only read history once the watched resource leaves the active inventory.
      const history = await listComputeDestinations({
        provider,
        credentialId: pending.current.credentialId ?? credentialId,
        history: "include",
      });
      const receipt = history.find((item) => item.id === resourceId && item.state === "deleted");
      return receipt ? [...active, receipt] : active;
    }, [provider, credentialId, resourceId]),
    poll,
  );
  const row = resourceId ? inventory.data?.find((item) => item.id === resourceId) : undefined;
  useEffect(() => {
    if (row?.state === "deleting") pending.current = row;
    else if (row?.state === "deleted" && pending.current?.id === row.id) {
      const { name } = pending.current;
      toast(
        "success",
        t.servers.compute.deletion.complete.replace("{name}", () => name),
      );
      pending.current = null;
    } else if (pending.current?.id !== resourceId) pending.current = null;
  }, [row, resourceId, t, toast]);
  // A fast removal can finish between the mutation response and the first inventory poll.
  const deletionAccepted = (accepted: ComputeDestinationSummary) => {
    pending.current = accepted;
    inventory.refresh();
  };
  return { ...inventory, deletionAccepted };
}
