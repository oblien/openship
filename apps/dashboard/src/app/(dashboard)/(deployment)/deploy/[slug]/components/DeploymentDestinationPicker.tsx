"use client";

import Link from "next/link";
import {
  cloudflareFrameworkIssue,
  awsDestinationReady,
  managedHostingKind,
  validNodeReleaseEntry,
  gitProviderDefinition,
  supportsAwsBuildMachine,
  CLOUD_ACCOUNTS,
  type CloudAccountProvider,
} from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import { ProviderChoiceCards } from "@/components/shared/ProviderChoiceCards";
import {
  usesServiceDeployment,
  workerBuildIssue,
  workloadOf,
  type DeploymentConfig,
} from "@/context/deployment/types";
import { awsComposeDestination } from "@/components/import-project/deploy-target-label";
import { awsComposeDefaults } from "@/context/deployment/aws/compose";
import type { Dictionary } from "@/i18n";

import {
  pendingWorkerChange,
  staleWorkerPreview,
  workerSecretConflicts,
} from "@/context/deployment/worker-changes";
import { workerReview } from "./worker-review";

interface DestinationOption {
  id: "server" | CloudAccountProvider;
  label: string;
  description: string;
  settings: Partial<DeploymentConfig>;
}

function supportsCheckout(config: DeploymentConfig) {
  return (
    !config.localPath &&
    !config.uploadSessionId &&
    !config.isApp &&
    gitProviderDefinition(config.gitProvider)?.capabilities.buildCheckout
  );
}

export function workerDestinationIssue(config: DeploymentConfig, selfHosted: boolean) {
  if (config.framework !== "cloudflare-worker") return;
  if (!selfHosted) return "requiresSelfHosting";
  const issue = workerBuildIssue(config);
  if (issue) return issue;
  if (
    config.projectType !== "app" ||
    !managedHostingKind(config.framework, workloadOf(config.options))
  )
    return "requiresApp";
}

export function WorkerDestinationNotice({
  issue,
  onChange,
}: {
  issue: NonNullable<ReturnType<typeof workerDestinationIssue>>;
  onChange: (settings: Partial<DeploymentConfig>) => void;
}) {
  const { t } = useI18n();
  const clear =
    issue === "noRoles"
      ? { roles: [] }
      : issue === "noReleaseCommands"
        ? { releaseCommands: [] }
        : undefined;
  return (
    <p role="alert" className="text-sm text-muted-foreground">
      {t.deploy.workerPlan[issue]}{" "}
      {clear ? (
        <button type="button" className="text-foreground underline" onClick={() => onChange(clear)}>
          {t.deploy.workerPlan.removeFromDraft}
        </button>
      ) : (
        <Link href="/library" className="text-foreground underline">
          {t.deploy.workerPlan.chooseSource}
        </Link>
      )}
    </p>
  );
}

export function deploymentDestinationReady(
  config: DeploymentConfig,
  serverReady: boolean,
  selfHosted: boolean,
) {
  if (
    config.framework === "cloudflare-worker" &&
    (config.deployTarget !== "cloudflare" || workerDestinationIssue(config, selfHosted))
  )
    return false;
  if (config.deployTarget === "aws") {
    const release = config.awsRelease;
    if (release?.kind === "compose")
      return (
        usesServiceDeployment(config) && !!release.credentialId && supportsAwsBuildMachine(release)
      );
    return config.projectType === "app" && awsDestinationReady(release);
  }
  if (config.deployTarget === "cloudflare") {
    const release = config.cloudflareRelease;
    if (
      config.framework === "cloudflare-worker" &&
      (staleWorkerPreview(config) ||
        workerSecretConflicts(config).length ||
        pendingWorkerChange(config)?.approved === false)
    )
      return false;
    if (!release || cloudflareFrameworkIssue(release, config.framework)) return false;
    if (
      config.framework === "cloudflare-worker" &&
      workerReview(config.workerPlan, release.wranglerEnv, release.storage, release.events).blocked
    )
      return false;
    return (
      config.projectType === "app" &&
      !!release?.credentialId &&
      release.kind === managedHostingKind(config.framework, workloadOf(config.options)) &&
      (release.kind === "static" || validNodeReleaseEntry(release.entrypoint))
    );
  }
  return (config.deployTarget === "cluster" && !!config.projectId) || serverReady;
}

function destinationOptions(config: DeploymentConfig, selfHosted: boolean, t: Dictionary): DestinationOption[] {
  const copy = t.deploy.targetStep.options;
  const options: DestinationOption[] = [{
    id: "server",
    label: t.widgets.shared.serverSelector.serverLabel,
    description: copy.serverHosting,
    settings: { deployTarget: selfHosted && !(config.uploadSessionId && config.workspaceId) ? "server" : "cloud" },
  }];

  // A provider belongs here when it can publish this source and workload.
  // VM provisioning and DNS connections alone do not provide a release target.
  const kind = managedHostingKind(config.framework, workloadOf(config.options));
  const checkout = supportsCheckout(config);
  const imagesOnly = config.services.every(service => service.image && !service.build && !service.advanced?.build);
  if (usesServiceDeployment(config) && config.services.length && (checkout || imagesOnly)) {
    options.push({
      id: "aws",
      label: CLOUD_ACCOUNTS.aws.label,
      description: awsComposeDestination,
      settings: {
        deployTarget: "aws",
        // Keep a locked upload's placement if the operator returns to the server.
        ...(!config.uploadSessionId && { serverId: undefined, workspaceId: undefined, serverName: undefined }),
        awsRelease: { kind: "compose", region: "us-east-1", credentialId: "", compose: awsComposeDefaults(config.services) },
      },
    });
  } else if (checkout && kind && config.projectType === "app") {
    options.push({
      id: "aws",
      label: CLOUD_ACCOUNTS.aws.label,
      description: kind === "static" ? copy.awsStaticHosting : copy.awsNodeHosting,
      settings: {
        deployTarget: "aws", serverId: undefined, workspaceId: undefined, serverName: undefined,
        awsRelease: { kind, region: "us-east-1", credentialId: "" },
      },
    });
    if (selfHosted) options.push({
      id: "cloudflare",
      label: CLOUD_ACCOUNTS.cloudflare.label,
      description: CLOUD_ACCOUNTS.cloudflare.hosting[kind],
      settings: {
        deployTarget: "cloudflare", serverId: undefined, workspaceId: undefined, serverName: undefined,
        cloudflareRelease: { kind, credentialId: "" },
      },
    });
  }
  return options;
}

function destinationSettings(settings: Partial<DeploymentConfig>): Partial<DeploymentConfig> {
  return {
    awsRelease: undefined,
    cloudflareRelease: undefined,
    hostingRoutes: undefined,
    composeDomainDrafts: undefined,
    hostingHostname: undefined,
    hostingDnsCredentialId: undefined,
    hostingDnsReplacement: undefined,
    ...settings,
  };
}

// Both setup views use this default. Never reset a selected account or modify
// the destination of an existing project.
export function workerDestinationDefaults(config: DeploymentConfig, selfHosted: boolean) {
  if (
    config.projectId ||
    config.framework !== "cloudflare-worker" ||
    workerDestinationIssue(config, selfHosted) ||
    (config.deployTarget === "cloudflare" && config.cloudflareRelease?.kind === "node")
  )
    return;
  return destinationSettings({
    deployTarget: "cloudflare",
    serverId: undefined,
    workspaceId: undefined,
    serverName: undefined,
    cloudflareRelease: { kind: "node", credentialId: "" },
  });
}

export function DeploymentDestinationPicker({ config, selfHosted, onChange }: {
  config: DeploymentConfig;
  selfHosted: boolean;
  onChange: (settings: Partial<DeploymentConfig>) => void;
}) {
  const { t } = useI18n();
  if (config.framework === "cloudflare-worker") {
    const issue = workerDestinationIssue(config, selfHosted);
    return issue ? <WorkerDestinationNotice issue={issue} onChange={onChange} /> : null;
  }
  if (config.projectId) return null;
  const options = destinationOptions(config, selfHosted, t);
  if (options.length < 2 && config.deployTarget !== "aws" && config.deployTarget !== "cloudflare") return null;

  const selected = config.deployTarget === "aws" || config.deployTarget === "cloudflare" ? config.deployTarget : "server";
  return (
    <div className="border-b border-border/50 pb-4">
      <ProviderChoiceCards
        label={t.billing.workspaces.destination}
        descriptionClassName="line-clamp-2"
        value={selected}
        options={options.map(option => ({
          ...option,
          icon: option.id === "server"
            ? <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-xl bg-muted"><Icon name="server" className="size-5" /></span>
            : <InfrastructureProviderLogo providerId={option.id} large className="size-10" />,
        }))}
        onChange={id => {
          const option = options.find(option => option.id === id);
          if (option) onChange(destinationSettings(option.settings));
        }}
      />
    </div>
  );
}
