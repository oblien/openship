"use client";

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  computeProviderForCredential,
  cloudflareDnsEnabled,
  pendingCloudflareAccount,
  digitalOceanDnsEnabled,
  AWS_REGIONS,
  normalizeCredentialSelector,
  supportsConnectionOAuth,
  type CredentialProvider,
} from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { credentialsApi, type Credential } from "@/lib/api/credentials";
import { authorizeConnection } from "@/lib/authorize-connection";
import { getApiErrorMessage } from "@/lib/api/client";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/Switch";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { RegionSelect } from "@/components/ui/RegionSelect";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { useToast } from "@/context/ToastContext";
import { CreateGitTokenLink } from "@/components/git/CreateGitTokenLink";
import {
  ComputeConnectionFields,
  type ComputeEntryMethod,
} from "./compute-setup/ComputeConnectionFields";
import { connectionShell } from "./compute-setup/cloud-shell";
import { AccountPermissions } from "./compute-setup/AccountPermissions";
import { CloudflareAccountPicker } from "./CloudflareAccountPicker";
import { CloudflareTokenLinks } from "./CloudflareTokenLinks";
import { permissionFieldIcon } from "@/components/providers/provider-services";
import { ProviderIconTile } from "@/components/providers/ProviderIconTile";
import { AwsAccountPermissions } from "./compute-setup/aws/AwsAccountPermissions";
import { SecretStoreGrants } from "./SecretStoreGrants";
import CopyCommand from "@/components/shared/CopyCommand";

/** One schema-driven form for Settings and in-context connections. Stored
 * secrets never reach an input; a blank secret on edit means keep it, but only
 * while the credential's destination is unchanged. */
export function CredentialForm({
  provider,
  existing,
  initialName = "",
  cloudflareService,
  cloudflareAccountId,
  discoveryOnly = false,
  entry,
  tokenCreationUrl,
  onCancel,
  onSaved,
  onBusyChange,
  submitLabel,
  actionsContainer,
  methodTabsContainer,
}: {
  provider: CredentialProvider;
  existing?: Credential;
  initialName?: string;
  cloudflareService?: "workers" | "dns" | "backups";
  cloudflareAccountId?: string;
  discoveryOnly?: boolean;
  /** Routing starts the grant inline and opens this same form separately for token entry. */
  entry?: { method: "oauth"; reconnect?: boolean; onUseToken: (name: string) => void } | { method: "token" };
  tokenCreationUrl?: string;
  onCancel: () => void;
  onSaved: (credential: Credential) => void | Promise<void>;
  onBusyChange?: (busy: boolean) => void;
  /** Contextual label; saving always uses the same provider verification. */
  submitLabel?: string;
  /** Optional external footer; native form ownership keeps submission/validation shared. */
  actionsContainer?: HTMLElement | null;
  methodTabsContainer?: HTMLElement | null;
}) {
  const { t } = useI18n();
  const copy = t.settings.credentials;
  const { showToast } = useToast();
  const id = useId();
  const submission = useRef<AbortController | null>(null);
  const gitSetup = provider.capability === "git" && !existing;
  const accountProvider = computeProviderForCredential(provider.id);
  const cloudflare = provider.id === "cloudflare";
  const compute = !existing && !cloudflare ? accountProvider : undefined;
  const [useControllerIdentity, setUseControllerIdentity] = useState(false);
  const [computeMethod, setComputeMethod] = useState<ComputeEntryMethod>("shell");
  const shell = compute ? connectionShell(provider) : undefined;
  const inlineShellActions =
    !!shell &&
    actionsContainer === undefined &&
    (computeMethod === "shell" || computeMethod === "result");
  const [pastedValues, setPastedValues] = useState<Record<string, string>>();
  const shellIntro = computeMethod === "shell" && !!shell;
  const missingOutput =
    computeMethod === "result" && !!shell?.parse && !pastedValues;
  const cloudConnection = provider.integration?.section === "cloud";
  const [pending, setPending] = useState<Credential>();
  const workerMode = provider.authorization?.workerAccess;
  const workerOAuth =
    cloudflare &&
    !entry &&
    !existing &&
    !discoveryOnly &&
    cloudflareService !== "dns" &&
    cloudflareService !== "backups" &&
    workerMode !== "off";
  const [access, setAccess] = useState<"read" | "deploy" | "dns">(
    cloudflareService === "workers" ? "deploy" : "read",
  );
  const suggestedName =
    workerOAuth && provider.authorization?.available
      ? cloudflareService === "workers"
        ? "Cloudflare Workers"
        : provider.label
      : "";
  const [nameInput, setName] = useState(existing?.name ?? (initialName || suggestedName));
  const name = gitSetup
    ? nameInput.trim() || provider.label
    : cloudConnection ? nameInput.trim() : nameInput;
  const missingName = cloudConnection && !name;
  const [selector, setSelector] = useState(existing?.selector ?? "");
  const [values, setValues] = useState<Record<string, string>>(() => {
    const seed: Record<string, string> = {};
    for (const field of provider.fields) {
      if (field.type === "secret") continue;
      seed[field.key] = existing
        ? (existing.publicFields[field.key] ?? "")
        : (field.fullAccessValue ?? "");
    }
    if (provider.id === "digitalocean") seed.manageDns = digitalOceanDnsEnabled(existing?.publicFields ?? {}) ? "on" : "off";
    if (cloudflare) {
      const useDns = existing ? cloudflareDnsEnabled(existing.publicFields) : !discoveryOnly && !cloudflareService;
      seed.manageDns = useDns || (cloudflareService === "dns" && !discoveryOnly) ? "on" : "off";
      seed.manageWorkers = cloudflareService === "workers" ? "on" : existing?.publicFields.manageWorkers ?? "off";
      seed.verifyR2 = cloudflareService === "backups" ? "on" : existing?.publicFields.verifyR2 ?? "";
      seed.readBilling = existing?.publicFields.readBilling ?? "off";
    }
    return seed;
  });
  const credentialValues = pastedValues ? { ...values, ...pastedValues } : values;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const linkedMethod = existing?.publicFields.authorization;
  const linked = linkedMethod === "oauth" || linkedMethod === "host-cli";
  const methods: { id: "oauth" | "token" | "host-cli"; label: string }[] = [];
  const oauthLabel = provider.id === "gitlab"
    ? copy.gitlab.continue
    : interpolate(t.autoDns.connection.connectProvider, { provider: provider.label });
  const authorization = provider.authorization;
  const canAuthorize =
    entry?.method !== "token" &&
    (cloudflareService !== "workers" || (workerOAuth && workerMode !== "read")) &&
    cloudflareService !== "backups" &&
    (typeof window !== "undefined" && window.desktop?.isDesktop
      ? (authorization?.desktopAvailable ?? authorization?.available)
      : authorization?.available);
  if (canAuthorize)
    methods.push({
      id: "oauth",
      label: oauthLabel,
    });
  if (provider.fields.length)
    methods.push({
      id: "token",
      label: gitSetup ? copy.gitlab.useToken : "API token",
    });
  if (provider.authorization?.hostCli) methods.push({ id: "host-cli", label: copy.gitlab.useCli });
  const [method, setMethod] = useState<"oauth" | "token" | "host-cli">(
    canAuthorize && !existing
      ? "oauth"
      : "token",
  );
  const formRef = useRef<HTMLFormElement>(null);
  const previousMethod = useRef(method);
  useEffect(() => {
    if (gitSetup && method !== previousMethod.current) {
      // Switching removes the focused alternative from the footer.
      const form = formRef.current;
      const target =
        method === "token"
          ? form?.querySelector<HTMLInputElement>('input[type="password"]')
          : form?.querySelector<HTMLButtonElement>('button[type="submit"]:not([disabled])');
      (target ?? form)?.focus();
    }
    previousMethod.current = method;
  }, [gitSetup, method]);
  const busyChange = useRef(onBusyChange);
  busyChange.current = onBusyChange;
  useEffect(
    () => () => {
      submission.current?.abort();
      submission.current = null;
      busyChange.current?.(false);
    },
    [provider.id, existing?.id],
  );

  const selectorChanged = Boolean(
    existing &&
    provider.selector &&
    normalizeCredentialSelector(provider, selector) !== existing.selector,
  );
  const pLoc = (copy as any)?.providers?.[provider.id];
  const selectorLabel = pLoc?.selector?.label ?? provider.selector?.label;
  const selectorHelp = pLoc?.selector?.help ?? provider.selector?.help;

  async function saveCredential(selectedMethod: typeof method, signal: AbortSignal) {
    if (!existing && selectedMethod === "oauth" && supportsConnectionOAuth(provider.id)) {
      if (workerOAuth && access !== "dns")
        return authorizeConnection(
          provider.id,
          name.trim(),
          signal,
          t.auth.security.expired,
          undefined,
          undefined,
          access,
        );
      return authorizeConnection(
        provider.id,
        name.trim(),
        signal,
        t.auth.security.expired,
        undefined,
        cloudflare && !discoveryOnly ? "manage" : undefined,
      );
    }
    if (!existing && selectedMethod === "host-cli" && provider.id === "gitlab")
      return (await credentialsApi.connectCli({ provider: provider.id, name })).data;

    const fields = {
      name,
      ...(useControllerIdentity && existing && accountProvider === "aws" && { useControllerIdentity: true }),
      selector: normalizeCredentialSelector(provider, selector),
      values: Object.fromEntries(
        Object.entries(credentialValues).filter(
          ([key, value]) =>
            value !== "" ||
            (key === "grants" && provider.capability === "secret-store") ||
            (key === "defaultRegion" && Boolean(existing?.publicFields.defaultRegion)),
        ),
      ),
    };
    if (existing && (cloudflare || provider.id === "digitalocean")) {
      // A token refresh must preserve implicit DNS access on older connections.
      const dnsEnabled = cloudflare ? cloudflareDnsEnabled : digitalOceanDnsEnabled;
      const previous = {
        manageDns: dnsEnabled(existing.publicFields) ? "on" : "off",
        readBilling: existing.publicFields.readBilling ?? "off",
        ...(cloudflare && {
          manageWorkers: existing.publicFields.manageWorkers ?? "off",
          verifyR2: existing.publicFields.verifyR2 ?? "off",
        }),
      };
      for (const [key, value] of Object.entries(previous)) {
        if (fields.values[key] === value) delete fields.values[key];
      }
    }
    if (existing)
      return (await credentialsApi.update(existing.id, linked ? { name } : fields)).data;
    return (
      await credentialsApi.create({
        ...fields,
        provider: provider.id,
        ...(discoveryOnly && { dnsAccess: "discovery" as const }),
      })
    ).data;
  }

  async function submit(selectedMethod = method) {
    if (submission.current || shellIntro || missingOutput || missingName) return;
    const controller = new AbortController();
    submission.current = controller;
    setSaving(true);
    busyChange.current?.(true);
    setError(null);
    try {
      const credential = await saveCredential(selectedMethod, controller.signal);
      if (controller.signal.aborted) return;
      if (
        credential.provider === "cloudflare" &&
        pendingCloudflareAccount(credential.publicFields)
      ) {
        setPending(credential);
        return;
      }
      showToast(existing ? copy.toast.updated : copy.toast.created, "success");
      await onSaved(credential);
    } catch (error) {
      if (!controller.signal.aborted) {
        setError(getApiErrorMessage(error, copy.toast.saveFailed));
      }
    } finally {
      if (submission.current === controller) {
        submission.current = null;
        setSaving(false);
        busyChange.current?.(false);
      }
    }
  }

  const cancelButton = (
    <Button
      type="button"
      variant="ghost"
      size={inlineShellActions ? "sm" : "default"}
      disabled={saving && method !== "oauth"}
      onClick={onCancel}
    >
      {t.settings.common.cancel}
    </Button>
  );
  const nameField = (
    <Input
      id={`${id}-name`}
      variant="filled"
      value={nameInput}
      required={!gitSetup}
      disabled={saving}
      onChange={(event) => setName(event.target.value)}
      placeholder={gitSetup ? provider.label : cloudConnection ? t.servers.form.serverNamePlaceholder : copy.namePlaceholder}
      aria-label={gitSetup ? copy.gitlab.connectionName : undefined}
    />
  );
  const labeledNameField = (
    <div>
      <label htmlFor={`${id}-name`} className="mb-1.5 block text-sm font-medium text-foreground">
        {cloudConnection ? copy.connectionName : copy.fieldName}
      </label>
      {nameField}
    </div>
  );
  if (pending) return <CloudflareAccountPicker credentialId={pending.id} onSaved={onSaved} />;
  if (entry?.method === "oauth") {
    return (
      <div className="space-y-2">
        {canAuthorize && labeledNameField}
        {!canAuthorize && !entry.reconnect && (
          <p className="text-sm text-muted-foreground">{t.autoDns.zonePicker.oauthUnavailable}</p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {canAuthorize && (
            <Button type="button" disabled={saving || missingName} aria-busy={saving} onClick={() => void submit("oauth")}>
              {saving && <Icon aria-hidden name="spinner" className="size-4 motion-safe:animate-spin" />}
              {entry.reconnect ? t.autoDns.reconnect : oauthLabel}
            </Button>
          )}
          {saving ? (
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                submission.current?.abort();
                submission.current = null;
                setSaving(false);
                busyChange.current?.(false);
              }}
            >
              {t.settings.common.cancel}
            </Button>
          ) : (
            <Button type="button" variant={canAuthorize ? "ghost" : "secondary"} onClick={() => entry.onUseToken(nameInput)}>
              {t.autoDns.connection.useToken}
            </Button>
          )}
        </div>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      </div>
    );
  }
  if (!existing && methods.length === 0) {
    return (
      <div className="space-y-3">
        <p role="status" className="text-sm text-muted-foreground">
          {provider.label} authorization is unavailable on this installation.
        </p>
        {cancelButton}
      </div>
    );
  }
  const connectLabel = compute ? t.servers.compute.setup.verify : copy.connect;
  const saveLabel = existing
    ? copy.save
    : gitSetup
      ? t.library.connect.token.connect
      : connectLabel;
  const submitButton = !shellIntro && (
    <Button
      type="submit"
      form={id}
      size={inlineShellActions ? "sm" : "default"}
      disabled={
        saving ||
        missingName ||
        missingOutput ||
        (compute &&
          provider.fields.some(
            (field) => field.required && !credentialValues[field.key]?.trim(),
          )) ||
        (gitSetup && method === "token" && !values.apiToken?.trim())
      }
    >
      {saving && (
        <Icon aria-hidden="true" name="spinner" className="size-4 motion-safe:animate-spin" />
      )}
      {!saving && gitSetup && method === "oauth" && <Icon name="gitlab" aria-hidden="true" />}
      <span>{method === "oauth" ? oauthLabel : (submitLabel ?? saveLabel)}</span>
    </Button>
  );
  const actions = (
    <div
      className={
        actionsContainer === undefined
          ? "ms-auto flex flex-wrap items-center justify-end gap-2"
          : "grid gap-2"
      }
    >
      {actionsContainer === undefined ? (
        <>
          {cancelButton}
          {submitButton}
        </>
      ) : (
        <>
          {submitButton}
          {cancelButton}
        </>
      )}
    </div>
  );
  const renderedActions =
    actionsContainer === undefined
      ? actions
      : actionsContainer && createPortal(actions, actionsContainer);

  function renderField(field: CredentialProvider["fields"][number], hideHelp = false) {
    if (cloudflare && (
      (field.key === "accountId" && values.manageWorkers !== "on" && values.verifyR2 !== "on" && values.readBilling !== "on") ||
      (discoveryOnly && field.permission) ||
      (cloudflareService === "backups" && field.permission) ||
      (cloudflareService === "workers" && (field.key === "manageWorkers" || field.key === "verifyR2")) ||
      (cloudflareService === "dns" && (field.permission || field.key === "accountId"))
    )) return null;
    const fieldLoc = cloudflare && field.key === "accountId" && values.verifyR2 === "on"
      ? { label: t.ingress.accountId, help: t.misc.backups.hintAccountId }
      : cloudflare && field.key === "accountId" && values.readBilling === "on"
        ? { label: t.ingress.accountId, help: field.help }
        : pLoc?.fields?.[field.key];
    const awsAdministrator = accountProvider === "aws" && field.key === "administratorAccess";
    const fieldLabel = awsAdministrator
      ? t.servers.compute.setup.awsAdministrator
      : (fieldLoc?.label ?? field.label);
    const tokenProvider = (provider.id === "gitlab" || provider.id === "gitea") && field.key === "apiToken" ? provider.id : null;
    let fieldHelp = awsAdministrator ? t.servers.compute.setup.awsAdministratorHelp : (fieldLoc?.help ?? field.help);
    if (cloudflare && field.key === "apiToken") {
      if (values.verifyR2 === "on") fieldHelp = t.misc.backups.r2TokenPermission;
      else if (values.readBilling === "on" && values.manageDns === "off" && values.manageWorkers !== "on") {
        fieldHelp = provider.fields.find(f => f.key === "readBilling")?.help;
      } else if (discoveryOnly || values.manageWorkers !== "on") {
        fieldHelp = values.manageDns === "on" && !discoveryOnly
          ? t.autoDns.zonePicker.editZonePolicy
          : t.autoDns.zonePicker.editListingPolicy;
      }
    }
    if (provider.id === "digitalocean" && field.key === "apiToken" && !digitalOceanDnsEnabled(values)) fieldHelp = undefined;
    if (hideHelp) fieldHelp = undefined;
    const inputType = field.inputType ?? (field.type === "secret" ? "password" : "text");
    const grantIcon = accountProvider && field.permission && (
      <ProviderIconTile icon={permissionFieldIcon(field.key)} />
    );
    if (accountProvider === "aws" && field.key === "defaultRegion") {
      return (
        <RegionSelect
          key={field.key}
          label={fieldLabel}
          regions={[
            { id: "", label: `${fieldLabel} (${field.placeholder})` },
            ...AWS_REGIONS,
          ]}
          disabled={saving}
          value={values[field.key] ?? ""}
          onChange={(region) => setValues((current) => ({ ...current, [field.key]: region }))}
        />
      );
    }
    if (field.permission && field.options?.length === 2 && field.options[1].value === "on") {
      return (
        <div key={field.key} className="flex items-center gap-3">
          {grantIcon}
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">{fieldLabel}</p>
            {fieldHelp && <p className="mt-1 text-xs text-muted-foreground">{fieldHelp}</p>}
          </div>
          <Switch
            ariaLabel={fieldLabel}
            disabled={saving}
            checked={values[field.key] === "on"}
            onChange={(checked) =>
              setValues((current) => ({ ...current, [field.key]: checked ? "on" : "off" }))
            }
          />
        </div>
      );
    }
    return (
      <div key={field.key}>
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <label htmlFor={`${id}-${field.key}`} className="inline-flex items-center gap-3 text-sm font-medium text-foreground">
            {grantIcon}
            {fieldLabel}
          </label>
          {tokenProvider && (
            <CreateGitTokenLink
              provider={tokenProvider}
              instanceUrl={selector}
              label={tokenProvider === "gitlab" ? copy.gitlab.createToken : copy.providers.gitea.createToken}
            />
          )}
        </div>
        {provider.capability === "secret-store" && field.key === "grants" ? (
          <SecretStoreGrants
            id={`${id}-grants`}
            disabled={saving}
            value={values.grants ?? ""}
            onChange={(grants) => setValues((current) => ({ ...current, grants }))}
          />
        ) : field.type === "select" ? (
          <CustomSelect
            id={`${id}-${field.key}`}
            variant="filled"
            disabled={saving}
            triggerClassName="bg-muted/60 hover:bg-muted"
            value={values[field.key] || (field.permission ? field.options?.[0]?.value : "") || ""}
            options={[...(field.options ?? [])]}
            onChange={(value) => setValues((current) => ({ ...current, [field.key]: value }))}
            placeholder={copy.selectPlaceholder}
          />
        ) : (
          <Input
            id={`${id}-${field.key}`}
            variant="filled"
            disabled={saving}
            type={inputType}
            value={values[field.key] ?? ""}
            required={(field.required || (cloudflare && field.key === "accountId")) && !(existing && field.type === "secret" && !selectorChanged)}
            onChange={(event) =>
              setValues((current) => ({ ...current, [field.key]: event.target.value }))
            }
            placeholder={
              field.type === "secret" && existing && !selectorChanged
                ? copy.secretKeptPlaceholder
                : (field.placeholder ?? "")
            }
            autoComplete={inputType === "password" ? "new-password" : "off"}
            autoCapitalize={field.type === "secret" ? "none" : undefined}
            autoCorrect={field.type === "secret" ? "off" : undefined}
            spellCheck={field.type === "secret" ? false : undefined}
            aria-describedby={fieldHelp ? `${id}-${field.key}-help` : undefined}
            className={field.type === "secret" ? "font-mono" : undefined}
          />
        )}
        {fieldHelp && (
          <p
            id={`${id}-${field.key}-help`}
            className="mt-1.5 text-xs text-muted-foreground [overflow-wrap:anywhere]"
          >
            {fieldHelp}
          </p>
        )}
      </div>
    );
  }

  const administrator = provider.fields.find((field) => field.key === "administratorAccess");
  const permissions = provider.fields.filter(
    (field) => field.permission && field !== administrator,
  );
  const changedAwsGrant =
    existing &&
    accountProvider === "aws" &&
    // Workspace service choices don't change the AWS permissions of an administrator role.
    !(existing.publicFields.administratorAccess === "on" && values.administratorAccess === "on") &&
    provider.fields.some(
      (field) => field.permission && values[field.key] !== (existing.publicFields[field.key] ?? ""),
    );
  const permissionEditor = accountProvider && !cloudflare && (administrator || permissions.length > 0) && (
    <>
      <AccountPermissions
        provider={accountProvider}
        permissions={permissions}
        values={values}
        administratorControl={administrator && renderField(administrator)}
      >
        {permissions.map((field) => renderField(field))}
      </AccountPermissions>
      {changedAwsGrant && (
        <AwsAccountPermissions
          trust={values.roleArn === existing.publicFields.roleArn ? provider.awsTrust : undefined}
          fields={values}
        />
      )}
    </>
  );
  return (
    <form
      ref={formRef}
      id={id}
      tabIndex={gitSetup ? -1 : undefined}
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      aria-busy={saving}
    >
      {!existing && !gitSetup && methods.length > 1 && (
        <div className="flex gap-1 rounded-xl bg-muted/40 p-1">
          {methods.map(({ id: value, label }) => (
            <button
              type="button"
              key={value}
              disabled={saving}
              aria-pressed={method === value}
              className={`rounded-lg px-3 py-2 text-sm ${method === value ? "bg-foreground text-background" : "text-muted-foreground hover:bg-muted"}`}
              onClick={() => setMethod(value)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {!gitSetup && !shellIntro && labeledNameField}
      {method === "oauth" &&
        workerOAuth &&
        workerMode !== "read" &&
        cloudflareService !== "workers" && (
          <fieldset disabled={saving} className="space-y-2 text-sm">
            <legend className="mb-1.5 font-medium">
              {t.servers.compute.setup.accountPermissions}
            </legend>
            {(["read", "deploy", "dns"] as const).map((option) => {
              const label =
                option === "read"
                  ? t.deploy.workerPlan.browse
                  : option === "deploy"
                    ? t.deploy.workerPlan.deployAccess
                    : t.autoDns.zonePicker.management;
              return (
                <label key={option} className="flex cursor-pointer items-center gap-2">
                  <input
                    type="radio"
                    name={id + "-access"}
                    value={option}
                    checked={access === option}
                    onChange={() => setAccess(option)}
                  />
                  {label}
                </label>
              );
            })}
          </fieldset>
        )}

      {provider.selector && method === "token" && !linked && (
        <div>
          <label
            htmlFor={`${id}-selector`}
            className="mb-1.5 block text-sm font-medium text-foreground"
          >
            {selectorLabel}
          </label>
          <Input
            id={`${id}-selector`}
            variant="filled"
            value={selector}
            disabled={saving}
            required={provider.selector.required}
            onChange={(event) => setSelector(event.target.value)}
            placeholder={provider.selector.placeholder ?? ""}
            className="font-mono"
            aria-describedby={provider.selector.help ? `${id}-selector-help` : undefined}
          />
          {provider.selector.help && (
            <p id={`${id}-selector-help`} className="mt-1.5 text-xs text-muted-foreground">
              {selectorHelp}
            </p>
          )}
        </div>
      )}

      {linked && (
        <p className="text-sm text-muted-foreground">
          Connected through {linkedMethod === "host-cli" ? "glab CLI" : provider.label}. To change
          accounts or permissions, remove this connection and connect again.
        </p>
      )}
      {method === "token" &&
        !linked &&
        (compute ? (
          <ComputeConnectionFields
            provider={compute}
            shell={shell}
            schema={provider}
            permissionEditor={permissionEditor}
            fields={values}
            method={computeMethod}
            methodTabsContainer={methodTabsContainer}
            onMethod={(next) => {
              setError(null);
              if (next === "manual" && pastedValues) setValues(credentialValues);
              setPastedValues(undefined);
              if (next === "shell" && compute === "aws") {
                setValues((current) => ({
                  ...current,
                  accessKeyId: "",
                  secretAccessKey: "",
                  sessionToken: "",
                }));
              }
              setComputeMethod(next);
            }}
            shellActions={
              inlineShellActions ? (
                <>
                  {cancelButton}
                  {submitButton}
                </>
              ) : undefined
            }
            disabled={saving}
            renderField={renderField}
            onOutputChange={(parsed) => {
              setError(null);
              setPastedValues(parsed);
            }}
          />
        ) : (
          <>
            {permissionEditor}
            {existing && accountProvider === "aws" && (
              <div className="flex items-center justify-between gap-3 text-sm">
                {t.servers.compute.setup.useControllerIdentity}
                <Switch
                  ariaLabel={t.servers.compute.setup.useControllerIdentity}
                  disabled={saving}
                  checked={useControllerIdentity}
                  onChange={(checked) => {
                    setUseControllerIdentity(checked);
                    if (checked) setValues((current) => ({
                      ...current, accessKeyId: "", secretAccessKey: "", sessionToken: "",
                    }));
                  }}
                />
              </div>
            )}
            {provider.fields
              .filter((field) => !(accountProvider === "aws" && useControllerIdentity && field.type === "secret"))
              .filter((field) => cloudflare || !accountProvider || !field.permission)
              .map((field) => renderField(field))}
            {cloudflare ? (
              <div className="flex flex-wrap items-center gap-2">
                <CloudflareTokenLinks accountId={cloudflareAccountId ?? values.accountId} />
              </div>
            ) : tokenCreationUrl && (
              <a href={tokenCreationUrl} target="_blank" rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline">
                {t.autoDns.connection.createToken}
                <Icon name="arrow-up-right" className="size-3.5" />
              </a>
            )}
          </>
        ))}

      {gitSetup ? (
        <>
          {method === "oauth" && (
            <p className="text-sm text-muted-foreground">{copy.gitlab.oauthHelp}</p>
          )}
          {method === "host-cli" && (
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">{copy.gitlab.cliHelp}</p>
              <CopyCommand command="glab auth login --hostname gitlab.com" />
            </div>
          )}
          <details className="text-sm text-muted-foreground open:space-y-2">
            <DisclosureSummary>{copy.gitlab.connectionName}</DisclosureSummary>
            {nameField}
          </details>
        </>
      ) : (
        !compute && (
          <p className="text-xs text-muted-foreground">
            {method === "oauth"
              ? provider.id === "cloudflare"
                ? workerOAuth && access !== "dns"
                  ? access === "deploy"
                    ? t.deploy.workerPlan.deployHelp
                    : t.deploy.workerPlan.browseHelp
                  : discoveryOnly
                    ? t.autoDns.zonePicker.consent
                    : t.autoDns.zonePicker.management
                : "Choose the account and projects OpenShip can access in the provider's authorization window."
              : copy.verifyNote}
          </p>
        )
      )}
      {error && (
        <p role="alert" className="rounded-xl bg-danger-bg p-3 text-sm text-danger break-words">
          {error}
        </p>
      )}
      {gitSetup ? (
        <footer className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border/40 pt-4">
          {methods.length > 1 && (
            <div className="flex flex-wrap items-center gap-2">
              {methods
                .filter((option) => option.id !== method)
                .map((option) => (
                  <Button
                    key={option.id}
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={saving}
                    onClick={() => {
                      setError(null);
                      setMethod(option.id);
                      if (option.id === "oauth") void submit(option.id);
                    }}
                  >
                    <Icon
                      name={
                        option.id === "oauth"
                          ? "gitlab"
                          : option.id === "token"
                            ? "key"
                            : "terminal-prompt"
                      }
                      aria-hidden="true"
                    />
                    {option.label}
                  </Button>
                ))}
            </div>
          )}
          {renderedActions}
        </footer>
      ) : (
        !inlineShellActions && renderedActions
      )}
    </form>
  );
}
