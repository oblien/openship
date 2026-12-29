import { type ComponentProps, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from "react";
import { isValidCustomHostname } from "@repo/core";
import { dedicatedInboxRecords, isValidInboxDomain, isManagedMailId, managedMailDomainProof, managedInboxMx, type SendingDomainStatus } from "@repo/contracts/managed-mail";
import { DomainSetupLayout } from "./domain-setup-card";
import { useSenderDomain } from "./sender-domain-form";
import { SenderDomainDetailSkeleton } from "./sender-domain-skeleton";
import { Icon } from "@repo/ui/icons";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { awaitingSenderActivation, senderDnsComplete, senderRecordRows } from "./sender-domain-verification";
import { InboxDnsSetup } from "../inbox-dns-setup";
import { DnsRecordsPanel } from "./_shared/dns-records-panel";
import type { DisplayDnsRecord } from "@/components/shared/DnsRecordsView";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/Switch";
import { useScopedResource } from "@/hooks/use-scoped-resource";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import { getActiveOrganizationId, getApiErrorCode } from "@/lib/api/client";
import { reportClientError } from "@/lib/error-reporting";
import { managedMailApi } from "@/lib/api/managed-mail";
import { useSendingApi, SendingApiProvider } from "../mail-sending-context";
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
  const sendingApi = useSendingApi();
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
        <SendingApiProvider value={sendingApi}><CreateDomainForm
          serverId={serverId}
          onCancel={() => hideModal(id)}
          onCreated={() => {
            hideModal(id);
            onCreated();
          }}
        /></SendingApiProvider>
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
  installation?: {
    draft?: string;
    ipv6?: string;
    allowSending: boolean;
    hostStatus?: ReactNode;
    saveDraft(domain: string, senderId?: string): Promise<void>;
    verify(domain: string, senderId?: string): Promise<void>;
  };
  onCancel?: () => void;
  onCreated: (domain: string) => void;
};

export function HostedDomainSetup({ senderId, ...form }: DomainFormProps & { senderId?: string }) {
  const { t } = useI18n();
  const sender = useSenderDomain(senderId);
  if (senderId && sender.error) return <div role="alert" className="space-y-3">
    <p className="text-sm text-danger">{sender.error}</p>
    <Button size="sm" variant="secondary" onClick={sender.refresh}>{t.actions.retry}</Button>
    {form.onCancel && <Button size="sm" variant="ghost" onClick={form.onCancel}>{t.chrome.window.back}</Button>}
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
  installation,
  onCreated,
}: DomainFormProps & { initialSender?: SendingDomainStatus }) {
  const sendingApi = useSendingApi();
  const { showToast } = useToast();
  const { t, locale } = useI18n();
  const initialDomain = initialSender?.domain ?? installation?.draft;
  const [domain, setDomain] = useState(initialDomain ?? "");
  const existingSender = !!initialSender && !installation;
  const canChooseSending = (installation?.allowSending ?? true) && !existingSender;
  const [withSending, setWithSending] = useState(canChooseSending && (!initialDomain || !!initialSender));
  const [sender, setSender] = useState(initialSender);

  const [inboxCreated, setInboxCreated] = useState(false);
  const organization = useRef(getActiveOrganizationId()).current;
  const [description, setDescription] = useState("");
  const [postmasterAlias, setPostmasterAlias] = useState("");
  const [defaultQuotaGB, setDefaultQuotaGB] = useState("");
  const hostname = domain.trim().toLowerCase();
  const selectedSender = (withSending || existingSender) && sender?.domain === hostname ? sender : undefined;
  const activating = selectedSender && awaitingSenderActivation(selectedSender);
  const managed = !!installation || isManagedMailId(serverId);
  const Form = managed ? InlineAdminForm : FormModalContent;
  const valid = installation ? isValidInboxDomain(hostname) : !hostname.startsWith("*") && isValidCustomHostname(hostname);
  const [review, setReview] = useState(!!initialDomain && managed && valid);
  const pollId = review && activating ? selectedSender.id : undefined;
  const activation = useScopedResource(useCallback(() => pollId ? sendingApi.sender(pollId) : Promise.resolve(null),
    [sendingApi, pollId]), pollId ? 15_000 : 0);
  useEffect(() => {
    const latest = activation.data;
    if (latest && latest.id === pollId && !awaitingSenderActivation(latest)) {
      setSender(current => current?.id === latest.id && awaitingSenderActivation(current) ? latest : current);
    }
  }, [activation.data, pollId]);
  const [checkedAt, setCheckedAt] = useState<Date>();
  const [applyingDns, setApplyingDns] = useState(false);
  const submitting = useRef(false);
  const { dialog, onKeyDown } = useDialogFocus(() => {
    if (!submitting.current && !applyingDns) onCancel?.();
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
  let title = create.title;
  if (review) title = t.emailsAdmin.overview.reviewDns;
  else if (installation) title = t.emails.cloudClient.addMailboxDomain;
  else if (existingSender) title = t.emails.cloudClient.addInboxDomain;
  const needsProof = !selectedSender || selectedSender.state === "pending_dns";
  let submitLabel = create.submit;
  if (managed) submitLabel = t.emailsAdmin.overview.reviewDns;
  if (review) submitLabel = needsProof ? copy.verifyAndAdd : copy.continueDns;
  if (inboxCreated && selectedSender) {
    submitLabel = selectedSender.state === "ready" ? t.emails.cloudClient.enableSending : t.emailsAdmin.dns.verify;
  } else if (installation && review) {
    submitLabel = installation.ipv6 ? "Verify and set up mail" : t.emailsAdmin.dns.verify;
    if (!installation.ipv6 && !selectedSender) submitLabel = t.emails.cloudClient.mailboxDomainSaved;
  }
  const reviewRecords: DisplayDnsRecord[] = selectedSender
    ? senderRecordRows(selectedSender, t.emails.cloudClient.verification.records)
    : [{ type: "TXT", ...managedMailDomainProof(serverId, hostname) }];
  if (installation?.ipv6 && valid) {
    const { aaaa, mx } = dedicatedInboxRecords(serverId, hostname, installation.ipv6);
    reviewRecords.push(aaaa, { ...mx, note: copy.cutover });
  } else if (mailHost) reviewRecords.push({ ...managedInboxMx(hostname, mailHost), note: copy.cutover });
  const awaitingSigning = selectedSender?.state === "pending_dns" && selectedSender.records.length === 1 && selectedSender.records[0].type === "TXT";
  const verification = t.emails.cloudClient.verification;
  const terminal = selectedSender?.state === "verification_failed" || selectedSender?.state === "disabled";
  let pendingStatus: string | undefined;
  if (review && selectedSender && !terminal && selectedSender.state !== "ready") {
    if (activating) pendingStatus = t.emails.cloudClient.testDelivery.activating;
    else if (awaitingSigning) pendingStatus = verification.ownershipHint;
    else if (installation || inboxCreated) pendingStatus = selectedSender.records.length
      ? interpolate(verification.progress, { confirmed: selectedSender.records.filter(r => r.status === "verified").length, total: selectedSender.records.length })
      : selectedSender.reason || verification.verifying;
  }
  function pendingMessage(code: string) {
    if (!review) return;
    if (code === "MAIL_DNS_PROOF_REQUIRED") return verification.ownershipHint;
    if (code === "MAIL_DNS_ADDRESS_PENDING" && installation?.ipv6) {
      const { aaaa } = dedicatedInboxRecords(serverId, hostname, installation.ipv6);
      return [verification.records.pending, aaaa.type + " " + aaaa.name].join(" · ");
    }
    if (code === "MAIL_DOMAIN_PENDING") return pendingStatus ?? verification.verifying;
  }
  const recordList = <>
    {reviewRecords.length > 0 && <DnsRecordsPanel domain={hostname} records={reviewRecords} />}
    {installation && !installation.ipv6 && <p role="status" className="mt-3 text-sm text-muted-foreground">{t.emails.cloudClient.awaitingMailAddress}</p>}
    {selectedSender && needsProof && !selectedSender.records.length &&
      <p role="status" className="text-sm text-muted-foreground">{interpolate(t.emailsAdmin.dns.noRecordsFor, { domain: hostname })}</p>}
  </>;
  useEffect(() => {
    if (review || initialDomain) content.current?.focus();
    else input.current?.focus();
  }, [review, initialDomain]);

  const submit = async () => {
    if (organization !== getActiveOrganizationId()) return onCancel?.();
    const active = () => mounted.current && organization === getActiveOrganizationId();
    if (!installation && !inboxCreated) {
      const res = await mailAdminApi.domains.create(serverId, {
        domain: hostname,
        ...(managed && selectedSender && { senderId: selectedSender.id }),
        description: description.trim() || undefined,
        postmasterAlias: (!managed && postmasterAlias.trim()) || undefined,
        defaultQuotaMB: defaultQuotaGB ? mailboxQuotaMB(defaultQuotaGB) : undefined,
      });
      if (!active()) return;
      setInboxCreated(true);
      if (res.dnsWarning) showToast(res.dnsWarning, "error");
    }
    if (managed && selectedSender && selectedSender.state !== "ready") {
      // Creating a hosted inbox checks ownership and can unlock signing records.
      // Read that result before asking the provider to verify on a subsequent action.
      const check = !!installation || inboxCreated;
      let result: SendingDomainStatus;
      try {
        result = check ? await sendingApi.verify(selectedSender.id) : await sendingApi.sender(selectedSender.id);
      } catch (error) {
        if (active() && check) {
          const latest = await sendingApi.sender(selectedSender.id).catch(refreshError => {
            reportClientError(refreshError, { component: "mail-domain-verification" });
          });
          if (active() && latest) setSender(latest);
        }
        throw error;
      }
      if (!active()) return;
      setSender(result);
      if (result.state !== "ready") return;
    }
    if (installation) await installation.verify(hostname, selectedSender?.id);
    else if (managed && selectedSender) await managedMailApi.connect(serverId, selectedSender.id);
    if (!active()) return;
    onCreated(hostname);
  };

  const fields = (
    <div className={managed ? "space-y-5 rounded-2xl bg-card p-5 sm:p-6" : "space-y-4"}>
      <Field label={create.domainLabel} hint={managed ? create.domainHint : undefined}>
        <Input
          name="domain"
          ref={input}
          variant="filled"
          type="text"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          dir="ltr"
          required
          readOnly={existingSender}
          value={domain}
          onChange={(e) => setDomain(e.target.value)}
          placeholder="acme.com"
        />
      </Field>
      {(!installation || canChooseSending) && <details>
        <DisclosureSummary className="text-sm text-muted-foreground">
          {t.emailsAdmin.panel.tabs.advanced}
        </DisclosureSummary>
        <div className="mt-4 space-y-4">
          {managed && canChooseSending && (
            <div className="flex items-center justify-between gap-4 not-last:border-b not-last:border-border/60 not-last:pb-4">
              <div>
                <span className="flex items-center gap-2 text-sm">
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
          {!installation && <>
            <Field label={t.emailsAdmin.domains.create.descLabel}>
              <Input
                variant="filled"
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t.emailsAdmin.domains.create.descPlaceholder}
              />
            </Field>
            {!managed && (
              <Field label={create.postmasterLabel} hint={create.postmasterHint}>
                <Input
                  variant="filled"
                  type="email"
                  autoCapitalize="none"
                  autoComplete="off"
                  spellCheck={false}
                  dir="ltr"
                  value={postmasterAlias}
                  onChange={(e) => setPostmasterAlias(e.target.value)}
                  placeholder="admin@acme.com"
                />
              </Field>
            )}
            <MailboxQuotaField
              label={t.emailsAdmin.domains.create.quotaLabel}
              hint={managed ? undefined : t.emailsAdmin.domains.create.quotaHint}
              limitMB={storageLimitMB}
              value={defaultQuotaGB}
              onChange={setDefaultQuotaGB}
            />
          </>}
        </div>
      </details>}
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
        description={t.emailsAdmin.domains.description}
        reviewDomain={review ? hostname : undefined}
        verified={selectedSender?.state === "ready"}
        status={pendingStatus}
        pendingMessage={pendingMessage}
        checkedAt={checkedAt && interpolate(verification.checkedAt, { time: checkedAt.toLocaleTimeString(locale) })}
        submitLabel={submitLabel}
        submittingLabel={
          review
            ? t.emails.cloudClient.verification.checking
            : managed
              ? undefined
              : create.submitting
        }
        onSubmit={async () => {
          if (organization !== getActiveOrganizationId()) return onCancel?.();
          submitting.current = true;
          setCheckedAt(undefined);
          try {
            if (managed && !review) {
              let identity = selectedSender;
              if (withSending && !identity) {
                const created = await sendingApi.domain(hostname);
                if (!created) return;
                identity = created;
                if (!mounted.current) return;
                if (organization !== getActiveOrganizationId()) return onCancel?.();
                setSender(identity);
              }
              if (installation) {
                await installation.saveDraft(hostname, identity?.id);
                if (!mounted.current || organization !== getActiveOrganizationId()) return;
              }
              setReview(true);
            } else {
              await submit();
            }
          } catch (error) {
            if (sendingApi.showUpgrade && getApiErrorCode(error) === "MAIL_INBOX_DOMAIN_LIMIT") sendingApi.showUpgrade("inboxDomains");
            else throw error;
          } finally {
            if (review && mounted.current && organization === getActiveOrganizationId()) setCheckedAt(new Date());
            submitting.current = false;
          }
        }}
        onCancel={inboxCreated ? () => onCreated(hostname) : review ? () => setReview(false) : onCancel}
        cancelLabel={inboxCreated ? t.emailsAdmin.shared.close : review ? t.chrome.window.back : undefined}
        disabled={applyingDns || (managed ? !valid : !hostname) || (!!installation && review && !installation.ipv6 && !selectedSender)}
        cancelDisabled={applyingDns}
      >
        {review && terminal && selectedSender && <p role="alert" className="text-sm text-danger">
          {selectedSender.reason ?? (selectedSender.state === "disabled" ? t.emailsAdmin.domains.disabled : verification.failed)}
        </p>}
        {review ? (
          installation?.ipv6 || needsProof || (selectedSender?.records.length && !senderDnsComplete(selectedSender)) ? (
            <InboxDnsSetup serviceId={serverId} domain={hostname} stage={installation ? "setup" : "ownership"}
              senderId={selectedSender?.id} refreshKey={Date.parse(selectedSender?.checkedAt ?? "") || 0} onApplyingChange={setApplyingDns}>
              {recordList}
            </InboxDnsSetup>
          ) : recordList
        ) : (
          managed ? <DomainSetupLayout mode="hosted" sending={withSending || existingSender}>{fields}</DomainSetupLayout> : fields
        )}
        {installation?.hostStatus && <div className="text-sm text-muted-foreground">{installation.hostStatus}</div>}
      </Form>
    </div>
  );
}
