"use client";

import { useCallback, useId, useState } from "react";
import { Icon } from "@repo/ui/icons";
import type { ServerPurchaseProvider } from "@repo/core";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { usePlatform } from "@/context/PlatformContext";
import { useResourceScope, useScopedResource } from "@/hooks/use-scoped-resource";
import { systemApi, type ServerInfo } from "@/lib/api/system";
import { useOblienServerConnection } from "./use-oblien-server-connection";
import { useServerPurchase } from "./use-server-purchase";
import { ServerProviderOption } from "./ServerProviderOption";

const oblien = { id: "oblien", label: "Oblien" };

type PickerProps = {
  onConnected: (server: ServerInfo) => void;
};

export function ServerProviderPicker(props: PickerProps) {
  const scope = useResourceScope();
  return <ScopedPicker key={scope} {...props} />;
}

function ScopedPicker({ onConnected }: PickerProps) {
  const { t } = useI18n();
  const copy = t.servers.providerPicker;
  const { selfHosted } = usePlatform();
  const catalog = useScopedResource(
    useCallback(
      async (): Promise<ServerPurchaseProvider[]> =>
        selfHosted
          ? []
          : (await systemApi.serverPurchaseProviders()).filter(
              (provider) => provider.regions.length,
            ),
      [selfHosted],
    ),
  );
  const connection = useOblienServerConnection(onConnected);
  const purchase = useServerPurchase();
  const id = useId();
  const [intent, setIntent] = useState<"buy" | "connect">("buy");
  const [buyId, setBuyId] = useState("oblien");
  const [regions, setRegions] = useState<Record<string, string>>({});
  const busy = connection.busy || purchase.busy;

  const providers = catalog.data ?? [];
  const buyProvider =
    providers.find((p) => p.id === buyId) ??
    providers.find((p) => p.id === "oblien") ??
    providers[0];
  const region =
    buyProvider?.regions.find((r) => r.id === regions[buyProvider.id]) ?? buyProvider?.regions[0];
  const mayBuy = !!buyProvider || (selfHosted && connection.available === true);
  const mayConnect = connection.available === true;
  const buying = mayBuy && (!mayConnect || intent === "buy");
  const sources = buying && buyProvider ? providers : [oblien];
  const selectedProvider = buying && buyProvider ? buyProvider : oblien;

  const hint = buying ? copy.purchaseHint : copy.connectHint;

  const catalogError = catalog.error ? (
    <div
      role="status"
      className="flex items-center justify-between gap-2 text-sm text-muted-foreground"
    >
      {copy.catalogError}
      <Button type="button" size="sm" variant="secondary" onClick={catalog.refresh}>
        {t.servers.networks.retry}
      </Button>
    </div>
  ) : null;
  if (!mayBuy && !mayConnect) return catalogError;

  return (
    <section aria-label={copy.provider} className="space-y-4 rounded-2xl bg-card p-4 sm:p-5">
      {mayBuy && mayConnect ? (
        <fieldset
          disabled={busy}
          className="grid grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] rounded-xl bg-muted/65 p-1"
        >
          <legend className="sr-only">{copy.method}</legend>
          {(["buy", "connect"] as const).map((mode) => (
            <label key={mode} className="min-w-0 cursor-pointer">
              <input
                type="radio"
                name={id + "-mode"}
                className="peer sr-only"
                checked={intent === mode}
                onChange={() => setIntent(mode)}
              />
              <span className="flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-2 text-center text-sm font-medium leading-tight text-muted-foreground peer-checked:bg-background peer-checked:text-foreground peer-checked:shadow-sm peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-disabled:opacity-60">
                <Icon name={mode === "buy" ? "server" : "link"} className="size-4 shrink-0" />
                {mode === "buy" ? copy.buy : copy.connect}
              </span>
            </label>
          ))}
        </fieldset>
      ) : (
        <h2 className="text-base font-semibold text-foreground">
          {buying ? copy.buy : copy.connect}
        </h2>
      )}
      {catalogError}
      <div>
        {buying ? (
          <>
            <label
              htmlFor={id + "-provider"}
              className="mb-2 block text-sm font-medium text-foreground"
            >
              {copy.switchProvider}
            </label>
            <CustomSelect
              id={id + "-provider"}
              aria-label={copy.switchProvider}
              value={selectedProvider.id}
              options={sources.map((p) => ({ value: p.id, label: p.label }))}
              onChange={setBuyId}
              disabled={busy}
              variant="filled"
              triggerClassName="bg-muted/60 hover:bg-muted"
              renderOption={(p) => <ServerProviderOption id={p.value} label={p.label} buying />}
            />
          </>
        ) : (
          <ServerProviderOption
            id={selectedProvider.id}
            label={selectedProvider.label}
            buying={false}
          />
        )}
        <p title={hint} className="mt-1.5 truncate text-xs leading-relaxed text-muted-foreground">
          {hint}
        </p>
      </div>
      {buying && buyProvider && region && (
        <div>
          <label
            htmlFor={id + "-region"}
            className="mb-2 block text-sm font-medium text-foreground"
          >
            {copy.region}
          </label>
          <CustomSelect
            id={id + "-region"}
            aria-label={copy.region}
            value={region.id}
            variant="filled"
            triggerClassName="bg-muted/60 hover:bg-muted"
            disabled={busy}
            options={buyProvider.regions.map((r) => ({
              value: r.id,
              label: r.label,
              icon: <Icon name="globe" className="size-4 text-muted-foreground" />,
            }))}
            onChange={(value) =>
              setRegions((previous) => ({ ...previous, [buyProvider.id]: value }))
            }
          />
        </div>
      )}
      {!buying && connection.saved.length > 0 && (
        <details className="text-sm text-muted-foreground">
          <DisclosureSummary>{copy.authorized}</DisclosureSummary>
          <div className="mt-2 flex flex-wrap gap-2">
            {connection.saved.map((c) => (
              <Button
                key={c.id}
                disabled={busy}
                size="sm"
                variant="secondary"
                onClick={() => void connection.connect(undefined, c)}
              >
                <Icon name="server" />
                {c.publicFields.vmName || c.publicFields.vmId}
              </Button>
            ))}
          </div>
        </details>
      )}
      <div className="space-y-2.5">
        <Button
          type="button"
          className="w-full"
          disabled={busy || (!!buyProvider && buying && !purchase.signedIn)}
          onClick={() => {
            if (buying && buyProvider && region) void purchase.buy(buyProvider, region.id);
            else void connection.connect(buying ? "new" : undefined);
          }}
        >
          {busy && <Icon name="spinner" className="motion-safe:animate-spin" />}
          {buying ? copy.continue.replace("{provider}", selectedProvider.label) : copy.choose}
          {!busy && <Icon name="arrow-up-right" />}
        </Button>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {buying ? copy.returnHint : copy.consentHint}{" "}
          {!selfHosted && selectedProvider.id === "oblien" && copy.includedManagement}
        </p>
      </div>
    </section>
  );
}
