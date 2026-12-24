"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { getCloudDashboardUrl } from "@/lib/api/urls";
import type { DedicatedMailRuntime } from "@repo/contracts/managed-mail";
import { projectEnvironmentHref } from "@/context/project-environments";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { canUseCloudConnection, usePlatform } from "@/context/PlatformContext";
import { Button } from "@/components/ui/button";
import { getApiErrorMessage } from "@/lib/api";
import { managedMailApi } from "@/lib/api/managed-mail";
import { MailWelcomeCard } from "./cloud-mail-access";

export function WebmailInstallButton({ serviceId }: { serviceId: string }) {
  const { t } = useI18n();
  const platform = usePlatform();
  const router = useRouter();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  async function openApp() {
    setOpening(true);
    setError("");
    try {
      const app = await managedMailApi.openWebmailApp(serviceId);
      const query = new URLSearchParams({ projectId: app.projectId });
      if (app.deploymentId) query.set("deployment", app.deploymentId);
      const path = app.view === "domains" ? projectEnvironmentHref(app.projectId, "domains") : "/apps/new/webmail?" + query;
      if (canUseCloudConnection(platform)) window.location.assign(new URL(path, getCloudDashboardUrl(platform.cloudAuthUrl)).href);
      else router.push(path);
    } catch (cause) {
      setError(getApiErrorMessage(cause, t.projectSettings.appInstall.installFailed));
    } finally {
      setOpening(false);
    }
  }
  return <div>
    <Button disabled={opening} onClick={openApp}>{t.emails.cloudClient.setupWebmail}<Icon name="arrow-right" /></Button>
    {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
  </div>;
}

export function DedicatedInboxWelcome({ href, onStart, saved, busy, needsHostAssignment, runtime }: {
  href?: string; onStart?: () => void; saved?: boolean; busy?: boolean; needsHostAssignment?: boolean; runtime?: DedicatedMailRuntime;
}) {
  const { t } = useI18n();
  const copy = t.emails.cloudClient;
  return <MailWelcomeCard visual="inbox" title={copy.inboxSetupTitle} description={copy.inboxSetupDescription}>
    <div className="mt-6">
      {href ? <Button asChild><Link href={href}>{saved ? t.emailsAdmin.overview.reviewDns : copy.addMailboxDomain}<Icon name="arrow-right" /></Link></Button> :
        onStart && <Button onClick={onStart} disabled={busy}>{copy.addMailboxDomain}<Icon name="arrow-right" /></Button>}
      {runtime && runtime.engine !== "awaiting_domain" && <p role="status" className="mt-3 text-sm text-muted-foreground">
        {copy.engineStates[runtime.engine]}
      </p>}
      {runtime?.engine === "access_denied" && <p role="alert" className="mt-2 text-sm text-destructive">{copy.workerDeniedHelp}</p>}
      {needsHostAssignment && <Link className="mt-2 block text-sm underline" href="/support?new=1&topic=billing">{copy.requestMailHost}</Link>}
    </div>
  </MailWelcomeCard>;
}
