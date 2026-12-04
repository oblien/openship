"use client";

import { useCallback } from "react";
import Link from "next/link";
import type { DedicatedMailRuntime, ManagedMailSummary } from "@repo/contracts/managed-mail";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { projectEnvironmentHref } from "@/context/project-environments";
import { useScopedResource } from "@/hooks/use-scoped-resource";
import { managedMailApi } from "@/lib/api/managed-mail";

function DedicatedMailInstallation({ runtime, projectId }: { runtime: DedicatedMailRuntime; projectId?: string }) {
  const { t } = useI18n();
  const copy = t.emails.cloudClient;
  return <section className="rounded-2xl bg-card p-5" aria-label={copy.installation}>
    <div className="mb-3 flex items-center justify-between gap-3">
      <h2 className="font-medium">{copy.installation}</h2>
      {projectId && <Button asChild size="sm" variant="secondary"><Link href={projectEnvironmentHref(projectId, "deployments")}>{copy.viewDeployments}</Link></Button>}
    </div>
    <dl className="divide-y divide-border text-sm">
      <div className="flex justify-between gap-4 py-3"><dt>{copy.webmailApp}</dt>
        <dd className={runtime.webmail === "failed" ? "text-destructive" : "text-muted-foreground"}>{copy.clientStates[runtime.webmail]}</dd></div>
      <div className="flex justify-between gap-4 pt-3"><dt>{copy.mailEngine}</dt>
        <dd className={runtime.engine === "access_denied" ? "text-destructive" : "text-muted-foreground"}>{copy.engineStates[runtime.engine]}</dd></div>
    </dl>
    {runtime.engine === "access_denied" && <p role="alert" className="mt-3 text-sm text-muted-foreground">{copy.workerDeniedHelp}</p>}
  </section>;
}

function refreshWhileProvisioning(result: ManagedMailSummary) {
  return result.service?.provisioning ? 15_000 : 0;
}

export function DedicatedMailAppStatus({ projectId, serviceId }: { projectId: string; serviceId: string }) {
  const { t } = useI18n();
  const read = useCallback(() => managedMailApi.summary(serviceId, "service"), [serviceId]);
  const { data, error, refresh } = useScopedResource(read, refreshWhileProvisioning);
  if (error) return <p role="alert" className="text-sm text-muted-foreground">{error} <Button size="sm" variant="ghost" onClick={refresh}>{t.actions.retry}</Button></p>;
  const service = data?.service;
  if (!service || service.id !== serviceId || service.webmailProjectId !== projectId) return null;
  return <div className="mb-4 space-y-4">
    <div className="flex flex-wrap gap-2">
      <Button asChild size="sm" variant="secondary"><Link href={projectEnvironmentHref(projectId, "domains")}>{t.emails.cloudClient.manageWebmailAddress}</Link></Button>
      <Button asChild size="sm" variant="ghost"><Link href={"/emails?serviceId=" + encodeURIComponent(serviceId)}>{t.dashboard.nav.emails}</Link></Button>
    </div>
    {service.webmailSetup?.runtime && <DedicatedMailInstallation runtime={service.webmailSetup.runtime} projectId={projectId} />}
  </div>;
}
