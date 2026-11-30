"use client";

import { useRef, useState } from "react";
import { Icon } from "@repo/ui/icons";
import { billingApi } from "@/lib/api/billing";
import { getApiErrorMessage, getApiRequestScopeVersion } from "@/lib/api/client";
import { useToast } from "@/context/ToastContext";
import { Button } from "@/components/ui/button";
import { useSession } from "@/lib/auth-client";

export function NamespaceDashboardLink({
  workspaceId,
}: {
  workspaceId?: string;
}) {
  const [choices, setChoices] = useState<{ id: string; name: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const { showToast } = useToast();
  const { data: session } = useSession();
  async function open(selected?: string) {
    if (pending.current || !session?.user.id) return;
    const scope = getApiRequestScopeVersion();
    pending.current = true;
    setBusy(true);
    try {
      const reply = await billingApi.namespaceLink({ workspaceId: selected });
      if (getApiRequestScopeVersion() !== scope) return;
      if ("workspaces" in reply) {
        setChoices(reply.workspaces);
        return;
      }
      if (
        reply.organizationId !== session.session.activeOrganizationId ||
        (selected && reply.workspaceId !== selected)
      )
        throw new Error("Your workspace changed. Open a fresh link.");
      location.assign(reply.url);
    } catch (error) {
      if (getApiRequestScopeVersion() === scope)
        showToast(getApiErrorMessage(error, "Unable to open Oblien."), "error", "Oblien");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <div>
      {choices.length ? (
        <label className="text-sm font-medium">
          Choose a Cloud workspace
          <select
            className="ml-2 rounded-lg bg-secondary p-2"
            defaultValue=""
            disabled={busy}
            onChange={(e) => void open(e.target.value)}
          >
            <option value="" disabled>
              Select workspace
            </option>
            {choices.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <Button
          variant="secondary"
          disabled={busy || !session}
          onClick={() => void open(workspaceId)}
        >
          <Icon name="external-link" className="size-4" />
          Manage in Oblien
        </Button>
      )}
    </div>
  );
}
