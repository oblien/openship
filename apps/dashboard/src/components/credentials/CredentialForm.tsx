"use client";

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  computeProviderForCredential,
  normalizeCredentialSelector,
  supportsConnectionOAuth,
  type CredentialProvider,
} from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { credentialsApi, type Credential } from "@/lib/api/credentials";
import { authorizeConnection } from "@/lib/authorize-connection";
import { getApiErrorMessage } from "@/lib/api/client";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/Switch";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { useToast } from "@/context/ToastContext";
import { CreateGitTokenLink } from "@/components/git/CreateGitTokenLink";
import {
  ComputeConnectionFields,
  type ComputeEntryMethod,
} from "./compute-setup/ComputeConnectionFields";
import { connectionShell } from "./compute-setup/cloud-shell";
import { AccountPermissions } from "./compute-setup/AccountPermissions";
import { permissionFieldIcon } from "@/components/providers/provider-services";
import { ProviderIconTile } from "@/components/providers/ProviderIconTile";
import { AwsAccountPermissions } from "./compute-setup/AwsAccountPermissions";
import { SecretStoreGrants } from "./SecretStoreGrants";
import CopyCommand from "@/components/shared/CopyCommand";

/** One schema-driven form for Settings and in-context connections. Stored
 * secrets never reach an input; a blank secret on edit means keep it, but only
 * while the credential's destination is unchanged. */
export function CredentialForm({
  provider,
  existing,
  initialName = "",
  discoveryOnly = false,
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
  discoveryOnly?: boolean;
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
  const gitLabSetup = provider.id === "gitlab" && !existing;
  const accountProvider = computeProviderForCredential(provider.id);
  const compute = existing ? undefined : accountProvider;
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
  const [nameInput, setName] = useState(
    existing?.name ?? (initialName || (compute ? provider.label : "")),
  );
  const name = gitLabSetup || compute ? nameInput.trim() || provider.label : nameInput;
  const [selector, setSelector] = useState(existing?.selector ?? "");
  const [values, setValues] = useState<Record<string, string>>(() => {
    const seed: Record<string, string> = {};
    for (const field of provider.fields) {
      if (field.type === "secret") continue;
      seed[field.key] = existing
        ? (existing.publicFields[field.key] ?? "")
        : (field.fullAccessValue ?? "");
    }
    return seed;
  });
  const credentialValues = pastedValues ? { ...values, ...pastedValues } : values;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const linkedMethod = existing?.publicFields.authorization;
  const linked = linkedMethod === "oauth" || linkedMethod === "host-cli";
  const methods: { id: "oauth" | "token" | "host-cli"; label: string }[] = [];
  const oauthLabel = gitLabSetup ? copy.gitlab.continue : `Connect ${provider.label}`;
  const authorization = provider.authorization;
  const canAuthorize =
    typeof window !== "undefined" && window.desktop?.isDesktop
      ? (authorization?.desktopAvailable ?? authorization?.available)
      : authorization?.available;
  if (canAuthorize)
    methods.push({
      id: "oauth",
      label:
        provider.id === "cloudflare" && !discoveryOnly
          ? t.autoDns.zonePicker.discovery
          : oauthLabel,
    });
  if (provider.fields.length)
    methods.push({
      id: "token",
      label: gitLabSetup ? copy.gitlab.useToken : "API token",
    });
  if (provider.authorization?.hostCli) methods.push({ id: "host-cli", label: copy.gitlab.useCli });
  const [method, setMethod] = useState<"oauth" | "token" | "host-cli">(
    canAuthorize && !existing && (provider.id !== "cloudflare" || discoveryOnly)
      ? "oauth"
      : "token",
  );
  const formRef = useRef<HTMLFormElement>(null);
  const previousMethod = useRef(method);
  useEffect(() => {
    if (gitLabSetup && method !== previousMethod.current) {
      // Switching removes the focused alternative from the footer.
      const form = formRef.current;
      const target =
        method === "token"
          ? form?.querySelector<HTMLInputElement>('input[type="password"]')
          : form?.querySelector<HTMLButtonElement>('button[type="submit"]:not([disabled])');
      (target ?? form)?.focus();
    }
    previousMethod.current = method;
  }, [gitLabSetup, method]);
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
    if (!existing && selectedMethod === "oauth" && supportsConnectionOAuth(provider.id))
      return authorizeConnection(provider.id, name.trim(), signal, t.auth.security.expired);
    if (!existing && selectedMethod === "host-cli" && provider.id === "gitlab")
      return (await credentialsApi.connectCli({ provider: provider.id, name })).data;

    const fields = {
      name,
      selector: provider.selector ? selector : null,
      values: Object.fromEntries(
        Object.entries(credentialValues).filter(
          ([key, value]) =>
            value !== "" ||
            (key === "grants" && provider.capability === "secret-store") ||
            (key === "defaultRegion" && Boolean(existing?.publicFields.defaultRegion)),
        ),
      ),
    };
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
    if (submission.current || shellIntro || missingOutput) return;
    const controller = new AbortController();
    submission.current = controller;
    setSaving(true);
    busyChange.current?.(true);
    setError(null);
    try {
      const credential = await saveCredential(selectedMethod, controller.signal);
      if (controller.signal.aborted) return;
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
  const nameField = (
    <Input
      id={`${id}-name`}
      variant="filled"
      value={nameInput}
      required={!gitLabSetup && !compute}
      disabled={saving}
      onChange={(event) => setName(event.target.value)}
      placeholder={gitLabSetup ? provider.label : copy.namePlaceholder}
      aria-label={gitLabSetup ? copy.gitlab.connectionName : undefined}
    />
  );
  const connectLabel = compute ? t.servers.compute.setup.verify : copy.connect;
  const saveLabel = existing
    ? copy.save
    : gitLabSetup
      ? t.library.connect.token.connect
      : connectLabel;
  const submitButton = !shellIntro && (
    <Button
      type="submit"
      form={id}
      size={inlineShellActions ? "sm" : "default"}
      disabled={
        saving ||
        missingOutput ||
        (compute &&
          provider.fields.some(
            (field) => field.required && !credentialValues[field.key]?.trim(),
          )) ||
        (gitLabSetup && method === "token" && !values.apiToken?.trim())
      }
    >
      {saving && (
        <Icon aria-hidden="true" name="spinner" className="size-4 motion-safe:animate-spin" />
      )}
      {!saving && gitLabSetup && method === "oauth" && <Icon name="gitlab" aria-hidden="true" />}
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

  const labeledNameField = (
    <div>
      <label htmlFor={`${id}-name`} className="mb-1.5 block text-sm font-medium text-foreground">
        {copy.fieldName}
      </label>
      {nameField}
    </div>
  );
  function renderField(field: CredentialProvider["fields"][number], hideHelp = false) {
    const fieldLoc = pLoc?.fields?.[field.key];
    const awsAdministrator = accountProvider === "aws" && field.key === "administratorAccess";
    const fieldLabel = awsAdministrator
      ? t.servers.compute.setup.awsAdministrator
      : (fieldLoc?.label ?? field.label);
    const gitLabToken = provider.id === "gitlab" && field.key === "apiToken";
    const fieldHelp = hideHelp
      ? undefined
      : awsAdministrator
        ? t.servers.compute.setup.awsAdministratorHelp
        : provider.id === "cloudflare" &&
            field.key === "apiToken" &&
            (discoveryOnly || existing?.publicFields.dnsAccess === "discovery")
          ? t.autoDns.zonePicker.tokenHelp
          : (fieldLoc?.help ?? field.help);
    const inputType = field.inputType ?? (field.type === "secret" ? "password" : "text");
    const grantIcon = accountProvider && field.permission && (
      <ProviderIconTile icon={permissionFieldIcon(field.key)} />
    );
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
          {gitLabToken && <CreateGitTokenLink provider="gitlab" label={copy.gitlab.createToken} />}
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
            required={field.required && !(existing && field.type === "secret" && !selectorChanged)}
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
  const permissionEditor = accountProvider && (administrator || permissions.length > 0) && (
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
      tabIndex={gitLabSetup ? -1 : undefined}
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      aria-busy={saving}
    >
      {!existing && !gitLabSetup && methods.length > 1 && (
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
      {!gitLabSetup && !compute && labeledNameField}

      {provider.selector && (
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
            nameField={labeledNameField}
            renderField={renderField}
            onOutputChange={(parsed) => {
              setError(null);
              setPastedValues(parsed);
            }}
          />
        ) : (
          <>
            {permissionEditor}
            {provider.fields
              .filter((field) => !accountProvider || !field.permission)
              .map((field) => renderField(field))}
          </>
        ))}

      {gitLabSetup ? (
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
                ? t.autoDns.zonePicker.consent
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
      {gitLabSetup ? (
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
                            : "terminal"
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
