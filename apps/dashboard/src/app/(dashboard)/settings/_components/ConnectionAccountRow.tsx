import { cloudflareDiscoveryOnly } from "@repo/core";
import Link from "next/link";
import { useId, useRef, useState } from "react";
import {
  cloudAccountProviderForCredential,
  computeProviderForCredential,
  type CredentialProvider,
  type GitProviderDefinition,
} from "@repo/core";
import { Icon as UiIcon } from "@repo/ui/icons";
import { AwsAccountPermissions } from "@/components/credentials/compute-setup/aws/AwsAccountPermissions";
import { SavedAccountPermissions } from "@/components/credentials/compute-setup/AccountPermissions";
import { CredentialForm } from "@/components/credentials/CredentialForm";
import {
  ConnectionManageButton,
  GitConnectionStatusRow,
} from "@/components/git/GitConnectionStatusRow";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import DropdownMenu from "@/components/ui/DropdownMenu";
import { Modal } from "@/components/ui/Modal";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import { useScopedMutation } from "@/hooks/use-scoped-resource";
import { useToast } from "@/context/ToastContext";
import { getApiErrorMessage } from "@/lib/api/client";
import { credentialsApi, type Credential } from "@/lib/api/credentials";
import { providerHref } from "@/lib/integration-navigation";
import { ConnectionStatus } from "@/components/credentials/ConnectionStatus";
import { AccountIdentity, AccountVerification } from "@/components/credentials/AccountIdentity";
import { providerCopy } from "@/components/credentials/IntegrationCatalog";

export function ConnectionAccountRow({
  row,
  provider,
  git,
  managing,
  onRepairVerified,
  editing,
  onManage,
  onEdit,
  onSaved,
  onChanged,
}: {
  row: Credential;
  provider: CredentialProvider;
  git?: GitProviderDefinition;
  managing: boolean;
  onRepairVerified?: (id: string) => void;
  editing: boolean;
  onManage: () => void;
  onEdit: (open: boolean) => void;
  onSaved?: (id: string) => void;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const copy = t.settings.credentials;
  const pLoc = providerCopy(copy, provider.id);
  const cloudProvider = cloudAccountProviderForCredential(provider.id);
  const compute = computeProviderForCredential(provider.id, row.publicFields);
  const { showToast } = useToast();
  const [busy, setBusy] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const repairing = compute === "aws" && !!onRepairVerified && managing && !editing;

  const verify = async () => {
    setBusy(true);
    try {
      const res = await credentialsApi.verify(row.id);
      showToast(
        res.data.status === "active" ? copy.toast.verifyOk : copy.toast.verifyFailed,
        res.data.status === "active" ? "success" : "error",
      );
      if (res.data.status === "active") onRepairVerified?.(row.id);
      onChanged();
    } catch (err) {
      showToast(getApiErrorMessage(err, copy.toast.verifyFailed), "error");
    } finally {
      setBusy(false);
    }
  };

  const authorization = row.publicFields.authorization;
  const tokenField = provider.fields.find((field) => field.type === "secret");
  const method =
    authorization === "host-cli"
      ? ({ icon: "terminal-prompt", label: "CLI" } as const)
      : authorization === "oauth"
        ? ({ icon: "link", label: "OAuth" } as const)
        : ({
            icon: "key",
            label: tokenField && (pLoc?.fields?.[tokenField.key]?.label ?? tokenField.label),
          } as const);
  const badge = <ConnectionStatus accounts={[row]} detail />;
  const fields = provider.fields.filter(
    (field) => field.type !== "secret" && !field.permission && row.publicFields[field.key],
  );
  const verificationDetails = (!git || managing || row.status === "invalid") && (
    <AccountVerification
      account={row}
      showDate={!git || managing}
      className={git ? "w-full" : "mt-1"}
    />
  );
  return (
    <div className={git ? "py-3 first:pt-0 last:pb-0" : "rounded-xl bg-muted/40 px-4 py-3.5"}>
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1 basis-40">
          {git ? (
            <GitConnectionStatusRow
              icon={method.icon}
              brand={git.id}
              label={row.name}
              sublabel={[row.selector, row.publicFields.username && `@${row.publicFields.username}`, method.label]
                .filter(Boolean)
                .join(" · ")}
              connected={false}
              status={badge}
            />
          ) : (
            <AccountIdentity account={row} detail />
          )}
          {row.provider === "cloudflare" && !compute && (
            <p className="text-xs text-muted-foreground">
              {cloudflareDiscoveryOnly(row.provider, row.publicFields)
                ? t.autoDns.zonePicker.discovery
                : t.autoDns.zonePicker.management}
            </p>
          )}
          {!git && verificationDetails}
        </div>
        <div className="ms-auto flex items-center justify-end gap-1">
          {cloudProvider && row.status === "active" && (
            <Button asChild variant="secondary" size="sm">
              <Link href={providerHref(cloudProvider, row.id)}>
                {t.servers.accountInventory.resources}
                <UiIcon name="arrow-right" className="size-3.5 rtl:rotate-180" />
              </Link>
            </Button>
          )}
          {(git || compute || fields.length > 0) && (
            <ConnectionManageButton
              compact
              label={`${t.actions.completion.manageConnection} · ${row.name}`}
              expanded={managing}
              onClick={onManage}
            />
          )}
          {(!git || managing) && (
            <div ref={menu}>
              <DropdownMenu
                triggerLabel={`${t.projects.card.more} · ${row.name}`}
                trigger={
                  busy ? (
                    <UiIcon
                      name="spinner"
                      aria-hidden
                      className="size-4 motion-safe:animate-spin"
                    />
                  ) : undefined
                }
                disabled={busy || editing}
                actions={[
                  ...(!repairing
                    ? [
                        {
                          id: "verify",
                          label: copy.verify,
                          icon: <UiIcon name="refresh" className="size-4" />,
                          onClick: () => void verify(),
                        },
                      ]
                    : []),
                  {
                    id: "edit",
                    label: copy.edit,
                    divider: true,
                    icon: <UiIcon name="edit" className="size-4" />,
                    onClick: () => onEdit(true),
                  },
                  {
                    id: "disconnect",
                    label: t.settings.common.disconnect,
                    variant: "danger",
                    icon: <UiIcon name="unplug" className="size-4" />,
                    onClick: () => {
                      menu.current?.querySelector("button")?.focus();
                      setDisconnecting(true);
                    },
                  },
                ]}
              />
            </div>
          )}
        </div>
        {git && verificationDetails}
        {managing && !editing && (compute || (!git && fields.length > 0)) && (
          <div className="flex w-full flex-wrap items-center gap-2 border-t border-border/50 pt-3">
            {!git && fields.length > 0 && (
              <dl className="mb-1 grid w-full gap-2 text-xs">
                {fields.map((field) => (
                  <div
                    key={field.key}
                    className="grid gap-0.5 sm:grid-cols-[minmax(7rem,auto)_1fr] sm:gap-3"
                  >
                    <dt className="text-muted-foreground">
                      {pLoc?.fields?.[field.key]?.label ?? field.label}
                    </dt>
                    <dd className="min-w-0 break-all">
                      <bdi>{row.publicFields[field.key]}</bdi>
                    </dd>
                  </div>
                ))}
              </dl>
            )}
            {compute && (
              <SavedAccountPermissions descriptor={provider} account={row} open />
            )}
            {repairing && (
              <section
                className="w-full space-y-3"
                aria-label={t.servers.compute.setup.repairPermissions}
              >
                <h4 className="text-sm font-medium">{t.servers.compute.setup.repairPermissions}</h4>
                <AwsAccountPermissions trust={provider.awsTrust} fields={row.publicFields} />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  title={copy.verify}
                  onClick={() => void verify()}
                  disabled={busy}
                >
                  <UiIcon
                    name={busy ? "spinner" : "refresh"}
                    className={busy ? "motion-safe:animate-spin" : undefined}
                  />
                  {copy.verify}
                </Button>
              </section>
            )}
          </div>
        )}
      </div>

      {editing && (
        <div className="mt-3">
          <CredentialForm
            provider={provider}
            existing={row}
            onCancel={() => onEdit(false)}
            onSaved={(saved) => {
              if (onSaved) return onSaved(saved.id);
              onEdit(false);
              onChanged();
            }}
          />
        </div>
      )}
      {disconnecting && (
        <DisconnectAccountDialog
          account={row}
          onClose={() => setDisconnecting(false)}
          onRemoved={() => {
            setDisconnecting(false);
            showToast(copy.toast.deleted, "success");
            onChanged();
          }}
        />
      )}
    </div>
  );
}

function DisconnectAccountDialog({
  account,
  onClose,
  onRemoved,
}: {
  account: Credential;
  onClose(): void;
  onRemoved(): void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const descriptionId = useId();
  const [confirmed, setConfirmed] = useState(false);
  const mutation = useScopedMutation();
  const dismiss = () => {
    if (!mutation.busy) onClose();
  };
  const { dialog, onKeyDown } = useDialogFocus(dismiss);
  async function disconnect() {
    if (
      await mutation.execute(() =>
        confirmed ? credentialsApi.remove(account.id, true) : credentialsApi.remove(account.id),
      )
    )
      onRemoved();
  }
  return (
    <Modal
      isOpen
      onClose={dismiss}
      closable={!mutation.busy}
      showCloseButton={false}
      width="100%"
      maxWidth="26rem"
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        ref={dialog}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="p-5 outline-none"
      >
        <div className="flex items-center gap-3">
          <span className="inline-flex size-9 items-center justify-center rounded-xl bg-danger-bg text-danger">
            <UiIcon name="unplug" aria-hidden className="size-5" />
          </span>
          <h2 id={titleId} className="min-w-0 break-words text-base font-semibold">
            {interpolate(t.settings.credentials.disconnectTitle, { name: account.name })}
          </h2>
        </div>
        <p
          id={descriptionId}
          className="mt-4 break-words text-sm leading-relaxed text-muted-foreground"
        >
          {t.settings.credentials.confirmDelete}
        </p>
        {mutation.error && (
          <p role="alert" className="mt-3 text-sm text-danger">
            {mutation.error}
          </p>
        )}
        {(mutation.error || confirmed) &&
          account.provider === "cloudflare" &&
          account.publicFields.authorization === "oauth" && (
            <label className="mt-3 flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
              />
              {t.autoDns.zonePicker.revoked}
            </label>
          )}
        <div className="mt-5 flex justify-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={dismiss}
            disabled={mutation.busy}
          >
            {t.settings.common.cancel}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            onClick={() => void disconnect()}
            disabled={mutation.busy}
          >
            {mutation.busy && (
              <UiIcon name="spinner" aria-hidden className="motion-safe:animate-spin" />
            )}
            {t.settings.common.disconnect}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
