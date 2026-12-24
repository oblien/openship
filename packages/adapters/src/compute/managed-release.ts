import type {
  DeploymentPhaseTiming,
  GitBuildCheckout,
  AwsBuildSize,
  HostingKind,
  WorkerPublicationProgress,
  AwsComposePlan,
} from "@repo/core";

export interface ManagedBuildInstructions {
  root: string;
  output: string;
  install: string;
  build: string;
  kind: HostingKind | "compose";
  buildCache?: boolean;
  pageCache?: boolean;
  buildSize?: AwsBuildSize;
  stack?: string;
  startCommand?: string;
  entrypoint?: string;
  wranglerEnv?: string;
  storage?: import("@repo/core").WorkerStorageBinding[];
  events?: import("@repo/core").WorkerEventApproval;
}

export type DomainMutation = <T>(write: () => Promise<T>) => Promise<T>;

export type SiteDomainChange = {
  hostnames: string[];
  revision: string;
  certificateRef?: string;
  /** Remove exactly one reviewed alias, preserving the rest of the distribution. */
  beforeDetach?: () => Promise<void>;
  /** Access to the provider hostname is independent of the distribution's DNS identity. */
  defaultAddress?: {
    enabled: boolean;
    primary?: string;
    compose?: {
      resource: string; revision: string; routes: import("@repo/core").AwsComposeRoute[];
    };
  };
  /** Recheck the active project immediately before committing a background domain change. */
  withMutation?: DomainMutation;
  validation?: {
    signal: AbortSignal;
    progress?: (message: string) => void | Promise<void>;
    measureCertificate?(durationMs: number): void;
    write: (hostname: string, name: string, value: string) => Promise<void>;
  };
};

export interface InitialSiteDomains {
  hostnames: string[];
  writeValidation(host: string, name: string, value: string): Promise<void>;
  onFailure(error: unknown): void;
  measureCertificate?(durationMs: number): void;
}

export interface ManagedPublication {
  /** Traffic is confirmed on this revision, but a separate setup step needs attention. */
  setupWarning?: string;
  versionId?: string;
  images?: Record<string, string>;
  private?: boolean;
  url: string;
  resource: string;
  revision: string;
}

export interface ManagedReleaseRequest {
  compose?: AwsComposePlan;
  releaseComposeDns?: (target: string, aliases: string[]) => Promise<void>;
  composeEnv?: Record<string, Record<string, string>>;
  projectId: string;
  deploymentId: string;
  port?: number;
  cacheSource?: readonly string[];
  checkout(signal: AbortSignal): Promise<GitBuildCheckout>;
  instructions: ManagedBuildInstructions;
  buildEnv: Record<string, string>;
  runtimeEnv: Record<string, string>;
  signal: AbortSignal;
  progress(message: string): void;
  publish(
    builtArtifact: (domains?: InitialSiteDomains) => Promise<ManagedPublication>,
  ): Promise<ManagedPublication>;
  /** Reserve domain ownership tags on first Worker upload, before any triggers run. */
  workerChange?: import("@repo/core").WorkerChange;
  workerDomainCount?: number;
  workerJournal?: {
    saved?: WorkerPublicationProgress;
    save(progress: WorkerPublicationProgress): Promise<void>;
  };
  previousBuildId?: string;
  /** Reattach to this deployment's accepted job. Never submit another build. */
  recovering?: boolean;
  buildCompleted?: boolean;
  onBuildTiming?(jobId: string, startedAt: string, durationMs: number | null): Promise<void>;
  onPhaseMeasured?(phase: DeploymentPhaseTiming["phase"], durationMs: number): void;
  saveBuildId(id: string): Promise<void>;
}
