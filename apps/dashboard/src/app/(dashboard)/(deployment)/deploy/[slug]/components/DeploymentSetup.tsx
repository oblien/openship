"use client";

import {
  deploymentDestinationReady,
  workerDestinationDefaults,
  workerDestinationIssue,
  WorkerDestinationNotice,
} from "./DeploymentDestinationPicker";
import { isProviderManagedRelease, isAwsReleaseRegion, projectDomainCapabilities, awsComposeRoutes, awsComposeRoutingIssue } from "@repo/core";
import { useSearchParams } from "next/navigation";
import React, { useCallback, useEffect, useRef, useState } from "react";
import type { ServerSelection } from "@/components/shared/ServerSelector";
import { ProjectNameCard, SetupColumns, SetupViewSwitch, type SetupView } from "./SetupLayout";
import { WizardSteps } from "@/components/ui/WizardSteps";
import type { ServerRuntimeSelection } from "./ServerRuntimePicker";
import { deploymentRoutingIssue } from "@/lib/deployment-dns";
import { DeploymentDomains } from "./DeploymentDomains";
import { RoutingDraftContext } from "@/components/domains/RoutingCustomDomain";
import { AwsComposeApproval, AwsComposeEstimate, ReleaseEstimate, useAwsComposeAccount, useReleasePricing } from "./ReleaseEstimate";
import { usePlatform } from "@/context/PlatformContext";
import { ComposeEnvironment } from "@/components/import-project/ComposeEnvironment";
import { ComposeRouting, duplicateComposeHosts } from "./ComposeRouting";
import { awsComposeConfigIssue, awsComposePlacementLocked } from "@/context/deployment/aws/compose";
import BuildSummary from "./BuildSummary";
import { ComposeChecklist } from "./ComposeChecklist";
import { ComposeChangeSummary } from "@/hooks/useComposeReview";
import WarningCallout from "@/components/shared/WarningCallout";
import { Icon as UiIcon, type IconName } from "@repo/ui/icons";
import { DeployActions } from "@/components/actions/DeployActions";
import { DeployGitHubChecks } from "@/components/import-project/DeployGitHubChecks";
import ProjectSettings from "@/components/import-project/ProjectSettings";
import BuildSettings from "@/components/import-project/BuildSettings";
import DockerSettings from "@/components/import-project/DockerSettings";
import ComposeServices from "@/components/import-project/ComposeServices";
import { ComposePathField } from "@/components/import-project/ComposePathField";
import { ConfigDiagnostics } from "@/components/import-project/ConfigDiagnostics";
import { ComposeUnsupportedNotice } from "@/components/import-project/ComposeUnsupportedNotice";
import EnvironmentVariables from "@/components/import-project/EnvironmentVariables";
import { EnvironmentDraftContext } from "@/components/import-project/EnvironmentTextEditor";
import MonorepoApps from "@/components/import-project/MonorepoApps";
import RoutingSection from "@/components/import-project/RoutingSection";
import ReadinessSection from "@/components/project-settings/ReadinessSection";
import Sidebar from "./Sidebar";
import DeployTargetStep, { DeployTargetSummary } from "./DeployTargetStep";
import { RollbackBackupPanel } from "./RollbackBackupPanel";
import { useDeployment } from "@/context/DeploymentContext";
import { usesServiceDeployment, workloadOf } from "@/context/deployment/types";
import { PageContainer } from "@/components/ui/PageContainer";
import { SkeletonBlock, SkeletonRegion } from "@/components/ui/Skeleton";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { interpolate, useI18n } from "@/components/i18n-provider";

const ProjectName: React.FC = () => {
    const { config, updateConfig } = useDeployment();
    return (
        <ProjectNameCard>
            <Input
                id="deploy-project-name"
                variant="filled"
                type="text"
                value={config.projectName}
                onChange={(e) => updateConfig({ projectName: e.target.value })}
                placeholder="my-awesome-project"
            />
        </ProjectNameCard>
    );
};

export type SetupStep = "destination" | "configuration" | "routing" | "environment" | "review";

interface DeploymentSetupProps {
    view: SetupView;
    onViewChange: (next: SetupView) => void;
    serverSelection: ServerSelection;
    runtimeSelection: ServerRuntimeSelection;
    reviewDestination?: ServerSelection;
    projectId?: string;
    configureFirst: boolean;
}

function usePendingEditors() {
    const [editors, setEditors] = useState<ReadonlySet<string>>(() => new Set());
    const report = useCallback((id: string, pending: boolean) => {
        setEditors(previous => {
            if (previous.has(id) === pending) return previous;
            const next = new Set(previous);
            if (pending) next.add(id);
            else next.delete(id);
            return next;
        });
    }, []);
    return [editors.size, report] as const;
}

function AwsRouteNotice() {
    const { config } = useDeployment();
    const live = config.activeAwsRoutes;
    if (!live?.length) return null;
    const next = awsComposeRoutes(config.awsRelease?.compose);
    if (!next.length) return <WarningCallout title="This deployment will take the project offline"
        description="All services will be private. AWS will remove the public address and load balancer. OpenShip will remove its matching DNS records. Remove any records you set up manually." />;
    const removed = live.flatMap(route => route.hostnames ?? [])
        .filter(host => !next.some(route => route.hostnames?.includes(host)));
    if (removed.length) return <WarningCallout title="These hostnames will use the shared routes"
        description={removed.join(", ") + " will still point to this distribution. Check the root service before deploying."} />;
    return null;
}

export function DeploymentSetup({
    serverSelection, runtimeSelection, reviewDestination, projectId, configureFirst, view, onViewChange,
}: DeploymentSetupProps) {
    const { t } = useI18n();
    const { config, updateConfig, state, isRescanning } = useDeployment();
    const managed = isProviderManagedRelease(config);
    const destination = config.deployTarget === "aws" ? config.awsRelease : undefined;
    const domains = projectDomainCapabilities(config);
    const search = useSearchParams();
    const configOnly = search.get("mode") === "config" && !!config.projectId;
    const [pendingRoutes, reportRoute] = usePendingEditors();
    const { baseDomain, selfHosted, deployMode } = usePlatform();
    const workerIssue = workerDestinationIssue(config, selfHosted);
    useEffect(() => {
      const defaults = workerDestinationDefaults(config, selfHosted);
      if (defaults) updateConfig(defaults);
    }, [config, selfHosted, updateConfig]);
    const compose = destination?.kind === "compose";
    const placementLocked = awsComposePlacementLocked(config);
    const isServiceDeployment = usesServiceDeployment(config);
    const configIssue = awsComposeConfigIssue(config);
    const routingIssue = compose && destination.compose ? awsComposeRoutingIssue(destination.compose) : undefined;
    const composeIssue = configIssue ?? routingIssue;
    const duplicates = isServiceDeployment && !compose ? duplicateComposeHosts(config, baseDomain) : [];
    const hostnameIssue = !configOnly && deploymentRoutingIssue(config);
    const invalidHostname = !!routingIssue || !!duplicates.length || !!hostnameIssue || (!configOnly && pendingRoutes > 0);
    // Compose uses the same x86 CodeBuild catalog as static sites. The stack
    // estimate uses its own service and request meters.
    const buildKind = destination?.kind === "compose"
        ? config.services.some(service => service.build) ? "static" : undefined
        : destination?.kind;
    const pricing = useReleasePricing(destination && isAwsReleaseRegion(destination.region) ? "aws" : undefined, buildKind, destination?.region);
    // The scoped pricing hook invalidates the previous quote synchronously when
    // the provider, environment or region changes.
    const buildMinuteUsd = compose && buildKind === "static"
        ? pricing.data?.machines.find(machine => machine.id === (destination.buildSize ?? "small"))?.perMinute ?? undefined
        : undefined;
    const startRouting = compose && !!config.projectId && search.get("step") === "routing";
    const [requestedStep, setStep] = useState<SetupStep>(startRouting ? "routing" : configureFirst ? "configuration" : "destination");
    const focusService = search.get("service");
    const initialService = useRef(focusService);
    useEffect(() => {
        if (!compose || !initialService.current) return;
        const step = startRouting ? "routing" : "configuration";
        const section = Array.from(document.querySelectorAll<HTMLElement>(`[data-setup-step="${step}"] [data-compose-service]`))
            .find(node => !node.closest("[hidden]") && node.dataset.composeService === initialService.current);
        if (!section) return;
        initialService.current = null;
        section.scrollIntoView?.({ block: "center" });
        section.querySelector<HTMLElement>("button:not(:disabled), input:not(:disabled)")?.focus({ preventScroll: true });
    }, [compose, startRouting]);
    const [editingDestination, setEditingDestination] = useState(false);
    const [hasOpenedForm, setHasOpenedForm] = useState(startRouting || configureFirst || view === "full");
    const [destinationPending, setDestinationPending] = useState(false);
    const [pendingEditors, reportEditor] = usePendingEditors();
    const heading = useRef<HTMLHeadingElement>(null);
    const guided = view === "guided";
    const isMonorepoFlow = config.projectType === "monorepo";
    const projectEnvironment = !isServiceDeployment && !(isMonorepoFlow && config.serviceDeploymentMode !== "single");
    const isSingleAppFlow = config.projectType === "app" || (config.projectType === "services" && !isServiceDeployment);
    const count = config.envVars.filter(variable => variable.key.trim()).length;
    const variableCopy = t.importProject.counts;
    const configuration = {
        id: "configuration" as const,
        icon: "sliders" as const,
        label: t.deploy.setup.configuration,
        detail: config.branch,
        fields: <>
            {config.composeChanges && Object.values(config.composeChanges).some(names => names.length > 0) && (
                <WarningCallout title={t.projects.redeploy.composeReview.title}
                    description={t.projects.redeploy.composeReview.reviewHint}>
                    <div className="mt-3"><ComposeChangeSummary changes={config.composeChanges} /></div>
                </WarningCallout>
            )}
            <ConfigDiagnostics />
            <ComposeUnsupportedNotice />
            {config.projectType === "app" && <><ProjectSettings /><BuildSettings allowWorker={!managed} /></>}
            {config.projectType === "docker" && <DockerSettings />}
            {config.projectType === "services" && <ComposeServices />}
            {configIssue && <p className="text-sm text-danger" role="alert">{configIssue}</p>}
            {isMonorepoFlow && <MonorepoApps />}
            {!config.savedImagesOnly && <ComposePathField />}
            {!managed && <ReadinessSection value={config.readiness} onChange={next => updateConfig({ readiness: next ?? null })} />}
            {!serverSelection.loading && (serverSelection.ready || config.serverId) &&
                (config.deployTarget === "server" || config.deployTarget === "cloud") && (
                <RollbackBackupPanel key={projectId} projectId={projectId}
                    artifactKind={workloadOf(config.options) === "static" && !isServiceDeployment ? "files" : "image"} />
            )}
            <DeployActions />
            <DeployGitHubChecks />
        </>,
    };
    const steps: {
        id: SetupStep;
        label: string;
        icon: IconName;
        detail?: string;
        fields?: React.ReactNode;
    }[] = [
        {
            id: "destination", label: t.billing.workspaces.destination, icon: "server",
            detail: [config.projectName, config.deployTarget === "aws" ? "AWS" : config.deployTarget === "cloudflare" ? "Cloudflare" : serverSelection.selected?.name ?? config.serverName].filter(Boolean).join(" · "),
        },
        configuration,
    ];
    if (isServiceDeployment || domains.customDomains || domains.routing) steps.push({
        id: "routing", label: t.importProject.routingSection.title, icon: "route",
        fields: <>
            {isServiceDeployment
                ? <ComposeRouting configOnly={configOnly} />
                : <DeploymentDomains hosted={domains.hosting === "provider"} configOnly={configOnly} />}
            {compose && <AwsRouteNotice />}
            {routingIssue && <p className="text-sm text-danger" role="alert">{routingIssue}</p>}
            {!!duplicates.length && <WarningCallout title={t.importProject.composeServices.domain.duplicateTitle}
                description={t.importProject.composeServices.domain.duplicateDescription + " " + duplicates.join(", ")} />}
            {hostnameIssue === "limit" && <p className="text-sm text-danger" role="alert">Use at most 100 custom domains.</p>}
            {domains.routing && (config.projectType === "app" || isMonorepoFlow) && <RoutingSection />}
        </>,
    });
    if (isServiceDeployment || projectEnvironment) steps.push({
        id: "environment", label: t.deploy.checklist.environment, icon: "key",
        detail: isServiceDeployment ? undefined : interpolate(count === 1 ? variableCopy.variableOne : variableCopy.variableOther, { count: String(count) }),
        fields: isServiceDeployment ? <ComposeEnvironment /> : <EnvironmentVariables showPhase collapsible={!guided} />,
    });
    steps.push({ id: "review", label: t.deploy.setup.review, icon: "list-check" });

    // Keep the current step across rescans whenever the new source supports it.
    const active = steps.find(item => item.id === requestedStep) ?? configuration;
    const index = steps.indexOf(active);
    const targetOpen = guided ? active.id === "destination" : editingDestination;
    const busy = isRescanning || state.isDeploying || pendingEditors > 0;
    const plan = compose && !composeIssue ? destination.compose : undefined;
    const account = useAwsComposeAccount(hasOpenedForm && plan ? destination?.credentialId : undefined);
    const confirmPlan = (confirmed: boolean) => {
        if (!destination || !plan) return;
        updateConfig({ awsRelease: { ...destination, compose: { ...plan, confirmed } } });
    };
    const destinationReady =
      deploymentDestinationReady(config, serverSelection.ready, selfHosted) &&
      (!compose || (!!account.data && plan?.confirmed === true));
    const goTo = (step: SetupStep) => {
        if (pendingEditors > 0) return;
        if (step !== "destination") setHasOpenedForm(true);
        setStep(step);
    };
    const changeView = (next: SetupView) => {
        if (next === view) return;
        if (next === "full") setHasOpenedForm(true);
        if (editingDestination) goTo("destination");
        setEditingDestination(false);
        onViewChange(next);
    };
    const openDestination = () => {
        if (pendingEditors > 0) return;
        if (guided) goTo("destination");
        else setEditingDestination(true);
    };
    const headingKey = guided ? active.id : targetOpen ? "edit-destination" : "full";
    const previousHeading = useRef(headingKey);
    useEffect(() => {
        if (headingKey !== previousHeading.current) heading.current?.focus();
        previousHeading.current = headingKey;
    }, [headingKey]);

    const sidebarHeader = (
        <>
            <SetupViewSwitch view={view} onChange={changeView} disabled={busy || destinationPending} />
            {guided && (
                <div className="rounded-2xl bg-card">
                    <WizardSteps label={t.deploy.setup.title} steps={steps}
                        current={index} disabled={busy} reserveSummarySpace
                        summaries={steps.map((item, i) => i < index ? item.detail ?? null : null)}
                        onBackTo={i => goTo(steps[i].id)} />
                </div>
            )}
        </>
    );
    const targetSummary = (
        <DeployTargetSummary
          deployMode={deployMode}
            variant={guided ? "review" : "inline"}
            deployTarget={config.deployTarget}
            buildStrategy={config.buildStrategy}
            awsRelease={config.awsRelease}
            cloudflareRelease={config.cloudflareRelease}
            showBuildStrategy={isSingleAppFlow}
            cloudResourceTier={config.cloudResourceTier}
            cloudStaticHosting={config.cloudStaticHosting ?? "pages"}
            hasServer={workloadOf(config.options) !== "static"}
            runtimeMode={config.runtimeMode}
            isServices={isServiceDeployment}
            rollbackWindow={config.rollbackWindow}
            rollbackStrategy={config.rollbackStrategy}
            serverName={serverSelection.selected?.name || config.serverName || (
                serverSelection.readOnly && config.serverId ? t.billing.workspaces.singular
                    : serverSelection.automaticCloud ? t.deploy.summary.targetCloud
                    : t.widgets.shared.serverSelector.selectServer
            )}
            onEdit={openDestination}
            editLabel={reviewDestination ? t.billing.workspaces.choose : undefined}
        />
    );

    const summary = workerIssue ? (
      <WorkerDestinationNotice issue={workerIssue} onChange={updateConfig} />
    ) : !managed && serverSelection.loading && !config.serverName ? (
      <SkeletonRegion label={t.widgets.shared.serverSelector.loadingServers}>
        <SkeletonBlock className="h-12 rounded-xl" />
      </SkeletonRegion>
    ) : (
      targetSummary
    );

    return (
      <PageContainer className="@container/setup">
        <h1 ref={heading} tabIndex={-1} className="sr-only">
          {guided
            ? active.label
            : targetOpen
              ? t.billing.workspaces.destination
              : t.deploy.setup.title}
        </h1>

        {targetOpen && (
          <DeployTargetStep
            pricing={pricing}
            serverSelection={serverSelection}
            runtimeSelection={runtimeSelection}
            guided={guided}
            sidebarHeader={sidebarHeader}
            onPendingChange={setDestinationPending}
            onContinue={() => {
              goTo("configuration");
              setEditingDestination(false);
            }}
            onBack={guided ? undefined : () => setEditingDestination(false)}
          >
            <ProjectName />
          </DeployTargetStep>
        )}

        {hasOpenedForm && (
          <div hidden={targetOpen}>
            <SetupColumns>
              <div className="min-w-0 space-y-5">
                {!guided && !targetOpen && <ProjectName />}
                {!guided && summary}
                {guided && active.id === "review" && (
                  <BuildSummary destination={summary} showBuildLocation={!isSingleAppFlow} />
                )}
                {!workerIssue && !managed && serverSelection.error && (
                  <p role="alert" className="text-sm text-danger">
                    {serverSelection.error}
                  </p>
                )}
                <EnvironmentDraftContext.Provider value={reportEditor}>
                  <RoutingDraftContext.Provider value={reportRoute}>
                    {steps.map(
                      ({ id, fields }) =>
                        fields && (
                          <div
                            key={id}
                            data-setup-step={id}
                            hidden={guided && active.id !== id}
                            className="space-y-5"
                          >
                            {fields}
                          </div>
                        ),
                    )}
                  </RoutingDraftContext.Provider>
                </EnvironmentDraftContext.Provider>
                {isServiceDeployment && !managed && (!guided || active.id === "review") && (
                  <ComposeChecklist />
                )}
                {destination && (
                  <div hidden={guided && active.id !== "review"}>
                    {guided && compose && <AwsRouteNotice />}
                    {compose ? (
                      plan && (
                        <AwsComposeEstimate
                          destination={destination}
                          plan={plan}
                          account={account.data}
                          buildsImages={!!buildKind}
                          buildMinuteUsd={buildMinuteUsd}
                          locked={placementLocked}
                          onChooseServer={config.projectId ? undefined : openDestination}
                          onResetApproval={() => confirmPlan(false)}
                        />
                      )
                    ) : (
                      <ReleaseEstimate
                        pricing={pricing}
                        pageCache={destination.pageCache === true}
                        region={destination.region}
                        machine={destination.buildSize ?? "small"}
                      />
                    )}
                  </div>
                )}
              </div>
              <Sidebar
                destinationReady={destinationReady && !invalidHostname && pendingEditors === 0}
                reviewDestination={guided ? undefined : reviewDestination}
                step={guided ? active.id : undefined}
                sidebarHeader={targetOpen ? undefined : sidebarHeader}
                approval={
                  plan && (
                    <AwsComposeApproval
                      account={account}
                      intent={placementLocked ? "update" : configOnly ? "save" : "create"}
                      confirmed={plan.confirmed}
                      onConfirm={confirmPlan}
                    />
                  )
                }
                onReviewServices={guided ? () => goTo("configuration") : undefined}
                navigation={
                  guided &&
                  !targetOpen && (
                    <>
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => goTo(steps[index - 1].id)}
                      >
                        <UiIcon name="arrow-left" className="size-4 rtl:rotate-180" />
                        {t.deploy.targetStep.back}
                      </Button>
                      {index < steps.length - 1 && (
                        <Button
                          type="button"
                          className="flex-1"
                          disabled={
                            busy ||
                            (active.id === "configuration" && !!configIssue) ||
                            (active.id === "routing" && invalidHostname)
                          }
                          onClick={() => goTo(steps[index + 1].id)}
                        >
                          {t.settings.common.next}
                          <UiIcon name="arrow-right" className="size-4 rtl:rotate-180" />
                        </Button>
                      )}
                    </>
                  )
                }
              />
            </SetupColumns>
          </div>
        )}
      </PageContainer>
    );
}
