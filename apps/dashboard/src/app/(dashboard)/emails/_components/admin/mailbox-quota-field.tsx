import { createContext } from "react";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { Input } from "@/components/ui/input";
import { Field } from "./_shared/form-modal-content";

export const HostedMailboxContext = createContext<{ storageMB?: number; openDomainSetup?(senderId?: string): void }>({});

export function mailboxQuotaMB(gb: string) {
  const value = Number(gb);
  return value > 0 ? Math.max(1, Math.round(value * 1024)) : 0;
}

export function MailboxQuotaField({ label, hint, limitMB, value, onChange, placeholder }: {
  label: string;
  hint?: string;
  limitMB?: number;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  const { t } = useI18n();
  const maxGB = limitMB === undefined ? undefined : limitMB / 1024;
  return (
    <Field label={label} hint={maxGB === undefined ? hint : interpolate(t.emails.cloudClient.mailboxStorageLimit, { limit: maxGB })}>
      <Input variant="filled" type="number" min={0} max={maxGB} step="any"
        value={value} onChange={event => onChange(event.target.value)} placeholder={placeholder} />
    </Field>
  );
}
