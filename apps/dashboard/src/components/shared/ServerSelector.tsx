"use client";

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { useEffect, useRef, useState } from "react";
import type { ServerDetail } from "@repo/contracts";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { systemApi, type ServerInfo } from "@/lib/api/system";
import { useServerDestinations } from "@/hooks/useServerDestinations";
import { useAddServerModal } from "@/components/servers/add-server-modal";
import { ServerPicker } from "@/components/shared/ServerPicker";
import { SkeletonBlock, SkeletonRegion } from "@/components/ui/Skeleton";
import { Button } from "@/components/ui/button";
import { usePlatform } from "@/context/PlatformContext";
import { settingsApi } from "@/lib/api/settings";
import { serverPreference } from "@/lib/server-preference";
import { DESKTOP_LOCAL_DEPLOY_ENABLED } from "@/hooks/useLocalDeployGate";
import { dockerMigrationApi } from "@/lib/api/server-migration";
import { getApiErrorMessage } from "@/lib/api/client";
import { matchesServer } from "@/lib/server-reference";
import { sortForGpu } from "@/lib/server-gpu";
import type { DeployDestination } from "@repo/core";

export interface ServerOption {
  id: string;
  name: string;
  host: string;
  user: string;
  port: number;
  raw: ServerInfo;
}
export interface ServerSelectorProps {
  onSelect: (server: ServerOption | null) => void;
  value?: string | null;
  label?: string;
  disabled?: boolean;
  /** Saved bindings can deploy without permission to list other servers. */
  readOnly?: boolean;
  selectedName?: string;
  disabledReason?: string;
  onReadyChange?: (ready: boolean) => void;
  compact?: boolean;
  autoSelectFirst?: boolean;
  useSavedDefault?: boolean;
  excludeIds?: string[];
  emptyHint?: string;
  forDeployment?: boolean;
  requiredCapability?: keyof NonNullable<ServerDetail["capabilities"]>;
  /** Cloud import sources use this same picker with a restricted inventory. */
  migrationSource?: boolean;
  /** Moves need a specific, usable destination before the source can be stopped. */
  migrationTarget?: boolean;
  /**
   * The deployment has a service that asks for a GPU. GPU servers are listed (and auto-selected)
   * first; no server is hidden, because a manual mark and the deploy-time warning are how the
   * operator overrides a wrong guess.
   */
  needsGpu?: boolean;
  selfHostedOnly?: boolean;
  /** Explicit destination choice from the public deploy button; never a saved project's binding. */
  destinationKind?: DeployDestination;
}

function option(server: ServerDetail | ServerInfo): ServerOption {
  return {
    id: server.id,
    name: server.name || server.sshHost || server.id,
    host: server.sshHost ?? "",
    user: server.sshUser ?? "",
    port: server.sshPort ?? 22,
    raw: { ...server, sshUser: server.sshUser ?? "", sshPort: server.sshPort ?? 22 },
  };
}

function ServerSummary({ name, description }: { name: string; description?: string }) {
  return (
    <div className="rounded-xl bg-muted/30 px-4 py-3">
      <p className="break-words text-sm font-medium">{name}</p>
      {description && <p className="mt-1 text-xs text-muted-foreground">{description}</p>}
    </div>
  );
}

/** Selection stays mounted when a wizard switches between its summary and editor. */
export function useServerSelection({
  onSelect,
  value,
  disabled = false,
  readOnly = false,
  selectedName,
  disabledReason,
  onReadyChange,
  autoSelectFirst = false,
  useSavedDefault = false,
  excludeIds,
  forDeployment = false,
  requiredCapability,
  migrationSource = false,
  migrationTarget = false,
  needsGpu = false,
  selfHostedOnly = false,
  destinationKind,
}: ServerSelectorProps, enabled = true) {
  const { selfHosted, deployMode } = usePlatform();
  const restrictedSource = migrationSource && !selfHosted;
  const connectedOnly = selfHostedOnly || requiredCapability === "ssh" || restrictedSource || destinationKind === "server";
  const managedOnly = destinationKind === "cloud" || (migrationTarget && !selfHosted);
  const requiresExplicitChoice = migrationTarget || (forDeployment && destinationKind === "server");
  const shouldUseSavedDefault = useSavedDefault && !requiresExplicitChoice;
  const { data, loading: destinationsLoading, error, refresh, contextKey, resourceKey } = useServerDestinations(enabled && !readOnly, restrictedSource ? "migration-source" : "deployment");
  const [linking, setLinking] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [preference, setPreference] = useState<{ contextKey: string; serverId: string | null } | null>(null);
  const loadingPreference = shouldUseSavedDefault && !readOnly && preference?.contextKey !== contextKey;
  const loading = destinationsLoading || loadingPreference || linking;
  const [internalId, setInternalId] = useState<string | null>(null);
  const autoSelected = useRef(false);
  const canAddServer = true;
  const openAddServer = useAddServerModal({
    connectedOnly,
    migrationSource: restrictedSource,
    initialMode: destinationKind === "server" ? "connected" : managedOnly ? "managed" : undefined,
  });
  const requestedId = value === undefined ? internalId : value;
  const selectedId = data?.servers.find(server => matchesServer(server, requestedId))?.id ?? requestedId;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const selectionContext = useRef(resourceKey);
  selectionContext.current = resourceKey;
  const selectionRequest = useRef(0);

  useEffect(() => {
    autoSelected.current = false;
    setInternalId(null);
    setActionError(null);
    setRemoving(false);
    setLinking(false);
    selectionRequest.current++;
  }, [resourceKey]);

  async function selectServer(server: ServerDetail) {
    autoSelected.current = true;
    const owner = resourceKey;
    const request = ++selectionRequest.current;
    setActionError(null);
    try {
      let selected = option(server);
      if (selfHosted && forDeployment && server.source === "cloud") {
        // Choosing an execution destination is the existing verified link
        // action. Browsing the Cloud inventory never creates this capability.
        setLinking(true);
        const link = await systemApi.connectManagedServer({ serverId: server.id });
        if (selectionContext.current !== owner || request !== selectionRequest.current) return;
        selected = option({ ...server, id: link.serverId, source: "local", managed: link,
          cloudReference: { serverId: server.id, workspaceId: server.managed!.id } });
        refresh();
      }
      if (selectionContext.current !== owner || request !== selectionRequest.current) return;
      setInternalId(selected.id);
      onSelectRef.current(selected);
    } catch (error) {
      if (selectionContext.current === owner && request === selectionRequest.current) setActionError(getApiErrorMessage(error));
    } finally {
      if (selectionContext.current === owner && request === selectionRequest.current) setLinking(false);
    }
  }

  useEffect(() => {
    if (!enabled || readOnly || !shouldUseSavedDefault) return;
    let active = true;
    void settingsApi.get().then(
      (settings) => { if (active) setPreference({ contextKey, serverId: settings.defaultServerId }); },
      (diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "dashboard/components/shared/ServerSelector");
 if (active) setPreference({ contextKey, serverId: null }); },
    );
    return () => { active = false; };
  }, [enabled, readOnly, shouldUseSavedDefault, contextKey]);

  function isEligible(server: ServerInfo) {
    if (managedOnly && !server.managed) return false;
    if (destinationKind === "server" && server.managed) return false;
    if (selfHostedOnly && server.managed) return false;
    if (!restrictedSource && requiredCapability && !server.capabilities?.[requiredCapability]) return false;
    if (excludeIds?.some(id => matchesServer(server, id))) return false;
    if (!server.managed) return true;
    if (migrationTarget) {
      const { state, connectionIssue, operation } = server.managed;
      return !connectionIssue && !["needs_plan", "deleting", "failed", "unreachable", "stopping"].includes(state) &&
        !(operation?.kind === "resize" && operation.status !== "succeeded");
    }
    return (
      server.id === selectedId ||
      !forDeployment ||
      server.managed.state !== "deleting"
    );
  }
  const rows = sortForGpu(data?.servers ?? [], needsGpu).filter(isEligible);
  const ids = rows.map((row) => row.id).join(",");
  const automaticCloud =
    !migrationTarget && destinationKind !== "server" && !selfHostedOnly && !selfHosted && forDeployment &&
    (destinationKind === "cloud" ? rows.length === 0 : data?.servers.length === 0) && !selectedId;
  useEffect(() => {
    // Reopening the selector can reveal a space created by the last upload.
    if (!enabled) {
      autoSelected.current = false;
      return;
    }
    if (
      disabled || readOnly || loading || error || requiresExplicitChoice ||
      selectedId ||
      (!autoSelectFirst && value === null) ||
      autoSelected.current
    )
      return;
    if (automaticCloud) {
      autoSelected.current = true;
      onSelectRef.current(null);
    } else if (rows.length === 1 || (autoSelectFirst && rows.length > 0)) {
      autoSelected.current = true;
      const remembered = shouldUseSavedDefault ? serverPreference(contextKey).read() : null;
      // A checkout can leave a Cloud space in the inventory before it can host
      // projects. Keep it available for manual selection and first-plan setup.
      const hasDeploymentServer = !selfHosted && forDeployment && rows.some(({ connection, managed }) =>
        connection === "ssh" || (managed && !managed.connectionIssue && ["ready", "running", "active"].includes(managed.state)),
      );
      const defaults = hasDeploymentServer ? rows.filter(row => row.managed?.state !== "needs_plan") : rows;
      const preferred = defaults.find(row => row.id === preference?.serverId)
        ?? defaults.find(row => row.id === remembered)
        ?? (shouldUseSavedDefault ? defaults.find(row => deployMode === "desktop" && !DESKTOP_LOCAL_DEPLOY_ENABLED ? !row.isLocal : row.isLocal) : undefined)
        ?? defaults[0]!;
      void selectServer(preferred);
    }
  }, [ids, enabled, disabled, readOnly, loading, error, selectedId, autoSelectFirst, value, contextKey, automaticCloud, shouldUseSavedDefault, preference, deployMode, requiresExplicitChoice]); // eslint-disable-line react-hooks/exhaustive-deps

  const selectionReady = enabled && (readOnly ? Boolean(selectedId) : !loading && !error && !(forDeployment && actionError) && (
    automaticCloud || rows.some((server) => server.id === selectedId && server.managed?.state !== "deleting")
  ));
  useEffect(() => {
    onReadyChange?.(selectionReady);
  }, [selectionReady, onReadyChange]);

  function addServer() {
    if (!canAddServer) return;
    const owner = resourceKey;
    openAddServer((server) => {
      if (selectionContext.current !== owner) return;
      if (!isEligible(server)) {
        refresh();
        return;
      }
      autoSelected.current = true;
      setActionError(null);
      setInternalId(server.id);
      onSelectRef.current(option(server));
      refresh();
    });
  }
  const select = (id: string) => {
    const server = rows.find((row) => row.id === id);
    if (server) void selectServer(server);
  };
  const removeSource = async () => {
    if (!restrictedSource || !selectedId || removing) return;
    const owner = resourceKey;
    setRemoving(true); setActionError(null);
    try {
      await dockerMigrationApi.deleteSource(selectedId);
      if (selectionContext.current !== owner) return;
      autoSelected.current = false;
      setInternalId(null);
      onSelectRef.current(null);
      refresh();
    } catch (error) {
      if (selectionContext.current === owner) setActionError(getApiErrorMessage(error));
    } finally { if (selectionContext.current === owner) setRemoving(false); }
  };
  return {
    rows, selectedId, selected: rows.find(server => server.id === selectedId),
    loading, error, refresh, automaticCloud, ready: selectionReady,
    disabled, readOnly, selectedName, disabledReason, forDeployment, canAddServer, addServer, select,
    restrictedSource, connectedOnly, removeSource, removing, actionError,
    requiresExplicitChoice, resourceKey,
    remember: () => { if (selectionReady && selectedId) serverPreference(contextKey).write(selectedId); },
  };
}

export type ServerSelection = ReturnType<typeof useServerSelection>;

/** Render the same picker against a form-owned selection, without a second fetch or seed. */
export function ServerSelectorView({
  selection,
  label,
  compact = false,
  emptyHint,
  deploymentReview = false,
}: Pick<ServerSelectorProps, "label" | "compact" | "emptyHint"> & { selection: ServerSelection; deploymentReview?: boolean }) {
  const { t } = useI18n();
  const copy = t.widgets.shared.serverSelector;
  const managedCopy = t.billing.workspaces;
  const { selfHosted } = usePlatform();
  const {
    rows, selectedId, loading, error, refresh, automaticCloud, disabled,
    readOnly, selectedName, disabledReason, forDeployment, canAddServer, addServer, select,
    restrictedSource, connectedOnly, removeSource, removing, actionError,
  } = selection;
  const effective = selectedId ?? "";
  const fieldLabel = label ?? (!selfHosted && !connectedOnly ? "Deployment destination" : copy.serverLabel);
  const addLabel = restrictedSource ? t.migration.sources.connect : !selfHosted && forDeployment && !connectedOnly ? managedCopy.newProjectServer : copy.addNewServer;
  return (
    <div className={compact ? "space-y-2" : "mb-5 space-y-2"}>
      {!compact && (
        <label className="block text-sm font-medium text-foreground">
          {fieldLabel}
        </label>
      )}
      {readOnly ? (
        <ServerSummary
          name={selectedName || (selectedId ? managedCopy.singular : copy.loadingServers)}
          description={disabledReason}
        />
      ) : loading ? (
        <SkeletonRegion label={copy.loadingServers}>
          <SkeletonBlock className="h-16 rounded-xl" />
        </SkeletonRegion>
      ) : error ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl bg-muted/30 p-3.5">
          <Icon name="alert-circle" aria-hidden className="size-5 shrink-0 text-danger" />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">{copy.loadFailed}</p>
            <p className="mt-0.5 break-words text-xs text-muted-foreground">{error}</p>
          </div>
          <Button type="button" variant="secondary" size="sm" onClick={refresh}>
            {t.billing.plansRoute.tryAgain}
          </Button>
        </div>
      ) : automaticCloud ? (
        <ServerSummary name={t.deploy.targetStep.options.cloud} description={managedCopy.defaultHint} />
      ) : rows.length > 0 ? (
        <ServerPicker
          label={fieldLabel}
          showLabel={false}
          selectedId={effective}
          servers={rows}
          details={deploymentReview ? "plan" : "capacity"}
          showStatus={deploymentReview}
          disabled={disabled}
          onSelect={server => select(server.id)}
          onAddServer={canAddServer && !disabled && !disabledReason ? addServer : undefined}
          addServerLabel={addLabel}
        />
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-muted/30 p-4">
          <p className="min-w-0 text-sm text-muted-foreground">
            {emptyHint ?? (restrictedSource ? t.migration.sources.empty : selfHosted || connectedOnly ? copy.noServerConnected : managedCopy.noneAvailable)}
          </p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={disabled || !canAddServer}
            onClick={addServer}
          >
            <Icon name="plus" className="size-3.5" aria-hidden />
            {selfHosted && !restrictedSource ? copy.addServer : addLabel}
          </Button>
        </div>
      )}
      {!readOnly && !loading && !error && (automaticCloud || rows.length > 0) && (
        disabledReason ? (
          <p className="text-xs text-muted-foreground">{disabledReason}</p>
        ) : !disabled && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            {!deploymentReview && !selfHosted && !connectedOnly && (
              <p className="text-xs text-muted-foreground">
                {restrictedSource ? t.migration.sources.hint : forDeployment && !automaticCloud ? managedCopy.existingServerHint : managedCopy.subscriptionHint}
              </p>
            )}
            {canAddServer && automaticCloud && (
              <Button type="button" variant="secondary" size="sm" onClick={addServer}>
                <Icon name="plus" className="size-3.5" aria-hidden />
                {addLabel}
              </Button>
            )}
            {restrictedSource && effective && <Button type="button" variant="ghost" size="sm" disabled={removing} onClick={removeSource}>
              {t.migration.sources.disconnect}
            </Button>}
          </div>
        )
      )}
      {actionError && <p role="alert" className="text-sm text-danger">{actionError}</p>}
    </div>
  );
}

/** Standalone forms use the same selection state and view. */
export default function ServerSelector(props: ServerSelectorProps) {
  const selection = useServerSelection(props);
  return <ServerSelectorView selection={selection} deploymentReview={props.migrationTarget} label={props.label} compact={props.compact} emptyHint={props.emptyHint} />;
}
