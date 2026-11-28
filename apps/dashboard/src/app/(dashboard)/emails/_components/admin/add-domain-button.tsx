import { type ComponentProps, useContext, useEffect, useRef, useState } from "react";
import { isValidCustomHostname } from "@repo/core";
import { isManagedMailId, managedMailDomainProof, managedInboxMx, type SendingDomainStatus } from "@repo/contracts/managed-mail";
import { Icon } from "@repo/ui/icons";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { InboxDnsSetup } from "../inbox-dns-setup";
import { DomainDnsRecords } from "./sender-domain-verification";
import { DnsRecordCard, DnsRecordFields } from "@/components/shared/DnsRecordsView";
import { Button } from "@/components/ui/button";
import { useRouter } from "next/navigation";
import { Switch } from "@/components/ui/Switch";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import { getActiveOrganizationId, getApiErrorMessage } from "@/lib/api/client";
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
  initialDomain,
}: {
  serverId: string;
  onCreated: () => void;
  initialDomain?: string;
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
      width: isManagedMailId(serverId) ? "min(52rem, 100%)" : "min(28rem, 100%)",
      maxWidth: "100%",
      overflow: "auto",
      closable: false,
      showCloseButton: false,
      customContent: (
        <CreateDomainForm
          serverId={serverId}
          storageLimitMB={storageLimitMB}
          mailHost={mailHost}
          initialDomain={initialDomain}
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
      {initialDomain ? t.emails.cloudClient.addInboxDomain : t.emailsAdmin.domains.addDomain}
    </Button>
  );
}

function CreateDomainForm({
  serverId,
  storageLimitMB,
  mailHost,
  onCancel,
  initialDomain,
  onCreated,
}: {
  serverId: string;
  storageLimitMB?: number;
  mailHost?: string;
  onCancel: () => void;
  initialDomain?: string;
  onCreated: (senderId?: string) => void;
}) {
  const { showToast } = useToast();
  const { t } = useI18n();
  const [domain, setDomain] = useState(initialDomain ?? "");
  const [withSending, setWithSending] = useState(!initialDomain);
  const [sender, setSender] = useState<SendingDomainStatus>();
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
  useEffect(() => {
    if (review || initialDomain) content.current?.focus();
    else input.current?.focus();
  }, [review, initialDomain]);

  const submit = async () => {
    if (organization !== getActiveOrganizationId()) return onCancel();
    const res = await mailAdminApi.domains.create(serverId, {
      domain: hostname,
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
    if (managed && withSending && sender?.state === "pending_dns") {
      // Advance the provider to its signing records if both ownership TXT records are live.
      // The inbox already exists, so a provider failure must not resubmit mailbox creation.
      try {
        await managedMailApi.verify(sender.id);
      } catch (error) {
        if (organization === getActiveOrganizationId()) showToast(getApiErrorMessage(error), "error");
      }
      if (organization !== getActiveOrganizationId()) return onCancel();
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
      className={
        managed ? "grid min-w-0 outline-none sm:grid-cols-[12.5rem_minmax(0,1fr)]" : "outline-none"
      }
    >
      {managed && (
        <aside className="border-b border-border/60 bg-muted/30 px-5 py-4 sm:flex sm:flex-col sm:justify-between sm:gap-12 sm:border-b-0 sm:border-e sm:px-6 sm:py-8">
          <div className="hidden sm:block">
            <FeatureIllustration
              name="domains-ssl"
              className="illustration-color mb-4 h-auto w-20"
            />
            <p className="max-w-40 text-xl font-medium leading-tight tracking-tight">
              {t.emails.cloudClient.connectYourDomain}
            </p>
          </div>
          <ol className="flex items-center gap-4 sm:flex-col sm:items-stretch sm:gap-3">
            {[copy.details, copy.ownership].map((label, index) => {
              const current = index === Number(review);
              const complete = review && index === 0;
              return (
                <li
                  key={label}
                  aria-current={current ? "step" : undefined}
                  className={`flex items-center gap-2 text-xs ${current ? "font-medium text-foreground" : "text-muted-foreground"}`}
                >
                  <span
                    aria-hidden="true"
                    className={`grid size-5 shrink-0 place-items-center rounded-full ${complete ? "bg-success-bg text-success" : current ? "bg-foreground text-background" : "border border-border"}`}
                  >
                    {complete ? (
                      <Icon name="check" className="size-3" />
                    ) : (
                      <span
                        className={`size-1.5 rounded-full ${current ? "bg-current" : "bg-muted-foreground/50"}`}
                      />
                    )}
                  </span>
                  {label}
                </li>
              );
            })}
          </ol>
        </aside>
      )}
      <div ref={content} tabIndex={-1} aria-label={title} className="min-w-0 outline-none">
        <FormModalContent
          key={review ? "verification" : "details"}
          className={
            managed
              ? "flex min-w-0 flex-col gap-6 space-y-0 p-5 sm:min-h-80 sm:p-8 [&>div:last-child]:mt-auto"
              : undefined
          }
          title={title}
          description={
            review
              ? interpolate(copy.verifyHint, { domain: hostname })
              : t.emailsAdmin.domains.description
          }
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
                if (withSending) {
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
              <InboxDnsSetup
                serviceId={serverId}
                domain={hostname}
                stage="ownership"
                senderId={withSending ? sender?.id : undefined}
                onApplyingChange={setApplyingDns}
              >
                <h4 className="mb-2 text-sm font-medium">{copy.verify}</h4>
                <DnsRecordFields
                  stacked
                  rec={{ type: "TXT", ...managedMailDomainProof(serverId, hostname) }}
                />
                {withSending && sender && (
                  <section className="mt-5 space-y-2">
                    <h4 className="text-sm font-medium">{t.emails.cloudClient.apiTitle}</h4>
                    {sender.state === "pending_dns" && <p className="text-sm text-muted-foreground">{copy.senderNext}</p>}
                    <DomainDnsRecords sender={sender} />
                  </section>
                )}
              </InboxDnsSetup>
              {mailHost && (
                <section className="space-y-2 border-t border-border/60 pt-4">
                  <h4 className="text-sm font-medium">{t.emails.cloudClient.inboxDnsRecords}</h4>
                  <p className="text-sm text-muted-foreground">{copy.cutover}</p>
                  <DnsRecordCard rec={managedInboxMx(hostname, mailHost)} domain={hostname} />
                </section>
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
