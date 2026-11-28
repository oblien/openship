import { type ComponentProps, useContext, useEffect, useRef, useState } from "react";
import { isValidCustomHostname } from "@repo/core";
import { isManagedMailId, managedMailDomainProof, managedInboxMx, type SendingDomainStatus } from "@repo/contracts/managed-mail";
import { Icon } from "@repo/ui/icons";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { InboxDnsSetup } from "../inbox-dns-setup";
import { DomainDnsRecords } from "./sender-domain-verification";
import { DnsRecordCard } from "@/components/shared/DnsRecordsView";
import { Button } from "@/components/ui/button";
import { useRouter } from "next/navigation";
import { Switch } from "@/components/ui/Switch";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import { getActiveOrganizationId } from "@/lib/api/client";
import { managedMailApi } from "@/lib/api/managed-mail";
import { useSenderHref } from "./sender-domain-form";
import { Input } from "@/components/ui/input";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { MailboxQuotaField, HostedMailboxContext, mailboxQuotaMB } from "./mailbox-quota-field";
import { useModal } from "@/context/ModalContext";
import { useToast } from "@/context/ToastContext";
import { mailAdminApi } from "@/lib/api";
import { Field, FormModalContent } from "./_shared/form-modal-content";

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
  const router = useRouter();
  const senderHref = useSenderHref();
  const { storageMB: storageLimitMB, hostname: mailHost } = useContext(HostedMailboxContext);
  const { showModal, hideModal } = useModal();
  function open() {
    const id = showModal({
      width: isManagedMailId(serverId) ? "min(38rem, 100%)" : "min(28rem, 100%)",
      maxWidth: "100%",
      overflow: isManagedMailId(serverId) ? "hidden" : "auto",
      closable: false,
      showCloseButton: false,
      customContent: (
        <CreateDomainForm
          serverId={serverId}
          storageLimitMB={storageLimitMB}
          mailHost={mailHost}
          initialSender={initialSender}
          onCancel={() => hideModal(id)}
          onCreated={(senderId) => {
            hideModal(id);
            if (senderId) router.push(senderHref(senderId), { scroll: false });
            else onCreated();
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

function CreateDomainForm({
  serverId,
  storageLimitMB,
  mailHost,
  onCancel,
  initialSender,
  onCreated,
}: {
  serverId: string;
  storageLimitMB?: number;
  mailHost?: string;
  onCancel: () => void;
  initialSender?: SendingDomainStatus;
  onCreated: (senderId?: string) => void;
}) {
  const { showToast } = useToast();
  const { t } = useI18n();
  const initialDomain = initialSender?.domain;
  const [domain, setDomain] = useState(initialDomain ?? "");
  const [withSending, setWithSending] = useState(!initialDomain);
  const [sender, setSender] = useState(initialSender);
  const selectedSender = initialSender || (withSending ? sender : undefined);
  const organization = useRef(getActiveOrganizationId()).current;
  const [description, setDescription] = useState("");
  const [defaultQuotaGB, setDefaultQuotaGB] = useState("");
  const hostname = domain.trim().toLowerCase();
  const managed = isManagedMailId(serverId);
  const valid = !hostname.startsWith("*") && isValidCustomHostname(hostname);
  const [review, setReview] = useState(!!initialDomain && managed && valid);
  const [applyingDns, setApplyingDns] = useState(false);
  const submitting = useRef(false);
  const { dialog, onKeyDown } = useDialogFocus(() => {
    if (!submitting.current && !applyingDns) onCancel();
  });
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
  const reviewHint = needsProof
    ? interpolate(selectedSender ? copy.combinedHint : copy.verifyHint, { domain: hostname })
    : hostname;
  useEffect(() => {
    if (review || initialDomain) content.current?.focus();
    else input.current?.focus();
  }, [review, initialDomain]);

  const submit = async () => {
    if (organization !== getActiveOrganizationId()) return onCancel();
    const res = await mailAdminApi.domains.create(serverId, {
      domain: hostname,
      ...(managed && selectedSender && { senderId: selectedSender.id }),
      description: description.trim() || undefined,
      defaultQuotaMB: defaultQuotaGB ? mailboxQuotaMB(defaultQuotaGB) : undefined,
    });
    if (getActiveOrganizationId() !== organization) {
      onCancel();
      return;
    }
    if (res.dnsWarning) {
      // The domain row was created but DKIM/DNS provisioning failed -
      // surface the reason so the operator knows why no banner will
      // appear and what to fix.
      showToast(res.dnsWarning, "error");
    }
    onCreated(managed && withSending ? sender?.id : undefined);
  };

  return (
    <div
      ref={dialog}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="min-w-0 outline-none"
    >
      <div ref={content} tabIndex={-1} aria-label={title} className="min-w-0 outline-none">
        <FormModalContent
          key={review ? "verification" : "details"}
          className={
            managed
              ? "flex max-h-[min(85dvh,48rem)] flex-col gap-4 space-y-0 overflow-hidden p-5 sm:p-6"
              : undefined
          }
          scrollBody={managed}
          title={title}
          description={review ? reviewHint : t.emailsAdmin.domains.description}
          submitLabel={
            managed
              ? review
                ? copy.verifyAndAdd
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
          onCancel={review ? () => setReview(false) : onCancel}
          cancelLabel={review ? t.chrome.window.back : undefined}
          onDismiss={review ? onCancel : undefined}
          disabled={applyingDns || (managed ? !valid : !hostname)}
          cancelDisabled={applyingDns}
        >
          {review ? (
            <>
              {selectedSender?.state === "ready" ? (
                <p className="flex items-center gap-2 text-sm font-medium">
                  <Icon name="check" className="size-4 text-success" />{t.emails.cloudClient.ownershipVerified}
                </p>
              ) : (
                <InboxDnsSetup serviceId={serverId} domain={hostname} stage="ownership"
                  senderId={selectedSender?.id} onApplyingChange={setApplyingDns}>
                  {selectedSender && (!needsProof || !selectedSender.records.length)
                    ? <DomainDnsRecords sender={selectedSender} />
                    : (selectedSender?.records ?? [{ type: "TXT", ...managedMailDomainProof(serverId, hostname) }])
                        .map(rec => <DnsRecordCard key={rec.type + rec.name + rec.value} rec={rec} />)}
                </InboxDnsSetup>
              )}
              {selectedSender?.state === "pending_dns" && (
                <p className="text-xs leading-relaxed text-muted-foreground">{copy.senderNext}</p>
              )}
              {mailHost && (
                <details className="border-t border-border/60 pt-3">
                  <DisclosureSummary className="text-sm font-medium">
                    {t.emails.cloudClient.inboxDnsRecords}
                  </DisclosureSummary>
                  <div className="mt-2 space-y-2">
                    <p className="text-xs text-muted-foreground">{copy.cutover}</p>
                    <DnsRecordCard rec={managedInboxMx(hostname, mailHost)} domain={hostname} />
                  </div>
                </details>
              )}
            </>
          ) : (
            <>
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
            </>
          )}
        </FormModalContent>
      </div>
    </div>
  );
}
