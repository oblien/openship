"use client";

import { AWS_REGIONS } from "@repo/core";
import type { ManagedBackupBinding } from "@repo/contracts";
import { ManagedDestinationPicker, ManagedDestinationSettings, type ManagedDraft } from "./ManagedDestination";
import { kindLabel } from "./destinationDisplay";
import { BackupPriceReview } from "./BackupPriceReview";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import { optionCardSurface } from "@/components/shared/OptionCard";
import { useScopedMutation } from "@/hooks/use-scoped-resource";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import { Input, inputVariants } from "@/components/ui/input";
import { RegionSelect } from "@/components/ui/RegionSelect";
import { Icon as UiIcon, type IconName } from "@repo/ui/icons";

import React, { useEffect, useId, useMemo, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/button";
import ServerSelector from "@/components/shared/ServerSelector";
import {
  backupDestinationsApi,
  type BackupDestinationSummary,
  type CreateDestinationInput,
  getApiErrorMessage,
} from "@/lib/api";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { usePlatform } from "@/context/PlatformContext";

type Kind = Exclude<BackupDestinationSummary["kind"], "http_upload" | "local">;

interface KindOption {
  kind: Kind;
  icon: IconName;
}

const KIND_OPTIONS: KindOption[] = [
  { kind: "s3_compatible", icon: "cloud" },
  { kind: "sftp", icon: "server" },
  { kind: "openship_server", icon: "server-settings" },
];

// ─── S3 providers ────────────────────────────────────────────────────────────
// The provider is UI sugar: it decides how the canonical `endpoint`/`region`
// stored on the destination are built, and which helper field the user fills.
// Reuse the local brand marks for integrated providers.

type S3ProviderId = "aws" | "r2" | "b2" | "wasabi" | "do" | "minio";

/** Which extra input a provider needs beyond bucket + credentials. */
type S3Mode = "region" | "accountId" | "endpoint";

interface S3Provider {
  id: S3ProviderId;
  /** Fallback label (i18n overrides via providerLabels). */
  label: string;
  brand?: "aws" | "cloudflare" | "digitalocean";
  color: string;
  icon: IconName;
  mode: S3Mode;
  regionPlaceholder?: string;
}

const S3_PROVIDERS: S3Provider[] = [
  { id: "aws", label: "AWS S3", brand: "aws", color: "#569A31", icon: "cloud", mode: "region", regionPlaceholder: "us-east-1" },
  { id: "r2", label: "Cloudflare R2", brand: "cloudflare", color: "#F38020", icon: "cloud", mode: "accountId" },
  { id: "b2", label: "Backblaze B2", color: "#E21E29", icon: "hard-drive", mode: "region", regionPlaceholder: "us-west-004" },
  { id: "wasabi", label: "Wasabi", color: "#01CD3E", icon: "database", mode: "region", regionPlaceholder: "us-east-1" },
  { id: "do", label: "DigitalOcean Spaces", brand: "digitalocean", color: "#0080FF", icon: "cloud", mode: "region", regionPlaceholder: "nyc3" },
  { id: "minio", label: "MinIO / Custom", color: "#C72E49", icon: "server", mode: "endpoint" },
];

/** provider id → misc.backups i18n key (the dict is flat string→string). */
const PROVIDER_LABEL_KEY: Record<S3ProviderId, string> = {
  aws: "providerAws",
  r2: "providerR2",
  b2: "providerB2",
  wasabi: "providerWasabi",
  do: "providerDo",
  minio: "providerMinio",
};

function providerById(id: S3ProviderId): S3Provider {
  return S3_PROVIDERS.find((p) => p.id === id) ?? S3_PROVIDERS[0];
}

/** Build the canonical endpoint + region for a provider from its helper inputs. */
function buildS3Endpoint(
  provider: S3ProviderId,
  fields: { region: string; accountId: string; endpoint: string },
): { endpoint: string | null; region: string | null } {
  const region = fields.region.trim();
  const accountId = fields.accountId.trim();
  const endpoint = fields.endpoint.trim();
  switch (provider) {
    case "aws":
      return { endpoint: null, region: region || "us-east-1" };
    case "r2":
      return {
        endpoint: accountId ? `https://${accountId}.r2.cloudflarestorage.com` : null,
        region: "auto",
      };
    case "b2":
      return { endpoint: region ? `https://s3.${region}.backblazeb2.com` : null, region: region || null };
    case "wasabi":
      return { endpoint: region ? `https://s3.${region}.wasabisys.com` : null, region: region || null };
    case "do":
      return { endpoint: region ? `https://${region}.digitaloceanspaces.com` : null, region: region || null };
    case "minio":
      return { endpoint: endpoint || null, region: region || "us-east-1" };
  }
}

/** Reverse-derive the provider (and its helper inputs) from a stored endpoint —
 *  so edit mode opens on the right provider tab pre-filled. */
function deriveS3Provider(
  endpoint: string | null,
  region: string | null,
): { provider: S3ProviderId; region: string; accountId: string; endpoint: string } {
  const ep = endpoint ?? "";
  let match: RegExpMatchArray | null;
  if (!ep || ep.includes(".amazonaws.com")) {
    return { provider: "aws", region: region ?? "", accountId: "", endpoint: "" };
  }
  if ((match = ep.match(/^https?:\/\/([a-z0-9]+)\.r2\.cloudflarestorage\.com/i))) {
    return { provider: "r2", region: "auto", accountId: match[1], endpoint: "" };
  }
  if ((match = ep.match(/^https?:\/\/s3\.([a-z0-9-]+)\.backblazeb2\.com/i))) {
    return { provider: "b2", region: match[1] ?? region ?? "", accountId: "", endpoint: "" };
  }
  if (ep.includes(".wasabisys.com")) {
    match = ep.match(/s3\.([a-z0-9-]+)\.wasabisys\.com/i);
    return { provider: "wasabi", region: match?.[1] ?? region ?? "", accountId: "", endpoint: "" };
  }
  if (ep.includes(".digitaloceanspaces.com")) {
    match = ep.match(/^https?:\/\/([a-z0-9-]+)\.digitaloceanspaces\.com/i);
    return { provider: "do", region: match?.[1] ?? region ?? "", accountId: "", endpoint: "" };
  }
  return { provider: "minio", region: region ?? "", accountId: "", endpoint: ep };
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
  onSaved: (destination: BackupDestinationSummary) => void | Promise<void>;
  destination?: BackupDestinationSummary | null;
  destinations?: readonly BackupDestinationSummary[];
  initialManaged?: ManagedBackupBinding;
  useExisting?: boolean;
}

export function CreateDestinationModal({ isOpen, ...props }: Props) {
  if (!isOpen) return null;
  return <DestinationEditor key={props.destination?.id ?? props.initialManaged?.credentialId ?? "new"} {...props} />;
}

function DestinationEditor({ onClose, onSaved, destination, destinations, initialManaged, useExisting }: Omit<Props, "isOpen">) {
  const { t } = useI18n();
  const m = t.misc.backups;
  const { selfHosted } = usePlatform();
  const titleId = useId();
  const [kind, setKind] = useState<Kind | undefined>(
    destination && destination.kind !== "http_upload" && destination.kind !== "local"
      ? destination.kind
      : undefined,
  );
  const { execute, busy: saving, error, setError } = useScopedMutation();
  const [connecting, setConnecting] = useState(false);
  const busy = saving || connecting;
  const [draft, setDraft] = useState<ManagedDraft>({ isDefault: destination?.isDefault ?? false });
  const managedForm = { draft, onDraftChange: setDraft, busy, error, onSubmit: submit };
  const { dialog, onKeyDown } = useDialogFocus(() => { if (!busy) onClose(); });
  const changeKind = (value?: Kind) => {
    setError(null);
    setKind(value);
  };

  async function submit(input: CreateDestinationInput) {
    await execute(async () => {
      // A managed bucket stays attached to its original cloud connection.
      const { kind: _kind, managed: _managed, ...patch } = input;
      const saved = destination
        ? await backupDestinationsApi.update(destination.id, patch)
        : await backupDestinationsApi.create(input);
      await onSaved(saved.data);
    });
  }

  return (
    <Modal isOpen onClose={onClose} closable={!busy} showCloseButton={false}
      maxWidth="680px" width="100%" maxHeight="92dvh" overflow="hidden">
      <div ref={dialog} tabIndex={-1} onKeyDown={onKeyDown} role="dialog" aria-modal="true"
        aria-labelledby={titleId} className="flex min-h-0 flex-col outline-none">
        <div className="flex items-center gap-3 border-b border-border/50 px-5 py-4 sm:px-6">
          {kind && !destination && (
            <Button type="button" variant="ghost" size="icon" className="-ms-2 shrink-0"
              disabled={busy} onClick={() => changeKind()} aria-label={m.backToPicker}>
              <UiIcon name="arrow-left" className="rtl:rotate-180" />
            </Button>
          )}
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-lg font-semibold text-foreground">
              {destination
                ? interpolate(m.modalEditTitle, { name: kindLabel(destination, m) })
                : kind
                  ? kindLabel({ kind }, m)
                  : m.modalAddTitle}
            </h2>
            {!destination?.managed && (
              <p className="mt-1 text-sm text-muted-foreground">
                {kind === "openship_server" ? m.serverDesc : kind ? m.modalConfigureSubtitle : m.modalPickSubtitle}
              </p>
            )}
          </div>
          <Button type="button" size="icon" variant="ghost" className="-me-2 shrink-0"
            disabled={busy} onClick={onClose} aria-label={t.settings.common.close}>
            <UiIcon name="close" />
          </Button>
        </div>

        <div key={kind ?? "pick"} className="min-h-0 overflow-y-auto px-5 py-5 sm:px-6">
          {destination?.managed ? (
            <ManagedDestinationSettings destination={destination} {...managedForm} />
          ) : kind ? (
            <ConfigureForm
              kind={kind}
              destination={destination ?? null}
              onCancel={onClose}
              busy={busy}
              error={error}
              onSubmit={submit}
            />
          ) : (
            <div className="space-y-5">
              <ManagedDestinationPicker
                initialManaged={initialManaged}
                onUseExisting={useExisting ? onSaved : undefined}
                destinations={destinations}
                onChange={() => setError(null)}
                onConnecting={setConnecting}
                {...managedForm}
              />
              <div className="space-y-3 border-t border-border/50 pt-4">
                <h3 className="text-sm font-medium">{m.existingStorage}</h3>
                <div className="grid grid-cols-1 gap-2 sm:grid-flow-col sm:auto-cols-fr sm:grid-cols-none">
                  {KIND_OPTIONS.filter(opt => selfHosted || opt.kind !== "openship_server").map((opt) => (
                    <button key={opt.kind} type="button" disabled={busy} onClick={() => changeKind(opt.kind)}
                      className="group flex min-w-0 items-center gap-2.5 rounded-xl bg-foreground/[0.04] px-3 py-3 text-start text-sm font-medium transition-colors hover:bg-foreground/[0.08] focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50">
                      <UiIcon name={opt.icon} className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1">{kindLabel(opt, m)}</span>
                      <UiIcon name="chevron-right" className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground rtl:rotate-180" />
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

// ─── Configure form (step 2) — create OR edit ────────────────────────────────

function ConfigureForm({
  kind,
  destination,
  onCancel,
  onSubmit,
  busy,
  error,
}: {
  kind: Kind;
  destination: BackupDestinationSummary | null;
  onCancel: () => void;
  onSubmit: (input: CreateDestinationInput) => void;
  busy: boolean;
  error: string | null;
}) {
  const { t } = useI18n();
  const m = t.misc.backups;
  const editing = !!destination;

  // Derive the S3 provider + helper inputs from the stored endpoint (edit) or
  // default to AWS (create).
  const s3Initial = useMemo(
    () =>
      kind === "s3_compatible" && destination
        ? deriveS3Provider(destination.endpoint, destination.region)
        : { provider: "aws" as S3ProviderId, region: "", accountId: "", endpoint: "" },
    [kind, destination],
  );

  const [name, setName] = useState(destination?.name ?? "");
  const [provider, setProvider] = useState<S3ProviderId>(s3Initial.provider);
  const [region, setRegion] = useState(s3Initial.region);
  const [accountId, setAccountId] = useState(s3Initial.accountId);
  const [endpoint, setEndpoint] = useState(s3Initial.endpoint);
  const [bucket, setBucket] = useState(destination?.bucket ?? "");
  const [pathPrefix, setPathPrefix] = useState(destination?.pathPrefix ?? "");
  const [accessKeyId, setAccessKeyId] = useState("");
  const [secretAccessKey, setSecretAccessKey] = useState("");
  const [sshHost, setSshHost] = useState(destination?.sshHost ?? "");
  const [sshPort, setSshPort] = useState<number | "">(destination?.sshPort ?? 22);
  const [sshUser, setSshUser] = useState(destination?.sshUser ?? "");
  const [sftpPassword, setSftpPassword] = useState("");
  const [sftpPrivateKey, setSftpPrivateKey] = useState("");
  const [serverId, setServerId] = useState(destination?.serverId ?? "");
  const [test, setTest] = useState<{ status: "idle" | "testing" | "ok" | "fail"; reason?: string }>({
    status: "idle",
  });

  const activeProvider = providerById(provider);

  // A changed field invalidates a prior test result.
  useEffect(() => {
    setTest({ status: "idle" });
  }, [
    kind, provider, region, accountId, endpoint, bucket, pathPrefix,
    accessKeyId, secretAccessKey, sshHost, sshPort, sshUser,
    sftpPassword, sftpPrivateKey, serverId,
  ]);

  // Placeholder for a secret field that already has a stored value (edit mode):
  // blank submit keeps it, so tell the user that explicitly.
  const secretPlaceholder = (stored: boolean) =>
    editing && stored ? m.secretStoredPlaceholder : undefined;

  const providerLabel = (id: S3ProviderId): string =>
    (m as Record<string, string>)[PROVIDER_LABEL_KEY[id]] ?? providerById(id).label;

  /** Assemble the create/update payload from current field state (shared by
   *  Save and Test). Secrets are omitted when blank in edit mode. */
  const buildInput = (): CreateDestinationInput => {
    const input: CreateDestinationInput = { name: name.trim(), kind };
    if (kind === "s3_compatible") {
      const { endpoint: ep, region: rg } = buildS3Endpoint(provider, { region, accountId, endpoint });
      input.endpoint = ep;
      input.region = rg;
      input.bucket = bucket.trim();
      input.pathPrefix = pathPrefix.trim() || null;
      if (!editing || accessKeyId) input.accessKeyId = accessKeyId;
      if (!editing || secretAccessKey) input.secretAccessKey = secretAccessKey;
    } else if (kind === "sftp") {
      input.sshHost = sshHost.trim();
      input.sshPort = typeof sshPort === "number" ? sshPort : 22;
      input.sshUser = sshUser.trim();
      input.pathPrefix = pathPrefix.trim() || null;
      if (sftpPassword) input.sftpPassword = sftpPassword;
      if (sftpPrivateKey) input.sftpPrivateKey = sftpPrivateKey;
    } else if (kind === "openship_server") {
      input.serverId = serverId;
      input.pathPrefix = pathPrefix.trim() || null;
    }
    return input;
  };

  const runTest = async () => {
    setTest({ status: "testing" });
    try {
      const res = await backupDestinationsApi.preflightDraft({
        ...buildInput(),
        id: destination?.id,
      });
      if (res.data.ok) setTest({ status: "ok" });
      else setTest({ status: "fail", reason: res.data.reason || m.verificationFailedMsg });
    } catch (err) {
      setTest({ status: "fail", reason: getApiErrorMessage(err, m.verificationFailedTitle) });
    }
  };

  const nameField = (
    <Field label={m.fieldName}>
      <Input variant="filled" value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
    </Field>
  );

  return (
    <div className="space-y-5">
      {error && (
        <div role="alert" className="rounded-xl bg-danger-bg px-4 py-3 text-sm text-danger">
          {error}
        </div>
      )}

      {kind !== "s3_compatible" && nameField}

      {kind === "s3_compatible" && (
        <>
          {/* Provider picker — decides endpoint/region + which helper field to show. */}
          <div>
            <span className="block text-sm font-medium text-foreground mb-2">
              {m.providerLabel}
            </span>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {S3_PROVIDERS.map((p) => {
                const on = p.id === provider;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      if (p.id === "aws" && !AWS_REGIONS.some(r => r.id === region)) setRegion("us-east-1");
                      setProvider(p.id);
                    }}
                    aria-pressed={on}
                    className={`flex items-center gap-2 rounded-xl border px-3 py-2.5 text-start transition-colors ${optionCardSurface(on)}`}
                  >
                    {p.brand ? <InfrastructureProviderLogo providerId={p.brand} /> : (
                      <span className="inline-flex size-6 shrink-0 items-center justify-center">
                        <UiIcon name={p.icon} className="size-5" style={{ color: p.color }} />
                      </span>
                    )}
                    <span className="min-w-0 text-sm font-medium text-foreground">
                      {providerLabel(p.id)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {nameField}
            {/* Provider-specific locator: account id (R2), endpoint (MinIO), region (rest). */}
            {activeProvider.mode === "accountId" && (
              <Field label={m.fieldAccountId} hint={m.hintAccountId}>
                <Input
                  variant="filled"
                  value={accountId}
                  onChange={(e) => setAccountId(e.target.value)}
                  placeholder="a1b2c3d4e5f6…"
                  className="font-mono"
                />
              </Field>
            )}
            {provider === "aws" ? (
              <RegionSelect regions={AWS_REGIONS} label={m.fieldRegion} value={region || "us-east-1"} onChange={setRegion} />
            ) : (activeProvider.mode === "region" || activeProvider.mode === "endpoint") && (
              <Field label={m.fieldRegion}>
                <Input
                  variant="filled"
                  value={region}
                  onChange={(e) => setRegion(e.target.value)}
                  placeholder={activeProvider.regionPlaceholder ?? "us-east-1"}
                />
              </Field>
            )}
            {activeProvider.mode === "endpoint" && (
              <Field label={m.fieldEndpoint} hint={m.hintEndpointMinio} wide>
                <Input
                  variant="filled"
                  value={endpoint}
                  onChange={(e) => setEndpoint(e.target.value)}
                  placeholder="https://minio.example.com:9000"
                />
              </Field>
            )}
            <Field label={m.fieldBucket}>
              <Input
                variant="filled"
                value={bucket}
                onChange={(e) => setBucket(e.target.value)}
                placeholder="my-backups"
              />
            </Field>
            <Field label={m.fieldPathPrefix} hint={m.hintPathPrefix}>
              <Input
                variant="filled"
                value={pathPrefix}
                onChange={(e) => setPathPrefix(e.target.value)}
                placeholder="openship/prod"
              />
            </Field>
            <Field label={m.fieldAccessKeyId}>
              <Input
                variant="filled"
                value={accessKeyId}
                onChange={(e) => setAccessKeyId(e.target.value)}
                autoComplete="off"
                placeholder={secretPlaceholder(destination?.hasAccessKeyId ?? false)}
                className="font-mono"
              />
            </Field>
            <Field label={m.fieldSecretAccessKey}>
              <Input
                variant="filled"
                value={secretAccessKey}
                onChange={(e) => setSecretAccessKey(e.target.value)}
                type="password"
                autoComplete="new-password"
                placeholder={secretPlaceholder(destination?.hasSecretAccessKey ?? false)}
                className="font-mono"
              />
            </Field>
          </div>
        </>
      )}

      {kind === "sftp" && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Field label={m.fieldHost}>
            <Input
              variant="filled"
              value={sshHost}
              onChange={(e) => setSshHost(e.target.value)}
              placeholder="backups.example.com"
            />
          </Field>
          <Field label={m.fieldPort}>
            <Input
              variant="filled"
              type="number"
              value={sshPort}
              onChange={(e) =>
                setSshPort(e.target.value === "" ? "" : Number(e.target.value))
              }
            />
          </Field>
          <Field label={m.fieldUser}>
            <Input
              variant="filled"
              value={sshUser}
              onChange={(e) => setSshUser(e.target.value)}
              autoComplete="off"
              placeholder="backup"
            />
          </Field>
          <Field label={m.fieldPathPrefix}>
            <Input
              variant="filled"
              value={pathPrefix}
              onChange={(e) => setPathPrefix(e.target.value)}
              placeholder="/backups/openship"
            />
          </Field>
          <Field label={m.fieldPassword} hint={m.hintPassword}>
            <Input
              variant="filled"
              value={sftpPassword}
              onChange={(e) => setSftpPassword(e.target.value)}
              type="password"
              autoComplete="new-password"
              placeholder={secretPlaceholder(destination?.hasSftpPassword ?? false)}
              className="font-mono"
            />
          </Field>
          <Field label={m.fieldPrivateKey} hint={m.hintPrivateKey}>
            <textarea
              value={sftpPrivateKey}
              onChange={(e) => setSftpPrivateKey(e.target.value)}
              autoComplete="off"
              rows={4}
              placeholder={
                secretPlaceholder(destination?.hasSftpPrivateKey ?? false) ??
                "-----BEGIN OPENSSH PRIVATE KEY-----"
              }
              className={`${inputVariants({ variant: "filled" })} h-auto font-mono text-xs`}
            />
          </Field>
        </div>
      )}

      {kind === "openship_server" && (
        <div className="grid grid-cols-1 gap-4">
          <Field label={m.fieldServer} hint={m.hintServer}>
            <ServerSelector
              requiredCapability="ssh"
              value={serverId || null}
              onSelect={(s) => setServerId(s?.id ?? "")}
              compact
            />
          </Field>
          <Field label={m.fieldRemotePath} hint={m.hintRemotePath}>
            <Input
              variant="filled"
              value={pathPrefix}
              onChange={(e) => setPathPrefix(e.target.value)}
              placeholder="/backups/openship"
              className="font-mono"
            />
          </Field>
        </div>
      )}

      {!editing && kind === "s3_compatible" && (provider === "aws" || provider === "r2") && (
        <BackupPriceReview
          provider={provider === "aws" ? "aws" : "cloudflare"}
          region={provider === "aws" ? region || "us-east-1" : undefined}
          disabled={busy}
        />
      )}

      {/* Test-connection result — the end-to-end probe (writes + deletes a
          probe object / opens the SSH session). */}
      {test.status !== "idle" && (
        <div
          className={`flex items-start gap-2.5 rounded-xl border px-4 py-3 text-sm ${
            test.status === "ok"
              ? "border-success-border bg-success-bg text-success"
              : test.status === "fail"
                ? "border-danger-border bg-danger-bg text-danger"
                : "border-border/50 bg-muted/20 text-muted-foreground"
          }`}
        >
          {test.status === "testing" && <UiIcon name="spinner" className="size-4 mt-0.5 shrink-0 animate-spin" />}
          {test.status === "ok" && <UiIcon name="check-circle" className="size-4 mt-0.5 shrink-0" />}
          {test.status === "fail" && <UiIcon name="x-circle" className="size-4 mt-0.5 shrink-0" />}
          <span className="min-w-0">
            {test.status === "testing"
              ? m.testing
              : test.status === "ok"
                ? m.testOk
                : (test.reason ?? m.verificationFailedMsg)}
          </span>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/50 pt-5">
        <Button
          type="button"
          variant="outline"
          onClick={runTest}
          disabled={busy || test.status === "testing" || !name.trim()}
        >
          {test.status === "testing" ? (
            <UiIcon name="spinner" className="animate-spin" />
          ) : (
            <UiIcon name="check-circle" />
          )}
          {m.testConnection}
        </Button>
        <div className="flex items-center gap-3 ms-auto">
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            {m.cancel}
          </Button>
          <Button onClick={() => onSubmit(buildInput())} disabled={busy || test.status === "testing" || !name.trim()}>
            {busy ? m.saving : editing ? m.saveChanges : m.saveDestination}
          </Button>
        </div>
      </div>
    </div>
  );
}

function Field({
  label,
  hint,
  wide,
  children,
}: {
  label: string;
  hint?: string;
  wide?: boolean;
  children: React.ReactNode;
}) {
  return (
    <label className={wide ? "block min-w-0 sm:col-span-2" : "block min-w-0"}>
      <span className="block text-sm font-medium text-foreground mb-1.5">
        {label}
      </span>
      {children}
      {hint && (
        <span className="mt-1.5 block text-xs text-muted-foreground">
          {hint}
        </span>
      )}
    </label>
  );
}
