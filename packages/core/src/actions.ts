import { z } from "zod";
import { parseGitHubId } from "./git-providers";

/** Shared Actions protocol. The controller owns scheduling; a worker executes one job. */
export const ACTIONS_PROTOCOL_VERSION = 1;
export const ACTIONS_ENGINE_VERSION = "0.2.89";
export const ACTIONS_MAX_JOBS = 256;
export const ACTIONS_MAX_WORKFLOW_BYTES = 256 * 1024;
export const ACTIONS_MAX_LOG_BYTES = 8 * 1024 * 1024;
export const ACTIONS_WORKER_READY_TIMEOUT_MS = 15 * 60_000;
export const ACTIONS_MAX_JOB_SECONDS = 6 * 60 * 60;

/** Exactly one controller owns a workflow's scheduling and job results. */
export type ActionWorkflowController = "openship" | "github";

/** Additional workflow notifications; account-wide subscriptions still apply. */
export interface ActionWorkflowNotifications {
  channels: string[];
  events: Array<"failure" | "success" | "cancelled">;
}

/** Account IDs, rather than mutable names, own execution permissions. */
export interface ActionActorIdentity {
  provider: string;
  id: string;
  login: string;
}

export interface ActionAccessPolicy {
  version: 1;
  audience: "owner" | "selected" | "collaborators";
  owner: ActionActorIdentity;
  users: ActionActorIdentity[];
  approval: "required" | "automatic";
  forks: "deny" | "review";
}

export interface ActionRunAdmission {
  state: "blocked" | "approval_required" | "allowed";
  reason:
    | "policy_missing"
    | "identity_unavailable"
    | "actor_not_allowed"
    | "fork_disabled"
    | "destinations_changed"
    | "approval_required"
    | "allowed";
  /** Binds approval to the policy, destinations, commit and exact attempt. */
  key: string;
  workflowVersion: string;
  runnerIds: string[];
  runnerKeys: Record<string, string>;
}

/** Stable execution identity. Health probes and display-name edits do not
 * invalidate review; a different server, budget, image or resource policy does. */
export function actionRunnerAdmissionKey(runner: {
  serverId: string | null;
  cloudPoolId: string | null;
  cloudProfileId: string | null;
  enabled: boolean;
  config: ActionRunnerConfig;
}) {
  const c = runner.config;
  return JSON.stringify([
    runner.serverId,
    runner.cloudPoolId,
    runner.cloudProfileId,
    runner.enabled,
    c.mode,
    c.image,
    [...c.labels].sort(),
    c.maxParallel,
    c.cpu,
    c.memoryMb,
    c.allowDockerSocket,
    c.cloudDiskGb ?? null,
  ]);
}

const githubId = z.string().refine((value) => parseGitHubId(value) !== null);

/** Non-secret identity received from the official listener, before Worker starts. */
export const ActionGitHubAdmissionRequestSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  repository: z.string(),
  repositoryId: githubId,
  runId: githubId,
  attempt: z.int().positive(),
});
export type ActionGitHubAdmissionRequest = z.infer<typeof ActionGitHubAdmissionRequestSchema>;

/** Repository location selects workflow semantics, never the execution destination. */
export function inferActionWorkflowController(
  path = ".github/workflows/ci.yml",
  repository = true,
): ActionWorkflowController {
  return repository && path.startsWith(".github/workflows/") ? "github" : "openship";
}

export interface ActionGitHubRun {
  id: string;
  /** Older mirrors predate repository ID checks on admission retries. */
  repositoryId?: string;
  workflowId: string;
  url: string;
  status: string;
  conclusion: string | null;
  updatedAt: string;
  actor?: ActionActorIdentity | null;
  triggeringActor?: ActionActorIdentity | null;
}

export interface ActionGitHubJob {
  id: string;
  url: string;
  runnerId: string | null;
  runnerName: string | null;
  steps: Array<{
    number: number;
    name: string;
    status: string;
    conclusion: string | null;
    startedAt: string | null;
    finishedAt: string | null;
  }>;
}

export type ActionConclusion = "success" | "failure" | "cancelled" | "skipped" | "timed_out";
export type ActionStatus = "queued" | "waiting" | "running" | "cancelling" | ActionConclusion;
export const ACTIONS_TERMINAL_STATUSES: readonly ActionStatus[] = [
  "success",
  "failure",
  "cancelled",
  "skipped",
  "timed_out",
];
export function actionFinished(status: string): status is ActionConclusion {
  return (ACTIONS_TERMINAL_STATUSES as readonly string[]).includes(status);
}

export type ActionArchitecture = "x64" | "arm64";
export type ActionContainerPlatform = "linux/amd64" | "linux/arm64";

export interface ActionCapabilities {
  os: "linux" | "macos";
  architecture: ActionArchitecture;
  docker: boolean;
  /** Docker may run in a VM or on a different CPU from the connected host. */
  dockerArchitecture?: ActionArchitecture;
  /** Platforms verified on the Docker daemon, including working binfmt emulators. */
  dockerPlatforms?: ActionContainerPlatform[];
  git: boolean;
  node: boolean;
  /** OS image identity, never inferred from an arbitrary runner label. */
  distribution: string | null;
  version: string | null;
}

export interface ActionRunnerConfig {
  mode: "container" | "native";
  labels: string[];
  /** Required for container jobs. A runner image with Node and Git installed. */
  image: string | null;
  maxParallel: number;
  cpu: number;
  memoryMb: number;
  /** Persistent destinations only run code approved by their administrators. */
  allowDockerSocket: boolean;
  /** Temporary Cloud worker disk, configured by the operator. */
  cloudDiskGb?: number;
}

export interface ActionNeedsResult {
  result: ActionConclusion;
  outputs: Record<string, string>;
}

export interface ActionJobResult {
  conclusion: ActionConclusion;
  outputs: Record<string, string>;
  steps: Record<string, { outcome: string; conclusion: string }>;
  error?: string;
}

export interface ActionWorkerRequest {
  /** Official GitHub runner; workflow/job credentials come only from GitHub. */
  github?: {
    repository: string;
    name: string;
    token: string;
    labels: string[];
    downloadUrl: string;
    sha256: string;
    image: string;
    /** Older workers must reject this request instead of starting ungated. */
    requireAdmission: true;
  };
  version: typeof ACTIONS_PROTOCOL_VERSION;
  id: string;
  workflow: string;
  workflowPath: string;
  job: string;
  directory: string;
  eventName: string;
  event: Record<string, unknown>;
  actor: string;
  defaultBranch: string;
  matrix: Record<string, unknown>;
  strategy: Record<string, number | boolean>;
  needs: Record<string, ActionNeedsResult>;
  environment: Record<string, string>;
  secrets: Record<string, string>;
  variables: Record<string, string>;
  inputs: Record<string, string>;
  /** Preserve workflow_call boolean/number inputs in the expression context. */
  typedInputs?: Record<string, unknown>;
  platforms: Record<string, string>;
  timeoutSeconds: number;
  containerCpu: number;
  containerMemoryMb: number;
  /** The selected job platform, resolved from verified destination capabilities. */
  containerPlatform?: ActionContainerPlatform;
  dockerSocket: boolean;
}

export interface ActionWorkerEvent {
  version: typeof ACTIONS_PROTOCOL_VERSION;
  sequence: number;
  time: string;
  type: "started" | "log" | "result";
  message?: string;
  level?: string;
  step?: string;
  stepId?: string;
  stage?: string;
  stepResult?: string;
  jobResult?: string;
  result?: ActionJobResult;
}

export interface ActionJobDefinition {
  id: string;
  name: string;
  needs: string[];
  runsOn: unknown;
  /** A reusable workflow reference, resolved to immutable source before admission. */
  uses?: string;
  with?: Record<string, unknown>;
  secrets?: "inherit" | Record<string, unknown>;
  condition?: string | boolean;
  matrix?: unknown;
  failFast: unknown;
  maxParallel: unknown;
  timeoutMinutes: unknown;
  continueOnError: unknown;
  concurrency?: unknown;
  permissions?: unknown;
  environment?: unknown;
  requiresDocker: boolean;
}

export interface ActionWorkflowPlan {
  name: string;
  triggers: Record<string, unknown>;
  jobs: ActionJobDefinition[];
  concurrency?: unknown;
  permissions?: unknown;
}

export interface ActionJobSpec {
  jobId: string;
  name: string;
  matrix: Record<string, unknown>;
  strategy: Record<string, number | boolean>;
  labels: string[];
  needs: Record<string, ActionNeedsResult>;
  timeoutSeconds: number;
  continueOnError: boolean;
  failFast: boolean;
  maxParallel: number;
  concurrency: { group: string; cancelInProgress: boolean } | null;
  permissions: Record<string, "read" | "write">;
  requiresDocker: boolean;
  /** Called jobs share the root run's approval, artifacts, leases and limits. */
  scope?: ActionCallFrame[];
  call?: { sourceId: string; inputs: Record<string, unknown> };
  workflowConcurrency?: { group: string; cancelInProgress: boolean } | null;
}

export interface ActionCallFrame {
  jobId: string;
  sourceId: string;
  name: string;
  inputs: Record<string, unknown>;
  permissions: Record<string, "read" | "write">;
  /** Caller expression context for secret mappings; contains no secret values. */
  caller: {
    inputs: Record<string, unknown>;
    matrix: Record<string, unknown>;
    needs: Record<string, ActionNeedsResult>;
    strategy: Record<string, number | boolean>;
  };
  secrets: "inherit" | Record<string, unknown>;
}

export interface ActionWorkflowSnapshot {
  gitProvider?: string;
  modified?: boolean;
  owner: string | null;
  repo: string | null;
  path: string;
  sha: string;
  ref: string;
  source: string;
  plan: ActionWorkflowPlan;
  calls: Record<string, string>;
}
