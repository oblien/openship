"use client";

import { hasOrganizationRole } from "@repo/core";

import { cloudflareDiscoveryOnly } from "@repo/core";
import { FormSkeleton } from "@/components/ui/Skeleton";
import { useEffect, useId, useRef, useState } from "react";
import type { CredentialProvider, RoutingDnsProvider } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { CredentialForm } from "@/components/credentials/CredentialForm";
import { accountOption } from "@/components/credentials/AccountIdentity";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import { credentialsApi, type Credential } from "@/lib/api/credentials";
import { dnsApi, type DnsProviderDescriptor } from "@/lib/api/dns";
import { ApiError, getApiErrorMessage } from "@/lib/api/client";
import { authClient } from "@/lib/auth-client";

/** Connect or rotate a DNS credential without navigating away from a domain
 * or deployment draft. The same schema, verified write and secret handling as
 * Settings apply here. Saving a credential never writes DNS records. */
export function DnsProviderConnectModal({
  hostname,
  reconnect = false,
  rejectedCredentialId,
  rejectedProvider,
  tokenProvider,
  initialName,
  cloudflareAccountId,
  discoveryOnly = false,
  onClose,
  onConnected,
}: {
  hostname?: string;
  reconnect?: boolean;
  /** The credential the failed lookup named, when the API reported one. */
  rejectedCredentialId?: string;
  /** The provider of that credential, when the API reported one. */
  rejectedProvider?: string;
  tokenProvider?: RoutingDnsProvider;
  initialName?: string;
  cloudflareAccountId?: string;
  discoveryOnly?: boolean;
  onClose: () => void;
  onConnected: (credential: Credential) => void;
}) {
  const { t } = useI18n();
  const copy = t.autoDns.connection;
  const titleId = useId();
  const busy = useRef(false);
  const [saving, setSaving] = useState(false);
  const close = () => {
    if (!busy.current) onClose();
  };
  const { dialog, onKeyDown } = useDialogFocus(close);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [denied, setErrorDenied] = useState(false);
  const [revision, setRevision] = useState(0);
  const [providers, setProviders] = useState<CredentialProvider[]>([]);
  const [descriptors, setDescriptors] = useState<DnsProviderDescriptor[]>([]);
  const [credentials, setCredentials] = useState<Credential[]>([]);
  const [providerId, setProviderId] = useState("");
  const [credentialId, setCredentialId] = useState("");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setErrorDenied(false);
    void (async () => {
      try {
        const role = await authClient.organization.getActiveMemberRole();
        if (role.error) throw new Error(role.error.message || copy.loadFailed);
        if (!hasOrganizationRole(role.data, "admin")) {
          if (!cancelled) setErrorDenied(true);
          return;
        }
        const [catalog, dns, held] = await Promise.all([
          credentialsApi.providers(),
          dnsApi.listProviders(),
          credentialsApi.list(),
        ]);
        if (cancelled) return;
        const available = catalog.data.filter(
          (provider) =>
            provider.capability === "dns" &&
            (!tokenProvider || provider.id === tokenProvider) &&
            dns.data.some((entry) => entry.name === provider.id),
        );
        setProviders(available);
        setDescriptors(dns.data);
        const dnsAccounts = held.data.filter(
          (row) =>
            row.provider !== "cloudflare" ||
            row.publicFields.authorization !== "oauth" ||
            !row.publicFields.workerAccess,
        );
        const writable = dnsAccounts.filter(
          (row) => discoveryOnly || row.publicFields.authorization !== "oauth" || !cloudflareDiscoveryOnly(row.provider, row.publicFields),
        );
        setCredentials(dnsAccounts);
        // A reconnect opens on the credential the failed lookup named. Only when the
        // API did not name one do we guess: the first invalid DNS credential, then
        // whichever provider happens to be listed first.
        const isAvailable = (id?: string) =>
          !!id && available.some((provider) => provider.id === id);
        const named = reconnect
          ? writable.find(
              (entry) => entry.id === rejectedCredentialId && isAvailable(entry.provider),
            )
          : undefined;
        const guessed = writable.find(
          (entry) => entry.status === "invalid" && isAvailable(entry.provider),
        );
        const initial =
          tokenProvider ??
          (reconnect
            ? (named?.provider ??
              (isAvailable(rejectedProvider) ? rejectedProvider : undefined) ??
              guessed?.provider)
            : undefined) ??
          available[0]?.id ??
          "";
        setProviderId(initial);
        const sameProvider = writable.filter((entry) => entry.provider === initial);
        const invalid = sameProvider.filter((entry) => entry.status === "invalid");
        // Never silently replace an unrelated account's working token.
        let replacement = named;
        if (reconnect && !tokenProvider && !rejectedCredentialId && !replacement) {
          if (invalid.length === 1) replacement = invalid[0];
          else if (sameProvider.length === 1) replacement = sameProvider[0];
        }
        setCredentialId(replacement?.id ?? "");
      } catch (err) {
        if (!cancelled) {
          if (err instanceof ApiError && err.status === 403) setErrorDenied(true);
          else setError(getApiErrorMessage(err, copy.loadFailed));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    revision,
    reconnect,
    rejectedCredentialId,
    rejectedProvider,
    tokenProvider,
    discoveryOnly,
    copy.loadFailed,
  ]);

  const provider = providers.find((entry) => entry.id === providerId);
  const descriptor = descriptors.find((entry) => entry.name === providerId);
  const held = credentials.filter((entry) => entry.provider === providerId);
  const eligible = discoveryOnly
    ? held
    : held.filter((row) => row.publicFields.authorization !== "oauth" || !cloudflareDiscoveryOnly(row.provider, row.publicFields));
  const selected = eligible.find((entry) => entry.id === credentialId);
  // Linked credentials can only be renamed in the edit form. A rejected OAuth grant
  // needs a fresh authorization, whose returned credential becomes the caller's selection.
  const existing =
    reconnect && selected?.publicFields.authorization === "oauth" ? undefined : selected;

  return (
    <div
      ref={dialog}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="space-y-5 p-5 outline-none"
    >
      <div className="flex items-start gap-3">
        {tokenProvider && <InfrastructureProviderLogo providerId={tokenProvider} large />}
        <div className="min-w-0 flex-1">
          <h2 id={titleId} className="text-lg font-semibold text-foreground">
            {reconnect
              ? t.autoDns.reconnect
              : tokenProvider && provider
                ? interpolate(copy.connectProvider, { provider: provider.label })
                : t.autoDns.connect}
          </h2>
          {tokenProvider && hostname ? (
            <bdi dir="ltr" className="break-all text-sm text-muted-foreground">{hostname}</bdi>
          ) : <p className="mt-1 text-sm text-muted-foreground">{copy.description}</p>}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="shrink-0"
          disabled={saving}
          aria-label={t.settings.common.close}
          onClick={close}
        >
          <Icon name="close" className="size-4" />
        </Button>
      </div>

      {loading ? (
        <FormSkeleton label={t.settings.common.loading} />
      ) : denied ? (
        <p role="alert" className="rounded-xl bg-muted/50 p-4 text-sm text-muted-foreground">
          {copy.adminRequired}
        </p>
      ) : error ? (
        <div className="space-y-3">
          <p role="alert" className="text-sm text-danger break-words">
            {error}
          </p>
          <Button
            type="button"
            variant="secondary"
            onClick={() => setRevision((value) => value + 1)}
          >
            {t.autoDns.retry}
          </Button>
        </div>
      ) : !provider ? (
        <p className="text-sm text-muted-foreground">{t.settings.credentials.noProviders}</p>
      ) : (
        <>
          {!tokenProvider &&
            (providers.length > 1 ? (
              <CustomSelect
                aria-label={copy.provider}
                variant="filled"
                disabled={saving}
                triggerClassName="bg-muted/60 hover:bg-muted"
                value={providerId}
                options={providers.map((entry) => ({ value: entry.id, label: entry.label }))}
                onChange={(value) => {
                  setProviderId(value);
                  setCredentialId("");
                }}
              />
            ) : (
              <p className="text-sm font-medium text-foreground">{provider.label}</p>
            ))}
          {!tokenProvider && eligible.length > 0 && (
            <CustomSelect
              aria-label={copy.connection}
              variant="filled"
              disabled={saving}
              triggerClassName="bg-muted/60 hover:bg-muted"
              value={credentialId}
              options={[
                { value: "", label: copy.newConnection },
                ...eligible.map(accountOption),
              ]}
              onChange={setCredentialId}
            />
          )}
          <CredentialForm
            key={`${providerId}:${credentialId}`}
            provider={provider}
            existing={existing}
            cloudflareService={provider.id === "cloudflare" ? "dns" : undefined}
            entry={tokenProvider ? { method: "token" } : undefined}
            discoveryOnly={discoveryOnly && provider.id === "cloudflare"}
            cloudflareAccountId={cloudflareAccountId}
            tokenCreationUrl={descriptor?.tokenUrl}
            initialName={initialName}
            onCancel={onClose}
            onSaved={onConnected}
            onBusyChange={(value) => {
              busy.current = value;
              setSaving(value);
            }}
          />
        </>
      )}
    </div>
  );
}
