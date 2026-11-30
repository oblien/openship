"use client";

import { useState, type ReactNode } from "react";
import {
  dedicatedInboxRecords,
  isValidInboxDomain,
  managedMailDomainProof,
} from "@repo/contracts/managed-mail";
import { DnsRecordCard } from "@/components/shared/DnsRecordsView";
import { InboxDnsSetup } from "./inbox-dns-setup";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/i18n-provider";
import { getApiErrorMessage } from "@/lib/api";
import { managedMailApi } from "@/lib/api/managed-mail";
import { Field, inputClassName } from "./admin/_shared/form-modal-content";

export function DedicatedInboxSetup({
  serviceId,
  dns,
  draft,
  hostStatus,
  onBack,
  onVerified,
}: {
  serviceId: string;
  dns?: { ipv6: string; domain?: string };
  draft?: string;
  hostStatus?: ReactNode;
  onBack?: () => void;
  onVerified: () => void;
}) {
  const { t } = useI18n();
  const copy = t.emails.cloudClient;
  const [input, setInput] = useState(draft ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const domain = dns?.domain ?? input.trim().toLowerCase();
  const valid = isValidInboxDomain(domain);
  const records = dns && dedicatedInboxRecords(serviceId, domain, dns.ipv6);

  if (dns?.domain && records)
    return (
      <section className="space-y-3 rounded-2xl bg-card p-5">
        <h2 className="font-medium">Setting up mail for {domain}</h2>
        <p role="status" className="text-sm text-muted-foreground">
          Once your first mailbox is ready, publish this MX record to receive messages on your
          dedicated server.
        </p>
        <DnsRecordCard rec={records.mx} />
      </section>
    );

  const saved = !dns && draft === domain;
  const submitLabel = dns ? "Verify and set up mail" : saved ? copy.mailboxDomainSaved : copy.saveMailboxDomain;
  const busyLabel = dns ? "Checking DNS…" : t.actions.saving;
  return (
    <section className="space-y-4 rounded-2xl bg-card p-5">
      <form
        className="space-y-4"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!valid || busy) return;
          setBusy(true);
          setError("");
          try {
            if (dns) await managedMailApi.configureInboxDomain(serviceId, domain);
            else await managedMailApi.configureInboxDomain(serviceId, domain, true);
            onVerified();
          } catch (cause) {
            setError(getApiErrorMessage(cause, "Could not verify your DNS records."));
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field
          label="Mailbox domain"
          hint="Enter the domain you want after the @ in your email addresses."
        >
          <input
            name="domain"
            className={inputClassName}
            placeholder="example.com"
            value={input}
            disabled={busy}
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => {
              setInput(e.target.value);
              setError("");
            }}
          />
        </Field>
        {valid && (
          <InboxDnsSetup key={domain} serviceId={serviceId} domain={domain} stage="setup">
            <p className="text-sm text-muted-foreground">
              {records ? "Add these records at your DNS provider. Set the AAAA record to DNS only." : copy.awaitingMailAddress}
            </p>
            <DnsRecordCard rec={{ type: "TXT", ...managedMailDomainProof(serviceId, domain) }} />
            {records && <DnsRecordCard rec={records.aaaa} />}
          </InboxDnsSetup>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {hostStatus && <p className="text-sm text-muted-foreground">{hostStatus}</p>}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={!valid || busy || saved}>
            {busy ? busyLabel : submitLabel}
          </Button>
          {onBack && <Button variant="secondary" type="button" onClick={onBack}>{t.auth.back}</Button>}
        </div>
      </form>
    </section>
  );
}
