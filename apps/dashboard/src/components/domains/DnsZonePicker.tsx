"use client";

import { hasOrganizationRole } from "@repo/core";

import { type ReactNode, useEffect, useEffectEvent, useId, useRef, useState } from "react";
import type { DnsRouteReview, DnsZoneSummary } from "@repo/contracts";
import { Icon } from "@repo/ui/icons";
import {
  cloudflareCanListZones,
  digitalOceanDnsEnabled,
  cloudflareDnsEnabled,
  getCredentialProvider,
  isValidCustomHostname,
  isWildcardHostname,
  routingDnsSupportsApexCname,
  type ApiTokenOwner,
  type RoutingDnsProvider,
  type CredentialProvider,
} from "@repo/core";
import { CredentialForm } from "@/components/credentials/CredentialForm";
import { accountOption } from "@/components/credentials/AccountIdentity";
import { DnsProviderConnectModal } from "./DnsProviderConnectModal";
import { CloudflareTokenPermissions } from "./CloudflareTokenPermissions";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { ProviderChoiceCards } from "@/components/shared/ProviderChoiceCards";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import { Button } from "@/components/ui/button";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { Input } from "@/components/ui/input";
import { SkeletonBlock, SkeletonRegion } from "@/components/ui/Skeleton";
import { authClient } from "@/lib/auth-client";
import { credentialsApi, type Credential } from "@/lib/api/credentials";
import { dnsApi } from "@/lib/api/dns";
import { Modal } from "@/components/ui/Modal";
import { ApiError, getApiErrorCode, getApiErrorMessage } from "@/lib/api/client";

type HostKind = "root" | "subdomain";

type DnsReadDenial = { owner?: ApiTokenOwner; records: boolean };

function readDenial(error: unknown): DnsReadDenial | undefined {
  const code = getApiErrorCode(error);
  if (code !== "DNS_ZONE_ACCESS_DENIED" && code !== "DNS_ZONES_ACCESS_DENIED") return;
  const details = error instanceof ApiError ? error.body as { tokenOwner?: unknown; dnsRead?: unknown } : undefined;
  const owner = details?.tokenOwner;
  return { owner: owner === "user" || owner === "account" ? owner : undefined, records: details?.dnsRead === "records" };
}

function selectableConnections(accounts: Credential[]) {
  return accounts.filter((row) => row.status === "active" || (row.provider === "cloudflare" && row.status === "invalid"));
}

type RouteInspection = {
  key: string;
  review?: DnsRouteReview;
  error?: string;
  needsAccess?: boolean;
  denial?: DnsReadDenial;
};

/** Scope responses to the exact connection and hostname which started the read. */
function useRouteInspection(
  connectionId: string,
  hostname: string | undefined,
  recordType: "A" | "CNAME",
  projectId: string | undefined,
  retry: number,
  fallback: string,
  zoneId?: string,
  debounce = false,
) {
  const [result, setResult] = useState<RouteInspection>();
  const key = JSON.stringify([connectionId, hostname, recordType, projectId, zoneId, retry]);
  useEffect(() => {
    setResult(undefined);
    if (!hostname) return;
    let active = true;
    async function read(name: string) {
      try {
        const review = await dnsApi.inspectRoute(connectionId, name, recordType, projectId, zoneId);
        if (active) setResult({ key, review });
      } catch (failure) {
        if (!active) return;
        const code = getApiErrorCode(failure);
        const needsAccess =
          code === "DNS_ZONE_ACCESS_DENIED" ||
          code === "CONNECTION_RECONNECT_REQUIRED" ||
          code === "CONNECTION_ACCESS_DENIED";
        setResult({ key, needsAccess, denial: readDenial(failure), error: getApiErrorMessage(failure, fallback) });
      }
    }
    const timer = debounce ? window.setTimeout(() => void read(hostname), 250) : undefined;
    if (timer === undefined) void read(hostname);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [connectionId, hostname, recordType, projectId, zoneId, key, fallback, debounce]);
  return result?.key === key ? result : undefined;
}

/** A fixed record set already has a hostname. Its server-side plan resolves
 * the zone on the selected account without a second route or zone lookup. */
type FixedRecords = (connection: Credential, revision: number, reconnect: () => void) => ReactNode;

type RouteSelection = {
  renderRecords?: never;
  onChoose: (hostname: string, credentialId: string, replacement?: string) => void;
  onClear: () => void;
};

export function DnsZonePicker({
  providerId,
  hosted = false,
  replacement,
  replacementLabel,
  projectId,
  recordType = hosted ? "CNAME" : "A",
  autoConfigure = true,
  hostname,
  renderRecords,
  onChoose,
  initialConnectionId,
  lockConnection = false,
  onClear,
  onUseManual,
  disabled = false,
}: {
  hostname: string;
  providerId: RoutingDnsProvider;
  hosted?: boolean;
  replacement?: string;
  replacementLabel?: string;
  projectId?: string;
  recordType?: "A" | "CNAME";
  autoConfigure?: boolean;
  initialConnectionId?: string;
  /** Worker custom domains can only belong to the publishing account. */
  lockConnection?: boolean;
  onUseManual?: (hostname: string) => void;
  disabled?: boolean;
} & (RouteSelection | { renderRecords: FixedRecords; onChoose?: never; onClear?: never })) {
  const fixed = !!renderRecords;
  const { t } = useI18n();
  const copy = t.autoDns.zonePicker;
  const id = useId();
  const [connectionRequest, setConnectionRequest] = useState<{ rejectedId?: string; name?: string } | null>(null);
  const initialHostname = useRef(hostname);
  const fixedId = lockConnection ? initialConnectionId : undefined;
  const savedConnectionId = useEffectEvent(() => initialConnectionId);
  const clearUnavailableSelection = useEffectEvent(() => onClear?.());
  const [listAccessError, setListAccessError] = useState<{ denial?: DnsReadDenial }>();
  const reconnect = !!listAccessError;
  const [provider, setProvider] = useState<CredentialProvider>();
  const [accounts, setAccounts] = useState<Credential[]>([]);
  const connections = selectableConnections(accounts);
  const [addingAccount, setAddingAccount] = useState(false);
  const [rejectedId, setRejectedId] = useState<string>();
  const [connectionId, setConnectionId] = useState("");
  const account = accounts.find((row) => row.id === connectionId);
  const publishingAccount = lockConnection ? account?.publicFields?.accountId : undefined;
  const manualCloudflare = account?.provider === "cloudflare" && account.publicFields?.authorization !== "oauth";
  const needsVerification = account?.status === "invalid";
  const needsDnsGrant = account?.provider === "cloudflare" &&
    !(autoConfigure ? cloudflareDnsEnabled(account.publicFields ?? {}) : cloudflareCanListZones(account.publicFields ?? {}));
  const [checkingAccount, setCheckingAccount] = useState(false);
  const [zones, setZones] = useState<DnsZoneSummary[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const edited = useRef(false);
  const [retryReview, setRetryReview] = useState(0);
  const [kind, setKind] = useState<HostKind>();
  const resume = useRef<{ zone: string; kind?: HostKind; label: string } | undefined>(undefined);
  const focusSubdomain = useRef(false);
  const [zoneId, setZoneId] = useState("");
  const [label, setLabel] = useState("");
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
      credentialsApi.list(),
      authClient.organization.getActiveMemberRole(),
      credentialsApi.providers(),
    ])
      .then(([saved, role, catalog]) => {
        if (!current) return;
        if (role.error) throw new Error(role.error.message || t.autoDns.connection.loadFailed);
        const allowed = hasOrganizationRole(role.data, "admin");
        const held = saved.data.filter((row) => row.provider === providerId &&
          (row.provider !== "digitalocean" || digitalOceanDnsEnabled(row.publicFields ?? {})) && (!lockConnection || row.id === fixedId));
        const selectable = selectableConnections(held);
        setProvider(catalog.data.find((row) => row.id === providerId));
        setCanConnect(allowed);
        setAccounts(held);
        const savedId = savedConnectionId();
        const selected = savedId
          ? selectable.find((row) => row.id === savedId)
          : selectable.length === 1
            ? selectable[0]
            : undefined;
        if (autoConfigure && savedId && (!selected || selected.status !== "active" ||
            (selected.provider === "cloudflare" && !cloudflareDnsEnabled(selected.publicFields ?? {})))) {
          if (!selected) initialHostname.current = "";
          clearUnavailableSelection();
        }
        setConnectionId(selected?.id ?? "");
        setRejectedId(held.find((row) => row.id === savedId && row.status === "invalid")?.id);
        setLoading(!fixed && !!selected);
      })
      .catch((failure) => {
        if (current) {
          setError(getApiErrorMessage(failure, t.autoDns.connection.loadFailed));
          setLoading(false);
        }
      });
    return () => {
      current = false;
    };
  }, [fixed, t.autoDns.connection.loadFailed, catalogRetry, providerId, autoConfigure, lockConnection, fixedId]);

  useEffect(() => {
    if (fixed || !connectionId || needsDnsGrant || needsVerification) return;
    let current = true;
    setLoading(true);
    setError("");
    setListAccessError(undefined);
    void dnsApi
      .listCredentialZones(connectionId)
      .then(({ data }) => {
        if (!current) return;
        const name = initialHostname.current.trim().toLowerCase().replace(/\.$/, "");
        const normalizedZones = data
          .filter((zone) => !publishingAccount || !zone.accountId || zone.accountId === publishingAccount)
          .map((zone) => ({
          ...zone,
          name: zone.name.trim().toLowerCase().replace(/\.$/, ""),
        }));
        const match = normalizedZones
          .filter((zone) => name === zone.name || name.endsWith(`.${zone.name}`))
          .sort((a, b) => b.name.length - a.name.length)[0];
        if (autoConfigure && savedConnectionId() === connectionId && name && !match) {
          initialHostname.current = "";
          clearUnavailableSelection();
        }
        const previous = resume.current;
        const selected = previous
          ? normalizedZones.find((item) => item.name === previous.zone)
          : (match ??
            (normalizedZones.length === 1 && name && !name.includes(".")
              ? normalizedZones[0]
              : undefined));
        const subdomain =
          previous?.label ??
          (match
            ? name.slice(0, name.length - match.name.length).replace(/\.$/, "")
            : name.includes(".")
              ? ""
              : name);
        setZones(normalizedZones);
        setZoneId(selected?.id ?? "");
        setLabel(selected ? subdomain : "");
        setKind(
          !selected ? undefined : previous ? previous.kind : subdomain ? "subdomain" : "root",
        );
        resume.current = undefined;
      })
      .catch((failure) => {
        if (current) {
          const code = getApiErrorCode(failure);
          const rejected = code === "CONNECTION_RECONNECT_REQUIRED" || code === "DNS_ZONES_ACCESS_DENIED";
          setListAccessError(rejected ? { denial: readDenial(failure) } : undefined);
          if (rejected && autoConfigure && savedConnectionId() === connectionId)
            clearUnavailableSelection();
          setError(getApiErrorMessage(failure, t.autoDns.connection.loadFailed));
        }
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [fixed, autoConfigure, connectionId, needsDnsGrant, needsVerification, t.autoDns.connection.loadFailed, zoneRetry, publishingAccount]);

  const zone = zones.find((item) => item.id === zoneId);
  const needsLabel = hosted && !routingDnsSupportsApexCname[providerId];
  const hostKind = needsLabel ? "subdomain" : kind;
  const chosen =
    hostKind === "root"
      ? zone?.name
      : hostKind === "subdomain" && label && zone
        ? `${label}.${zone.name}`
        : undefined;
  const invalid =
    !!chosen && (!isValidCustomHostname(chosen) || (hosted && isWildcardHostname(chosen)));
  const checking = !fixed && canConnect && autoConfigure && !addingAccount && !error && !loading;
  const zoneCheck = useRouteInspection(
    connectionId,
    checking ? zone?.name : undefined,
    recordType,
    projectId,
    retryReview,
    copy.checkFailed,
    zone?.id,
  );
  const subdomain =
    checking && zoneCheck?.review && hostKind === "subdomain" && !invalid ? chosen : undefined;
  const subCheck = useRouteInspection(
    connectionId,
    subdomain,
    recordType,
    projectId,
    retryReview,
    copy.checkFailed,
    undefined,
    edited.current && !!subdomain,
  );
  const current = hostKind === "root" ? zoneCheck : subCheck;
  const issue = zoneCheck?.error ? zoneCheck : subCheck?.error ? subCheck : undefined;
  const zoneReady = !!zone && (!autoConfigure || !!zoneCheck?.review) && !issue?.needsAccess;
  const occupied = !!current?.review?.records.length && !current.review.inPlace;
  const approved =
    occupied &&
    !!replacement &&
    replacement === current?.review?.replacement &&
    chosen === hostname &&
    connectionId === initialConnectionId;

  function editHostname() {
    edited.current = true;
    if (autoConfigure) onClear?.();
  }
  function chooseKind(next: HostKind) {
    editHostname();
    focusSubdomain.current = next === "subdomain";
    setKind(next);
    if (next === "subdomain" && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
      focusSubdomain.current = false;
    }
  }
  useEffect(() => {
    if (zoneReady && hostKind === "subdomain" && focusSubdomain.current) {
      inputRef.current?.focus();
      focusSubdomain.current = false;
    }
  }, [zoneReady, hostKind]);

  const clearFailedReview = useEffectEvent(() => {
    if (initialConnectionId === connectionId && hostname) edited.current = true;
    onClear?.();
  });
  const acceptReview = useEffectEvent((review: DnsRouteReview, host: string) => {
    if (review.records.length && !review.inPlace) {
      if (
        initialConnectionId === connectionId &&
        hostname === host &&
        (!replacement || replacement !== review.replacement)
      )
        onClear?.();
    } else if (
      edited.current &&
      (hostname !== host || initialConnectionId !== connectionId || replacement)
    ) {
      onChoose?.(host, connectionId);
    }
  });
  useEffect(() => {
    if (issue) clearFailedReview();
    else if (checking && chosen && current?.review) acceptReview(current.review, chosen);
  }, [checking, chosen, current, issue]);

  const selectConnection = (id: string, keepZone = false) => {
    setAddingAccount(false);
    setRejectedId(undefined);
    if (id === connectionId) return;
    if (!keepZone) {
      edited.current = false;
      resume.current = undefined;
      if (connectionId) initialHostname.current = "";
    }
    setListAccessError(undefined);
    setLoading(!fixed && Boolean(id));
    setZones([]);
    setKind(undefined);
    setZoneId("");
    setLabel("");
    if (autoConfigure) onClear?.();
    setConnectionId(id);
    setError("");
  };
  const saved = (connection: Credential) => {
    setConnectionRequest(null);
    setAddingAccount(false);
    setAccounts((previous) => [...previous.filter((row) => row.id !== connection.id), connection]);
    if (zone && issue?.needsAccess) resume.current = { zone: zone.name, kind, label };
    if (connection.id === connectionId) {
      setLoading(!fixed);
      setRetryReview((n) => n + 1);
      setZoneRetry((n) => n + 1);
    } else selectConnection(connection.id, !!resume.current);
  };
  const credentials = provider ? (
    <CredentialForm
      key={provider.id}
      provider={provider}
      discoveryOnly={!autoConfigure && providerId === "cloudflare"}
      entry={{
        method: "oauth",
        reconnect: !addingAccount && (reconnect || issue?.needsAccess),
        onUseToken: (name) =>
          setConnectionRequest({
            name,
            rejectedId: addingAccount
              ? undefined
              : reconnect || issue?.needsAccess
                ? connectionId
                : rejectedId,
          }),
      }}
      onCancel={() => setAddingAccount(false)}
      onSaved={saved}
    />
  ) : (
    <p role="status" className="text-sm text-muted-foreground">
      {t.settings.credentials.noProviders}
    </p>
  );

  const providerName = provider?.label ?? getCredentialProvider(providerId)?.label ?? providerId;
  const connectionActions = fixed ? (
    <div className="grid min-w-0 items-start gap-5 rounded-2xl bg-card p-5 @min-[40rem]/dns:grid-cols-2">
      <div className="flex items-start gap-3">
        <InfrastructureProviderLogo providerId={providerId} large />
        <div className="min-w-0 space-y-1">
          <p className="text-base font-semibold">{providerName}</p>
          <p className="break-words text-sm leading-relaxed text-muted-foreground">
            {interpolate(t.autoDns.reviewDomain, { domain: hostname })}
          </p>
        </div>
      </div>
      <div className="min-w-0">{credentials}</div>
    </div>
  ) : credentials;
  const showConnection = !lockConnection && (connections.length > 0 || loading);
  const showDomain = !fixed && !addingAccount && !needsVerification && !needsDnsGrant && !error &&
    (loading || zones.length > 0 || (!connectionId && connections.length > 0));

  return (
    <fieldset
      disabled={disabled || checkingAccount}
      className={`@container/dns grid min-w-0 grid-cols-1 gap-4${fixed ? "" : " border-t border-border/50 pt-4"}`}
    >
      <legend className="sr-only">{providerName}</legend>
      {(showConnection || showDomain) && (
        <div className={fixed
          ? "grid min-w-0 items-center gap-3 rounded-2xl bg-card p-4 @min-[32rem]/dns:grid-cols-[minmax(0,1fr)_minmax(17rem,44%)]"
          : showConnection && showDomain
          ? "grid grid-cols-1 items-end gap-4 @min-[30rem]/dns:grid-cols-2"
          : "min-w-0"
        }>
          {fixed && (
            <div className="flex min-w-0 items-center gap-3">
              <InfrastructureProviderLogo providerId={providerId} large />
              <div className="min-w-0">
                <p className="text-base font-semibold">{providerName}</p>
                <bdi dir="ltr" className="break-all text-sm text-muted-foreground">{hostname}</bdi>
              </div>
            </div>
          )}
          {showConnection && (
            <div className={fixed ? "grid min-w-0 items-center gap-2 @min-[36rem]/dns:grid-cols-[auto_minmax(0,1fr)]" : "min-w-0 space-y-1.5"}>
              <label htmlFor={id + "-connection"} className={fixed ? "text-sm text-muted-foreground" : "block text-sm font-medium"}>
                {t.autoDns.connection.connection}
              </label>
              {connections.length ? (
                <CustomSelect
                  id={id + "-connection"}
                  triggerClassName={fixed ? "bg-muted/70 hover:bg-muted" : undefined}
                  aria-label={t.autoDns.connection.connection}
                  variant="filled"
                  disabled={disabled}
                  placeholder={t.autoDns.connection.connection}
                  value={addingAccount ? "new" : connectionId}
                  options={[
                    ...connections.map(accountOption),
                    ...(canConnect ? [{ value: "new", label: t.autoDns.connection.newConnection }] : []),
                  ]}
                  onChange={(id) => (id === "new" ? setAddingAccount(true) : selectConnection(id))}
                />
              ) : (
                <SkeletonBlock className="h-11 rounded-xl" />
              )}
            </div>
          )}
          {showDomain && (
            <div className="min-w-0 space-y-1.5">
              <label htmlFor={id + "-zone"} className="block text-sm font-medium">
                {copy.zone}
              </label>
              {loading ? (
                <SkeletonRegion label={t.settings.common.loading}>
                  <SkeletonBlock className="h-11 rounded-xl" />
                </SkeletonRegion>
              ) : (
                <CustomSelect
                  id={id + "-zone"}
                  aria-label={copy.chooseDomain}
                  variant="filled"
                  value={zoneId}
                  disabled={disabled || !connectionId}
                  placeholder={copy.chooseDomain}
                  searchable={zones.length > 5}
                  searchPlaceholder={copy.search}
                  emptySearchMessage={() => copy.noMatches}
                  options={zones.map((item) => ({
                    value: item.id,
                    label: item.name,
                    icon: (
                      <Icon name="globe" aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    ),
                  }))}
                  onChange={(id) => {
                    if (id === zoneId) return;
                    editHostname();
                    setKind(undefined);
                    setZoneId(id);
                    setLabel("");
                  }}
                />
              )}
            </div>
          )}
        </div>
      )}
      {addingAccount && canConnect ? (
        connectionActions
      ) : (needsVerification || needsDnsGrant) && account ? (
        <div className="space-y-3 rounded-xl bg-muted/40 p-3.5">
          <p className="text-sm">{needsVerification ? account.lastError || t.settings.credentials.toast.verifyFailed : interpolate(copy.enableDnsHint, { name: account.name })}</p>
          {canConnect && (needsVerification || account.publicFields?.authorization !== "oauth") ? (
            <Button type="button" size="sm" disabled={checkingAccount} aria-busy={checkingAccount} onClick={async () => {
              setCheckingAccount(true);
              setError("");
              try {
                const { data } = needsVerification ? await credentialsApi.verify(account.id)
                  : await credentialsApi.update(account.id, { values: { manageDns: "on" } });
                if (data.status === "active") saved(data);
                else setError(data.lastError || t.settings.credentials.toast.verifyFailed);
              } catch (failure) {
                setError(getApiErrorMessage(failure, t.autoDns.connection.loadFailed));
              } finally {
                setCheckingAccount(false);
              }
            }}>{needsVerification ? t.autoDns.checkAgain : copy.enableDns}</Button>
          ) : canConnect ? connectionActions : <p className="text-sm text-muted-foreground">{t.autoDns.connection.adminRequired}</p>}
          {error && <div className="flex flex-wrap items-center justify-between gap-2">
            <p role="alert" className="text-sm text-danger">{error}</p>
            {canConnect && account.publicFields?.authorization !== "oauth" ? (
              <Button type="button" size="sm" variant="secondary" onClick={() => setConnectionRequest({ rejectedId: account.id })}>
                {t.actions.completion.manageConnection}
              </Button>
            ) : canConnect && connectionActions}
          </div>}
        </div>
      ) : error && listAccessError?.denial && manualCloudflare && canConnect ? (
        <CloudflareTokenPermissions
          owner={listAccessError.denial.owner}
          accountId={account?.publicFields?.accountId}
          manageRecords={autoConfigure}
          onManageConnection={() => setConnectionRequest({ rejectedId: connectionId })}
          onRetry={() => setZoneRetry((n) => n + 1)}
          onUseManual={onUseManual && (() => onUseManual(hostname))}
        />
      ) : error ? (
        <div className="space-y-2 text-sm">
          <p role="alert">{error}</p>
          {reconnect && canConnect && account && account.publicFields?.authorization !== "oauth" ? (
            <Button type="button" size="sm" variant="secondary" onClick={() => setConnectionRequest({ rejectedId: account.id })}>
              {t.actions.completion.manageConnection}
            </Button>
          ) : reconnect && canConnect ? (
            connectionActions
          ) : (
            <Button
              type="button"
              variant="secondary"
              onClick={() =>
                connectionId ? setZoneRetry((n) => n + 1) : setCatalogRetry((n) => n + 1)
              }
            >
              {t.autoDns.retry}
            </Button>
          )}
        </div>
      ) : loading ? null : !connections.length && lockConnection ? (
        <p role="alert" className="text-sm text-danger">{t.autoDns.connection.loadFailed}</p>
      ) : !connections.length && !canConnect ? (
        <p className="text-sm text-muted-foreground">{t.autoDns.connection.adminRequired}</p>
      ) : !connections.length ? (
        connectionActions
      ) : renderRecords && account ? (
        canConnect
          ? renderRecords(account, zoneRetry, () => account.publicFields?.authorization === "oauth"
              ? setAddingAccount(true)
              : setConnectionRequest({ rejectedId: account.id }))
          : <p className="text-sm text-muted-foreground">{t.autoDns.connection.adminRequired}</p>
      ) : zones.length > 0 ? (
        <>
          {zoneReady && !needsLabel && (
            <ProviderChoiceCards<HostKind>
              label={copy.hostname}
              value={kind}
              options={[
                {
                  id: "root",
                  label: copy.rootDomain,
                  description:
                    kind !== "root" && zoneCheck?.review?.records.length && !zoneCheck.review.inPlace
                      ? interpolate(copy.inUse, { hostname: zone.name })
                      : zone.name,
                  icon: (
                    <Icon
                      name="globe"
                      aria-hidden
                      className="size-5 shrink-0 text-muted-foreground"
                    />
                  ),
                },
                {
                  id: "subdomain",
                  label: t.projectSettings.domains.add.subdomain,
                  description: `app.${zone.name}`,
                  icon: (
                    <Icon
                      name="git-branch"
                      aria-hidden
                      className="size-5 shrink-0 text-muted-foreground"
                    />
                  ),
                },
              ]}
              onChange={chooseKind}
            />
          )}
          {zoneReady && hostKind === "subdomain" && (
            <div className="space-y-1.5">
              <label htmlFor={id + "-label"} className="text-sm font-medium">
                {t.projectSettings.domains.add.subdomain}
              </label>
              <div
                dir="ltr"
                className="flex min-w-0 items-center overflow-hidden rounded-xl bg-[var(--th-input-bg)] pe-3 focus-within:ring-2 focus-within:ring-ring"
              >
                <Input
                  id={id + "-label"}
                  ref={inputRef}
                  variant="filled"
                  placeholder="app"
                  aria-invalid={invalid}
                  aria-describedby={invalid ? id + "-error" : undefined}
                  value={label}
                  className="min-w-16 flex-1 bg-transparent focus:bg-transparent focus-visible:ring-0 focus-visible:ring-offset-0"
                  onChange={(event) => {
                    const value = event.target.value.trim().toLowerCase();
                    if (value !== label) {
                      editHostname();
                      setLabel(value);
                    }
                  }}
                />
                <span
                  className="max-w-[65%] truncate text-sm text-muted-foreground"
                  title={zone.name}
                >
                  .{zone.name}
                </span>
              </div>
              {invalid && (
                <p id={id + "-error"} className="text-xs text-danger">
                  {copy.invalid}
                </p>
              )}
            </div>
          )}
          {checking && zone && (!zoneCheck || (subdomain && !subCheck)) && (
            <SkeletonRegion label={t.autoDns.checking}>
              <SkeletonBlock className="h-5 w-44 rounded-lg" />
            </SkeletonRegion>
          )}
          {issue?.denial && zone && manualCloudflare && canConnect ? (
            <CloudflareTokenPermissions
              owner={issue.denial.owner}
              accountId={zone.accountId ?? account?.publicFields?.accountId}
              manageRecords={autoConfigure}
              onManageConnection={() => setConnectionRequest({ rejectedId: connectionId })}
              recordsDenied={issue.denial.records}
              zone={zone.name}
              onRetry={() => setRetryReview((n) => n + 1)}
              onUseManual={onUseManual && (() => onUseManual(chosen || zone.name))}
            />
          ) : issue?.needsAccess && zone ? (
            <div className="space-y-3 rounded-xl bg-muted/40 p-3.5">
              <div className="flex items-start gap-2.5">
                <Icon
                  name="lock"
                  aria-hidden
                  className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                />
                <p role="alert" className="min-w-0 flex-1 break-words text-sm">
                  {issue.denial ? interpolate(copy.zoneAccess, {
                    provider: providerName,
                    zone: zone.name,
                  }) : issue.error}
                </p>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label={t.autoDns.checkAgain}
                  title={t.autoDns.checkAgain}
                  onClick={() => setRetryReview((n) => n + 1)}
                >
                  <Icon name="refresh" aria-hidden className="size-4" />
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canConnect && account && account.publicFields?.authorization !== "oauth" ? (
                  <Button type="button" variant="secondary" size="sm" onClick={() => setConnectionRequest({ rejectedId: account.id })}>
                    {t.actions.completion.manageConnection}
                  </Button>
                ) : canConnect && connectionActions}
                {onUseManual && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => onUseManual(chosen || zone.name)}
                  >
                    {t.autoDns.manualSetup}
                  </Button>
                )}
              </div>
            </div>
          ) : (
            issue?.error && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 text-sm text-danger"
              >
                {issue.error}
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => setRetryReview((n) => n + 1)}
                >
                  {t.autoDns.retry}
                </Button>
              </div>
            )
          )}
          {occupied && chosen && (
            <div
              role="status"
              className="space-y-3 rounded-xl border border-warning/30 bg-warning/5 p-4"
            >
              <div className="flex items-start gap-2.5">
                <Icon
                  name="alert-circle"
                  aria-hidden
                  className="mt-0.5 size-4 shrink-0 text-warning"
                />
                <div className="min-w-0 space-y-1">
                  <p className="break-words text-sm font-semibold">
                    {interpolate(copy.inUse, { hostname: chosen })}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {approved
                      ? copy.approved
                      : !lockConnection && current.review?.replacement
                        ? copy.switchWarning
                        : copy.protected}
                  </p>
                </div>
              </div>
              <ul className="max-h-32 space-y-1 overflow-y-auto ps-6 text-sm">
                {current.review?.records.map((record, i) => (
                  <li key={i} className="flex items-baseline gap-2">
                    <span className="text-xs text-muted-foreground">{record.type}</span>
                    <span dir="ltr" className="break-all font-mono">
                      {record.target}
                    </span>
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap gap-2 ps-6">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    chooseKind("subdomain");
                  }}
                >
                  {copy.useSubdomain}
                </Button>
                {!lockConnection && current.review?.replacement && !approved && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => onChoose?.(chosen, connectionId, current.review!.replacement)}
                  >
                    {replacementLabel ?? copy.replace}
                  </Button>
                )}
              </div>
            </div>
          )}
          {autoConfigure && !canConnect && (
            <p className="text-sm text-muted-foreground">{t.autoDns.connection.adminRequired}</p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 empty:hidden">
            {chosen &&
              hostKind === "subdomain" &&
              !invalid &&
              (!autoConfigure || current?.review) &&
              !occupied && (
                <output
                  dir="ltr"
                  aria-live="polite"
                  className="break-all text-sm text-muted-foreground"
                >
                  <Icon name="globe" aria-hidden className="me-2 inline size-4" />
                  {chosen}
                </output>
              )}
            {((!autoConfigure && !!chosen) ||
              (!!chosen &&
                !!current?.review &&
                !occupied &&
                (chosen !== hostname || initialConnectionId !== connectionId) &&
                !invalid)) && (
              <Button
                type="button"
                size="sm"
                disabled={
                  (autoConfigure && !canConnect) || !chosen || invalid || (needsLabel && !label)
                }
                onClick={() => chosen && onChoose?.(chosen, connectionId)}
              >
                {copy.use}
              </Button>
            )}
          </div>
        </>
      ) : fixed && !connectionId ? (
        <p role="status" className="break-words text-sm text-muted-foreground">
          {interpolate(t.autoDns.chooseAccount, { domain: hostname })}
        </p>
      ) : (
        <p role="status">
          {!connectionId && connections.length ? copy.selectConnection : copy.empty}
        </p>
      )}
      {connectionRequest && !disabled && (
        <Modal
          isOpen
          onClose={() => setConnectionRequest(null)}
          showCloseButton={false}
          closable={false}
          width="100%"
          maxWidth="32rem"
        >
          {lockConnection && provider && account ? (
            <CredentialForm
              provider={provider}
              existing={account}
              cloudflareService="dns"
              cloudflareAccountId={publishingAccount}
              entry={{ method: "token" }}
              onCancel={() => setConnectionRequest(null)}
              onSaved={saved}
            />
          ) : <DnsProviderConnectModal
            tokenProvider={providerId}
            initialName={connectionRequest.name}
            discoveryOnly={!autoConfigure}
            hostname={chosen || zone?.name || hostname}
            reconnect={!!connectionRequest.rejectedId}
            rejectedCredentialId={connectionRequest.rejectedId}
            cloudflareAccountId={connectionRequest.rejectedId === connectionId ? zone?.accountId : undefined}
            onClose={() => setConnectionRequest(null)}
            onConnected={saved}
          />}
        </Modal>
      )}
    </fieldset>
  );
}
