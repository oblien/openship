"use client";

import { useEffect, useId, useState } from "react";
import Link from "next/link";
import type { ExternalSecretRef } from "@repo/core";
import type {
  ExternalSecretOptions,
  ExternalSecretScope,
  LinkExternalSecret,
} from "@repo/contracts";
import { api, getApiErrorMessage } from "@/lib/api/client";
import { endpoints } from "@/lib/api/endpoints";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/Modal";

type Row = { key: string; id?: string; externalSecret?: ExternalSecretRef };
type Props = ExternalSecretScope & {
  projectId: string;
  rows: Row[];
  disabled: boolean;
  onSaved(): Promise<void>;
};

export function ExternalSecretEditor({
  projectId,
  environment,
  serviceId,
  rows,
  disabled,
  onSaved,
}: Props) {
  const { t } = useI18n();
  const copy = t.projectSettings.externalSecrets;
  const [edit, setEdit] = useState<Row | null>(null);
  return (
    <div className="space-y-1">
      {rows
        .filter((row) => row.externalSecret)
        .map((row) => (
          <button
            type="button"
            key={row.key}
            disabled={disabled || !row.id}
            onClick={() => setEdit(row)}
            className="flex w-full items-center justify-between gap-3 rounded-lg bg-muted/40 px-3 py-2 text-start"
          >
            <code className="truncate text-foreground">{row.key}</code>
            <span className="truncate">
              {row.externalSecret!.path} / {row.externalSecret!.field}
            </span>
          </button>
        ))}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={disabled}
        onClick={() => setEdit({ key: "" })}
      >
        {copy.link}
      </Button>
      {edit && (
        <LinkDialog
          key={projectId + environment + (serviceId ?? "")}
          {...{ projectId, environment, serviceId, rows, disabled, onSaved }}
          edit={edit}
          close={() => setEdit(null)}
        />
      )}
    </div>
  );
}

function LinkDialog({
  projectId,
  environment,
  serviceId,
  rows,
  onSaved,
  edit,
  close,
}: Props & { edit: Row; close(): void }) {
  const { t } = useI18n();
  const copy = t.projectSettings.externalSecrets;
  const id = useId();
  const url = endpoints.projects.env(projectId) + "/external-secrets";
  const [stores, setStores] = useState<ExternalSecretOptions["stores"] | null>(null);
  const [connectionId, setConnection] = useState(edit.externalSecret?.connectionId ?? "");
  const [key, setKey] = useState(edit.key);
  const [path, setPath] = useState(edit.externalSecret?.path ?? "");
  const [field, setField] = useState(edit.externalSecret?.field ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    api
      .get<{ data: ExternalSecretOptions }>(url, {
        params: { environment, ...(serviceId && { serviceId }) },
      })
      .then(({ data }) => {
        if (active) {
          setStores(data.stores);
          setConnection((old) => old || data.stores[0]?.id || "");
        }
      })
      .catch((e) => {
        if (active) setError(getApiErrorMessage(e, copy.failed));
      });
    return () => {
      active = false;
    };
  }, [url, environment, serviceId, copy.failed]);
  const current = rows.find((row) => row.key === key);
  async function save(reference: ExternalSecretRef | null) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const input: LinkExternalSecret = {
        environment,
        serviceId,
        key,
        reference,
        previousId: current?.id ?? null,
      };
      await api.put(url, input);
      await onSaved();
      close();
    } catch (e) {
      setError(getApiErrorMessage(e, copy.failed));
      setBusy(false);
    }
  }
  return (
    <Modal isOpen closable={!busy} onClose={close} maxWidth="500px" width="94vw" zIndex={10010}>
      <form
        className="space-y-4 p-6"
        onSubmit={(e) => {
          e.preventDefault();
          void save({ connectionId, path, field });
        }}
      >
        <h3 className="pe-8 text-base font-medium">{copy.link}</h3>
        <p className="text-sm text-muted-foreground">{copy.hint}</p>
        {stores && stores.length > 0 && (
          <>
            <label htmlFor={id} className="block text-sm">
              {copy.store}
            </label>
            <CustomSelect
              id={id}
              variant="filled"
              value={connectionId}
              disabled={busy}
              options={stores.map((store) => ({ value: store.id, label: store.name }))}
              onChange={setConnection}
            />
            <label className="block space-y-1 text-sm">
              <span>{copy.variable}</span>
              <Input
                variant="filled"
                required
                pattern="[A-Za-z_][A-Za-z0-9_]*"
                maxLength={256}
                disabled={busy || !!edit.key}
                value={key}
                onChange={(e) => setKey(e.target.value)}
                placeholder="DATABASE_URL"
              />
            </label>
            <label className="block space-y-1 text-sm">
              <span>{copy.path}</span>
              <Input
                variant="filled"
                disabled={busy}
                maxLength={512}
                value={path}
                onChange={(e) => setPath(e.target.value)}
                placeholder="/payments"
              />
            </label>
            <label className="block space-y-1 text-sm">
              <span>{copy.field}</span>
              <Input
                variant="filled"
                required
                disabled={busy}
                maxLength={256}
                value={field}
                onChange={(e) => setField(e.target.value)}
                placeholder="DATABASE_URL"
              />
            </label>
            {!edit.key && current?.id && (
              <p className="text-sm text-muted-foreground">{copy.replace}</p>
            )}
          </>
        )}
        {stores?.length === 0 && (
          <p className="text-sm">
            {copy.noStore}{" "}
            <Link href="/settings?tab=connections" className="underline">
              {copy.connections}
            </Link>
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="flex items-center justify-end gap-2">
          {edit.externalSecret && (
            <Button type="button" variant="ghost" disabled={busy} onClick={() => void save(null)}>
              {copy.unlink}
            </Button>
          )}
          <Button type="button" variant="outline" disabled={busy} onClick={close}>
            {t.projectSettings.settingSection.cancel}
          </Button>
          <Button
            type="submit"
            disabled={busy || !stores?.some((store) => store.id === connectionId)}
          >
            {t.projectSettings.settingSection.save}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
