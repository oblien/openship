"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { SkeletonBlock } from "@/components/ui/Skeleton";
import { credentialsApi, type Credential } from "@/lib/api/credentials";
import { getApiErrorMessage } from "@/lib/api/client";

export function CloudflareAccountPicker({
  credentialId,
  onSaved,
}: {
  credentialId: string;
  onSaved: (credential: Credential) => void | Promise<void>;
}) {
  const { t } = useI18n();
  const copy = t.deploy.workerPlan;
  const [accounts, setAccounts] = useState<{ id: string; name: string }[]>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    credentialsApi.cloudflareInventory(credentialId, { kind: "Account" }).then(
      ({ data }) => {
        if (active) setAccounts(data.items);
      },
      (reason) => {
        if (active) setError(getApiErrorMessage(reason, copy.inventoryError));
      },
    );
    return () => {
      active = false;
    };
  }, [credentialId, retry, copy.inventoryError]);

  async function choose(accountId: string) {
    setBusy(accountId);
    setError("");
    try {
      const { data } = await credentialsApi.update(credentialId, { values: { accountId } });
      await onSaved(data);
    } catch (reason) {
      setError(getApiErrorMessage(reason, copy.inventoryError));
    } finally {
      setBusy("");
    }
  }
  return (
    <div className="space-y-3">
      <p className="text-sm font-medium">{copy.chooseAccount}</p>
      {!accounts && !error && <SkeletonBlock className="h-16 w-full" />}
      {accounts?.map((account) => (
        <Button
          key={account.id}
          variant="secondary"
          disabled={!!busy}
          aria-busy={busy === account.id}
          className="flex h-auto w-full flex-wrap justify-between gap-2 py-3"
          onClick={() => void choose(account.id)}
          type="button"
        >
          <span className="truncate">{account.name}</span>
          <code className="text-xs text-muted-foreground">{account.id}</code>
        </Button>
      ))}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      {error && (
        <Button
          type="button"
          variant="secondary"
          onClick={() => {
            setAccounts(undefined);
            setError("");
            setRetry((value) => value + 1);
          }}
        >
          {t.autoDns.retry}
        </Button>
      )}
    </div>
  );
}
