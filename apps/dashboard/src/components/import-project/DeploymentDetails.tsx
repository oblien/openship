"use client";

import { isProviderManagedRelease } from "@repo/core";
import { memo, type ReactNode } from "react";
import { Icon as UiIcon, type IconName } from "@repo/ui/icons";
import { useDeployment } from "@/context/DeploymentContext";
import { composeServiceTally, usesServiceDeployment } from "@/context/deployment/types";
import { useBuildElapsedMs, useDeploymentElapsedMs } from "@/context/deployment/useBuildElapsedMs";
import { usePlatform } from "@/context/PlatformContext";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { awsComposeDestination, awsComposeLabel, describeBuildStrategy } from "./deploy-target-label";
import { DeployTargetValue } from "./DeployTargetValue";
import { getDeploymentSites } from "./deployment-sites";
import { AwsComposeResourceButton } from "./aws/AwsComposeResourceButton";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import { DeploymentConfigurationAction } from "./DeploymentActions";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";

function DetailRow({
  icon,
  label,
  children,
}: {
  icon: IconName;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-4 text-sm">
      <dt className="inline-flex shrink-0 items-center gap-2 text-muted-foreground">
        <UiIcon name={icon} className="size-4" aria-hidden />
        {label}
      </dt>
      <dd className="min-w-0 break-words text-end text-foreground">{children}</dd>
    </div>
  );
}

function duration(ms: number | null) {
  if (ms === null) return "—";
  if (ms > 0 && ms < 1000) return "<1s";
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

const DeploymentTimes = memo(function DeploymentTimes() {
  const { state, config } = useDeployment();
  const { t } = useI18n();
  const copy = t.importProject.deploymentProcessing;
  const elapsed = useDeploymentElapsedMs(state);
  const build = useBuildElapsedMs(state);
  const phases = state.phaseDurations;
  const rows = [
    [copy.builderSetupPhase, phases.builderSetup],
    [copy.queuePhase, phases.jobQueue],
    [copy.workerPhase, phases.workerProvision],
    [copy.checkoutPhase, phases.sourceCheckout],
    [copy.installPhase, phases.installCommand ?? phases.install],
    [copy.commandPhase, phases.buildCommand ?? (isProviderManagedRelease(config) ? undefined : phases.build)],
    [copy.uploadPhase, phases.artifactUpload],
    [copy.publishPhase, phases.deploy],
    [copy.certificatePhase, phases.certificate],
    [copy.releaseStorePhase, phases.edgeCache],
    [copy.edgePhase, phases.edgePublish],
  ] as const;
  const totalTime = (
    <span className="inline-flex items-center gap-2">
      <UiIcon name="clock" className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="text-muted-foreground">{copy.totalTime}</span>
      <span className="font-medium tabular-nums text-foreground">{duration(elapsed)}</span>
    </span>
  );
  const buildTime = (
    <span className="inline-flex items-baseline gap-1.5 text-xs text-muted-foreground">
      <span>{copy.detailBuildTime}</span>
      <span className="tabular-nums">{duration(build)}</span>
    </span>
  );
  return (
    <div className="text-sm">
      <dt className="sr-only">{copy.phaseTimes}</dt>
      <dd>
        {rows.some(([, ms]) => ms != null) ? (
          <details>
            <DisclosureSummary className="py-0" valueLabel={buildTime}>{totalTime}</DisclosureSummary>
            <dl className="mt-2 space-y-1.5 rounded-xl bg-muted/40 px-3 py-2">
              {rows.map(([label, ms]) => ms != null && (
                <div key={label} className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="tabular-nums">{duration(ms)}</dd>
                </div>
              ))}
            </dl>
          </details>
        ) : (
          <div className="flex items-center justify-between gap-2">{totalTime}{buildTime}</div>
        )}
      </dd>
    </div>
  );
});

/** One details layout for single-service and Compose deployments. */
function DeploymentDetails() {
  const { state, config, deploymentStatus } = useDeployment();
  const { baseDomain, deployMode } = usePlatform();
  const { t } = useI18n();
  const copy = t.importProject.deploymentProcessing;
  const serviceDeployment = usesServiceDeployment(config);
  const tally = t.importProject.composeServiceTally;
  const { running, built, building, failed } = composeServiceTally(state.serviceStatuses);
  const total = Math.max(config.services.length, state.serviceStatuses.length);
  const managed = isProviderManagedRelease(config);
  const compose = config.awsRelease?.kind === "compose" ? config.awsRelease.compose : undefined;
  const sites = compose ? [] : getDeploymentSites(config, state.serviceStatuses, baseDomain, state.publishedUrl);
  const canConfigure =
    ["ready", "failed", "cancelled"].includes(deploymentStatus) &&
    !state.cancellationPending &&
    !!(state.projectId || config.projectId);

  return (
    <section aria-label={copy.detailsTitle} className="rounded-2xl bg-card p-5">
      <h2 className="text-sm font-semibold text-foreground">{copy.detailsTitle}</h2>
      <dl className={compose ? "mt-4 space-y-3" : "mt-5 space-y-4"}>
        {compose ? (
          <div>
            <dt className="sr-only">{t.importProject.composeSidebar.rowTarget}</dt>
            <dd className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="inline-flex items-center gap-2" title={awsComposeDestination}>
                <InfrastructureProviderLogo providerId="aws" className="size-5" />
                {awsComposeLabel}
              </span>
              <span className="text-xs text-muted-foreground">
                <span className="sr-only">{t.servers.providerPicker.region} </span>
                <bdi>{config.awsRelease?.region}</bdi>
              </span>
            </dd>
          </div>
        ) : (
          <DetailRow
            icon={managed || config.deployTarget === "cloud" ? "cloud" : "server"}
            label={managed ? t.importProject.composeSidebar.rowTarget : copy.detailInstance}
          >
            <DeployTargetValue config={config} />
          </DetailRow>
        )}
        {!compose && config.deployTarget === "aws" && config.awsRelease?.region && (
          <DetailRow icon="globe" label={t.servers.providerPicker.region}>
            {config.awsRelease.region}
          </DetailRow>
        )}
        <DetailRow icon="wrench" label={copy.detailBuild}>
          {compose && !config.services.some(service => service.build) ? "Prebuilt images" : describeBuildStrategy({ ...config, deployMode }, t)}
        </DetailRow>
        <DeploymentTimes />
        {compose ? null : serviceDeployment ? (
          <>
            {total > 0 && (
              <DetailRow icon="layers" label={t.importProject.composeSidebar.rowServices}>
                <span className="inline-block tabular-nums">
                  {running}/{total} {tally.running}
                  {built > 0 && (
                    <span className="ms-1">
                      {interpolate(tally.builtSuffix, { count: String(built) })}
                    </span>
                  )}
                  {building > 0 && (
                    <span className="ms-1">
                      {interpolate(tally.buildingSuffix, { count: String(building) })}
                    </span>
                  )}
                  {failed > 0 && (
                    <span className="ms-1 text-danger">
                      {interpolate(tally.failedSuffix, { count: String(failed) })}
                    </span>
                  )}
                </span>
              </DetailRow>
            )}
            <DetailRow icon="docker" label={t.importProject.composeSidebar.rowType}>
              Compose
            </DetailRow>
          </>
        ) : (
          <>
            <DetailRow icon="layers" label={copy.detailFramework}>
              {config.framework || "—"}
            </DetailRow>
            {(!managed || sites.length > 0) && (
              <DetailRow
                icon="globe"
                label={
                  managed
                    ? t.projectDetail.general.productionUrl.title
                    : sites.length > 1
                      ? copy.detailDomains
                      : copy.detailDomain
                }
              >
                {sites.length
                  ? sites.map((site) =>
                      site.url ? (
                        <a
                          key={site.hostname}
                          href={site.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={site.url}
                          className="block truncate hover:underline"
                        >
                          {site.hostname}
                        </a>
                      ) : (
                        <span key={site.hostname} className="block truncate" title={site.hostname}>
                          {site.hostname}
                        </span>
                      ),
                    )
                  : "—"}
              </DetailRow>
            )}
          </>
        )}
      </dl>
      {compose && (
        <AwsComposeResourceButton
          plan={compose}
          region={config.awsRelease?.region}
          publishedUrl={state.publishedUrl}
        />
      )}
      {canConfigure && (
        <div className="mt-5 border-t border-border/40 pt-3">
          <DeploymentConfigurationAction className="w-full justify-start" />
        </div>
      )}
    </section>
  );
}

export default memo(DeploymentDetails);
