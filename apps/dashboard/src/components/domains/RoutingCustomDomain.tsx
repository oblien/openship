"use client";

import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import { Icon } from "@repo/ui/icons";
import {
  ROUTING_DNS_PROVIDERS,
  getCredentialProvider,
  isRoutingDnsProvider,
  type RoutingDnsProvider,
} from "@repo/core";
import { ProviderChoiceCards } from "@/components/shared/ProviderChoiceCards";
import { useI18n } from "@/components/i18n-provider";
import { Input } from "@/components/ui/input";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import { credentialsApi } from "@/lib/api/credentials";
import { DnsZonePicker } from "./DnsZonePicker";

interface Props {
  hostname: string;
  selectedId?: string;
  workerCredentialId?: string;
  projectId?: string;
  disabled?: boolean;
  replacement?: string;
  replacementLabel?: string;
  recordType?: "A" | "CNAME";
  onChoose: (hostname: string, credentialId: string, replacement?: string) => void;
  onManual?: () => void;
  hosted?: boolean;
  onHostnameChange: (hostname: string) => void;
  onBlur?: () => void;
  fieldError?: string;
  actions?: ReactNode;
  autoConfigure?: boolean;
  compact?: boolean;
  includedAddress?: {
    label: string;
    suffix: string;
    icon: ReactNode;
    selected: boolean;
    onSelect: () => void;
  };
}

type Source = RoutingDnsProvider | "included" | "manual";

export const RoutingDraftContext = createContext<((id: string, pending: boolean) => void) | null>(null);

export function RoutingCustomDomain({
  hostname,
  workerCredentialId,
  selectedId,
  projectId,
  replacement,
  replacementLabel,
  recordType,
  disabled,
  onChoose,
  onManual,
  hosted,
  onHostnameChange,
  onBlur,
  fieldError,
  actions,
  autoConfigure = true,
  compact = false,
  includedAddress,
}: Props) {
  const id = useId();
  const { t } = useI18n();
  const logoSize = compact ? "size-6 rounded-md" : "size-10 rounded-xl";
  const domainIcon = (
    <span className={`grid shrink-0 place-items-center bg-muted text-muted-foreground ${logoSize}`}>
      <Icon name="globe" aria-hidden className={compact ? "size-4" : "size-5"} />
    </span>
  );
  const [choice, setChoice] = useState<Source>();
  const clearUnavailableSelection = useEffectEvent(() => onHostnameChange(""));
  useEffect(() => {
    if (workerCredentialId || !selectedId || choice) return;
    let current = true;
    void credentialsApi
      .list()
      .then(({ data }) => {
        const provider = data.find((item) => item.id === selectedId)?.provider;
        if (!current) return;
        if (provider && isRoutingDnsProvider(provider)) setChoice(provider);
        else if (autoConfigure) clearUnavailableSelection();
      })
      .catch(() => {
        // diagnostics-ignore: Keep the saved selection on a transient read failure so the user can retry.
      });
    return () => {
      current = false;
    };
  }, [autoConfigure, choice, selectedId, workerCredentialId]);

  const mode =
    choice ??
    (includedAddress?.selected
      ? "included"
      : workerCredentialId
        ? "cloudflare"
        : (hostname || includedAddress) && !selectedId
          ? "manual"
          : undefined);

  const reportDraft = useContext(RoutingDraftContext);
  const awaitingSelection =
    autoConfigure &&
    !!mode &&
    isRoutingDnsProvider(mode) &&
    !(hostname && (selectedId || workerCredentialId));
  useLayoutEffect(() => {
    if (!awaitingSelection || !reportDraft) return;
    reportDraft(id, true);
    return () => reportDraft(id, false);
  }, [awaitingSelection, id, reportDraft]);

  function select(next: Source) {
    if (next === "included") {
      setChoice(undefined);
      includedAddress?.onSelect();
      return;
    }
    setChoice(next);
    if (next === "manual") onManual?.();
    else if (autoConfigure && (includedAddress || hostname || selectedId)) onHostnameChange("");
  }
  const providers = (!workerCredentialId || includedAddress) && (
    <ProviderChoiceCards<Source>
      compact={compact}
      label={includedAddress ? t.autoDns.zonePicker.zone : t.autoDns.connection.provider}
      disabled={disabled}
      value={mode}
      options={[
        ...(includedAddress
          ? [
              {
                id: "included" as const,
                label: includedAddress.label,
                description: includedAddress.suffix,
                icon: includedAddress.icon,
              },
            ]
          : []),
        ...(workerCredentialId
          ? [
              {
                id: "cloudflare" as const,
                label: t.projectSettings.domains.add.custom,
                icon: domainIcon,
              },
            ]
          : [
              ...ROUTING_DNS_PROVIDERS.map((provider) => ({
                id: provider,
                label: getCredentialProvider(provider)?.label ?? provider,
                icon: <InfrastructureProviderLogo providerId={provider} large className={logoSize} />,
              })),
              {
                id: "manual" as const,
                label: t.autoDns.manualSetup,
                icon: domainIcon,
              },
            ]),
      ]}
      onChange={select}
    />
  );
  const inlineActions = compact && hosted && providers && actions;
  return (
    <div className="space-y-4">
      {inlineActions ? (
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
          {providers}
          {actions}
        </div>
      ) : (
        providers
      )}
      {mode && isRoutingDnsProvider(mode) && (
        <DnsZonePicker
          key={workerCredentialId || mode}
          providerId={mode}
          hosted={hosted}
          autoConfigure={autoConfigure}
          initialConnectionId={workerCredentialId || selectedId}
          lockConnection={!!workerCredentialId}
          replacement={replacement}
          replacementLabel={replacementLabel}
          recordType={recordType}
          projectId={projectId}
          hostname={hostname}
          onChoose={onChoose}
          onClear={() => onHostnameChange("")}
          onUseManual={
            workerCredentialId
              ? undefined
              : (name) => {
                  select("manual");
                  onHostnameChange(name);
                }
          }
          disabled={disabled}
        />
      )}
      {mode !== "manual" && fieldError && (
        <p role="alert" className="text-sm text-danger">
          {fieldError}
        </p>
      )}
      {mode === "manual" && (
        <div className="space-y-1.5">
          <label htmlFor={id} className="text-sm font-medium">
            {t.projectSettings.domains.add.domainName}
          </label>
          <Input
            id={id}
            type="text"
            dir="ltr"
            variant="filled"
            value={hostname}
            disabled={disabled}
            maxLength={253}
            placeholder="app.example.com"
            aria-invalid={!!fieldError}
            aria-describedby={fieldError ? id + "-error" : undefined}
            onBlur={onBlur}
            onChange={(event) => onHostnameChange(event.target.value)}
          />
          {fieldError && (
            <p id={id + "-error"} className="text-xs text-danger">
              {fieldError}
            </p>
          )}
        </div>
      )}
      {!inlineActions && actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}
