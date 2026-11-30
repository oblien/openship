"use client";

import { useState } from "react";
import Link from "next/link";
import { isValidCustomHostname } from "@repo/core";
import type { WebmailAddress } from "@repo/core/managed-mail";
import type { DedicatedMailRuntime } from "@repo/contracts/managed-mail";
import { projectEnvironmentHref } from "@/context/project-environments";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { usePlatform } from "@/context/PlatformContext";
import { RoutingSettingsCard } from "@/components/routing/RoutingSettingsCard";
import { Button } from "@/components/ui/button";
import { getApiErrorMessage } from "@/lib/api";
import { managedMailApi } from "@/lib/api/managed-mail";
import { MailWelcomeCard } from "./cloud-mail-access";

export function DedicatedWebmailSetup({ serviceId, address, hostname, domainSetupHref, inboxDomain, needsHostAssignment, projectId, runtime, onSaved }: {
  serviceId: string | null;
  address?: WebmailAddress;
  hostname?: string;
  domainSetupHref?: string;
  inboxDomain?: string;
  needsHostAssignment?: boolean;
  projectId?: string;
  runtime?: DedicatedMailRuntime;
  onSaved: (id: string, address: WebmailAddress) => void;
}) {
  const { t } = useI18n();
  const copy = t.emails.cloudClient;
  const { baseDomain } = usePlatform();
  const [editing, setEditing] = useState(false);
  const [mode, setMode] = useState<"free" | "custom">(address?.mode ?? "free");
  const [label, setLabel] = useState(address?.mode === "free" ? address.domain : "");
  const [custom, setCustom] = useState(address?.mode === "custom" ? address.customDomain : "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const chosen = hostname ?? (address?.mode === "custom" ? address.customDomain : address && address.domain + "." + baseDomain);
  const valid = mode === "free" ? /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) :
    !custom.startsWith("*") && isValidCustomHostname(custom.trim().toLowerCase());

  function edit() {
    if (!label) setLabel("webmail-" + crypto.randomUUID().slice(0, 8));
    setError("");
    setEditing(true);
  }
  const hostStatus = needsHostAssignment ? <Link className="underline" href="/support?new=1&topic=billing">{copy.requestMailHost}</Link> : null;
  const domainAction = inboxDomain ? t.emailsAdmin.overview.reviewDns : copy.addMailboxDomain;
  const blocked = runtime?.engine === "access_denied";
  if (editing) return (
    <section className="max-w-2xl space-y-6 rounded-2xl bg-card p-6 sm:p-8">
      <div>
        <h2 className="text-xl font-medium">{copy.webmailAddress}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{copy.webmailAddressHelp}</p>
      </div>
      <RoutingSettingsCard projectName="webmail" domainType={mode} domain={label} customDomain={custom}
        onDomainTypeChange={setMode} onDomainChange={setLabel} onCustomDomainChange={setCustom} disabled={saving} />
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button disabled={saving || !valid} onClick={async () => {
          setSaving(true);
          setError("");
          try {
            const result = await managedMailApi.saveWebmailAddress(serviceId, mode === "free"
              ? { mode, domain: label } : { mode, customDomain: custom.trim().toLowerCase() });
            setEditing(false);
            onSaved(result.serviceId, result.address);
          } catch (cause) {
            setError(getApiErrorMessage(cause, copy.addressSaveError));
          } finally {
            setSaving(false);
          }
        }}>{saving ? t.actions.saving : copy.saveAddress}</Button>
        <Button variant="secondary" disabled={saving} onClick={() => setEditing(false)}>{t.auth.back}</Button>
      </div>
    </section>
  );

  if (chosen && runtime) return (
    <section className="space-y-2 rounded-2xl bg-card p-5">
      <h2 className="font-medium">{copy.engineStates[runtime.engine]}</h2>
      <p className="break-words text-sm text-muted-foreground">{copy.webmailAddress} · <bdi>{chosen}</bdi></p>
      {blocked && <p role="alert" className="text-sm text-muted-foreground">{copy.workerDeniedHelp}</p>}
      {(domainSetupHref || !projectId) && <div className="flex flex-wrap gap-2 pt-2">
        {domainSetupHref && <Button asChild><Link href={domainSetupHref}>{domainAction}<Icon name="arrow-right" /></Link></Button>}
        {!projectId && <Button variant="secondary" onClick={edit}>{copy.editAddress}</Button>}
      </div>}
      {hostStatus && <p className="text-sm text-muted-foreground">{hostStatus}</p>}
    </section>
  );

  return (
    <MailWelcomeCard visual={chosen ? "inbox" : "webmail-address"} title={chosen ? copy.inboxSetupTitle : copy.webmailFirstTitle}
      description={chosen ? copy.inboxSetupDescription :
        copy.webmailFirstDescription}>
      {chosen && <p className="mt-4 break-all text-sm"><span className="text-muted-foreground">{copy.webmailAddress} · </span>{chosen}</p>}
      {blocked && <p role="alert" className="mt-3 text-sm text-muted-foreground">{copy.workerDeniedHelp}</p>}
      <div className="mt-6 flex flex-wrap gap-2">
        {!chosen ? (projectId ? <Button asChild><Link href={projectEnvironmentHref(projectId, "domains")}>{copy.chooseWebmailAddress}<Icon name="arrow-right" /></Link></Button> :
          <Button onClick={edit}>{copy.chooseWebmailAddress}<Icon name="arrow-right" /></Button>) : <>
          {domainSetupHref && <Button asChild><Link href={domainSetupHref}>{domainAction}<Icon name="arrow-right" /></Link></Button>}
          {!projectId && <Button variant="secondary" onClick={edit}>{copy.editAddress}</Button>}
        </>}
      </div>
      {chosen && hostStatus && <p className="mt-3 text-sm text-muted-foreground">{hostStatus}</p>}
    </MailWelcomeCard>
  );
}
