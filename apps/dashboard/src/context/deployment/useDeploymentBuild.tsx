"use client";

import { useComposeReview } from "@/hooks/useComposeReview";
import {
  workerDraftReview,
  pendingWorkerChange,
  staleWorkerPreview,
  workerSecretConflicts,
} from "./worker-changes";
import { draftSourceKey } from "./draft-source";
import { serializeMonorepoApp } from "./monorepo-config";
import { persistRouteProtectionDrafts, clearRouteProtectionDrafts } from "./route-protection-drafts";

import { actionsApi } from "@/lib/api/actions";
import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import type { IconName } from "@repo/ui/icons";
import { deploymentRoutingIssue, selectedDeploymentDns, selectedHostingDomains } from "@/lib/deployment-dns";
import {
  cloudflareFrameworkIssue,
  workerBuildMessages,
  DEFAULT_GIT_PROVIDER,
  hasProjectRepository,
  isProviderManagedRelease,
  projectDomainCapabilities,
  type DeploymentVerification,
} from "@repo/core";
import { useState, useRef, useCallback, useEffect } from "react";
import type { Terminal } from "@xterm/xterm";
import { useToast } from "@/context/ToastContext";
import { useCloudDeployPricing } from "@/hooks/useCloudDeployPricing";
import { useCloud } from "@/context/CloudContext";
import { useCloudResourceKey } from "@/context/CloudResourceContext";
import { canUseCloudConnection, usePlatform } from "@/context/PlatformContext";
import { useModal } from "@/context/ModalContext";
import { useGit } from "@/context/GitContext";
import type { BuildLog } from "@/utils/deploymentPhaseDetector";
import { useBuildStream } from "@/hooks/useSSEConnection";
import { deployApi, projectsApi, servicesApi } from "@/lib/api";
import { composeServiceSettingsChanges, serializeComposeService, serializeAwsComposeService, snapshotComposeServices } from "./compose-service-payload";
import { awsComposeDraftIssue } from "./aws/compose";
import { serviceEnvironmentChanges } from "@/lib/service-environment-editor";
import { randomUUID } from "@/lib/random-uuid";
import { redirectPayloadFields } from "@/lib/public-endpoint-payload";
import { invalidateProjectCaches } from "@/hooks/useProjectEndpoints";
import { refreshSecurityAfterDeployment } from "@/components/updates/useUpdates";
import { ApiError, getActiveOrganizationId, getApiErrorMessage } from "@/lib/api/client";
import type { DeploymentConfig, DeploymentState, DeploymentStatus, ServiceDeployStatus } from "./types";
import { syncActiveModeSnapshot } from "./mode-config";
import {
  planDeploymentEnvPersistence,
  planMatchedExistingProjectEnvPersistence,
} from "./env-payload";
import { createProjectEnvEditState, type ProjectEnvDiff } from "@/lib/project-env-diff";
import {
  DEFAULT_CONFIG,
  INITIAL_STATE,
  carryServiceIds,
  ensurePublicEndpoints,
  syncPublicEndpointState,
  usesServiceDeployment,
  workerBuildIssue,
  deploymentRouteSource,
  workloadOf,
} from "./types";
import {
  BUILD_SESSION_ERROR_FALLBACK,
  classifyBuildSessionFailure,
  hydrateSnapshotServices,
  type BuildSessionLoadResult,
} from "./load-session";
import type { WorkloadType } from "@repo/core";
import {
  deployErrorCloudCapability,
  shouldPromptCloudConnect,
} from "@/lib/deploy-error-routing";

const ERROR_DEBOUNCE_MS = 1000;
const MAX_RENDERED_BUILD_LOGS = 2000;
const BUILD_STATUS_POLL_MS = 3000;

async function persistProjectEnvDiff(projectId: string, diff: ProjectEnvDiff | null) {
  if (!diff || (diff.upserts.length === 0 && diff.deletes.length === 0 && !diff.envPhases)) return;
  await projectsApi.mergeEnv(projectId, {
    environment: "production",
    ...diff,
  });
}

// Map a getBuildStatus snapshot's per-service rows into UI service statuses.
// Shared by the initial hydrate (loadBuildSession) and the self-heal poll so
// both derive serviceStatuses identically. DB may store running/failed/pending/
// deploying/building/stopped; collapse build+deploy into "deploying" for the UI.
function mapServiceStatusesFromBuildStatus(data: any): ServiceDeployStatus[] {
  if (
    !(
      (data.projectType === "services" || data.projectType === "monorepo") &&
      data.services &&
      data.serviceStatuses
    )
  ) {
    return [];
  }
  return (data.services as any[]).map((svc: any) => {
    const sd = (data.serviceStatuses as any[]).find((s: any) => s.serviceId === svc.serviceId);
    const rawStatus = sd?.status ?? "pending";
    // Persisted rows use the canonical vocab (success/failure/missing/
    // indeterminate/skipped); live SSE rows use running/failed/deploying/
    // building. Collapse both into the UI's live status set.
    const status: ServiceDeployStatus["status"] =
      rawStatus === "running" || rawStatus === "success"
        ? "running"
        : rawStatus === "failed" || rawStatus === "failure" || rawStatus === "missing"
          ? "failed"
          : rawStatus === "deploying" || rawStatus === "building" || rawStatus === "indeterminate"
            ? "deploying"
            : "pending";
    return {
      serviceId: svc.serviceId,
      serviceName: svc.serviceName,
      status,
      containerId: sd?.containerId,
      hostPort: sd?.hostPort,
      image: svc.image,
      build: svc.build,
    } as ServiceDeployStatus;
  });
}

// Two wire shapes, deliberately: the project API takes `port` as a number and
// optional hostnames, the build API takes a string port and required ones. They
// share `redirectPayloadFields` so the part that's easy to forget lives in one
// place — see lib/public-endpoint-payload.
function serializeProjectPublicEndpoint(
  endpoint: DeploymentConfig["publicEndpoints"][number],
  hasServer: boolean,
) {
  return {
    ...(hasServer
      ? (endpoint.port ? { port: Number(endpoint.port) } : {})
      : { targetPath: endpoint.targetPath || "/" }),
    domain: endpoint.domain || undefined,
    customDomain: endpoint.customDomain || undefined,
    domainType: endpoint.domainType,
    ...redirectPayloadFields(endpoint),
  };
}

function serializeBuildPublicEndpoint(
  endpoint: DeploymentConfig["publicEndpoints"][number],
  hasServer: boolean,
) {
  return {
    ...(hasServer
      ? (endpoint.port ? { port: endpoint.port } : {})
      : { targetPath: endpoint.targetPath || "/" }),
    domain: endpoint.domain,
    customDomain: endpoint.customDomain,
    domainType: endpoint.domainType,
    ...redirectPayloadFields(endpoint),
  };
}

function extractErrorCode(err: unknown): string | null {
  if (err instanceof ApiError) {
    const body = err.body as Record<string, unknown> | undefined;
    if (body && typeof body.code === "string") return body.code;
  }
  return null;
}

function logTypeFromStreamMessage(level: unknown, text: string): BuildLog["type"] {
  if (level === "error") return "error";
  if (level === "success") return "success";

  const lower = text.toLowerCase();
  if (lower.includes("error") || lower.includes("fail")) return "error";
  if (lower.includes("success") || lower.includes("ready") || lower.includes("complete")) {
    return "success";
  }
  return "info";
}

function logTypeFromHydratedEntry(entry: Record<string, unknown>, text: string): BuildLog["type"] {
  if (entry.type === "error" || entry.level === "error") return "error";
  if (entry.type === "success") return "success";
  return logTypeFromStreamMessage(entry.level, text);
}

// Rebuild the terminal buffer from a getBuildStatus snapshot. Shared by the
// initial hydrate (loadBuildSession) and the self-heal poll. Structured
// logEntries preserve per-service serviceName (so compose tabs stay populated);
// the plain-text fallback has no attribution.
function mapBuildLogsFromStatus(data: any): BuildLog[] {
  if (Array.isArray(data.logEntries)) {
    return (data.logEntries as Record<string, unknown>[])
      .map((entry): BuildLog | null => {
        const text =
          typeof entry.text === "string"
            ? entry.text
            : typeof entry.message === "string"
              ? entry.message
              : "";
        if (!text.trim()) return null;
        return {
          type: logTypeFromHydratedEntry(entry, text),
          text,
          time:
            typeof entry.time === "string"
              ? entry.time
              : typeof entry.timestamp === "string"
                ? entry.timestamp
                : new Date().toISOString(),
          serviceName:
            typeof entry.serviceName === "string" && entry.serviceName.trim()
              ? entry.serviceName
              : undefined,
          serviceId:
            typeof entry.serviceId === "string" && entry.serviceId.trim()
              ? entry.serviceId
              : undefined,
          rawData: typeof entry.rawData === "string" ? entry.rawData : undefined,
          eventId: typeof entry.eventId === "number" ? entry.eventId : undefined,
        };
      })
      .filter((entry): entry is BuildLog => entry !== null);
  }
  if (data.logs) {
    return (data.logs as string)
      .split("\n")
      .filter((line: string) => line.trim())
      .map((line: string) => ({
        type: "info" as const,
        text: line,
        time: new Date().toISOString(),
      }));
  }
  return [];
}

const STEPS: { label: string; icon: IconName }[] = [
  { label: "Preparing", icon: "server" },
  { label: "Cloning", icon: "git-branch" },
  { label: "Installing", icon: "download" },
  { label: "Building", icon: "wrench" },
  { label: "Deploying", icon: "rocket" },
  { label: "Verifying", icon: "shield-check" },
  { label: "Ready", icon: "check-circle" },
];

/**
 * Owns the build lifecycle: terminal, SSE stream, start/stop/redeploy/load.
 *
 * Receives `config` (read-only) and `setConfig` (for loadBuildSession which
 * restores config from the API).
 */
async function persistServiceEnvironmentDrafts(projectId: string, services: DeploymentConfig["services"]) {
  for (const service of services) {
    const draft = service.environmentDraft;
    if (!draft || !service.serviceId) continue;
    const changes = serviceEnvironmentChanges(draft.baseline, draft.rows);
    if (!changes.upserts.length && !changes.deletes.length) continue;
    const result = await servicesApi.mergeEnv(projectId, service.serviceId, { environment: draft.environment, ...changes });
    if (!result.success) throw new Error("Failed to save service environment");
  }
}

export function useDeploymentBuild(
  config: DeploymentConfig,
  setConfig: React.Dispatch<React.SetStateAction<DeploymentConfig>>,
) {
  const { showToast } = useToast();
  const showCloudPricing = useCloudDeployPricing(config.workspaceId);
  // `connected` is read, not just `requireCloud`: the catch below has to tell
  // "connecting is the missing step" from "we already think we're connected and the
  // server still said no" — the two cases requireCloud's return value conflates.
  const { requireCloud, connected: cloudConnected } = useCloud();
  const cloudScope = useCloudResourceKey();
  const { baseDomain, selfHosted, deployMode } = usePlatform();
  const { showModal, hideModal } = useModal();
  const { credentialRecovery } = useGit(
    config.owner !== "local" && !config.isApp && !config.savedImagesOnly && !config.localPath && !config.uploadSessionId &&
    hasProjectRepository({ gitProvider: config.gitProvider, gitOwner: config.owner, gitRepo: config.repo })
      ? config.gitProvider ?? DEFAULT_GIT_PROVIDER
      : undefined,
  );
  const [state, setState] = useState<DeploymentState>(INITIAL_STATE);
  const showComposeReview = useComposeReview(state.projectId || config.projectId);
  useEffect(() => {
    if (state.deploymentSuccess && state.projectId && state.deploymentId)
      void refreshSecurityAfterDeployment(cloudScope, state.projectId, state.deploymentId);
  }, [cloudScope, state.deploymentSuccess, state.projectId, state.deploymentId]);

  // ── Refs ──────────────────────────────────────────────────────────────────

  const terminalRef = useRef<Terminal | null>(null);
  const pendingLogsBuffer = useRef<Uint8Array[]>([]);
  const isTerminalReady = useRef<boolean>(false);
  const canStreamContainer = useRef<boolean>(false);
  const lastEventIdRef = useRef<number | undefined>(undefined);
  const lastErrorRef = useRef<{ message: string; timestamp: number } | null>(null);
  // Wall-clock of the last self-heal poll — rate-caps the leading poll so effect
  // re-creation (dep churn) can't burst getBuildStatus into a request storm.
  const lastBuildStatusPollRef = useRef(0);
  const buildStatusPollInFlightRef = useRef(false);
  // A terminal SSE event freezes the local clock immediately, then one status
  // read reconciles it with the persisted measurement (also after a disconnect).
  const settledBuildStatusRef = useRef<string | null>(null);
  const redeployRequestRef = useRef(false);
  const buildViewGenerationRef = useRef(0);
  const ensuredDraftRef = useRef<{
    key: string;
    id: string;
    workerDraft?: DeploymentConfig["cloudflareRelease"];
  } | null>(null);
  /**
   * Deployment ids whose terminal state has already dropped the project cache.
   *
   * A deploy can be observed as finished by THREE different paths: the live SSE
   * completion event, the self-heal poll, and the initial load of an
   * already-finished deployment (a refresh). Only the SSE one invalidated, so
   * refreshing mid-deploy left the project page serving whatever it had cached —
   * which, if the user opened the project while the deploy was still running, was
   * the pre-deploy DRAFT. "Open Dashboard" then landed on "Ready to deploy" next
   * to a Deployed v1 in the same view. Keyed by id so the poll can fire every
   * tick without re-invalidating.
   */
  const terminalInvalidatedRef = useRef<Set<string>>(new Set());
  /** Wall-clock when each build phase (by step index) became current — used to
   *  derive live per-phase durations as the build advances. Reset per deploy. */

  // ── Derived ───────────────────────────────────────────────────────────────

  const deploymentStatus: DeploymentStatus = state.deploymentCanceled
    ? "cancelled"
    : state.deploymentFailed
      ? "failed"
      : state.deploymentSuccess
        ? "ready"
        : state.verification
          ? "verifying"
          : state.currentStepIndex >= 4
            ? "deploying"
            : "building";

  // ── Terminal helpers ──────────────────────────────────────────────────────

  /**
   * A deployment reached a terminal state → drop the project's cached info once,
   * so the project view re-reads instead of serving a snapshot taken while the
   * deploy was still running (draft status, no live URL, stale banners).
   *
   * Idempotent per deployment id: safe to call from the poll on every tick.
   */
  const invalidateOnTerminal = useCallback((projectId?: string, deploymentId?: string) => {
    if (!projectId || !deploymentId) return;
    if (terminalInvalidatedRef.current.has(deploymentId)) return;
    terminalInvalidatedRef.current.add(deploymentId);
    invalidateProjectCaches(projectId);
  }, []);

  const writeToTerminal = useCallback((data: Uint8Array) => {
    if (terminalRef.current && isTerminalReady.current) {
      terminalRef.current.write(data);
    } else if (usesServiceDeployment(config)) {
      return;
    } else {
      pendingLogsBuffer.current.push(data);
    }
  }, [config]);

  const flushPendingLogs = useCallback(() => {
    if (terminalRef.current && pendingLogsBuffer.current.length > 0) {
      pendingLogsBuffer.current.forEach((data) => terminalRef.current?.write(data));
      pendingLogsBuffer.current = [];
    }
  }, []);

  // ── Stream event handlers ─────────────────────────────────────────────────

  const handleSuccessMessage = useCallback((data?: any) => {
    const warningMessage = typeof data?.warningMessage === "string" ? data.warningMessage : "";
    setState((prev) => {
      return {
        ...prev,
        deploymentSuccess: true,
        deploymentFailed: false,
        deploymentCanceled: false,
        cancellationPending: false,
        pendingPrompt: null,
        currentProgress: 100,
        currentStepIndex: 6,
        verification: null,
        publishedUrl: data?.publishedUrl ?? prev.publishedUrl,
        isDeploying: false,
        queue: null,
        failureMessage: "",
        warningMessage,
        errorCode: data?.errorCode || "",
        errorDetails: data?.errorDetails ?? null,
        // THE SERVER'S FLAG ONLY. Never inferred from the presence of a warning.
        //
        // This used to read `?? !!warningMessage`, on the premise that "a warning on success means
        // a partial failure". It doesn't. A successful deploy also warns when its domains aren't
        // routed yet, or are routed with no TLS certificate — and those warnings then opened the
        // failed-services keep/reject modal on a deploy where nothing failed, reading
        // "0 of 5 services failed" over a "Retry 0 Failed Services" button.
        //
        // A warning is information; a decision is a thing the server is holding open. Only the
        // server knows which, and it now says so on this event (`finalizeComposeDeploy`).
        decisionPending: !!data?.decisionPending,
        decisionFailedServiceIds: data?.partial?.failed ?? prev.decisionFailedServiceIds,
        // Advisory port-check rides the `complete` event; skips only ever arrive
        // via refresh (build-status), so keep the prior skip list here.
        portCheck: data?.portCheck ?? prev.portCheck,
        screenshots: data?.screenshots || prev.screenshots,
        projectId: data?.project_id || prev.projectId,
      };
    });

    // Deploy changed the live release — drop cached project info so the project
    // view re-reads fresh (clears the "New commit"/"Action Required" banners).
    if (data?.project_id) invalidateProjectCaches(data.project_id);

    // No terminal write: every warning path now logs `Deployment completed with
    // warnings: …` server-side (compose deploy.service, the edge/route rollup in
    // executeServerDeploy, and the compose partial-failure rollup), so writing it
    // here as well double-printed it for compose and left it out of the persisted
    // log for the others. One writer — the server. Same rule as the failure path.
  }, []);

  const handleFailureMessage = useCallback(
    (message?: string, errorCode?: string, errorDetails?: Record<string, unknown>) => {
      const errorMessage = message || "Build failed. Check logs for details.";
      const now = Date.now();

      if (lastErrorRef.current) {
        const elapsed = now - lastErrorRef.current.timestamp;
        if (lastErrorRef.current.message === errorMessage && elapsed < ERROR_DEBOUNCE_MS) {
          return;
        }
      }
      lastErrorRef.current = { message: errorMessage, timestamp: now };

      setState((prev) => ({
        ...prev,
        deploymentFailed: true,
        deploymentSuccess: false,
        deploymentCanceled: false,
        cancellationPending: false,
        pendingPrompt: null,
        isDeploying: false,
        queue: null,
        failureMessage: errorMessage,
        warningMessage: "",
        errorCode: errorCode || "",
        errorDetails: errorDetails || null,
      }));

      // The TRACE is written server-side and only server-side: the pipeline logs
      // `Error: <msg>` (build-pipeline catch) or `Deployment failed before build
      // started: <msg>` (markDeploymentFailedFromOutside) before this ever fires,
      // and both persist into the build session. Writing the message here too put
      // it in the terminal TWICE — live (log event, then this) and on replay
      // (hydrated buildLogs, then this). `onFailure` in deployment-lifecycle
      // appends no log of its own, so the server line is the single emission.
      //
      // The toast is a DIFFERENT surface, not the trace, so it stays: state drives
      // the failure banner, the toast notifies, the terminal keeps the one line.
      showToast(errorMessage, "error", "Deployment Failed");
    },
    [showToast],
  );

  const handleProgressUpdate = useCallback((currentStep: number, progress: number, verification?: DeploymentVerification, phaseDurations?: Record<string, number>) => {
    setState((prev) => {
      if (prev.deploymentSuccess || prev.deploymentFailed || prev.deploymentCanceled) return prev;
      return {
        ...prev,
        queue: null,
        currentStepIndex: Math.max(prev.currentStepIndex, currentStep),
        currentProgress: Math.max(prev.currentProgress, progress),
        verification: verification ?? prev.verification,
        phaseDurations: phaseDurations ? { ...prev.phaseDurations, ...phaseDurations } : prev.phaseDurations,
      };
    });
  }, []);

  const handleCanceled = useCallback((message?: string, cancellationPending = true) => {
    const cancelMessage = message || "Deployment cancelled by user";
    const now = Date.now();

    setState((prev) => ({
      ...prev,
      deploymentCanceled: true,
      cancellationPending,
      deploymentFailed: false,
      deploymentSuccess: false,
      isDeploying: false,
      queue: null,
      isStopping: false,
      failureMessage: cancelMessage,
      warningMessage: "",
    }));
  }, []);

  // ── Build stream (SSE) ────────────────────────────────────────────────────

  const buildStream = useBuildStream({
    terminalRef,
    autoWriteToTerminal: false,
    callbacks: {
      onLog: (message, rawText, rawBytes) => {
        if (message.eventId !== undefined) {
          if (
            lastEventIdRef.current !== undefined &&
            message.eventId <= lastEventIdRef.current
          ) {
            return;
          }
          lastEventIdRef.current = message.eventId;
        }
        if (rawBytes) {
          writeToTerminal(rawBytes);
        }
        if (rawText && rawText.trim().length > 0) {
          const serviceName =
            typeof message.serviceName === "string" && message.serviceName.trim()
              ? message.serviceName
              : undefined;
          // Capture into structured buildLogs (feeds the compose per-service
          // tabs) for any services deploy OR any line that carries a
          // serviceName. Do NOT gate solely on usesServiceDeployment(config):
          // `config` can still be unresolved when the first live per-service
          // lines arrive, which previously dropped them from the tabs until a
          // refresh rebuilt buildLogs from persisted logs. A serviceName only
          // ever appears on a services deploy, so single-app is unaffected.
          const serviceId =
            typeof message.serviceId === "string" && message.serviceId.trim()
              ? message.serviceId
              : undefined;
          if (usesServiceDeployment(config) || serviceName || serviceId) {
            const nextLog: BuildLog = {
              type: logTypeFromStreamMessage((message as { level?: unknown }).level, rawText),
              text: rawText,
              time: new Date().toISOString(),
              serviceName,
              serviceId,
              rawData: typeof message.data === "string" ? message.data : undefined,
            };
            setState((prev) => ({
              ...prev,
              buildLogs: [...prev.buildLogs, nextLog].slice(-MAX_RENDERED_BUILD_LOGS),
            }));
          }
        }
      },
      onPhaseChange: () => {},
      onProgress: handleProgressUpdate,
      onSuccess: (data) => {
        handleSuccessMessage(data);
        // A worker runs a container and streams logs like a web app; only a
        // static (edge-served files) deploy has no container to stream (#538).
        if (!isProviderManagedRelease(config) && (workloadOf(config.options) !== "static" || !!config.workspaceId)) {
          canStreamContainer.current = true;
        }
        buildStream.disconnect();
      },
      onFailure: (message, errorCode, errorDetails) => {
        handleFailureMessage(message, errorCode, errorDetails);
        buildStream.disconnect();
      },
      onPrompt: (prompt) => {
        setState((prev) => ({
          ...prev,
          pendingPrompt: {
            promptId: prompt.promptId,
            title: prompt.title,
            message: prompt.message,
            actions: prompt.actions,
            details: prompt.details,
          },
        }));
      },
      onBuildTiming: (id, start, duration) => setState(prev =>
        prev.deploymentId === id && prev.buildDurationMs == null
          ? { ...prev, buildStartedAt: start, buildDurationMs: duration } : prev),
      onServiceStatus: (svcStatus) => {
        setState((prev) => {
          const existing = prev.serviceStatuses.findIndex(
            (s) => s.serviceId === svcStatus.serviceId,
          );
          const updated = [...prev.serviceStatuses];
          const entry = {
            serviceId: svcStatus.serviceId,
            serviceName: svcStatus.serviceName,
            status: svcStatus.status,
            error: svcStatus.error,
            containerId: svcStatus.containerId,
            hostPort: svcStatus.hostPort,
          };
          if (existing >= 0) {
            updated[existing] = { ...updated[existing], ...entry };
          } else {
            updated.push(entry);
          }
          return { ...prev, serviceStatuses: updated };
        });
      },
      onCanceled: (message) => {
        buildStream.disconnect();
        handleCanceled(message);
        showToast(message || "Deployment cancelled", "success", "Cancelled");
      },
      onReconnected: () => {
        showToast("Reconnected successfully", "success", "Connected");
      },
    },
    onConnect: () => {},
    onDisconnect: () => {},
    onError: (error) => errorDiagnostics.error("dashboard/context/deployment/useDeploymentBuild", "[Deployment] Build connection error:", error),
  });

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  // One shared recovery entry point; the selected provider owns credential UX.
  const maybeOpenCredentialModal = useCallback(
    (errorCode: string | null | undefined, opts?: { trigger?: "preflight-fail" | "build-fail"; onResolved?: () => void }): boolean => {
      if (!errorCode || !credentialRecovery?.matches(errorCode) || !config.owner) return false;
      let modalId = "";
      modalId = showModal({
        customContent: credentialRecovery.render({
          owner: config.owner, projectId: config.projectId, serverId: config.serverId,
          deployTarget: config.deployTarget, buildStrategy: config.buildStrategy,
          trigger: opts?.trigger ?? "preflight-fail", onResolved: opts?.onResolved,
          onBuildLocal: () => setConfig(prev => ({ ...prev, buildStrategy: "local" })),
          onDismiss: () => hideModal(modalId),
        }),
        maxWidth: "640px",
      });
      return true;
    },
    [config, credentialRecovery, showModal, hideModal, setConfig],
  );

  const startDeployment = useCallback(async (
    overrides?: {
      /** Reuse the draft already created before a capacity refusal. */
      projectId?: string;
      composeRevision?: string;
      runtimeMode?: DeploymentConfig["runtimeMode"];
      // Applied to THIS deploy's payload directly, bypassing async React state
      // — lets the clone-strategy gate flip build-local for the in-flight
      // deploy without waiting for a re-render (updateConfig alone wouldn't be
      // seen by this closure).
      buildStrategy?: DeploymentConfig["buildStrategy"];
      saveConfigOnly?: boolean;
    },
  ): Promise<string | null> => {
    const saveConfigOnly = overrides?.saveConfigOnly === true;
    const pending = pendingWorkerChange(config);
    if (
      (config.framework === "cloudflare-worker" &&
        ((!saveConfigOnly && staleWorkerPreview(config)) ||
          workerSecretConflicts(config).length > 0)) ||
      (pending && (!pending.approved || saveConfigOnly))
    ) {
      showToast(
        "Review and deploy the Worker configuration changes.",
        "error",
        "Cloudflare Workers",
      );
      return null;
    }
    const workerIssue = workerBuildIssue(config);
    if (workerIssue) {
      showToast(workerBuildMessages[workerIssue], "error", "Cloudflare Workers");
      return null;
    }
    if (
      config.framework === "cloudflare-worker" &&
      (config.deployTarget !== "cloudflare" || !config.cloudflareRelease?.credentialId)
    ) {
      showToast(
        "Choose a Cloudflare Workers account before continuing.",
        "error",
        "Cloudflare Workers",
      );
      return null;
    }
    if (config.deployTarget === "cloudflare") {
      const issue = cloudflareFrameworkIssue(config.cloudflareRelease, config.framework);
      if (issue) {
        showToast(issue, "error", "Cloudflare Workers");
        return null;
      }
    }
    const compose = config.deployTarget === "aws" && config.awsRelease?.kind === "compose"
      ? config.awsRelease.compose : undefined;
    if (config.awsRelease?.kind === "compose") {
      const issue = awsComposeDraftIssue(config);
      if (issue || !compose?.confirmed) {
        showToast(issue || "Review and confirm the AWS cost estimate before deploying.", "error", "AWS Compose");
        return null;
      }
    }
    const awsServices = compose && config.services.map(service => serializeAwsComposeService(service, compose));
    const serviceInputs = awsServices ??
      (usesServiceDeployment(config) ? config.services.map(serializeComposeService) : undefined);
    const isLocal = !!config.localPath;
    const isUpload = !!config.uploadSessionId;
    // A one-click app is a repo-less services project — no git/local source (its
    // prebuilt images are the source), so skip the git-completeness guard and the
    // git fields on ensure, exactly like local/upload.
    const imageOnly = compose && !config.services.some(service => service.build) &&
      (config.savedImagesOnly || !config.repo || !config.owner || !config.branch);
    const isSourceless = isLocal || isUpload || !!config.isApp || !!imageOnly;
    if (!isSourceless && (!config.repo || !config.owner || !config.branch)) {
      showToast("Repository data is incomplete", "error", "Error");
      return null;
    }

    // Framework is only meaningful for a single framework app. Docker, compose
    // "services", and monorepo projects carry a project-level framework of
    // "unknown" by design (the real stack lives on each service / sub-app row),
    // so don't block Save/Deploy on it there — that wrongly rejected migrated
    // and compose projects with "Please select a framework".
    if (config.projectType === "app" && (!config.framework || config.framework === "unknown")) {
      showToast("Please select a framework", "error", "Error");
      return null;
    }

    if (
      !saveConfigOnly &&
      config.projectType === "monorepo" &&
      config.serviceDeploymentMode !== "single" &&
      !config.monorepoApps?.some((app) => app.enabled)
    ) {
      showToast("Choose at least one app to deploy", "error", "Apps");
      return null;
    }

    const transfers = new Set(
      pending?.change.secretActions
        ?.filter((row) => row.action === "manage")
        .map((row) => row.name),
    );
    // A newly reserved link has a project ID before this wizard has loaded
    // its environment. Re-read it on retry and merge only submitted keys.
    const loadEnvAfterEnsure =
      !config.projectId ||
      (!saveConfigOnly && !!config.workerDraft?.linkedWorker && config.projectEnvBaseline === null);
    const envPlan = planDeploymentEnvPersistence({
      projectId: loadEnvAfterEnsure ? undefined : config.projectId,
      envVars: config.envVars,
      workerTransfers: transfers,
      baseline: config.projectEnvBaseline,
    });
    if (!envPlan.ok) {
      showToast(envPlan.error, "error", "Environment variables");
      return null;
    }

    lastErrorRef.current = null;

    // Save-only (Edit from the Runtime page) persists config and stops — it
    // never builds, so skip resetting the build/progress state.
    if (!saveConfigOnly) {
      buildViewGenerationRef.current += 1;
      buildStream.disconnect();
      settledBuildStatusRef.current = null;
      setState((prev) => ({
        ...prev,
        deploymentId: null,
        isDeploying: true,
        isStopping: false,
        buildLogs: [],
        currentProgress: 0,
        currentStepIndex: 0,
        verification: null,
        publishedUrl: null,
        phaseDurations: {},
        deploymentStartedAt: null,
        deploymentFinishedAt: null,
        deploymentSuccess: false,
        deploymentFailed: false,
        deploymentCanceled: false,
        cancellationPending: false,
        completionPending: false,
        canRetryDeployment: false,
        failureMessage: "",
        warningMessage: "",
        decisionPending: false,
        decisionFailedServiceIds: [],
        portCheck: [],
        portCheckSkipped: [],
        errorCode: "",
        errorDetails: null,
        pendingPrompt: null,
        screenshots: [],
        serviceStatuses: [],
        buildStartedAt: null,
        buildDurationMs: null,
      }));
    }

    // Hoisted so the catch block can show the credential modal with the
    // freshly-ensured project id — for first deploys, config.projectId is
    // still null at this point, which would disable the "Add a project
    // clone token" option.
    // Keep the same draft after a setup/preflight error, even when retrying with
    // the regular Deploy button. Never carry it into a different source or scope.
    // A new Worker can change its resource selections before admission.
    // Keep linked script approvals and all other destinations bound exactly.
    const freshWorker = !config.projectId && config.deployTarget === "cloudflare" &&
      config.framework === "cloudflare-worker" && !config.cloudflareRelease?.linkedWorker
      ? config.cloudflareRelease : undefined;
    const destination = freshWorker
      ? ["cloudflare-worker", freshWorker.credentialId, freshWorker.kind, freshWorker.entrypoint]
      : config.cloudflareRelease;
    const draftKey = JSON.stringify([
      cloudScope,
      getActiveOrganizationId(),
      config.deployTarget,
      config.awsRelease,
      destination,
      config.serverId,
      draftSourceKey(config),
      config.branch,
      config.projectName,
      config.isApp,
    ]);
    const retry = ensuredDraftRef.current?.key === draftKey ? ensuredDraftRef.current : null;
    let ensuredProjectId: string | null =
      overrides?.projectId ?? config.projectId ?? retry?.id ?? null;
    const importedDraft = retry?.id === ensuredProjectId ? retry.workerDraft : undefined;

    // Keep the server draft when switching destinations. Managed builds choose their own images.
    const imageOptions = isProviderManagedRelease(config)
      ? { runtimeVersion: null, runtimeImage: null }
      : { buildImage: config.buildImage, runtimeVersion: config.runtimeVersion, runtimeImage: config.runtimeImage };

    try {
      if (!saveConfigOnly && deploymentRoutingIssue(config))
        throw new Error(
          "Complete each custom domain and remove duplicate hostnames before deploying.",
        );
      const hostingDomains =
        !saveConfigOnly && isProviderManagedRelease(config) ? selectedHostingDomains(config) : [];
      // ── Save-only (Edit from the Runtime page): the project ALREADY exists,
      // so persist build + runtime config through POST /:id/options. Monorepo
      // app settings use the existing ensure contract with only those fields;
      // no repository rescan or deployment. Env uses the shared per-key merge contract:
      // untouched masked secrets are omitted and explicit edits are persisted
      // before success is reported. No deploy. ────────────────────────────────
      // AWS Compose saves via ensure below. It validates placement, capacity and
      // the complete service list together and checks account access before writing.
      if (saveConfigOnly && (!config.projectId || config.projectId !== ensuredProjectId)) {
        showToast("Missing project — open this from the project's Runtime tab", "error", "Error");
        return null;
      }
      if (saveConfigOnly && !compose && config.projectId) {
        const projectId = config.projectId;
        try {
          const saved = config.savedComposeServices;
          const saveServices = usesServiceDeployment(config);
          if (saveServices && saved?.projectId !== projectId)
            throw new Error("Reload the project before saving its services");
          const changes =
            saveServices && saved
              ? composeServiceSettingsChanges(config.services, saved)
              : undefined;
          let services = config.services;
          const savedProtection = await persistRouteProtectionDrafts(projectId, config);
          if (savedProtection.size)
            setConfig((prev) =>
              syncActiveModeSnapshot(clearRouteProtectionDrafts(prev, savedProtection)),
            );
          if (changes && saved && (changes.changed.length || changes.removed.length)) {
            const synced = await servicesApi.saveComposeSettings(projectId, changes);
            if (!synced.success) throw new Error("Failed to save service configuration");
            const savedComposeServices = snapshotComposeServices(
              projectId,
              services,
              synced.services,
              saved,
            );
            services = services.map((service) => ({
              ...service,
              serviceId: savedComposeServices.services.get(service.name)?.id ?? service.serviceId,
            }));
            setConfig((prev) =>
              prev.projectId === projectId && prev.savedComposeServices === saved
                ? {
                    ...prev,
                    services: carryServiceIds(prev.services, services),
                    savedComposeServices,
                  }
                : prev,
            );
          }
          await projectsApi.setOptions(projectId, {
            awsBuildCache:
              config.deployTarget === "aws" ? config.awsRelease?.buildCache : undefined,
            awsPageCache: config.deployTarget === "aws" ? config.awsRelease?.pageCache : undefined,
            awsBuildSize: config.deployTarget === "aws" ? config.awsRelease?.buildSize : undefined,
            ...(!isSourceless ? { gitBranch: config.branch } : {}),
            framework: config.framework,
            packageManager: config.packageManager,
            ...imageOptions,
            installCommand: config.options.installCommand,
            runtimeInstallCommand: config.options.runtimeInstallCommand,
            buildCommand: config.options.buildCommand,
            startCommand: config.options.startCommand,
            releaseCommands: compose ? undefined : config.releaseCommands,
            roles: compose ? undefined : config.roles,
            githubChecks: config.githubChecks,
            outputDirectory: config.options.outputDirectory,
            productionPaths: config.options.productionPaths,
            rootDirectory: config.options.rootDirectory,
            composePath: config.composePath ?? "",
            productionPort:
              config.options.hasServer && config.options.productionPort
                ? Number(config.options.productionPort)
                : undefined,
            hasServer: config.options.hasServer,
            hasBuild: config.options.hasBuild,
            // Runtime workload (#538). A worker is only expressible here — the
            // backend re-syncs hasServer/productionMode from it.
            workloadType: workloadOf(config.options),
            ...(config.runtimeMode === "bare" || config.runtimeMode === "docker"
              ? { runtimeMode: config.runtimeMode }
              : {}),
          });
          if (config.projectType === "monorepo") {
            const saved = await projectsApi.ensure({
              projectId,
              name: config.projectName,
              projectType: "monorepo",
              monorepoApps: (config.monorepoApps ?? []).map(serializeMonorepoApp),
              monorepoWorkspace: config.monorepoWorkspace,
            });
            if (!saved.success) throw new Error("Failed to save app configuration");
          }
          await persistProjectEnvDiff(projectId, envPlan.merge);
          if (saveServices) await persistServiceEnvironmentDrafts(projectId, services);
          if (config.actions)
            await actionsApi.updateProjectPolicy({ ...config.actions, projectId });
          showToast("Configuration saved", "success", "Saved");
          return projectId;
        } catch (err) {
          // Surface the REAL error (no more opaque "some settings failed").
          showToast(
            getApiErrorMessage(err, "Failed to save configuration"),
            "error",
            "Save failed",
          );
          return null;
        }
      }

      const isServiceDeployment = usesServiceDeployment(config);
      const isMonorepoDeployment = config.projectType === "monorepo";
      const routingSupported = projectDomainCapabilities(config).routing;
      // Single-app mode keeps the monorepo source type, but owns project routes.
      // Omission delegates routing to service rows; [] explicitly stays private.
      const usesProjectRoutes = deploymentRouteSource(config) === "project";

      // Step 1: Ensure project exists
      const release = pending?.change.previous ?? config.cloudflareRelease;
      const draftReview = !saveConfigOnly && workerDraftReview(config, importedDraft);
      const projectData = await projectsApi.ensure({
        ...(compose && config.savedDraft && { expectDraft: true }),
        ...draftReview,
        awsRelease: config.deployTarget === "aws" ? config.awsRelease : undefined,
        cloudflareRelease:
          config.deployTarget === "cloudflare" && release
            ? { ...release, reviewRequired: undefined }
            : undefined,
        projectId: ensuredProjectId || undefined,
        serverId:
          config.deployTarget === "server" || config.deployTarget === "cloud"
            ? config.serverId
            : undefined,
        name: config.projectName || config.repo || config.localPath?.split("/").pop() || "project",
        gitOwner: isSourceless ? undefined : config.owner || undefined,
        gitRepo: isSourceless ? undefined : config.repo || undefined,
        gitBranch: isSourceless ? undefined : config.branch || undefined,
        localPath: config.localPath || undefined,
        // Folder-upload projects: mark the source so it renders correctly and
        // can later be switched to a GitHub repo (Source tab / linkRepo).
        gitProvider:
          isUpload && !compose ? "upload" : isSourceless ? undefined : config.gitProvider,
        framework: config.framework,
        packageManager: config.packageManager,
        ...imageOptions,
        buildCommand: config.options.buildCommand,
        // Blank default must be OMITTED, not sent as "": the ensure schema's
        // outputDirectory pattern rejects an empty string → 400 before the
        // handler (#427). Mirror productionPaths' `|| undefined` on the line below.
        outputDirectory: config.options.outputDirectory || undefined,
        productionPaths: config.options.productionPaths || undefined,
        installCommand: config.options.installCommand,
        runtimeInstallCommand: config.options.runtimeInstallCommand,
        startCommand: config.options.startCommand,
        rootDirectory: config.options.rootDirectory,
        // Always sent, never omitted: the API normalizes blank to NULL, so this
        // both persists a pin (the push-triggered drift reconcile needs it to
        // re-read the SAME file) and clears one the user removed.
        composePath: config.composePath ?? "",
        port:
          config.options.hasServer && config.options.productionPort
            ? Number(config.options.productionPort)
            : undefined,
        // "None" routing → explicit [] so ensure() doesn't PERSIST a stale free
        // subdomain onto the project row (this runs before the buildAccess
        // payload below, which already handles None the same way).
        publicEndpoints: saveConfigOnly
          ? undefined
          : !routingSupported
            ? []
            : usesProjectRoutes
              ? config.noPublicRoute
                ? []
                : config.publicEndpoints.map((endpoint) =>
                    serializeProjectPublicEndpoint(endpoint, config.options.hasServer),
                  )
              : undefined,
        hasServer: config.options.hasServer,
        hasBuild: config.options.hasBuild,
        // Runtime workload (#538): the only way to create a portless worker.
        workloadType: workloadOf(config.options),
        // Rollback retention chosen in the target panel. Only meaningful on a
        // FIRST deploy — for an existing project the panel already persisted it.
        ...(config.rollbackWindow !== undefined ? { rollbackWindow: config.rollbackWindow } : {}),
        ...(config.rollbackStrategy ? { defaultRollbackStrategy: config.rollbackStrategy } : {}),
        // Monorepo: persist the per-sub-app slices + shared workspace install.
        projectType: isMonorepoDeployment ? "monorepo" : compose ? "services"
          : isUpload && config.framework === "docker" ? "docker" : undefined,
        ...(isUpload && !compose && config.framework === "docker" && { uploadSessionId: config.uploadSessionId }),
        services: awsServices,
        monorepoApps: isMonorepoDeployment
          ? (config.monorepoApps ?? []).map(serializeMonorepoApp)
          : undefined,
        monorepoWorkspace:
          isMonorepoDeployment && config.monorepoWorkspace
            ? {
                packageManager: config.monorepoWorkspace.packageManager,
                prepareCommand: config.monorepoWorkspace.prepareCommand,
              }
            : undefined,
        // Persist the repo's vercel.json routing so the backend compiles it to
        // OpenResty at deploy (single-domain rewrites, redirects, headers).
        cloudStaticHosting: config.cloudStaticHosting ?? "pages",
        routingConfig: routingSupported ? (config.routingConfig ?? undefined) : undefined,
        // Deploy-time readiness gate. Omitted when the Health section was left
        // alone, which is the default — the backend then runs no post-start probe.
        readiness: compose ? undefined : (config.readiness ?? undefined),
        githubChecks: config.githubChecks,
        releaseCommands: compose ? undefined : config.releaseCommands,
        roles: compose ? undefined : config.roles,
      });

      if (!projectData.success || !projectData.project_id) {
        showToast(projectData.error || "Failed to create project", "error", "Error");
        setState((prev) => ({ ...prev, isDeploying: false }));
        return null;
      }

      // Capture for the catch block — buildAccess may throw preflight
      // errors but the project row already exists at this point.
      ensuredProjectId = projectData.project_id;
      // Matching a pre-existing project by name never grants draft ownership.
      const workerDraft = projectData.created || importedDraft ? freshWorker : undefined;
      ensuredDraftRef.current =
        freshWorker && !workerDraft
          ? null
          : { key: draftKey, id: projectData.project_id, workerDraft };
      // ensure has committed the review even if a later preflight fails.
      // Keep the saved baseline separate from edits made during the request.
      // A linked draft already owns the script even if build access fails.
      // Keep the identity for a fresh owner-scoped review in this wizard.
      if (projectData.created && !config.projectId && release?.linkedWorker) {
        setConfig((prev) =>
          !prev.projectId &&
          prev.cloudflareRelease?.linkedWorker?.fingerprint === release.linkedWorker?.fingerprint
            ? syncActiveModeSnapshot({
                ...prev,
                projectId: projectData.project_id,
                savedDraft: true,
                workerDraft: release,
              })
            : prev,
        );
      }
      if (draftReview && release && config.projectId) {
        const saved = { ...release, reviewRequired: undefined };
        setConfig((prev) =>
          prev.projectId === projectData.project_id && prev.cloudflareRelease
            ? syncActiveModeSnapshot({
                ...prev,
                workerDraft: saved,
                cloudflareRelease: { ...prev.cloudflareRelease, reviewRequired: undefined },
              })
            : prev,
        );
      }
      // Configure automation before any build is started. A failed setup keeps
      // the draft project recoverable through the existing deployment error path.
      const savedProtection = await persistRouteProtectionDrafts(projectData.project_id!, config);
      if (savedProtection.size)
        setConfig((prev) =>
          syncActiveModeSnapshot(clearRouteProtectionDrafts(prev, savedProtection)),
        );
      if (config.actions)
        await actionsApi.updateProjectPolicy({
          ...config.actions,
          projectId: projectData.project_id!,
        });

      let resolvedEnvPlan = envPlan;
      if (loadEnvAfterEnsure && projectData.created !== true) {
        // `ensure` de-duplicates by project slug/branch. A wizard opened as a
        // nominally new repo can therefore resolve to an existing project even
        // though it never loaded that project's env. Re-read the authoritative
        // store and turn the wizard rows into a non-destructive partial merge:
        // submitted values may update matching keys, omitted saved keys remain.
        const envRes = await projectsApi.getEnv(projectData.project_id);
        const matchedEnvPlan = planMatchedExistingProjectEnvPersistence({
          envVars: config.envVars,
          persisted: createProjectEnvEditState(envRes?.data ?? []),
        });
        if (!matchedEnvPlan.ok) {
          throw new Error(matchedEnvPlan.error);
        }
        resolvedEnvPlan = matchedEnvPlan;
      }

      // Save ordinary edits before admission. Initial variables and pending
      // Worker secret transfers go through build/access with the snapshot.
      await persistProjectEnvDiff(projectData.project_id, resolvedEnvPlan.merge);
      if (usesServiceDeployment(config) && config.projectId === projectData.project_id)
        await persistServiceEnvironmentDrafts(projectData.project_id, config.services);

      if (saveConfigOnly) {
        showToast(
          "Configuration saved. Changes take effect on the next deployment.",
          "success",
          "Saved",
        );
        return projectData.project_id;
      }

      // Step 2: Create deployment with config snapshot + env vars
      const routingDns = selectedDeploymentDns(config);
      const data = await deployApi.buildAccess({
        ...(pending && { workerChange: pending.change }),
        ...(routingDns.length ? { routingDns } : {}),
        projectId: projectData.project_id,
        ...(hostingDomains.length ? { hostingDomains } : {}),
        composeRevision: overrides?.composeRevision ?? config.composeRevision,
        branch: compose && isSourceless ? undefined : config.branch || undefined,
        // Folder-upload: adopt the uploaded source (workspace or staging dir).
        uploadSessionId: compose ? undefined : config.uploadSessionId || undefined,
        envVars: resolvedEnvPlan.buildAccessEnvVars,
        envPhases: resolvedEnvPlan.buildAccessEnvPhases,
        sourceEnvKeys: resolvedEnvPlan.sourceEnvKeys,
        // "None" routing → explicit [] (no public URL). Must be [], not
        // undefined: undefined makes the backend auto-derive a free subdomain.
        publicEndpoints: !routingSupported
          ? []
          : usesProjectRoutes
            ? config.noPublicRoute
              ? []
              : config.publicEndpoints.map((endpoint) =>
                  serializeBuildPublicEndpoint(endpoint, config.options.hasServer),
                )
            : undefined,
        buildStrategy:
          isProviderManagedRelease(config) || config.projectType === "docker" || isServiceDeployment
            ? "server"
            : (overrides?.buildStrategy ?? config.buildStrategy),
        deployTarget: config.deployTarget,
        // Managed Cloud workspaces and SSH hosts share the execution reference.
        serverId:
          config.deployTarget === "server" || config.deployTarget === "cloud"
            ? config.serverId
            : undefined,
        // Git-credential forwarding is no longer a per-deploy choice — it's a
        // generic per-operator setting (Settings → GitHub) the API reads directly.
        // Clone location — only meaningful for a server target. Clone-on-server
        // is now the DEFAULT (secure, atomic: credential forwarded over the SSH
        // relay for the clone, never stored). Only an explicit "api-host" pick
        // (the advanced "clone on your device, then upload" option) sends
        // undefined so the backend clones on the orchestrator. The backend
        // degrades a server clone back to api-host if no credential can reach
        // the build host, so this default can never block a deploy.
        cloneStrategy:
          config.deployTarget === "server" && config.cloneStrategy !== "api-host"
            ? "server"
            : undefined,
        runtimeMode:
          config.projectType === "docker" || isServiceDeployment
            ? "docker"
            : (overrides?.runtimeMode ?? config.runtimeMode),
        // A branch scan can replace Compose with a single app. Send that choice
        // explicitly so retained service rows from the previous branch cannot
        // route this deployment back through the service pipeline.
        serviceDeploymentMode: config.serviceDeploymentMode,
        // Cloud resource tier sizes a long-lived container — a web app OR a
        // worker (#538). Only a static (Pages) deploy has no workspace to size,
        // so gate on the workload, not the legacy hasServer boolean (a worker
        // shares hasServer=false with a static site).
        cloudResourceTier:
          config.deployTarget === "cloud" &&
          (workloadOf(config.options) !== "static" || !!config.workspaceId)
            ? config.cloudResourceTier
            : undefined,
        cloudResourceCustom:
          config.deployTarget === "cloud" &&
          (workloadOf(config.options) !== "static" || !!config.workspaceId) &&
          config.cloudResourceTier === "custom"
            ? config.cloudResourceCustom
            : undefined,
        services: serviceInputs,
      });

      if (data.success && data.deployment_id) {
        if (workerDraft) ensuredDraftRef.current = null;
        if (config.savedDraft && config.framework === "cloudflare-worker")
          setConfig((prev) =>
            prev.projectId === projectData.project_id
              ? syncActiveModeSnapshot({
                  ...prev,
                  savedDraft: false,
                  workerDraft: prev.workerDraft?.linkedWorker ? prev.workerDraft : undefined,
                })
              : prev,
          );
        setState((prev) => ({
          ...prev,
          deploymentId: data.deployment_id,
          projectId: data.project_id || projectData.project_id || prev.projectId,
        }));
        return data.deployment_id;
      } else {
        showToast(data.message || "Deployment failed", "error", "Error");
        setState((prev) => ({ ...prev, isDeploying: false }));
        return null;
      }
    } catch (err) {
      errorDiagnostics.error("dashboard/context/deployment/useDeploymentBuild", "Deployment error:", err);
      const message = getApiErrorMessage(err, "Failed to start deployment");
      const errorCode = extractErrorCode(err);
      if (overrides?.composeRevision) {
        setState((prev) => ({ ...prev, isDeploying: false }));
        throw err;
      }
      if (showComposeReview(err, async (composeRevision) => {
        const id = await startDeployment({ ...overrides, projectId: ensuredProjectId ?? undefined, composeRevision });
        if (id) window.location.assign(`/build/${encodeURIComponent(id)}`);
        return id;
      })) {
        setState((prev) => ({ ...prev, isDeploying: false }));
        return null;
      }

      const canConnectCloud = canUseCloudConnection({ selfHosted, deployMode });
      // Backend defense-in-depth: a cloud-requiring preflight failure carries a
      // shared CLOUD_REQUIRED_* code. Map it → capability → the ONE connect modal
      // (copy from the shared registry — no hardcoded strings). The up-front
      // Sidebar gate handles the happy path; this is the fallback. On dismiss,
      // surface the original error; on connect, the user re-deploys.
      //
      // Gated on `!cloudConnected` (see shouldPromptCloudConnect): `requireCloud`
      // resolves TRUE immediately when the dashboard already believes it is
      // connected, opening no modal and asking nothing — and `if (!connected)` then
      // skipped the toast, so a 403 the server was perfectly clear about
      // ("Free subdomain … requires Openship Cloud") reached the user as nothing at
      // all, visible only in the network tab.
      const cloudCapability = deployErrorCloudCapability(errorCode);
      if (shouldPromptCloudConnect({ errorCode, canConnectCloud, cloudConnected }) && cloudCapability) {
        const connected = await requireCloud(cloudCapability, { domain: baseDomain });
        if (!connected) showToast(message, "error", "Error");
      } else if ((saveConfigOnly || !showCloudPricing(err, async () => {
        const id = await startDeployment({ ...overrides, projectId: ensuredProjectId ?? undefined });
        if (id) window.location.assign(`/build/${encodeURIComponent(id)}`);
      })) && !maybeOpenCredentialModal(errorCode)) {
        // Clone-token / credential preflight failures open the missing-credential
        // modal (concrete recovery) instead of a dead-end toast.
        showToast(message, "error", "Error");
      }
      setState((prev) => ({ ...prev, isDeploying: false }));
      return null;
    }
  }, [baseDomain, cloudConnected, cloudScope, config, deployMode, hideModal, maybeOpenCredentialModal, requireCloud, selfHosted, setConfig, showCloudPricing, showComposeReview, showModal, showToast]);

  // `startBuild` controls which SSE endpoint to hit:
  //   - true  → POST /:id/build, which ALSO kicks off the build. Now only
  //             a defensive fallback — every server-side build-creation path
  //             (`requestBuildAccess`, `redeployBuildSession`, etc.) calls
  //             `kickoffBuild` before returning, so callers should prefer
  //             `false` to avoid the empty-terminal race (see handleRedeploy
  //             and build page initialize for the symptom).
  //   - false → GET /:id/stream, attach-only. Used after initial deploy
  //             (where `requestBuildAccess` already kicked off the build),
  //             after redeploy (where `redeployBuildSession` did), and on
  //             page refresh via `loadBuildSession`.
  // Defaults to true for back-compat; new call sites should pass `false`.
  const connectToBuild = useCallback(async (deploymentId?: string, startBuild: boolean = true) => {
    const id = deploymentId || state.deploymentId;
    if (!id) {
      throw new Error("No deployment ID available");
    }
    await buildStream.connect(id, startBuild);
  }, [state.deploymentId, buildStream]);

  // Recover a disconnected stream or a queued build's missing start timestamp,
  // reconcile terminal timing, and wait for cancellation acknowledgement. A held
  // prompt also polls: its answer may come from another tab or lose its HTTP
  // acknowledgement. Never overlap reads or keep polling a settled result.
  useEffect(() => {
    const deploymentId = state.deploymentId;
    const active =
      state.isDeploying &&
      !state.deploymentSuccess &&
      !state.deploymentFailed &&
      !state.deploymentCanceled;
    const waitingCancellation = state.deploymentCanceled && state.cancellationPending;
    const terminal = state.deploymentSuccess || state.deploymentFailed || state.deploymentCanceled;
    const waitingCompletion = terminal && state.completionPending;
    const needsTerminalStatus = terminal && settledBuildStatusRef.current !== deploymentId;
    const needsStatus =
      waitingCancellation ||
      waitingCompletion ||
      needsTerminalStatus ||
      (active && (!buildStream.isConnected || !!state.queue || (!state.buildStartedAt && state.buildDurationMs == null) || !!state.pendingPrompt));
    if (!deploymentId || (!needsStatus && !active)) return;

    let cancelled = false;
    const generation = buildViewGenerationRef.current;
    let interval: ReturnType<typeof setInterval> | undefined;
    let resumeTimer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (
        cancelled || buildStatusPollInFlightRef.current ||
        document.visibilityState === "hidden" || navigator.onLine === false ||
        Date.now() - lastBuildStatusPollRef.current < BUILD_STATUS_POLL_MS
      ) return;
      buildStatusPollInFlightRef.current = true;
      lastBuildStatusPollRef.current = Date.now();
      try {
        const data = await deployApi.getBuildStatus(deploymentId);
        if (cancelled || generation !== buildViewGenerationRef.current || !data?.success || (data.deployment_id && data.deployment_id !== deploymentId)) return;
        const status = data.status;
        // A queued deployment can be waiting for its in-memory stream to exist.
        const isLive = data.is_active || !["ready", "failed", "cancelled"].includes(status);
        const mapped = mapServiceStatusesFromBuildStatus(data);
        // A healthy stream still owns live logs. Advancing its cursor from a
        // resume snapshot would discard buffered SSE bytes before they reach
        // the terminal. Recover snapshot logs only when detached or settled.
        const recoverLogs = !buildStream.isConnected || !isLive;
        const polledLogs = recoverLogs ? mapBuildLogsFromStatus(data) : [];
        if (recoverLogs && typeof data.lastEventId === "number") {
          lastEventIdRef.current = data.lastEventId;
        }
        // The poll — not just the live stream — can be what observes the finish.
        if (!isLive && status === "ready") {
          invalidateOnTerminal(data.project_id, deploymentId);
        }
        if (!isLive) settledBuildStatusRef.current = deploymentId;
        setState((prev) => {
          if (prev.deploymentId !== deploymentId) return prev;
          // A read begun before the terminal SSE event cannot restart its clock.
          if (
            isLive &&
            (prev.deploymentSuccess || prev.deploymentFailed || prev.deploymentCanceled)
          ) {
            return prev;
          }
          return {
            ...prev,
            currentProgress: isLive ? Math.max(prev.currentProgress, data.progress ?? 0) : data.progress ?? prev.currentProgress,
            currentStepIndex: isLive ? Math.max(prev.currentStepIndex, data.currentStep ?? 0) : data.currentStep ?? prev.currentStepIndex,
            verification: isLive ? data.verification ?? prev.verification : null,
            publishedUrl: status === "ready" ? data.publishedUrl ?? prev.publishedUrl : null,
            isDeploying: isLive,
            queue: status === "queued" ? (data.queue ?? null) : null,
            deploymentSuccess: !isLive && status === "ready",
            deploymentFailed: !isLive && status === "failed",
            deploymentCanceled: !isLive && status === "cancelled",
            cancellationPending: !!data.cancellationPending,
            completionPending: !!data.completionPending,
            canRetryDeployment: !!data.canRetryDeployment,
            pendingPrompt: isLive
              ? data.pendingPrompt?.promptId === prev.pendingPrompt?.promptId
                ? prev.pendingPrompt
                : (data.pendingPrompt ?? null)
              : null,
            buildStartedAt: data.buildStartedAt ?? prev.buildStartedAt,
            buildDurationMs: data.buildDurationMs ?? prev.buildDurationMs,
            deploymentStartedAt: data.deploymentStartedAt ?? prev.deploymentStartedAt,
            deploymentFinishedAt: data.deploymentFinishedAt ?? prev.deploymentFinishedAt,
            phaseDurations: data.phaseDurations ? { ...prev.phaseDurations, ...data.phaseDurations } : prev.phaseDurations,
            ...(mapped.length ? { serviceStatuses: mapped } : {}),
            ...(polledLogs.length > prev.buildLogs.length ? { buildLogs: polledLogs } : {}),
            ...(!isLive
              ? {
                  failureMessage: data.failureMessage || prev.failureMessage,
                  warningMessage: data.warningMessage || prev.warningMessage,
                  decisionPending: !!data.decisionPending,
                  decisionFailedServiceIds: data.partial?.failed ?? prev.decisionFailedServiceIds,
                  portCheck: data.portCheck ?? prev.portCheck,
                  portCheckSkipped: data.portCheckSkipped ?? prev.portCheckSkipped,
                  errorCode: data.errorCode || prev.errorCode,
                  errorDetails: data.errorDetails ?? null,
                }
              : {}),
          };
        });
        // Deploy settled while the stream was detached — stop reconnect churn.
        if (!isLive) {
          buildStream.disconnect();
          if (!data.cancellationPending && !data.completionPending) clearInterval(interval);
        }
      } catch (diagnosticFailure) {
        observeCaughtError(diagnosticFailure, "dashboard/context/deployment/useDeploymentBuild");
        // Transient poll error — keep trying on the next tick.
      } finally {
        buildStatusPollInFlightRef.current = false;
      }
    };

    // A healthy stream needs no polling. Browser resume still reconciles once:
    // a suspended tab can miss completion without observing a disconnect.
    if (needsStatus) {
      void tick();
      interval = setInterval(tick, BUILD_STATUS_POLL_MS);
    }
    const resume = () => {
      if (cancelled || document.visibilityState === "hidden" || navigator.onLine === false) return;
      clearTimeout(resumeTimer);
      // An older in-flight response may predate this return. Keep one trailing
      // check instead of losing the resume event or overlapping the request.
      const delay = buildStatusPollInFlightRef.current
        ? BUILD_STATUS_POLL_MS
        : BUILD_STATUS_POLL_MS - (Date.now() - lastBuildStatusPollRef.current);
      if (delay > 0) resumeTimer = setTimeout(resume, delay);
      else void tick();
    };
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      cancelled = true;
      clearInterval(interval);
      clearTimeout(resumeTimer);
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [
    state.deploymentId,
    state.isDeploying,
    state.deploymentSuccess,
    state.deploymentFailed,
    state.deploymentCanceled,
    state.cancellationPending,
    state.completionPending,
    state.pendingPrompt,
    state.buildStartedAt,
    state.buildDurationMs,
    state.queue,
    buildStream.isConnected,
    buildStream.disconnect,
    invalidateOnTerminal,
  ]);

  const loadBuildSession = useCallback(
    async (deploymentId: string): Promise<BuildSessionLoadResult> => {
      const generation = ++buildViewGenerationRef.current;
      try {
        lastErrorRef.current = null;
        buildStream.disconnect();

        // Reset state immediately to avoid flashing stale data from previous deployment
        setState({
          ...INITIAL_STATE,
          deploymentId,
        });

        const data = await deployApi.getBuildStatus(deploymentId);
        if (generation !== buildViewGenerationRef.current) {
          return { success: false, superseded: true };
        }

        if (!data.success) {
          const errorMessage = data.error || BUILD_SESSION_ERROR_FALLBACK;
          showToast(errorMessage, "error", "Error");
          // The server answered and said no: the only arm that legitimately
          // renders the page's "not found" state (a genuine miss comes through
          // here as a soft failure or, more often, as the 404 classified in the
          // catch below). Everything else must stay distinguishable from it.
          return { success: false, notFound: true, error: errorMessage };
        }

        // Restore config from session
        if (data.config) {
          const apiConfig = data.config;
          const apiHasServer = apiConfig.hasServer !== undefined
            ? apiConfig.hasServer
            : config.options.hasServer;
          // The frozen deployment's resolved workload (#538): a worker and a
          // static site both carry hasServer=false, so this is what tells "Edit
          // Configuration" to reopen a worker as a worker. Absent (older status
          // payload) → undefined, i.e. derive from hasServer as before.
          const apiWorkloadType: WorkloadType | undefined =
            apiConfig.workloadType === "web" ||
            apiConfig.workloadType === "worker" ||
            apiConfig.workloadType === "static"
              ? apiConfig.workloadType
              : undefined;
          const normalizedEndpoints = ensurePublicEndpoints(
            apiConfig.publicEndpoints?.map((endpoint: {
              port?: string;
              targetPath?: string;
              domain?: string;
              customDomain?: string;
              domainType?: "free" | "custom";
              redirectTo?: string;
              redirectStatus?: number;
            }) => {
              let cleanDomain = endpoint.domain || "";
              const dotIdx = cleanDomain.indexOf(".");
              if (dotIdx > 0) {
                cleanDomain = cleanDomain.slice(0, dotIdx);
              }

              return {
                id: randomUUID(),
                port: endpoint.port || "",
                targetPath: endpoint.targetPath || "",
                domain: cleanDomain,
                customDomain: endpoint.customDomain || "",
                domainType: endpoint.domainType || "free",
                // Restoring a build session: the deploy sends this list back, and an
                // omitted redirect clears the stored one.
                redirectTo: endpoint.redirectTo || undefined,
                redirectStatus: endpoint.redirectStatus || undefined,
              };
            }),
            apiHasServer ? undefined : { targetPath: "/" },
          );

          setConfig((prev) => syncActiveModeSnapshot(syncPublicEndpointState({
            ...prev,
            projectId: data.project_id || prev.projectId,
            publicEndpoints: normalizedEndpoints,
            repo: apiConfig.repo || prev.repo,
            owner: apiConfig.owner || prev.owner,
            projectName: apiConfig.projectName || prev.projectName,
            framework: apiConfig.framework || prev.framework,
            packageManager: apiConfig.packageManager || prev.packageManager,
            buildImage: apiConfig.buildImage || prev.buildImage,
            runtimeVersion: apiConfig.runtimeVersion ?? null,
            runtimeImage: apiConfig.runtimeImageOverride ? apiConfig.runtimeImage : null,
            branch: apiConfig.branch || prev.branch,
            // Actual build/deploy target of THIS deployment (from the snapshot),
            // so the detail UI reflects how it really ran, not the live default.
            buildStrategy: apiConfig.buildStrategy || prev.buildStrategy,
            deployTarget: apiConfig.deployTarget || prev.deployTarget,
            awsRelease: apiConfig.awsRelease ?? undefined,
            cloudflareRelease: apiConfig.cloudflareRelease ?? undefined,
            // Actual runtime isolation of THIS deployment (docker for compose),
            // so the target step's clone picker + summary reflect reality rather
            // than the "bare" default.
            runtimeMode: apiConfig.runtimeMode || prev.runtimeMode,
            serverId: apiConfig.serverId ?? prev.serverId,
            workspaceId: apiConfig.managedWorkspaceId ?? prev.workspaceId,
            serverName: apiConfig.serverName ?? prev.serverName,
            envVars: apiConfig.envVars || prev.envVars,
            projectType: data.projectType || prev.projectType,
            modeSnapshots: (data.projectType || prev.projectType) === "services"
              ? prev.modeSnapshots
              : undefined,
            serviceDeploymentMode:
              apiConfig.serviceDeploymentMode ||
              (data.projectType === "services" ? "services" : "single"),
            // Full compose config from the deployment snapshot (getBuildStatus
            // returns it as `composeServices`). Hydrating config.services here
            // means the shared DeploymentProvider carries the real services into
            // "Edit Configuration" — so the compose wizard shows them even when
            // the service table is empty (e.g. a deploy that failed before its
            // rows were persisted). Falls back to whatever's already loaded.
            // `carryServiceIds` (inside the helper): the snapshot has no service-row ids,
            // and this assignment REPLACES the list — so without it, hydrating here after
            // the rows had loaded dropped the ids the env editor needs to reveal stored
            // values. The helper also falls back to the loaded list when the snapshot ships
            // an EMPTY array, which a `services`-type deploy does (#604): `[]` must not
            // blank a populated list.
            services: hydrateSnapshotServices(data.composeServices, prev.services),
            options: {
              buildCommand: apiConfig.buildCommand || prev.options.buildCommand,
              outputDirectory: apiConfig.outputDirectory || prev.options.outputDirectory,
              productionPaths: apiConfig.productionPaths || prev.options.productionPaths,
              installCommand: apiConfig.installCommand || prev.options.installCommand,
              runtimeInstallCommand: apiConfig.runtimeInstallCommand ?? "",
              startCommand: apiConfig.startCommand || prev.options.startCommand,
              productionPort: apiHasServer
                ? (normalizedEndpoints[0]?.port || prev.options.productionPort)
                : prev.options.productionPort,
              rootDirectory: apiConfig.rootDirectory || prev.options.rootDirectory,
              hasServer: apiHasServer,
              hasBuild: apiConfig.hasBuild !== undefined ? apiConfig.hasBuild : prev.options.hasBuild,
              workloadType: apiWorkloadType,
            },
          })));
        }

        // Parse existing logs. Compose needs structured entries so service tabs
        // keep serviceName/raw terminal data after refresh.
        const buildLogs: BuildLog[] = mapBuildLogsFromStatus(data);

        const isActive = data.is_active;
        const status = data.status;
        // A freshly-created (queued/building) deployment has no in-memory build
        // session yet, so `is_active` is momentarily false even though it IS
        // running — e.g. right after a retry/redeploy navigates here. Treat any
        // non-terminal status as live so we ATTACH the stream (buildStream
        // reconnects on "session not found" until the session spins up) and run
        // the self-heal poll, instead of freezing until a manual refresh.
        const isTerminal = status === "ready" || status === "failed" || status === "cancelled";
        const isLive = isActive || !isTerminal;
        settledBuildStatusRef.current = isLive ? null : deploymentId;

        // Landing on an ALREADY-finished deployment (the refresh case) must drop
        // the cache too — this page instance never saw the SSE completion.
        if (!isActive && status === "ready") {
          invalidateOnTerminal(data.project_id, deploymentId);
        }

        setState((prev) => ({
          ...prev,
          deploymentId,
          projectId: data.project_id || prev.projectId,
          currentProgress: data.progress || 0,
          currentStepIndex: data.currentStep || 0,
          verification: data.verification ?? null,
          publishedUrl: status === "ready" ? data.publishedUrl ?? null : null,
          deploymentSuccess: !isActive && status === "ready",
          deploymentFailed: !isActive && status === "failed",
          deploymentCanceled: !isActive && status === "cancelled",
          cancellationPending: !!data.cancellationPending,
          completionPending: !!data.completionPending,
          canRetryDeployment: !!data.canRetryDeployment,
          pendingPrompt: isActive ? (data.pendingPrompt ?? null) : null,
          isDeploying: isLive,
          queue: status === "queued" ? (data.queue ?? null) : null,
          screenshots: !isActive ? (data.screenshots || []) : [],
          failureMessage: !isActive
            ? data.failureMessage ||
              (status === "failed"
                ? "Build failed"
                : status === "cancelled"
                  ? "Build was cancelled"
                  : "")
            : "",
          warningMessage: !isActive ? (data.warningMessage || "") : "",
          decisionPending: !isActive ? !!data.decisionPending : false,
          decisionFailedServiceIds: !isActive ? (data.partial?.failed ?? []) : [],
          portCheck: !isActive ? (data.portCheck ?? []) : [],
          portCheckSkipped: !isActive ? (data.portCheckSkipped ?? []) : [],
          errorCode: !isActive ? (data.errorCode || "") : "",
          errorDetails: !isActive ? (data.errorDetails ?? null) : null,
          buildLogs,
          // Authoritative per-phase durations computed server-side from the
          // step events (live tracking is best-effort until this lands).
          deploymentStartedAt: data.deploymentStartedAt ?? null,
          deploymentFinishedAt: data.deploymentFinishedAt ?? null,
          phaseDurations: data.phaseDurations || {},
          buildDurationMs: data.buildDurationMs ?? null,
          buildStartedAt: data.buildStartedAt ?? null,
          // Restore per-service statuses for compose AND monorepo projects.
          // Monorepo sub-apps fan out through the same multi-service pipeline,
          // so the same SSE statuses apply.
          serviceStatuses: mapServiceStatusesFromBuildStatus(data),
        }));

        // Hydrate current terminal output before subscribing.
        // For active sessions, track the last replayed event ID so SSE
        // replay does not duplicate logs after refresh.
        if (buildLogs.length > 0) {
          if (isActive && typeof data.lastEventId === "number") {
            lastEventIdRef.current = data.lastEventId;
          }
          const textEncoder = new TextEncoder();
          buildLogs.forEach((log) => {
            // Prefer the original terminal bytes when present (active-session
            // refresh): carriage returns / ANSI are preserved so replay
            // repaints exactly like the live stream. Persisted (finished)
            // entries are already collapsed to one clean line each server-side
            // (collapseTerminalLogs) and carry no rawData → the text path.
            if (log.rawData) {
              try {
                const binary = atob(log.rawData);
                const bytes = new Uint8Array(binary.length);
                for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
                writeToTerminal(bytes);
                return;
              } catch (diagnosticFailure) {
                observeCaughtError(diagnosticFailure, "dashboard/context/deployment/useDeploymentBuild");
                /* corrupt base64 — fall back to the decoded text line */
              }
            }
            writeToTerminal(textEncoder.encode(`${log.text}\r\n`));
          });
        }

        // Handle scenarios
        if (isLive) {
          // History already seeded from the snapshot above; attach live from the
          // last seq we have so the stream sends ONLY new events (no re-replay).
          // When the session isn't up yet (just-created deploy), lastEventId is
          // absent and buildStream reconnects until it appears — no refresh needed.
          void buildStream.connect(
            deploymentId,
            false,
            typeof data.lastEventId === "number" ? data.lastEventId : undefined,
          ).catch((error) => {
            // Streaming retries and the status reconciler own connection loss.
            // A valid snapshot must not become a page-load failure when SSE drops.
            observeCaughtError(error, "dashboard/context/deployment/useDeploymentBuild");
          });
        } else if (status === "ready") {
          if (data.warningMessage) {
            showToast(data.warningMessage, "success", "Deployment Ready With Warnings");
          } else {
            showToast("Build completed successfully", "success", "Success");
          }
        } else if (status === "failed") {
          showToast(data.failureMessage || "Build failed", "error", "Deployment Failed");
        }

        return { success: true };
      } catch (err) {
        if (generation !== buildViewGenerationRef.current) {
          return { success: false, superseded: true };
        }
        errorDiagnostics.error("dashboard/context/deployment/useDeploymentBuild", "Error loading build session:", err);
        // Only a server-confirmed 404 is "this deployment does not exist". A
        // throw while hydrating a successful response — or a 5xx/network
        // failure — is a load error the page can retry, not proof the resource
        // is gone (#604: this catch used to feed every one of them into the
        // "not found" screen).
        const { notFound, error: errorMessage } = classifyBuildSessionFailure(err);
        showToast(errorMessage, "error", "Error");
        return { success: false, notFound, error: errorMessage };
      }
    },
    [buildStream, setConfig, showToast, writeToTerminal, invalidateOnTerminal],
  );

  const stopDeployment = useCallback(async () => {
    if (state.isStopping || !state.deploymentId) return;
    const generation = buildViewGenerationRef.current;

    setState((prev) => ({ ...prev, isStopping: true }));

    try {
      const response = await deployApi.cancel(state.deploymentId);
      if (generation !== buildViewGenerationRef.current) return;
      if (response.success || response.pending) {
        buildStream.disconnect();
        canStreamContainer.current = false;
        handleCanceled(response.message, !!response.pending);
        if (response.pending) {
          showToast(response.message, "info", "Cancellation pending");
        } else {
          // The API only returns this branch after build_session.finishedAt is
          // durable, so no follow-up poll is required to prove quiescence.
          showToast(response.message || "Deployment cancelled", "success", "Cancelled");
        }
      } else {
        showToast(response.error || "Failed to stop deployment", "error", "Error");
      }
    } catch (error) {
      if (generation !== buildViewGenerationRef.current) return;
      errorDiagnostics.error("dashboard/context/deployment/useDeploymentBuild", "[DeploymentContext] Error stopping deployment:", error);
      showToast(getApiErrorMessage(error, "Failed to stop deployment"), "error", "Error");
    } finally {
      if (generation === buildViewGenerationRef.current) {
        setState((prev) => ({ ...prev, isStopping: false }));
      }
    }
  }, [
    buildStream,
    canStreamContainer,
    state.deploymentId,
    state.isStopping,
    showToast,
    handleCanceled,
  ]);

  const redeploy = useCallback(
    async function redeploy(deploymentId: string, options?: { reuseBuild?: boolean; composeRevision?: string }): Promise<string | null> {
      if (!deploymentId) {
        showToast("Deployment ID not provided", "error", "Error");
        return null;
      }
      if (redeployRequestRef.current) return null;
      redeployRequestRef.current = true;
      let generation = buildViewGenerationRef.current;

      try {
        const response = await deployApi.buildRedeploy(deploymentId, options);
        if (generation !== buildViewGenerationRef.current) return null;
        if (!response.success || !response.deployment_id) {
          showToast(response.error || "Failed to redeploy", "error", "Error");
          return null;
        }
        const newDeploymentId = response.deployment_id;
        // Only an accepted NEW deployment gets a new clock/state. A rejected
        // retry leaves the old attempt's outcome, logs and duration intact.
        lastErrorRef.current = null;
        settledBuildStatusRef.current = null;
        generation = ++buildViewGenerationRef.current;

        terminalRef.current?.clear();
        buildStream.disconnect();
        pendingLogsBuffer.current = [];
        // Reset the SSE dedup cursor. The new deployment emits a fresh event-id
        // sequence starting near 0; leaving the previous deploy's cursor here
        // makes the message processor drop the new stream's events (eventId <=
        // stale cursor) — logs freeze until a manual refresh resets it via
        // loadBuildSession. Clearing it makes the re-attach atomic.
        lastEventIdRef.current = undefined;
        if (!terminalRef.current) {
          isTerminalReady.current = false;
        }

        setState((prev) => ({
          ...INITIAL_STATE,
          deploymentId: newDeploymentId,
          projectId: response.project_id || prev.projectId,
          isDeploying: true,
          buildStartedAt: null,
        }));

        showToast("Redeployment started", "success", "Deploying");
        return newDeploymentId;
      } catch (error) {
        if (generation !== buildViewGenerationRef.current) return null;
        errorDiagnostics.error("dashboard/context/deployment/useDeploymentBuild", "[DeploymentContext] Failed to redeploy:", error);
        const msg = getApiErrorMessage(error, "Failed to start redeployment");
        // A missing GitHub credential surfaces the SAME modal as the deploy
        // wizard (never a bare toast) — one shared handler, one source of truth.
        if (options?.composeRevision) throw error;
        const openedModal =
          showComposeReview(error, async (composeRevision) => {
            const id = await redeploy(deploymentId, { ...options, composeRevision });
            if (id) window.location.assign(`/build/${encodeURIComponent(id)}`);
            return id;
          }) || showCloudPricing(error, async () => {
            const id = await redeploy(deploymentId, options);
            if (id) window.location.assign(`/build/${encodeURIComponent(id)}`);
          }) || maybeOpenCredentialModal(extractErrorCode(error) ?? undefined);
        if (!openedModal) showToast(msg, "error", "Error");
        return null;
      } finally {
        redeployRequestRef.current = false;
      }
    },
    [buildStream, showToast, showCloudPricing, showComposeReview, maybeOpenCredentialModal],
  );

  const reset = useCallback(() => {
    buildViewGenerationRef.current += 1;
    lastErrorRef.current = null;
    settledBuildStatusRef.current = null;
    setConfig(DEFAULT_CONFIG);
    setState(INITIAL_STATE);
    buildStream.disconnect();
    lastEventIdRef.current = undefined; // fresh dedup cursor for the next deploy
    isTerminalReady.current = false;
    pendingLogsBuffer.current = [];
    terminalRef.current?.clear();
  }, [buildStream, setConfig]);

  const onTerminalReady = useCallback(() => {
    isTerminalReady.current = true;
    flushPendingLogs();
  }, [flushPendingLogs]);

  const resolvePortCheck = useCallback((deploymentId: string, target: number | string) => {
    setState((prev) =>
      prev.deploymentId === deploymentId && !prev.portCheckSkipped.includes(target)
        ? { ...prev, portCheckSkipped: [...prev.portCheckSkipped, target] }
        : prev,
    );
  }, []);

  const _setContainerFailed = useCallback((message: string) => {
    setState((prev) => ({
      ...prev,
      deploymentFailed: true,
      deploymentSuccess: false,
      failureMessage: message,
      warningMessage: "",
    }));
  }, []);

  const respondToPrompt = useCallback(
    async (action: string) => {
      const { deploymentId, pendingPrompt } = state;
      if (!deploymentId || !pendingPrompt) throw new Error("No deployment decision is pending.");
      try {
        const result = await deployApi.buildRespond(deploymentId, action);
        if (!result?.success)
          throw new Error(
            "This decision is no longer pending. Refresh to see the current deployment state.",
          );
        // A quick retry can publish the NEXT prompt before this request returns.
        // Clear only the decision this request answered, never its replacement.
        setState((prev) =>
          prev.pendingPrompt?.promptId === pendingPrompt.promptId
            ? { ...prev, pendingPrompt: null }
            : prev,
        );
      } catch (err) {
        errorDiagnostics.error("dashboard/context/deployment/useDeploymentBuild", "[Deployment] Failed to respond to prompt:", err);
        showToast("Failed to respond to prompt", "error", "Error");
        throw err;
      }
    },
    [state.deploymentId, state.pendingPrompt, showToast],
  );

  return {
    state,
    terminalRef,
    canStreamContainer,
    steps: STEPS,
    deploymentStatus,
    startDeployment,
    connectToBuild,
    loadBuildSession,
    stopDeployment,
    redeploy,
    reset,
    onTerminalReady,
    respondToPrompt,
    resolvePortCheck,
    maybeOpenCredentialModal,
    _setContainerFailed,
  };
}
