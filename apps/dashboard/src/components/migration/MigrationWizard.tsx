"use client";

import dynamic from "next/dynamic";
import { useEffect, useState, type ComponentProps } from "react";
import { Icon } from "@repo/ui/icons";
import { useI18n, interpolate } from "@/components/i18n-provider";
import {
  CLOUD_ACCOUNTS,
  importProviders,
  isImportProvider,
  type MigrationSourceKind,
} from "@repo/core";
import { AppLogo } from "@/components/AppLogo";
import { useSession } from "@/lib/auth-client";
import { getApiBaseUrl, getApiErrorMessage } from "@/lib/api/client";
import { dockerMigrationApi } from "@/lib/api/server-migration";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/button";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";

// Hosts show the source list first and may never open a flow, so each one is its own chunk.
const ServerMigrationWizard = dynamic(
  () => import("./ServerMigrationWizard").then((module) => module.ServerMigrationWizard),
  { loading: MigrationLoading },
);
const ProviderImportWizard = dynamic(
  () => import("./ProviderImportWizard").then((module) => module.ProviderImportWizard),
  { loading: MigrationLoading },
);
const PlatformMigrationWizard = dynamic(
  () => import("./PlatformMigrationWizard").then((module) => module.PlatformMigrationWizard),
  { loading: MigrationLoading },
);

function MigrationLoading() {
  const { t } = useI18n();
  return (
    <div className="rounded-2xl bg-card p-5">
      <p role="status" className="text-sm text-muted-foreground">
        {t.migration.platform.source.loading}
      </p>
    </div>
  );
}

type Props = ComponentProps<typeof ServerMigrationWizard> & {
  source?: MigrationSourceKind | null;
  initialConnectionId?: string;
  onSourceChange?: (source: MigrationSourceKind | null) => void;
};

export function MigrationWizard(props: Props) {
  const { data } = useSession();
  const scope = `${data?.user.id ?? "local"}:${data?.session.activeOrganizationId ?? ""}:${getApiBaseUrl()}`;
  return (
    <ScopedMigrationWizard
      key={JSON.stringify([scope, props.initialRunId, props.serverId, props.initialConnectionId])}
      {...props}
    />
  );
}

function ScopedMigrationWizard(props: Props) {
  const { t } = useI18n();
  const copy = t.migration.platform.source;
  const descriptions = { cloudflare: t.migration.linked.cfDesc, aws: t.migration.linked.awsDesc };
  const sources: Array<{
    id: MigrationSourceKind;
    name: string;
    description: string;
  }> = [
    {
      id: "server",
      name: copy.serverName,
      description: copy.serverDesc,
    },
    ...importProviders.map((id) => ({
      id,
      name: CLOUD_ACCOUNTS[id].label,
      description: descriptions[id],
    })),
    {
      id: "railway",
      name: "Railway",
      description: copy.railwayDesc,
    },
    {
      id: "vercel",
      name: "Vercel",
      description: copy.vercelDesc,
    },
  ];
  const [localSource, setLocalSource] = useState<MigrationSourceKind | null>(
    props.origin === "project" && !props.initialRunId ? "server" : null,
  );
  // Existing runs and project moves resolve their own source. Only the Library
  // uses a controlled source so links and browser history track the selection.
  const controlled =
    !props.initialRunId && props.origin !== "project" && props.source !== undefined;
  const source = controlled ? props.source : localSource;
  const selectSource = (next: MigrationSourceKind | null) => {
    if (controlled) props.onSourceChange?.(next);
    else setLocalSource(next);
  };
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const visible = props.variant === "tab" || props.isOpen;
  useEffect(() => {
    if (!visible || !props.initialRunId) return;
    let cancelled = false;
    void dockerMigrationApi
      .getMigration(props.initialRunId)
      .then(({ run }) => {
        if (cancelled) return;
        const provider = run.inputSnapshot?.provider;
        if (run.mode === "provider_import" && (provider === "railway" || provider === "vercel"))
          setLocalSource(provider);
        else setLocalSource("server");
      })
      .catch((error) => {
        if (!cancelled) setError(getApiErrorMessage(error, copy.loadError));
      });
    return () => {
      cancelled = true;
    };
  }, [visible, props.initialRunId, retry]);
  if (!visible) return null;
  if (source === "server")
    return (
      <ServerMigrationWizard
        {...props}
        onBack={
          props.initialRunId || props.origin === "project" ? props.onBack : () => selectSource(null)
        }
      />
    );
  const back = props.initialRunId ? (props.onBack ?? props.onClose) : () => selectSource(null);
  const content =
    isImportProvider(source) ? (
      <ProviderImportWizard
        key={source}
        provider={source}
        initialConnectionId={props.initialConnectionId}
        onBack={back}
      />
    ) : source ? (
      <PlatformMigrationWizard
        key={source}
        provider={source}
        onBack={back}
        initialRunId={props.initialRunId}
        initialConnectionId={props.initialConnectionId}
        initialTargetId={props.serverId}
      />
    ) : props.initialRunId ? (
      <div className="rounded-2xl bg-card p-5">
        {error ? (
          <>
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
            <Button
              variant="secondary"
              onClick={() => {
                setError("");
                setRetry((value) => value + 1);
              }}
            >
              {copy.retry}
            </Button>
          </>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            {copy.loading}
          </p>
        )}
      </div>
    ) : (
      <div className="@container/migration w-full space-y-7 py-3">
        <div className="space-y-2">
          <h2 className="text-xl font-semibold">{copy.heading}</h2>
          <p className="text-sm text-muted-foreground">{copy.intro}</p>
        </div>
        <div className="grid auto-rows-fr grid-cols-1 gap-3 @2xl/migration:grid-cols-2 @5xl/migration:grid-cols-3">
          {sources.map((item) => (
            <button
              type="button"
              key={item.id}
              onClick={() => selectSource(item.id)}
              className="group flex min-w-0 items-center gap-3 rounded-2xl bg-card p-5 text-start transition-colors hover:bg-muted/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
            >
              <span className="flex size-11 shrink-0 items-center justify-center">
                {item.id === "server" ? (
                  <Icon name="docker" className="size-8" />
                ) : isImportProvider(item.id) ? (
                  <InfrastructureProviderLogo providerId={item.id} className="size-10 rounded-xl" />
                ) : (
                  <AppLogo slug={item.id} className="size-9" />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-semibold">{item.name}</span>
                <span className="mt-1 block text-sm leading-relaxed text-muted-foreground">
                  {item.description}
                </span>
              </span>
              <Icon
                name="arrow-right"
                className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground rtl:rotate-180"
              />
            </button>
          ))}
        </div>
        <p className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
          <Icon name="shield" className="size-4" />
          {copy.safety}
        </p>
      </div>
    );
  return props.variant === "tab" ? (
    content
  ) : (
    <Modal isOpen={!!props.isOpen} onClose={props.onClose} width="1120px" maxWidth="95vw">
      <div className="p-6">{content}</div>
    </Modal>
  );
}
