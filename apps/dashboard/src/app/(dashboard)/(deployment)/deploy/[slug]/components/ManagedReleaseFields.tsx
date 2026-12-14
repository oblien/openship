"use client";

import { useEffect, useEffectEvent, useId, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { encodeRepoSlug } from "@/utils/repoSlug";
import { staleWorkerPreview, workerInputKey } from "@/context/deployment/worker-changes";
import { CLOUD_ACCOUNTS, cloudflareWorkersEnabled, managedReleaseTarget } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { accountOption } from "@/components/credentials/AccountIdentity";
import { CredentialForm } from "@/components/credentials/CredentialForm";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { Input } from "@/components/ui/input";
import { SkeletonBlock } from "@/components/ui/Skeleton";
import { useDeployment } from "@/context/DeploymentContext";
import { useWorkspaceConnections } from "@/hooks/use-workspace-connections";
import { integrationAccountHref, integrationSettingsHref } from "@/lib/integration-navigation";
import type { Credential } from "@/lib/api/credentials";
import EnvironmentVariables from "@/components/import-project/EnvironmentVariables";
import { WorkerChangeReview } from "./WorkerChangeReview";
import { WorkerLinkPicker } from "./WorkerLinkPicker";
import { workerReview } from "./worker-review";
import { WorkerCliPreview } from "./WorkerCliPreview";
import { WorkerResourceReview } from "./WorkerResourceReview";
import { AwsReleaseFields } from "./AwsReleaseFields";
import type { PricingState } from "./ReleaseEstimate";

export function ManagedReleaseFields({ pricing }: { pricing?: PricingState }) {
  const { config, updateConfig } = useDeployment();
  const { t } = useI18n();
  const copy = t.deploy.targetStep.options;
  const startupHelpId = useId();
  const connections = useWorkspaceConnections();
  const [connecting, setConnecting] = useState<Credential | "new">();
  const provider = managedReleaseTarget(config);
  const locked = !!config.projectId;
  const settings = useSearchParams().get("mode") === "config";
  const cloudflare = provider === "cloudflare";
  const value = cloudflare ? config.cloudflareRelease : config.awsRelease;
  const compose = config.awsRelease?.kind === "compose";
  const descriptor = provider && CLOUD_ACCOUNTS[provider];
  const schema = connections.data?.providers.find((item) => item.id === descriptor?.credential);
  const active = (connections.byProvider.get(descriptor?.credential ?? "") ?? []).filter(
    (item) =>
      item.status === "active" &&
      (!cloudflare ||
        item.publicFields?.authorization !== "oauth" ||
        cloudflareWorkersEnabled(item.publicFields)),
  );
  const accounts = active.filter((item) => compose
    ? item.publicFields?.administratorAccess === "on"
    : !cloudflare || cloudflareWorkersEnabled(item.publicFields ?? {}));
  const blocked = compose ? active.filter(item => !accounts.includes(item)) : [];
  const firstId = accounts[0]?.id;
  const currentId = accounts.find((item) => item.id === value?.credentialId)?.id;

  function selectAccount(credentialId: string) {
    if (cloudflare && config.cloudflareRelease) {
      updateConfig({
        cloudflareRelease: {
          ...config.cloudflareRelease,
          credentialId,
          linkedWorker: undefined,
          storage: undefined,
          events: undefined,
        },
        hostingRoutes: undefined,
        composeDomainDrafts: undefined,
        hostingHostname: undefined,
        hostingDnsCredentialId: undefined,
        hostingDnsReplacement: undefined,
      });
    } else if (config.awsRelease) {
      updateConfig({ awsRelease: { ...config.awsRelease, credentialId } });
    }
  }
  const selectDefaultAccount = useEffectEvent(() => {
    if (!locked && !currentId && value?.credentialId !== (firstId ?? "")) selectAccount(firstId ?? "");
  });
  useEffect(() => {
    if (connections.data && !connections.refreshing) selectDefaultAccount();
  }, [connections.data, connections.refreshing, currentId, firstId]);

  if (connections.error) return (
    <p role="alert" className="text-sm text-danger">
      {connections.error}{" "}
      <button type="button" className="underline" onClick={connections.refresh}>{t.autoDns.retry}</button>
    </p>
  );
  if (!value || !descriptor || !connections.data) return <SkeletonBlock className="h-11 w-full" />;
  const connectLabel = interpolate(t.autoDns.connection.connectProvider, { provider: descriptor.shortName });
  const connect = !locked && cloudflare && schema ? (
    <div className="space-y-3">
      <CustomSelect
        aria-label={t.servers.compute.account}
        variant="filled"
        value={connecting === "new" ? "" : connecting?.id ?? ""}
        options={[
          { value: "", label: t.autoDns.connection.newConnection },
          ...active.filter((item) => !accounts.includes(item)).map(accountOption),
        ]}
        onChange={(id) => setConnecting(active.find((item) => item.id === id) ?? "new")}
      />
      <CredentialForm
        key={connecting === "new" ? "new" : connecting?.id}
        provider={schema}
        existing={connecting === "new" ? undefined : connecting}
        cloudflareService="workers"
        onCancel={() => setConnecting(undefined)}
        onSaved={(item) => {
          setConnecting(undefined);
          selectAccount(item.id);
          connections.refresh();
        }}
      />
    </div>
  ) : null;
  const accountLabel = cloudflare ? t.servers.compute.account : "AWS account";
  const account = accounts.length ? (
    <div className="min-w-0 space-y-1.5 text-sm">
      <span className="block font-medium">{accountLabel}</span>
      <CustomSelect
        aria-label={accountLabel}
        variant="filled"
        value={value.credentialId}
        disabled={locked}
        placeholder={accountLabel}
        options={accounts.map(accountOption)}
        onChange={selectAccount}
        footerAction={connect ? {
          label: t.autoDns.connection.newConnection,
          icon: <Icon name="plus" className="size-4" />,
          onClick: () => setConnecting("new"),
        } : undefined}
      />
    </div>
  ) : connect ? (
    <Button type="button" variant="secondary" onClick={() => setConnecting(active[0] ?? "new")}>
      {connectLabel}
    </Button>
  ) : (
    <Link className="text-sm underline" href={compose ? integrationSettingsHref("aws", "add") : "/providers/" + provider}
      target={compose ? "_blank" : undefined} rel={compose ? "noopener noreferrer" : undefined}>{connectLabel}</Link>
  );
  const nativeWorker = cloudflare && config.framework === "cloudflare-worker";
  const editable = !!(
    locked &&
    nativeWorker &&
    config.workerBaseline &&
    config.workerActiveId &&
    !settings
  );
  const reviewingWorker =
    nativeWorker && config.savedDraft && config.cloudflareRelease?.reviewRequired && !settings;
  const correctingWorker =
    nativeWorker &&
    config.savedDraft &&
    !!config.workerDraft &&
    !config.workerDraft.linkedWorker &&
    !settings;
  const renewProjectId =
    !settings && config.workerDraft?.linkedWorker && !config.workerActiveId
      ? config.projectId
      : undefined;
  const resourcesLocked = locked && !editable && !reviewingWorker && !correctingWorker;
  const plan = staleWorkerPreview(config)
    ? { file: "cloudflare.config.ts", environments: [] }
    : config.workerPlan;
  const review = workerReview(
    plan,
    config.cloudflareRelease?.wranglerEnv,
    config.cloudflareRelease?.storage,
    config.cloudflareRelease?.events,
  );
  const reviewed = !!config.cloudflareRelease && !review.blocked;
  const nextOnWorkers = cloudflare && value.kind === "node" && config.framework === "nextjs";
  return (
    <div className="space-y-4">
      {cloudflare ? (
        <>
          {connecting ? connect : account}
          <p className="text-sm text-muted-foreground">{copy.cloudflareBuild} {nextOnWorkers && copy.cloudflareNext}</p>
        </>
      ) : accounts.length && config.awsRelease ? (
        <AwsReleaseFields
          pricing={pricing}
          value={config.awsRelease}
          locked={locked}
          buildsImages={config.services.some(service => !!service.build)}
          account={account}
          onChange={(awsRelease) => updateConfig({ awsRelease })}
        />
      ) : account}
      {compose && (
        <div className="space-y-2 text-xs leading-5 text-muted-foreground">
          <p>AWS Compose requires a verified role with AWS administrator access. This grants access to all AWS services.</p>
          {blocked.map(item => (
            <Link className="block underline underline-offset-2" key={item.id} target="_blank" rel="noopener noreferrer"
              href={integrationAccountHref("aws", item.id, { view: "repair" })}>
              Review permissions for {item.name} ↗
            </Link>
          ))}
          {(!accounts.length || blocked.length > 0) && (
            <button type="button" className="font-medium text-foreground underline" disabled={connections.refreshing} onClick={connections.refresh}>
              Check access again
            </button>
          )}
        </div>
      )}
      {settings && nativeWorker && config.projectId && config.owner && config.repo && (
        <Link
          className="text-sm font-medium underline"
          href={
            "/deploy/" +
            encodeRepoSlug(config.owner, config.repo, config.gitProvider) +
            "?" +
            new URLSearchParams({ projectId: config.projectId, branch: config.branch || "" })
          }
        >
          {t.deploy.workerPlan.reviewDeploy}
        </Link>
      )}
      {reviewingWorker && (
        <p className="text-sm text-muted-foreground">{t.deploy.workerPlan.environmentReview}</p>
      )}
      {nativeWorker &&
        !settings &&
        (config.workerPlan?.file === "cloudflare.config.ts" ||
          (editable && !!config.workerBaseline?.linkedWorker?.secrets?.length)) && (
          <EnvironmentVariables showPhase showSecretToggle collapsible />
        )}
      {nativeWorker &&
        config.cloudflareRelease &&
        config.workerPlan?.file === "cloudflare.config.ts" && (
          <WorkerCliPreview
            config={config}
            locked={!!settings}
            modeLocked={resourcesLocked}
            onMode={(wranglerEnv) => {
              if (config.cloudflareRelease)
                updateConfig({
                  workerPlan: { file: "cloudflare.config.ts", environments: [] },
                  cloudflareRelease: {
                    ...config.cloudflareRelease,
                    wranglerEnv,
                    storage: undefined,
                    events: undefined,
                  },
                });
            }}
            onStart={() => updateConfig({ workerPreviewKey: undefined, workerApproval: undefined })}
            onPreview={(workerPlan) =>
              updateConfig({ workerPlan, workerPreviewKey: workerInputKey(config) })
            }
          />
        )}
      {nativeWorker && config.cloudflareRelease && (
        <WorkerResourceReview
          events={config.cloudflareRelease.events}
          onEventsChange={(events) => {
            if (config.cloudflareRelease)
              updateConfig({
                cloudflareRelease: { ...config.cloudflareRelease, events },
              });
          }}
          credentialId={config.cloudflareRelease.credentialId}
          storage={config.cloudflareRelease.storage}
          onStorageChange={(storage) => {
            if (config.cloudflareRelease)
              updateConfig({
                cloudflareRelease: { ...config.cloudflareRelease, storage },
              });
          }}
          plan={plan}
          environment={config.cloudflareRelease.wranglerEnv}
          locked={resourcesLocked}
          onChange={(wranglerEnv) => {
            if (config.cloudflareRelease)
              updateConfig({
                cloudflareRelease: {
                  ...config.cloudflareRelease,
                  wranglerEnv,
                  storage: undefined,
                  events: undefined,
                },
              });
          }}
        />
      )}
      {editable && <WorkerChangeReview config={config} ready={!!reviewed} update={updateConfig} />}
      {nativeWorker && config.cloudflareRelease && currentId && (
        <WorkerLinkPicker
          key={JSON.stringify([currentId, config.projectId])}
          release={config.cloudflareRelease}
          locked={locked}
          renewProjectId={renewProjectId}
          bindings={review.selected?.bindings}
          runtimeNames={config.envVars
            ?.filter((row) => row.phase !== "build")
            .map((row) => row.key.trim())}
          ready={!!reviewed}
          onChange={(linkedWorker) => {
            if (config.cloudflareRelease)
              updateConfig({ cloudflareRelease: { ...config.cloudflareRelease, linkedWorker } });
          }}
        />
      )}
      {value.kind === "node" && !nextOnWorkers && !nativeWorker && !!currentId && !connecting && (
        <details>
          <DisclosureSummary
            className="text-sm [overflow-wrap:anywhere]"
            valueLabel={value.entrypoint || copy.startupAutomatic}
          >
            {copy.startupFile}
          </DisclosureSummary>
          <div className="mt-2 space-y-2">
            <Input
              aria-label={copy.startupFile}
              aria-describedby={startupHelpId}
              variant="filled"
              value={value.entrypoint ?? ""}
              placeholder="dist/server.js"
              disabled={locked}
              onChange={(e) => {
                const entrypoint = e.target.value || undefined;
                if (config.cloudflareRelease) updateConfig({ cloudflareRelease: { ...config.cloudflareRelease, entrypoint } });
                else if (config.awsRelease) updateConfig({ awsRelease: { ...config.awsRelease, entrypoint } });
              }}
            />
            <p id={startupHelpId} className="text-sm text-muted-foreground">
              {copy.startupFileHelp}
            </p>
          </div>
        </details>
      )}
    </div>
  );
}
