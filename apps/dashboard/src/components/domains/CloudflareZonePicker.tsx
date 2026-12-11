"use client";

import { useEffect, useId, useState } from "react";
import { Icon } from "@repo/ui/icons";
import { isValidCustomHostname, type CredentialProvider } from "@repo/core";
import { CredentialForm } from "@/components/credentials/CredentialForm";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { Input } from "@/components/ui/input";
import { SkeletonBlock, SkeletonRegion } from "@/components/ui/Skeleton";
import { authClient } from "@/lib/auth-client";
import { credentialsApi, type Credential } from "@/lib/api/credentials";
import { dnsApi } from "@/lib/api/dns";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import { getApiErrorCode, getApiErrorMessage } from "@/lib/api/client";

type Zone = { id: string; name: string };

export function CloudflareZonePicker({
  hostname,
  onChoose,
  onClose,
}: {
  hostname: string;
  onChoose: (hostname: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const copy = t.autoDns.zonePicker;
  const id = useId();
  const [busy, setBusy] = useState(false);
  const { dialog, onKeyDown } = useDialogFocus(() => {
    if (!busy) onClose();
  });
  const [reservedNames, setReservedNames] = useState<string[]>([]);
  const [reconnect, setReconnect] = useState(false);
  const [provider, setProvider] = useState<CredentialProvider>();
  const [connections, setConnections] = useState<Credential[]>([]);
  const [connectionId, setConnectionId] = useState("");
  const [zones, setZones] = useState<Zone[]>([]);
  const [zoneId, setZoneId] = useState("");
  const [label, setLabel] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [catalogRetry, setCatalogRetry] = useState(0);
  const [zoneRetry, setZoneRetry] = useState(0);
  const [canConnect, setCanConnect] = useState(false);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError("");
    void Promise.all([
      credentialsApi.providers(),
      credentialsApi.list(),
      authClient.organization.getActiveMemberRole(),
    ])
      .then(([catalog, saved, role]) => {
        if (!current) return;
        if (role.error) throw new Error(role.error.message || copy.loadFailed);
        const cloudflare = catalog.data.find((entry) => entry.id === "cloudflare");
        const active = saved.data.filter(
          (row) => row.provider === "cloudflare" && row.status === "active",
        );
        setCanConnect(["owner", "admin"].includes(role.data?.role ?? ""));
        setProvider(cloudflare);
        setReservedNames(
          saved.data.filter((row) => row.provider === "cloudflare").map((row) => row.name),
        );
        setConnections(active);
        setConnectionId(active.length === 1 ? active[0].id : "");
        setConnecting(active.length === 0);
        setLoading(active.length === 1);
      })
      .catch((failure) => {
        if (current) {
          setError(getApiErrorMessage(failure, copy.loadFailed));
          setLoading(false);
        }
      });
    return () => {
      current = false;
    };
  }, [copy.loadFailed, catalogRetry]);

  useEffect(() => {
    if (!connectionId || connecting) return;
    let current = true;
    setLoading(true);
    setError("");
    setReconnect(false);
    void dnsApi
      .listCredentialZones(connectionId)
      .then(({ data }) => {
        if (!current) return;
        const name = hostname.trim().toLowerCase().replace(/\.$/, "");
        const normalizedZones = data.map((zone) => ({
          ...zone,
          name: zone.name.trim().toLowerCase().replace(/\.$/, ""),
        }));
        const match = normalizedZones
          .filter((zone) => name === zone.name || name.endsWith(`.${zone.name}`))
          .sort((a, b) => b.name.length - a.name.length)[0];
        setZones(normalizedZones);
        setZoneId(
          match?.id ??
            (normalizedZones.length === 1 && !name.includes(".") ? normalizedZones[0].id : ""),
        );
        setLabel(
          match
            ? name.slice(0, name.length - match.name.length).replace(/\.$/, "")
            : name.includes(".")
              ? ""
              : name,
        );
      })
      .catch((failure) => {
        if (current) {
          setReconnect(getApiErrorCode(failure) === "CONNECTION_RECONNECT_REQUIRED");
          setError(getApiErrorMessage(failure, copy.loadFailed));
        }
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [connectionId, connecting, hostname, copy.loadFailed, zoneRetry]);

  const zone = zones.find((item) => item.id === zoneId);
  const chosen = zone && (label ? `${label}.${zone.name}` : zone.name);
  const selectConnection = (id: string) => {
    if (id && id === connectionId && !connecting) return;
    setReconnect(false);
    setLoading(Boolean(id));
    setZones([]);
    setZoneId("");
    setConnectionId(id);
    setConnecting(!id);
    setError("");
  };
  const saved = (connection: Credential) => {
    setReservedNames((names) => [...names, connection.name]);
    setConnections((previous) => [...previous, connection]);
    selectConnection(connection.id);
  };
  const trimmedHostname = hostname.trim();
  const name = trimmedHostname ? `Cloudflare · ${trimmedHostname}`.slice(0, 90) : "Cloudflare";
  let suggestedName = name;
  for (let i = 2; reservedNames.includes(suggestedName); i++)
    suggestedName = `${name.slice(0, 97 - String(i).length)} (${i})`;

  return (
    <div
      ref={dialog}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      role="dialog"
      aria-modal="true"
      aria-labelledby={id}
      className="min-w-0 space-y-5 p-5 sm:p-6"
    >
      <header className="flex items-start justify-between gap-4">
        <h2 id={id} className="min-w-0 self-center text-lg font-semibold leading-snug">
          {copy.title}
        </h2>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="shrink-0"
          aria-label={t.settings.common.close}
          disabled={busy}
          onClick={onClose}
        >
          <Icon name="close" />
        </Button>
      </header>
      {connections.length > 0 && (
        <div className="space-y-1.5">
          <label htmlFor={id + "-connection"} className="block text-sm font-medium">
            {t.autoDns.connection.connection}
          </label>
          <CustomSelect
            id={id + "-connection"}
            aria-label={t.autoDns.connection.connection}
            disabled={busy}
            variant="filled"
            triggerClassName="bg-muted/60 hover:bg-muted"
            placeholder={t.autoDns.connection.connection}
            value={connecting ? "new" : connectionId}
            options={[
              ...connections.map((row) => ({ value: row.id, label: row.name })),
              ...(canConnect ? [{ value: "new", label: t.autoDns.connection.newConnection }] : []),
            ]}
            onChange={(id) => selectConnection(id === "new" ? "" : id)}
          />
        </div>
      )}
      {error ? (
        <div role="alert" className="space-y-2 text-sm">
          <p>{error}</p>
          <Button
            variant="secondary"
            onClick={() =>
              reconnect && canConnect
                ? selectConnection("")
                : connectionId
                  ? setZoneRetry((n) => n + 1)
                  : setCatalogRetry((n) => n + 1)
            }
          >
            {reconnect && canConnect ? t.autoDns.reconnect : t.autoDns.retry}
          </Button>
        </div>
      ) : loading ? (
        <SkeletonRegion label={t.settings.common.loading} className="space-y-2">
          <SkeletonBlock className="h-4 w-20" />
          <SkeletonBlock className="h-11 w-full rounded-xl" />
        </SkeletonRegion>
      ) : connecting && !canConnect ? (
        <p>{copy.adminRequired}</p>
      ) : connecting && provider ? (
        <CredentialForm
          discoveryOnly
          onBusyChange={setBusy}
          provider={provider}
          initialName={suggestedName}
          onCancel={onClose}
          onSaved={saved}
        />
      ) : zones.length > 0 ? (
        <>
          <div className="space-y-1.5">
            <label htmlFor={id + "-zone"} className="block text-sm font-medium">
              {copy.zone}
            </label>
            <CustomSelect
              id={id + "-zone"}
              aria-label={copy.zone}
              placeholder={copy.zone}
              searchable
              variant="filled"
              triggerClassName="bg-muted/60 hover:bg-muted"
              value={zoneId}
              options={zones.map((item) => ({ value: item.id, label: item.name }))}
              onChange={setZoneId}
            />
          </div>
          {zone && (
            <label className="block space-y-1.5 text-sm">
              <span className="block font-medium">{copy.label}</span>
              <Input
                dir="ltr"
                variant="filled"
                aria-invalid={!!chosen && !isValidCustomHostname(chosen)}
                aria-describedby={
                  chosen && !isValidCustomHostname(chosen) ? id + "-error" : undefined
                }
                value={label}
                onChange={(event) => setLabel(event.target.value.toLowerCase().trim())}
              />
              {chosen && !isValidCustomHostname(chosen) && (
                <span id={id + "-error"} className="text-xs text-danger">
                  {copy.invalid}
                </span>
              )}
            </label>
          )}
          <footer className="flex flex-col gap-4 border-t border-border/50 pt-4 sm:flex-row sm:items-center sm:justify-between">
            {chosen && (
              <div className="min-w-0 space-y-1">
                <p className="text-xs text-muted-foreground">{copy.hostname}</p>
                <output dir="ltr" className="block break-all text-start font-mono text-sm">
                  {chosen}
                </output>
              </div>
            )}
            <Button
              type="button"
              className="shrink-0 sm:ms-auto"
              disabled={!chosen || !isValidCustomHostname(chosen)}
              onClick={() => chosen && onChoose(chosen)}
            >
              {copy.use}
            </Button>
          </footer>
        </>
      ) : (
        <p role="status">
          {!connectionId && connections.length ? copy.selectConnection : copy.empty}
        </p>
      )}
    </div>
  );
}
