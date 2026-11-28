import { type ComponentProps, useState } from "react";
import { isValidCustomHostname } from "@repo/core";
import { isManagedMailId, managedMailDomainProof } from "@repo/contracts/managed-mail";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { DnsRecordCard } from "@/components/shared/DnsRecordsView";
import { Button } from "@/components/ui/button";
import { useModal } from "@/context/ModalContext";
import { useToast } from "@/context/ToastContext";
import { mailAdminApi } from "@/lib/api";
import { Field, FormModalContent, inputClassName } from "./_shared/form-modal-content";

export function AddDomainButton({ serverId, onCreated, size }: {
  serverId: string;
  onCreated: () => void;
  size?: ComponentProps<typeof Button>["size"];
}) {
  const { t } = useI18n();
  const { showModal, hideModal } = useModal();
  function open() {
    const id = showModal({
      maxWidth: "520px",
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
    <Button size={size} onClick={open}>
      <Icon name="plus" />{t.emailsAdmin.domains.addDomain}
    </Button>
  );
}

function CreateDomainForm({
  serverId,
  onCancel,
  onCreated,
}: {
  serverId: string;
  onCancel: () => void;
  onCreated: () => void;
}) {
  const { showToast } = useToast();
  const { t } = useI18n();
  const [domain, setDomain] = useState("");
  const [description, setDescription] = useState("");
  const [defaultQuotaGB, setDefaultQuotaGB] = useState("");
  const hostname = domain.trim().toLowerCase();
  const managed = isManagedMailId(serverId);
  const proof = managed && !hostname.startsWith("*") && isValidCustomHostname(hostname)
    ? managedMailDomainProof(serverId, hostname)
    : null;

  const submit = async () => {
    const res = await mailAdminApi.domains.create(serverId, {
      domain: hostname,
      description: description.trim() || undefined,
      defaultQuotaMB: defaultQuotaGB
        ? Math.round(Number(defaultQuotaGB) * 1024)
        : undefined,
    });
    if (res.dnsWarning) {
      // The domain row was created but DKIM/DNS provisioning failed -
      // surface the reason so the operator knows why no banner will
      // appear and what to fix.
      showToast(res.dnsWarning, "error");
    }
    onCreated();
  };

  return (
    <FormModalContent
      title={t.emailsAdmin.domains.create.title}
      description={t.emailsAdmin.domains.create.description}
      submitLabel={t.emailsAdmin.domains.create.submit}
      submittingLabel={t.emailsAdmin.domains.create.submitting}
      onSubmit={submit}
      onCancel={onCancel}
      disabled={managed ? !proof : !hostname}
    >
      <Field label={t.emailsAdmin.domains.create.domainLabel} hint={t.emailsAdmin.domains.create.domainHint}>
        <input
          type="text"
          autoFocus
          value={domain}
          onChange={(e) => setDomain(e.target.value)}
          placeholder="acme.com"
          className={inputClassName}
        />
      </Field>
      {proof && (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">{t.deploy.dns.addRecordsFor} <bdi>{hostname}</bdi></p>
          <DnsRecordCard rec={{ type: "TXT", ...proof }} />
        </div>
      )}
      <Field label={t.emailsAdmin.domains.create.descLabel} hint={t.emailsAdmin.domains.create.descHint}>
        <input
          type="text"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder={t.emailsAdmin.domains.create.descPlaceholder}
          className={inputClassName}
        />
      </Field>
      <Field
        label={t.emailsAdmin.domains.create.quotaLabel}
        hint={managed ? undefined : t.emailsAdmin.domains.create.quotaHint}
      >
        <input
          type="number"
          min={0}
          step={0.5}
          value={defaultQuotaGB}
          onChange={(e) => setDefaultQuotaGB(e.target.value)}
          placeholder="5"
          className={inputClassName}
        />
      </Field>
    </FormModalContent>
  );
}
