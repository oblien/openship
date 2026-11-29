import { type ComponentProps, useContext, useEffect, useRef, useState } from "react";
import { isValidCustomHostname } from "@repo/core";
import { isManagedMailId, managedMailDomainProof, managedInboxMx, type SendingDomainStatus } from "@repo/contracts/managed-mail";
import { DomainSetupLayout } from "./domain-setup-card";
import { useSenderDomain } from "./sender-domain-form";
import { SenderDomainDetailSkeleton } from "./sender-domain-skeleton";
import { Icon } from "@repo/ui/icons";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { senderRecordRows } from "./sender-domain-verification";
import { InboxDnsSetup } from "../inbox-dns-setup";
import { DnsRecordsPanel } from "./_shared/dns-records-panel";
import type { DisplayDnsRecord } from "@/components/shared/DnsRecordsView";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/Switch";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import { getActiveOrganizationId } from "@/lib/api/client";
import { managedMailApi } from "@/lib/api/managed-mail";
import { Input } from "@/components/ui/input";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { MailboxQuotaField, HostedMailboxContext, mailboxQuotaMB } from "./mailbox-quota-field";
import { useModal } from "@/context/ModalContext";
import { useToast } from "@/context/ToastContext";
import { mailAdminApi } from "@/lib/api";
import { Field, FormModalContent, InlineAdminForm } from "./_shared/form-modal-content";

export function AddDomainButton({
  serverId,
  onCreated,
  size,
  variant,
  initialSender,
}: {
  serverId: string;
  onCreated: () => void;
  initialSender?: SendingDomainStatus;
  size?: ComponentProps<typeof Button>["size"];
  variant?: ComponentProps<typeof Button>["variant"];
}) {
  const { t } = useI18n();
  const { openDomainSetup } = useContext(HostedMailboxContext);
  const { showModal, hideModal } = useModal();
  function open() {
    if (openDomainSetup) return openDomainSetup(initialSender?.id);
    const id = showModal({
      width: "min(28rem, 100%)",
      maxWidth: "100%",
      overflow: "auto",
      closable: false,
      showCloseButton: false,
      customContent: (
        <CreateDomainForm
          serverId={serverId}
          onCancel={() => hideModal(id)}
          onCreated={() => {
            hideModal(id);
            onCreated();
          }}
        />
      ),
    });
  }
  return (
    <Button size={size} variant={variant} onClick={open}>
      <Icon name="plus" />
      {initialSender ? t.emails.cloudClient.addInboxDomain : t.emailsAdmin.domains.addDomain}
    </Button>
  );
}

type DomainFormProps = {
  serverId: string;
  storageLimitMB?: number;
  mailHost?: string;
  onCancel: () => void;
  onCreated: (domain: string) => void;
};

export function HostedDomainSetup({ senderId, ...form }: DomainFormProps & { senderId?: string }) {
  const { t } = useI18n();
  const sender = useSenderDomain(senderId);
  if (senderId && sender.error) return <div role="alert" className="space-y-3">
    <p className="text-sm text-danger">{sender.error}</p>
    <Button size="sm" variant="secondary" onClick={sender.refresh}>{t.actions.retry}</Button>
    <Button size="sm" variant="ghost" onClick={form.onCancel}>{t.chrome.window.back}</Button>
  </div>;
  if (senderId && !sender.data) return <SenderDomainDetailSkeleton dns />;
  return <CreateDomainForm {...form} initialSender={sender.data ?? undefined} />;
}

function CreateDomainForm({
  serverId,
  storageLimitMB,
  mailHost,
  onCancel,
  initialSender,
  onCreated,
}: DomainFormProps & { initialSender?: SendingDomainStatus }) {
  const { showToast } = useToast();
  const { t } = useI18n();
  const initialDomain = initialSender?.domain;
  const [domain, setDomain] = useState(initialDomain ?? "");
  const [withSending, setWithSending] = useState(!initialDomain);
  const [sender, setSender] = useState(initialSender);
  const selectedSender = (initialSender || withSending) ? sender : undefined;
  const [inboxCreated, setInboxCreated] = useState(false);
  const organization = useRef(getActiveOrganizationId()).current;
  const [description, setDescription] = useState("");
  const [defaultQuotaGB, setDefaultQuotaGB] = useState("");
  const hostname = domain.trim().toLowerCase();
  const managed = isManagedMailId(serverId);
  const Form = managed ? InlineAdminForm : FormModalContent;
  const valid = !hostname.startsWith("*") && isValidCustomHostname(hostname);
  const [review, setReview] = useState(!!initialDomain && managed && valid);
  const [applyingDns, setApplyingDns] = useState(false);
  const submitting = useRef(false);
  const { dialog, onKeyDown } = useDialogFocus(() => {
    if (!submitting.current && !applyingDns) onCancel();
  }, !managed);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const input = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const copy = t.emails.cloudClient.domainWizard;
  const create = t.emailsAdmin.domains.create;
  const title = review
    ? t.emailsAdmin.overview.reviewDns
    : initialDomain
      ? t.emails.cloudClient.addInboxDomain
      : create.title;
  const needsProof = !selectedSender || selectedSender.state === "pending_dns";
  const reviewRecords: DisplayDnsRecord[] = selectedSender
    ? senderRecordRows(selectedSender, t.emails.cloudClient.verification.records)
    : [{ type: "TXT", ...managedMailDomainProof(serverId, hostname) }];
  if (mailHost) reviewRecords.push({ ...managedInboxMx(hostname, mailHost), note: copy.cutover });
  const awaitingSigning = selectedSender?.state === "pending_dns" && selectedSender.records.length === 1 && selectedSender.records[0].type === "TXT";
  const recordList = <>
    {reviewRecords.length > 0 && <DnsRecordsPanel domain={hostname} records={reviewRecords} />}
    {awaitingSigning && <p className="mt-3 text-xs leading-relaxed text-muted-foreground">{copy.senderNext}</p>}
    {selectedSender && needsProof && !selectedSender.records.length &&
      <p role="status" className="text-sm text-muted-foreground">{interpolate(t.emailsAdmin.dns.noRecordsFor, { domain: hostname })}</p>}
  </>;
  useEffect(() => {
    if (review || initialDomain) content.current?.focus();
    else input.current?.focus();
  }, [review, initialDomain]);

  const submit = async () => {
    if (organization !== getActiveOrganizationId()) return onCancel();
    const active = () => mounted.current && organization === getActiveOrganizationId();
    if (!inboxCreated) {
      const res = await mailAdminApi.domains.create(serverId, {
        domain: hostname,
        ...(managed && selectedSender && { senderId: selectedSender.id }),
        description: description.trim() || undefined,
        defaultQuotaMB: defaultQuotaGB ? mailboxQuotaMB(defaultQuotaGB) : undefined,
      });
      if (!active()) return;
      setInboxCreated(true);
      if (res.dnsWarning) showToast(res.dnsWarning, "error");
    }
    if (managed && selectedSender) {
      // Domain creation already checked ownership. Read the signing records it
      // unlocked; ask the provider to verify again only on the next user action.
      const result = selectedSender.state === "ready" ? selectedSender : inboxCreated
        ? await managedMailApi.verify(selectedSender.id) : await managedMailApi.sender(selectedSender.id);
      if (!active()) return;
      setSender(result);
      if (result.state !== "ready") return;
      await managedMailApi.connect(serverId, result.id);
      if (!active()) return;
    }
    onCreated(hostname);
  };

  const fields = (
    <div className={managed ? "space-y-5 rounded-2xl bg-card p-5 sm:p-6" : "space-y-4"}>
      <Field label={t.emailsAdmin.domains.create.domainLabel}>
        <Input
          ref={input}
          variant="filled"
          type="text"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          dir="ltr"
          required
          readOnly={!!initialDomain}
          value={domain}
          onChange={(e) => setDomain(e.target.value)}
          placeholder="acme.com"
        />
      </Field>
      {managed && !initialDomain && (
        <div className="flex items-center justify-between gap-4 border-b border-border/60 pb-4">
          <div><span className="flex items-center gap-2 text-sm">
            <Icon name="send" className="size-4 text-muted-foreground" />
            {t.emails.cloudClient.setupReplies}
          </span>
          {withSending && <p className="mt-1 text-xs text-muted-foreground">{copy.prepareSending}</p>}
          </div>
          <Switch
            checked={withSending}
            onChange={setWithSending}
            ariaLabel={t.emails.cloudClient.setupReplies}
          />
        </div>
      )}
      <details>
        <DisclosureSummary className="text-sm text-muted-foreground">
          {t.emailsAdmin.panel.tabs.advanced}
        </DisclosureSummary>
        <div className="mt-4 space-y-4">
          <Field label={t.emailsAdmin.domains.create.descLabel}>
            <Input
              variant="filled"
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t.emailsAdmin.domains.create.descPlaceholder}
            />
          </Field>
          <MailboxQuotaField
            label={t.emailsAdmin.domains.create.quotaLabel}
            hint={managed ? undefined : t.emailsAdmin.domains.create.quotaHint}
            limitMB={storageLimitMB}
            value={defaultQuotaGB}
            onChange={setDefaultQuotaGB}
          />
        </div>
      </details>
    </div>
  );

  return (
    <div
      ref={managed ? content : dialog}
      role={managed ? "region" : "dialog"}
      aria-modal={managed ? undefined : true}
      aria-label={title}
      tabIndex={-1}
      onKeyDown={managed ? undefined : onKeyDown}
      className="min-w-0 outline-none"
    >
      <Form
        key={review ? "verification" : "details"}
        title={title}
        description={review ? (selectedSender?.state === "ready" ? hostname + " · " + t.emails.cloudClient.ownershipVerified : undefined) : t.emailsAdmin.domains.description}
        submitLabel={inboxCreated && selectedSender
          ? (selectedSender.state === "ready" ? t.emails.cloudClient.enableSending : t.emailsAdmin.dns.verify)
          : managed
            ? review
              ? (needsProof ? copy.verifyAndAdd : copy.continueDns)
              : t.emailsAdmin.overview.reviewDns
            : create.submit
        }
        submittingLabel={
          review
            ? t.emails.cloudClient.verification.checking
            : managed
              ? undefined
              : create.submitting
        }
        onSubmit={async () => {
          if (organization !== getActiveOrganizationId()) return onCancel();
          submitting.current = true;
          try {
            if (managed && !review) {
              if (withSending && !initialSender) {
                const result = await managedMailApi.domain(hostname);
                if (!mounted.current) return;
                if (organization !== getActiveOrganizationId()) return onCancel();
                setSender(result);
              }
              setReview(true);
            } else {
              await submit();
            }
          } finally {
            submitting.current = false;
          }
        }}
        onCancel={inboxCreated ? () => onCreated(hostname) : review ? () => setReview(false) : onCancel}
        cancelLabel={inboxCreated ? t.emailsAdmin.shared.close : review ? t.chrome.window.back : undefined}
        disabled={applyingDns || (managed ? !valid : !hostname)}
        cancelDisabled={applyingDns}
      >
        {inboxCreated && selectedSender && selectedSender.state !== "ready" && (
          <p role="status" className="text-sm text-muted-foreground">{t.emails.cloudClient.verification.propagationHint}</p>
        )}
        {review ? (
          needsProof || selectedSender?.records.length ? (
            <InboxDnsSetup serviceId={serverId} domain={hostname} stage="ownership"
              senderId={selectedSender?.id} onApplyingChange={setApplyingDns}>
              {recordList}
            </InboxDnsSetup>
          ) : recordList
        ) : (
          managed ? <DomainSetupLayout mode="hosted" sending={withSending || !!initialSender}>{fields}</DomainSetupLayout> : fields
        )}
      </Form>
    </div>
  );
}
