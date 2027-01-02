"use client";

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { serverSetupHref } from "@/components/servers/server-setup-href";
import { VM_COMPUTE_PROVIDERS, COMPUTE_PROVIDERS } from "@repo/core";
import { DiscoveredServerForm } from "@/components/servers/ComputeMachinePicker";
import { Icon as UiIcon } from "@repo/ui/icons";

import { useEffect, useState, type ReactNode } from "react";
import { ServerProviderShortcuts } from "@/components/servers/ServerProviderShortcuts";
import { ServerSetupSkeleton } from "@/components/servers/ServerSetupSkeleton";
import { ServerSetupColumns } from "@/components/servers/ServerSetupColumns";
import { providerHref, providerComputeHref, integrationSettingsHref } from "@/lib/integration-navigation";
import { sshServerProviders } from "@/components/servers/ssh-server-providers";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useAddServerModal } from "@/components/servers/add-server-modal";
import { Button } from "@/components/ui/button";
import { getApiErrorMessage, systemApi } from "@/lib/api";
import type { ComponentStatus, ServerInfo } from "@/lib/api/system";
import { PageContainer } from "@/components/ui/PageContainer";
import { useToast } from "@/context/ToastContext";
import { useI18n } from "@/components/i18n-provider";
import { useSetupStream } from "@/hooks/useSetupStream";
import { useResourceScope, useScopedResource } from "@/hooks/use-scoped-resource";
import { getApiRequestScopeVersion } from "@/lib/api/client";
import { ServerForm } from "@/components/servers/server-form";
import { AutoSetupFlow } from "./_components/auto-setup-flow";
import { CheckingState } from "./_components/checking-state";
import { ChooseMode } from "./_components/choose-mode";
import { ErrorBanner } from "./_components/error-banner";
import { InstallingPanel } from "./_components/installing-panel";
import { ResultsPanel } from "./_components/results-panel";
import { SetupHeader } from "./_components/setup-header";
import {
  type ComponentState,
  type SetupMode,
  type Step,
} from "./_components/types";

function buildComponentStates(
  statuses: ComponentStatus[] = [],
  previous: ComponentState[] = [],
): ComponentState[] {
  const nextNames = [
    ...new Set([
      ...statuses.map((status) => status.name),
      ...previous.map((component) => component.name),
    ]),
  ];

  return nextNames.map((name) => {
    const status = statuses.find((entry) => entry.name === name) ?? null;
    const existing = previous.find((component) => component.name === name);
    const installState = status?.healthy
      ? "installed"
      : existing?.installState === "installed"
        ? "installed"
        : existing?.installState ?? "idle";

    return {
      name,
      label: status?.label ?? existing?.label ?? name,
      description:
        status?.description ?? existing?.description ?? `${name} component`,
      status,
      installState,
      installError: existing?.installError,
    };
  });
}

function getMissingComponentNames(components: ComponentState[]): string[] {
  return components
    .filter(({ status }) => status && !status.healthy && !status.optional && status.installable !== false)
    .map((component) => component.name);
}

export default function AddServerPage() {
  const { t } = useI18n();
  const scope = useResourceScope();
  const addManagedServer = useAddServerModal({ initialMode: "managed" });
  return (
    <ConnectedServerSetup key={scope} choice={
      <div className="flex justify-end @min-[48rem]/server-create:flex-col @min-[48rem]/server-create:items-start @min-[48rem]/server-create:gap-3 @min-[48rem]/server-create:rounded-2xl @min-[48rem]/server-create:bg-card @min-[48rem]/server-create:p-5">
        <p className="hidden text-sm leading-relaxed text-muted-foreground @min-[48rem]/server-create:block">
          {t.servers.providerPicker.cloudHint}
        </p>
        <Button type="button" variant="secondary" onClick={() => addManagedServer()}>
          <UiIcon name="cloud" className="size-4" />
          {t.servers.acquire.managed.label}
          <UiIcon name="arrow-right" className="size-4 rtl:rotate-180" />
        </Button>
      </div>
    } />
  );
}

function RegistrationForm({ onSaved }: Pick<React.ComponentProps<typeof ServerForm>, "onSaved">) {
  const { t } = useI18n();
  const { data, error, refresh } = useScopedResource(systemApi.buildServers);
  return (
    <div className="min-w-0 space-y-3">
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-danger">
          {error}
          <Button variant="secondary" size="sm" onClick={refresh}>{t.servers.networks.retry}</Button>
        </div>
      )}
      <ServerForm allowBuildOnly={data?.canRegister} onSaved={onSaved} />
    </div>
  );
}

function ConnectedServerSetup({ choice }: { choice?: ReactNode }) {
  const router = useRouter();
  const search = useSearchParams();
  const { showToast } = useToast();
  const { t } = useI18n();

  const [loaded, setLoaded] = useState(false);

  const [hasExistingServer, setHasExistingServer] = useState(false);
  const [existingServerId, setExistingServerId] = useState<string | null>(null);
  const [initialServer, setInitialServer] = useState<ServerInfo | null>(null);

  // null = credentials form is rendered. Becomes "choose"/"checking"/
  // "installing"/"results" once the server is saved and the component-setup
  // flow starts. Dedicated builders skip component setup.
  const [step, setStep] = useState<Step | null>(null);
  const [mode, setMode] = useState<SetupMode>(null);
  const [components, setComponents] = useState<ComponentState[]>(() =>
    buildComponentStates(),
  );
  const [overallReady, setOverallReady] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);

  // SSE streaming for installs
  const setupStream = useSetupStream({
    onComplete: (event) => {
      const scope = getApiRequestScopeVersion();
      // After streaming finishes, run a final health check
      void (async () => {
        try {
          const currentServerId = existingServerId ?? initialServer?.id ?? null;
          if (!currentServerId) return;
          const result = await systemApi.checkServer(currentServerId);
          if (scope !== getApiRequestScopeVersion()) return;
          setComponents((current) => buildComponentStates(result.components, current));
          setOverallReady(result.ready);
        } catch (diagnosticFailure) {
          observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/servers/new/page");
          // Keep whatever we have from the stream
        }
        if (scope !== getApiRequestScopeVersion()) return;
        if (event.status === "completed") {
          showToast(t.servers.setup.toastSetupCompleted, "success", t.servers.toastTitles.serverSetup);
        } else {
          showToast(t.servers.setup.toastSomeComponentsFailed, "error", t.servers.toastTitles.serverSetup);
        }
      })();
    },
  });

  const activeServerId = existingServerId ?? initialServer?.id ?? null;

  const serverHostLabel =
    initialServer?.sshHost || initialServer?.name || t.servers.setup.yourServer;

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const params = new URLSearchParams(window.location.search);
        const setupId = params.get("setup");
        const requestedId = setupId ?? params.get("edit");

        let session: Awaited<ReturnType<typeof systemApi.getInstallSession>> | null = null;
        try {
          session = await systemApi.getInstallSession(undefined, requestedId ?? undefined);
        } catch (diagnosticFailure) {
          observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/servers/new/page");
          /* no active session */
        }

        if (!active) return;
        let existing: ServerInfo | null = null;
        if (requestedId) {
          existing = await systemApi.getServerById(requestedId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/servers/new/page"); return null; });
        } else if (!params.has("machineId") && session?.active && session.status === "running" && session.serverId) {
          existing = await systemApi.getServerById(session.serverId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/servers/new/page"); return null; });
        }

        if (!active) return;
        if (setupId && !existing) {
          router.replace("/servers");
          return;
        }
        if (existing) {
          setHasExistingServer(true);
          setExistingServerId(existing.id);
          setInitialServer(existing);

          // Resume the in-flight install stream after a reload.
          if (
            session?.active &&
            session.status === "running" &&
            session.sessionId &&
            session.serverId === existing.id
          ) {
            setStep("installing");
            void setupStream.attachToSession(session.sessionId);
          } else if (setupId) setStep("choose");
        }
      } catch (diagnosticFailure) {
        observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/servers/new/page");
        /* fresh form */
      } finally {
        if (active) setLoaded(true);
      }
    })();
    return () => {
      active = false;
      setupStream.disconnect();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  function resetSetup() {
    setStep(null);
    setMode(null);
    setSetupError(null);
    setOverallReady(false);
    setComponents(buildComponentStates());
  }

  function handleSaved({ server, isEditing }: { server: ServerInfo; isEditing: boolean }) {
    if (isEditing || server.purpose === "build_only") {
      router.push("/servers");
      return;
    }
    // Once registered, a reload must resume setup for this OpenShip server, not re-import the VM.
    window.history.replaceState(null, "", serverSetupHref(server.id));
    // New server created - move into the component-setup flow.
    setHasExistingServer(true);
    setExistingServerId(server.id);
    setInitialServer(server);
    resetSetup();
    setStep("choose");
  }

  async function runSetupChecks(selectedMode: SetupMode) {
    if (!activeServerId) {
      showToast(t.servers.setup.toastSaveBeforeSetup, "error", t.servers.toastTitles.serverSetup);
      return;
    }

    const scope = getApiRequestScopeVersion();
    setMode(selectedMode);
    setSetupError(null);
    setStep("checking");

    try {
      const result = await systemApi.checkServer(activeServerId);
      if (scope !== getApiRequestScopeVersion()) return;
      const newComponents = buildComponentStates(result.components, components);
      setComponents(newComponents);
      setOverallReady(result.ready);

      // Auto mode: skip results screen and install immediately
      if (selectedMode === "auto" && !result.ready) {
        const missing = getMissingComponentNames(newComponents);
        if (missing.length > 0) {
          void installComponents(missing);
          return;
        }
      }

      setStep("results");
    } catch (err) {
      if (scope !== getApiRequestScopeVersion()) return;
      const message = getApiErrorMessage(err, t.servers.setup.toastHealthCheckFailed);
      setOverallReady(false);
      setSetupError(message);
      setStep("choose");
      showToast(message, "error", t.servers.toastTitles.serverSetup);
    }
  }

  async function installComponents(targetNames?: string[]) {
    if (!activeServerId) {
      showToast(t.servers.setup.toastSaveBeforeInstall, "error", t.servers.toastTitles.serverSetup);
      return;
    }

    const names = (targetNames?.length ? targetNames : getMissingComponentNames(components))
      .filter((name, index, list) => list.indexOf(name) === index);

    if (names.length === 0) {
      setOverallReady(true);
      showToast(t.servers.setup.toastAlreadyReady, "success", t.servers.toastTitles.serverSetup);
      return;
    }

    const scope = getApiRequestScopeVersion();
    setSetupError(null);
    setStep("installing");

    try {
      await setupStream.startInstall(activeServerId, names);
    } catch (err) {
      if (scope !== getApiRequestScopeVersion()) return;
      const message = getApiErrorMessage(err, t.servers.setup.toastFailedStartInstall);
      setSetupError(message);
      showToast(message, "error", t.servers.toastTitles.serverSetup);
    }
  }

  function handleSetupBack() {
    if (step === "installing" && !setupStream.isDone) return;
    if (step === "installing" && setupStream.isDone) {
      router.push(activeServerId ? `/servers/${activeServerId}` : "/servers");
      return;
    }
    if (step === "choose") {
      resetSetup();
      return;
    }
    setStep("choose");
  }

  if (!loaded) {
    return <ServerSetupSkeleton />;
  }

  if (step) {
    return (
      <PageContainer className="max-w-[1180px]">
          <SetupHeader
            step={step}
            serverHost={serverHostLabel}
            overallReady={overallReady}
            components={components}
            onBack={handleSetupBack}
          />

          {setupError && <ErrorBanner message={setupError} />}

          {step === "choose" && (
            <ChooseMode
              onSelect={(selectedMode) => {
                void runSetupChecks(selectedMode);
              }}
              onSkip={() => router.push(activeServerId ? `/servers/${activeServerId}` : "/servers")}
            />
          )}

          {mode === "auto" && step !== "choose" ? (
            <AutoSetupFlow
              step={step}
              components={components}
              overallReady={overallReady}
              serverHost={serverHostLabel}
              streamComponents={setupStream.components}
              streamLogs={setupStream.logs}
              streamDone={setupStream.isDone}
              streamFinalStatus={setupStream.finalStatus}
              onDone={() => router.push(activeServerId ? `/servers/${activeServerId}` : "/servers")}
              onRetry={() => {
                const failedNames = setupStream.components
                  .filter((c) => c.status === "failed")
                  .map((c) => c.name);
                if (failedNames.length > 0) {
                  void installComponents(failedNames);
                }
              }}
            />
          ) : (
            <>
              {step === "checking" && <CheckingState />}

              {step === "results" && (
                <ResultsPanel
                  components={components}
                  serverHost={serverHostLabel}
                  overallReady={overallReady}
                  mode={mode ?? "manual"}
                  onAutoInstall={() => {
                    void installComponents();
                  }}
                  onManualContinue={() => {
                    void installComponents();
                  }}
                  onRecheck={() => {
                    void runSetupChecks(mode ?? "manual");
                  }}
                  onDone={() => router.push(activeServerId ? `/servers/${activeServerId}` : "/servers")}
                />
              )}

              {step === "installing" && (
                <InstallingPanel
                  components={setupStream.components}
                  logs={setupStream.logs}
                  serverHost={serverHostLabel}
                  isDone={setupStream.isDone}
                  finalStatus={setupStream.finalStatus}
                  onDone={() => router.push(activeServerId ? `/servers/${activeServerId}` : "/servers")}
                  onRetry={() => {
                    const failedNames = setupStream.components
                      .filter((c) => c.status === "failed")
                      .map((c) => c.name);
                    if (failedNames.length > 0) {
                      void installComponents(failedNames);
                    }
                  }}
                />
              )}
            </>
          )}
      </PageContainer>
    );
  }

  const requestedProvider = hasExistingServer ? null : search.get("provider");
  const sshProvider = sshServerProviders.find(({ id }) => id === requestedProvider);
  const computeProvider = VM_COMPUTE_PROVIDERS.find(id => id === requestedProvider);
  const credentialId = search.get("credentialId");
  const region = search.get("region");
  const machineId = search.get("machineId");
  const discovery = computeProvider && credentialId && region && machineId
    ? { provider: computeProvider, credentialId, region } : null;
  const integration = sshProvider && search.get("from") === "integrations" ? sshProvider.id : null;
  const backHref = discovery ? providerComputeHref(discovery.provider, new URLSearchParams({ credentialId: discovery.credentialId, region: discovery.region, intent: "connect", from: search.get("from") === "account" ? "account" : "servers" }))
    : integration ? integrationSettingsHref(integration) : sshProvider && search.get("from") === "providers" ? providerHref(sshProvider.id) : sshProvider ? "/servers/new" : "/servers";
  return (
    <PageContainer>
        <div id="server-connection" className="flex flex-wrap items-center gap-3 mb-6">
          <Link
            href={backHref}
            replace={!!sshProvider || !!discovery}
            aria-label={discovery ? t.servers.compute.title : integration ? t.settings.sidebar.tabs.credentials : sshProvider ? t.servers.setup.addServer : t.servers.tabsNav.servers}
            className="w-8 h-8 rounded-lg hover:bg-muted flex items-center justify-center transition-colors"
          >
            <UiIcon name="arrow-left" className="size-4 text-muted-foreground rtl:rotate-180" />
          </Link>
          <div>
            <h1
              className="text-2xl font-medium text-foreground/80"
              style={{ letterSpacing: "-0.2px" }}
            >
              {(discovery && COMPUTE_PROVIDERS[discovery.provider].label) ?? sshProvider?.name ?? (hasExistingServer ? t.servers.setup.editServer : t.servers.setup.addServer)}
            </h1>
            <p className="text-sm text-muted-foreground/70 mt-0.5">
              {discovery || sshProvider ? t.servers.form.sshConnectionDesc : t.servers.setup.enterDetails}
            </p>
          </div>
          {sshProvider && (
            <Button asChild variant="ghost" size="sm" className="ms-auto">
              <a href={sshProvider.guide} target="_blank" rel="noopener noreferrer">
                {t.servers.networks.providerGuide}
                <UiIcon name="arrow-up-right" />
              </a>
            </Button>
          )}
        </div>

        <ServerSetupColumns
          sidebar={
            hasExistingServer ? (
              <div className="bg-card rounded-2xl border border-border/50">
                <div className="flex items-center gap-3 px-5 py-4 border-b border-border/50">
                  <div className="w-9 h-9 bg-warning-bg rounded-xl flex items-center justify-center">
                    <UiIcon name="info" className="size-[18px] text-warning" />
                  </div>
                  <div>
                    <h2 className="font-semibold text-foreground text-[15px]">
                      {t.servers.setup.gettingStarted}
                    </h2>
                    <p className="text-xs text-muted-foreground">{t.servers.setup.whatYouNeed}</p>
                  </div>
                </div>
                <div className="p-5">
                  <ul className="space-y-3 text-sm text-muted-foreground">
                    <li className="flex items-start gap-2">
                      <UiIcon name="network" className="size-4 shrink-0 mt-0.5 text-muted-foreground" />
                      <span>
                        {t.servers.setup.needServer}
                      </span>
                    </li>
                    <li className="flex items-start gap-2">
                      <UiIcon name="key" className="size-4 shrink-0 mt-0.5 text-muted-foreground" />
                      <span>{t.servers.setup.needAuth}</span>
                    </li>
                    <li className="flex items-start gap-2">
                      <UiIcon name="server" className="size-4 shrink-0 mt-0.5 text-muted-foreground" />
                      <span>
                        {t.servers.setup.needChecks}
                      </span>
                    </li>
                  </ul>
                </div>
              </div>
            ) : (
              <>
                <ServerProviderShortcuts selectedSshProvider={sshProvider?.id} />
                {choice}
              </>
            )
          }
        >
          {discovery && machineId ? (
            <DiscoveredServerForm key={JSON.stringify([discovery.credentialId, discovery.region, machineId])}
              {...discovery} machineId={machineId} onSaved={handleSaved} />
          ) : initialServer ? <ServerForm key={initialServer.id} server={initialServer} onSaved={handleSaved} /> : <RegistrationForm onSaved={handleSaved} />}
        </ServerSetupColumns>
    </PageContainer>
  );
}
