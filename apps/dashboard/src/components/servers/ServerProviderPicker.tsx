"use client";

import Link from "next/link";
import { useCallback, useId, useState, type ReactNode } from "react";
import { CLOUD_ACCOUNTS, type ServerPurchaseProvider } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { RegionSelect } from "@/components/ui/RegionSelect";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { FormSkeleton } from "@/components/ui/Skeleton";
import { ProviderLoadError } from "@/components/providers/ProviderLayout";
import { usePlatform } from "@/context/PlatformContext";
import { useResourceScope, useScopedResource } from "@/hooks/use-scoped-resource";
import { systemApi, type ServerInfo } from "@/lib/api/system";
import { useOblienServerConnection } from "./use-oblien-server-connection";
import { useServerPurchase } from "./use-server-purchase";
import { ServerAcquisitionPanel, type ServerAcquisition } from "./ServerAcquisitionPanel";
import { ServerProviderOption } from "./ServerProviderOption";
import { ProviderSetupHeader } from "./ProviderSetupHeader";
import { ServerSetupColumns } from "./ServerSetupColumns";

const oblien = { id: "oblien", label: CLOUD_ACCOUNTS.oblien.label };

type PickerProps = {
  onConnected: (server: ServerInfo) => void;
  provider?: "oblien";
  selectedCredentialId?: string | null;
  initialIntent?: ServerAcquisition;
};

export function ServerProviderPicker(props: PickerProps) {
  const scope = useResourceScope();
  return <ScopedPicker key={scope} {...props} />;
}

function ScopedPicker({ onConnected, provider, selectedCredentialId, initialIntent }: PickerProps) {
  const { t } = useI18n();
  const copy = t.servers.providerPicker;
  const { selfHosted } = usePlatform();
  const connection = useOblienServerConnection(onConnected);
  // The provider page uses customer-owned VMs. Partner checkout belongs to
  // the hosted acquisition dialog and has its own region and receipt binding.
  const catalog = useScopedResource(
    useCallback(
      async (): Promise<ServerPurchaseProvider[]> =>
        selfHosted || provider
          ? []
          : (await systemApi.serverPurchaseProviders()).filter((item) => item.regions.length),
      [selfHosted, provider],
    ),
  );
  const purchase = useServerPurchase();
  const id = useId();
  const [buyId, setBuyId] = useState(oblien.id);
  const [regions, setRegions] = useState<Record<string, string>>({});
  const busy = !!connection.phase || purchase.busy;
  const providers = catalog.data ?? [];
  const buyProvider =
    providers.find((p) => p.id === buyId) ??
    providers.find((p) => p.id === oblien.id) ??
    providers[0];
  const region =
    buyProvider?.regions.find((r) => r.id === regions[buyProvider.id]) ?? buyProvider?.regions[0];
  const selectedGrant = connection.saved.find((c) => c.id === selectedCredentialId);
  const feedback = (
    <>
      {catalog.error && <ProviderLoadError message={copy.catalogError} retry={catalog.refresh} />}
      {connection.loadError && (
        <ProviderLoadError message={connection.loadError} retry={connection.refresh} />
      )}
    </>
  );

  function layout(form: ReactNode, actions?: ReactNode) {
    if (!provider)
      return (
        <section aria-label={copy.provider} className="space-y-4 rounded-2xl bg-card p-4 sm:p-5">
          {feedback}
          {form}
          {actions}
        </section>
      );
    const panel = (
      <Card role="region" aria-labelledby={id} className="min-w-0 border-border/50 shadow-none">
        <ProviderSetupHeader
          id={id}
          provider={provider}
          label={oblien.label}
          subtitle={copy.method}
        />
        <div className="space-y-4 p-5">
          {feedback}
          {form}
        </div>
      </Card>
    );
    return actions ? (
      <ServerSetupColumns
        sidebar={<Card className="space-y-4 border-border/50 p-5 shadow-none">{actions}</Card>}
      >
        {panel}
      </ServerSetupColumns>
    ) : (
      panel
    );
  }

  if (!buyProvider && !connection.available && !connection.retryGrant) {
    if (!provider && !catalog.error && !connection.loadError) return null;
    if (connection.loading) return layout(<FormSkeleton label={t.settings.common.loading} />);
    if (connection.loadError || !provider) return layout(null);
    return layout(
      <>
        <p role="status" className="text-sm text-muted-foreground">
          {copy.oblienSsh}
        </p>
        <Button asChild size="sm" variant="secondary">
          <Link href="/servers/new#server-connection">
            {t.servers.form.sshConnection}
            <Icon name="arrow-right" />
          </Link>
        </Button>
      </>,
    );
  }

  function actions(intent: ServerAcquisition) {
    const creating = intent === "create";
    const checkout = creating && buyProvider;
    const grant = connection.retryGrant ?? (creating ? undefined : selectedGrant);
    const missing = !creating && !!selectedCredentialId && !grant;
    const external = !grant && !missing;
    return (
      <div className="space-y-3">
        {external && (
          <p className="text-sm leading-relaxed text-muted-foreground">
            {checkout ? copy.returnHint : creating ? copy.approveHint : copy.consentHint}
          </p>
        )}
        {connection.error && (
          <p role="alert" className="break-words text-sm text-danger">
            {connection.error}
          </p>
        )}
        <Button
          type="button"
          className="w-full"
          disabled={busy || missing || (!!checkout && (!purchase.signedIn || !region))}
          onClick={() => {
            if (checkout && region) void purchase.buy(checkout, region.id);
            else void connection.connect(intent, grant);
          }}
        >
          {busy && <Icon name="spinner" className="motion-safe:animate-spin" />}
          {connection.phase === "authorize" ? (
            copy.authorizing
          ) : connection.phase === "attach" ? (
            t.servers.setup.connecting
          ) : connection.retryGrant ? (
            t.servers.networks.retry
          ) : creating ? (
            copy.continue.replace("{provider}", buyProvider?.label ?? oblien.label)
          ) : grant ? (
            <span className="truncate">
              {copy.connect} · {grant.publicFields.vmName || grant.name}
            </span>
          ) : (
            copy.choose
          )}
          {!busy && external && <Icon name="arrow-up-right" />}
        </Button>
        {(connection.phase === "authorize" || connection.retryGrant) && (
          <Button
            type="button"
            variant="ghost"
            className="w-full"
            disabled={connection.phase === "attach"}
            onClick={connection.cancel}
          >
            {t.settings.common.cancel}
          </Button>
        )}
        {!selfHosted && (!checkout || checkout.id === oblien.id) && (
          <p className="text-xs text-muted-foreground">{copy.includedManagement}</p>
        )}
      </div>
    );
  }

  function vmRow(grant: (typeof connection.saved)[number], selectable = false) {
    const content = (
      <>
        <Icon name="server" className="size-5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 text-start">
          <span className="block truncate text-sm font-medium">
            {grant.publicFields.vmName || grant.name}
          </span>
          <bdi className="block truncate text-xs text-muted-foreground">
            {grant.publicFields.vmId}
          </bdi>
        </span>
      </>
    );
    const row = "flex w-full min-w-0 items-center gap-3 rounded-xl bg-muted/50 p-3";
    return selectable ? (
      <button
        key={grant.id}
        type="button"
        disabled={busy}
        className={row + " transition-colors hover:bg-muted focus-visible:outline-ring"}
        onClick={() => void connection.connect("connect", grant)}
      >
        {content}
        <Icon name="arrow-right" className="size-4 rtl:rotate-180" />
      </button>
    ) : (
      <div className={row}>{content}</div>
    );
  }

  if (connection.retryGrant) return layout(vmRow(connection.retryGrant), actions("connect"));

  return (
    <ServerAcquisitionPanel
      canConnect={!!connection.available}
      busy={busy}
      createLabel={provider ? t.servers.compute.inventory.create : copy.buy}
      defaultIntent={
        initialIntent ?? (selectedCredentialId || connection.saved.length ? "connect" : "create")
      }
      layout={(form, intent) => layout(form, actions(intent))}
    >
      {(intent) => {
        const creating = intent === "create";
        if (!creating && selectedCredentialId)
          return selectedGrant ? (
            vmRow(selectedGrant)
          ) : (
            <p role="alert" className="text-sm text-danger">
              {t.servers.compute.inventory.unavailable}
            </p>
          );
        return (
          <>
            {creating && buyProvider ? (
              <div className="grid gap-3">
                <label htmlFor={id + "-provider"} className="text-sm font-medium">
                  {copy.switchProvider}
                </label>
                <CustomSelect
                  id={id + "-provider"}
                  aria-label={copy.switchProvider}
                  value={buyProvider.id}
                  options={providers.map((p) => ({ value: p.id, label: p.label }))}
                  onChange={setBuyId}
                  disabled={busy}
                  variant="filled"
                  triggerClassName="bg-muted/60 hover:bg-muted"
                  renderOption={(p) => <ServerProviderOption id={p.value} label={p.label} buying />}
                />
                {region && (
                  <RegionSelect
                    regions={buyProvider.regions}
                    value={region.id}
                    disabled={busy}
                    onChange={(value) =>
                      setRegions((previous) => ({ ...previous, [buyProvider.id]: value }))
                    }
                  />
                )}
              </div>
            ) : (
              !provider && <ServerProviderOption {...oblien} buying={creating} />
            )}
            <p className="text-sm leading-relaxed text-muted-foreground">
              {creating ? (buyProvider ? copy.purchaseHint : copy.createHint) : copy.connectHint}
            </p>
            {!creating && connection.saved.length > 0 && (
              <div className="space-y-2">
                <h3 className="text-sm font-medium">{copy.authorized}</h3>
                {connection.saved.map((grant) => vmRow(grant, true))}
              </div>
            )}
          </>
        );
      }}
    </ServerAcquisitionPanel>
  );
}
