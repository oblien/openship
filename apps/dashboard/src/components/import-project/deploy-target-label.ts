import { interpolate } from "@/components/i18n-provider";
import type { Dictionary } from "@/i18n";
import { CLOUD_ACCOUNTS, resolveWorkload, type AwsReleaseDestination, type CloudflareReleaseDestination, type WorkloadType } from "@repo/core";

export const awsComposeLabel = "Managed containers";
export const awsComposeDestination = `${awsComposeLabel} · ${CLOUD_ACCOUNTS.aws.hosting.compose}`;

/**
 * WHERE this deploy lands and WHERE it builds, as display strings.
 *
 * One resolver for both progress screens. The single-app view
 * (`DeploymentProcessing`) owned these inline and the compose view
 * (`ComposeSidebar`) showed neither — so a compose deploy never told the operator
 * which machine it was going to, which is the one fact a wizard-driven deploy
 * can't be inferred from anything else on the page. Shared rather than copied
 * because the two screens describe the SAME config object; two copies would let
 * "Server · box-1" and "Server" drift apart per screen.
 *
 * The value strings live under `importProject.deploymentProcessing` (where they
 * started); only the row LABELS are per-screen.
 */
export function describeBuildTarget(
  config: { deployTarget: string; serverName?: string; awsRelease?: AwsReleaseDestination; cloudflareRelease?: CloudflareReleaseDestination },
  t: Dictionary,
): string {
  const dp = t.importProject.deploymentProcessing;
  if (config.deployTarget === "aws") {
    if (config.awsRelease?.kind === "compose") return awsComposeDestination;
    return config.awsRelease ? CLOUD_ACCOUNTS.aws.hosting[config.awsRelease.kind] : CLOUD_ACCOUNTS.aws.label;
  }
  if (config.deployTarget === "cloudflare") {
    return config.cloudflareRelease ? CLOUD_ACCOUNTS.cloudflare.hosting[config.cloudflareRelease.kind] : CLOUD_ACCOUNTS.cloudflare.label;
  }
  if (config.deployTarget === "cloud") return dp.targetOpenshipCloud;
  if (config.deployTarget === "cluster") return "Server cluster";
  if (config.deployTarget === "server") {
    return config.serverName
      ? interpolate(dp.targetServerNamed, { name: config.serverName })
      : dp.targetServer;
  }
  if (config.deployTarget === "local") return dp.targetLocal;
  return "—";
}

interface BuildLocationConfig {
  deployMode?: string;
  deployTarget: string;
  buildStrategy: string;
  runtimeMode?: string;
  projectType?: string;
  serviceDeploymentMode?: string;
  options?: { workloadType?: WorkloadType | null; hasServer?: boolean | null };
}

/** Display the execution location, not the clone location. Remote Docker builds
 * use the target daemon; managed and cluster builds stay on their destinations.
 * Only a single bare app can build on this instance and transfer its output.
 * Static server apps build in Docker even though they are served as bare files.
 * See resolveBuildRuntimeModes in the deployment engine and #535 for local Docker.
 */
export function resolveBuildLocation(config: BuildLocationConfig): "local" | "target" {
  if (config.deployTarget === "local" || config.deployTarget === "cloudflare") return "local";
  if (
    config.deployMode === "desktop" ||
    config.deployTarget !== "server" ||
    config.buildStrategy !== "local" ||
    config.runtimeMode !== "bare"
  ) {
    return "target";
  }
  const buildsServices =
    (config.projectType === "services" || config.projectType === "monorepo") &&
    config.serviceDeploymentMode !== "single";
  if (
    config.projectType === "docker" ||
    buildsServices ||
    resolveWorkload(config.options?.workloadType, config.options?.hasServer) === "static"
  ) {
    return "target";
  }
  return "local";
}

/** Where the build runs (vs where it deploys, shown by the target above).
 *  Concise so it fits the narrow info column without truncating. */
export function describeBuildStrategy(config: BuildLocationConfig, t: Dictionary): string {
  const dp = t.importProject.deploymentProcessing;
  if (config.deployTarget === "aws") return "AWS CodeBuild";
  if (config.deployTarget === "cloudflare") return "OpenShip · Docker";
  if (resolveBuildLocation(config) === "local") return dp.strategyLocal;
  if (config.deployTarget === "cloud") return dp.strategyCloud;
  if (config.deployTarget === "cluster") return "Cluster build server";
  if (config.deployTarget === "server") return dp.strategyServer;
  return dp.strategyHost;
}
