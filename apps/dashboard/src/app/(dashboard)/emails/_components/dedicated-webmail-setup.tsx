"use client";

import { useState } from "react";
import Link from "next/link";
import { isValidCustomHostname } from "@repo/core";
import type { WebmailAddress } from "@repo/core/managed-mail";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { usePlatform } from "@/context/PlatformContext";
import { RoutingSettingsCard } from "@/components/routing/RoutingSettingsCard";
import { Button } from "@/components/ui/button";
import { getApiErrorMessage } from "@/lib/api";
import { managedMailApi } from "@/lib/api/managed-mail";
import { DedicatedInboxSetup } from "./dedicated-inbox-setup";
import { MailWelcomeCard } from "./cloud-mail-access";

export function DedicatedWebmailSetup({ serviceId, address, hostname, dns, inboxDomainDraft, inboxSenderId, needsHostAssignment, projectId, onSaved, onRefresh }: {
  serviceId: string | null;
  address?: WebmailAddress;
  hostname?: string;
  inboxDomainDraft?: string;
  inboxSenderId?: string;
  needsHostAssignment?: boolean;
  dns?: { ipv6: string; domain?: string };
  projectId?: string;
  onSaved: (id: string, address: WebmailAddress) => void;
  onRefresh: () => void;
}) {
  const { t } = useI18n();
  const copy = t.emails.cloudClient;
  const { baseDomain } = usePlatform();
  const [step, setStep] = useState<"overview" | "address" | "inboxes">(inboxDomainDraft ? "inboxes" : "overview");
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
    setStep("address");
  }
  const hostStatus = needsHostAssignment ? <Link className="underline" href="/support?new=1&topic=billing">{copy.requestMailHost}</Link> : null;
  if (serviceId && (dns?.domain || step === "inboxes"))
    return <DedicatedInboxSetup allowSending serviceId={serviceId} dns={dns} draft={inboxDomainDraft} senderId={inboxSenderId} hostStatus={hostStatus}
      onBack={() => setStep("overview")} onVerified={onRefresh} />;

  if (step === "address" && (!projectId || !address)) return (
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
            setStep("inboxes");
            onSaved(result.serviceId, result.address);
          } catch (cause) {
            setError(getApiErrorMessage(cause, copy.addressSaveError));
          } finally {
            setSaving(false);
          }
        }}>{saving ? t.actions.saving : copy.saveAddress}</Button>
        <Button variant="secondary" disabled={saving} onClick={() => setStep("overview")}>{t.auth.back}</Button>
      </div>
    </section>
  );

  return (
    <MailWelcomeCard visual={chosen ? "inbox" : "webmail-address"} title={chosen ? copy.inboxSetupTitle : copy.webmailFirstTitle}
      description={chosen ? copy.inboxSetupDescription :
        copy.webmailFirstDescription}>
      {chosen && <p className="mt-4 break-all text-sm"><span className="text-muted-foreground">{copy.webmailAddress} · </span>{chosen}</p>}
      <div className="mt-6 flex flex-wrap gap-2">
        {!chosen ? <Button onClick={edit}>{copy.chooseWebmailAddress}<Icon name="arrow-right" /></Button> : <>
          {serviceId && <Button onClick={() => setStep("inboxes")}>{copy.addMailboxDomain}<Icon name="arrow-right" /></Button>}
          {!projectId && <Button variant="secondary" onClick={edit}>{copy.editAddress}</Button>}
        </>}
      </div>
      {chosen && !dns && hostStatus && <p className="mt-3 text-sm text-muted-foreground">{hostStatus}</p>}
    </MailWelcomeCard>
  );
}
