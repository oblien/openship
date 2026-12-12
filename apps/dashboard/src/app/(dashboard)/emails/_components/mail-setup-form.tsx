"use client";

import { RegionSelect } from "@/components/ui/RegionSelect";
import { AWS_SMTP_REGIONS } from "@repo/core";
import { Icon as UiIcon } from "@repo/ui/icons";

import { useId, useState } from "react";
import { Input } from "@/components/ui/input";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { cn } from "@/lib/utils";
import { isValidInboxDomain, type ManagedMailSummary, type SendingDomainStatus } from "@repo/contracts/managed-mail";
import type { ConfigureRelayPayload } from "@/lib/api/mail-admin";
import { Logo } from "@/components/logo";
import { Button } from "@/components/ui/button";
import { useResourceScope, useScopedMutation } from "@/hooks/use-scoped-resource";
import { MailPlanScope, useSendingApi } from "./mail-sending-context";
import { SenderDomainVerification } from "./admin/sender-domain-verification";
import { SetupSendingPlans, type SendingPlanOption } from "./setup-sending-plans";
import { mailHostname, relayProvider } from "@repo/core";
import ServerSelector, { type ServerOption } from "@/components/shared/ServerSelector";
import { AdoptMailModal } from "./adopt-mail-modal";
import { MAIL_PROVIDERS, mailProvider, type MailProvider, type MailProviderId } from "@/lib/mail-providers";
import { AppLogo } from "@/components/AppLogo";
import { useI18n, interpolate } from "@/components/i18n-provider";

// Smarthost-capable presets only — the send-only relays plus a plain SMTP
// server. Same filter the Sending tab uses; Gmail/Fastmail are mailbox
// providers, not smarthosts, so they never appear here.
const RELAY_PRESETS = MAIL_PROVIDERS.filter((p) => p.sendOnly || p.id === "custom");

const providerLabel = (provider: MailProvider) => provider.id === "oblien" ? "Oblien SMTP" : provider.label;

// Mirror the backend floor (mailPasswordError, mail.controller.ts): a shorter
// admin password is rejected 400 mid-SSE-stream, so block it at the button and
// state the rule in the hint rather than surfacing that failure after kickoff.
const PASSWORD_MIN = 12;

/**
 * Browser-side strong-password generation. 18 random bytes →
 * base64url-encoded (24-char). Same scheme used in the change-password
 * modal so behavior is consistent across "set" and "rotate" flows.
 */
function generatePassword(): string {
  const buf = new Uint8Array(18);
  crypto.getRandomValues(buf);
  return btoa(String.fromCharCode(...buf))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export type SetupRelay =
  | { kind: "managed"; senderId: string; serviceId?: string }
  | { kind: "smtp"; settings: ConfigureRelayPayload }
  | { kind: "direct" };

function smtpDefaults(provider: MailProviderId) {
  const spec = relayProvider(mailProvider(provider).backendProvider);
  return {
    provider,
    region: "us-east-1",
    host: spec.regional ? "" : spec.hostTemplate ?? "",
    port: String(spec.defaultPort),
    username: spec.username ?? "",
    password: "",
  };
}

interface MailSetupFormProps {
  domain: string;
  adminPassword: string;
  running: boolean;
  selectedServerId: string | null;
  onDomainChange: (v: string) => void;
  onPasswordChange: (v: string) => void;
  onServerSelect: (s: ServerOption | null) => void;
  onStart: (relay: SetupRelay) => void;
  /** Called after an existing mail server is re-adopted from a scan. */
  onAdopted: (serverId: string) => void;
}

export function MailSetupForm({
  domain,
  adminPassword,
  running,
  selectedServerId,
  onDomainChange,
  onPasswordChange,
  onServerSelect,
  onStart,
  onAdopted,
}: MailSetupFormProps) {
  const { t } = useI18n();
  const [adoptOpen, setAdoptOpen] = useState(false);
  const rl = t.emails.setup.relay;
  const [mode, setMode] = useState<SetupRelay["kind"]>("managed");
  const [relay, setRelay] = useState(() => smtpDefaults("custom"));
  // Field labels for the shared relay fields come from the Sending tab's
  // namespace so the two surfaces read identically (and stay translated in one
  // place). English is the source of truth; other locales fall back to it.
  const sa = t.emailsAdmin.sending;

  // Everything provider-specific is DATA from the shared registry, not a branch:
  // whether the host is regional (region field) or fixed/custom (host field),
  // the default port, and the mandated SASL username.
  const preset = mailProvider(relay.provider);
  const spec = relayProvider(preset.backendProvider);

  const canStart = !!domain.trim() && adminPassword.length >= PASSWORD_MIN && !!selectedServerId && !running;
  const port = Number(relay.port);
  const relayPortOk = /^\d{1,5}$/.test(relay.port.trim()) && port >= 1 && port <= 65535;
  const target = spec.regional ? relay.region.trim() : relay.host.trim() || spec.hostTemplate;
  const smtpReady = !!target && relayPortOk && !!relay.username.trim() && !!relay.password.trim();
  function startManualSetup() {
    if (mode === "direct") return onStart({ kind: "direct" });
    if (mode !== "smtp" || !smtpReady) return;
    onStart({ kind: "smtp", settings: {
      provider: spec.id,
      scope: "all",
      region: spec.regional ? target : undefined,
      host: spec.regional ? undefined : target,
      port,
      username: relay.username.trim(),
      password: relay.password,
    } });
  }
  const copy = t.emails.setup;
  const scope = useResourceScope();
  const [dialog, setDialog] = useState<"plans" | "limit" | null>(null);
  const [selection, setSelection] = useState<{
    scope: string;
    plan: SendingPlanOption;
    summary: ManagedMailSummary;
    sender?: SendingDomainStatus;
  }>();
  const managed = mode === "managed" && selection?.scope === scope ? selection : undefined;
  const serviceId = managed?.plan.value === "account" ? undefined : managed?.plan.value;
  const name = domain.trim().toLowerCase();
  const sender = managed?.sender?.domain === name ? managed.sender : undefined;
  const choices = [
    { kind: "managed", label: rl.managed, icon: <Logo size={16} className="border-current" /> },
    { kind: "smtp", label: rl.custom, icon: <UiIcon name="server" /> },
    { kind: "direct", label: sa.modeDirectTitle, icon: <UiIcon name="send" /> },
  ] as const;
  const delivery = managed?.plan.label ?? (mode === "smtp" ? providerLabel(preset) : mode === "direct" ? sa.modeDirectTitle : rl.managed);

  function updateSender(result: SendingDomainStatus) {
    if (result.domain === name && managed) {
      setSelection(current => current === managed ? { ...managed, sender: result } : current);
    }
  }

  function setupAction() {
    if (mode !== "managed") {
      return (
        <Button className="w-full" onClick={startManualSetup} disabled={!canStart || (mode === "smtp" && !smtpReady)}>
          {copy.startSetup}<UiIcon name="arrow-right" className="rtl:rotate-180" />
        </Button>
      );
    }
    if (!managed) {
      return (
        <Button className="w-full" aria-haspopup="dialog" disabled={running} onClick={() => setDialog("plans")}>
          {t.deploy.targetStep.continue}<UiIcon name="arrow-right" className="rtl:rotate-180" />
        </Button>
      );
    }
    if (!sender) return <ConnectSetupDomain key={name} domain={name} disabled={running} onConnected={updateSender} />;
    if (sender.state !== "ready") return null;
    return (
      <Button className="w-full" disabled={!canStart} onClick={() => onStart({ kind: "managed", senderId: sender.id, serviceId })}>
        {copy.startSetup}<UiIcon name="arrow-right" className="rtl:rotate-180" />
      </Button>
    );
  }

  return (
    <MailPlanScope
      serviceId={serviceId}
      summary={serviceId ? undefined : managed?.summary}
      onSendingLimit={!serviceId && managed?.summary.plan === "included" ? () => setDialog("limit") : undefined}
    >
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_20rem] xl:grid-cols-[minmax(0,1fr)_22rem] xl:gap-6">
        <div className="min-w-0 space-y-4">
          <section className="space-y-5 rounded-2xl bg-card p-5 sm:p-6">
            <h2 className="text-lg font-medium">{copy.title}</h2>
            <ServerSelector value={selectedServerId} onSelect={onServerSelect} disabled={running} />
            <label className="block space-y-2 text-sm font-medium">
              <span className="block">{copy.domainLabel}</span>
              <Input
                variant="filled"
                dir="ltr"
                autoCapitalize="none"
                spellCheck={false}
                value={domain}
                onChange={event => {
                  if (selection?.sender) setSelection({ ...selection, sender: undefined });
                  onDomainChange(event.target.value);
                }}
                aria-label={copy.domainLabel}
                placeholder={copy.domainPlaceholder}
                className="bg-background font-normal"
              />
            </label>
            <div className="space-y-2">
              <RelayField label={copy.adminPasswordLabel} type="password" generate value={adminPassword} onChange={onPasswordChange} placeholder={copy.passwordPlaceholder} />
              <p className="text-xs leading-relaxed text-muted-foreground">{copy.passwordHint}</p>
            </div>
          </section>

          <section className="space-y-4 rounded-2xl bg-card p-5 sm:p-6">
            <h2 className="text-lg font-medium">{sa.title}</h2>
            <div role="group" aria-label={sa.title} className="flex flex-wrap gap-1 rounded-2xl bg-background p-1">
              {choices.map(choice => (
                <Button
                  key={choice.kind}
                  variant="ghost"
                  type="button"
                  aria-pressed={mode === choice.kind}
                  className="h-auto min-h-10 flex-auto whitespace-normal px-3 aria-pressed:bg-secondary aria-pressed:text-foreground"
                  onClick={() => setMode(choice.kind)}
                  disabled={running}
                >
                  {choice.icon}{choice.label}
                </Button>
              ))}
            </div>
            {mode === "managed" && <p className="text-sm leading-relaxed text-muted-foreground">{t.emails.cloudClient.apiRelayHint}</p>}
            {mode === "direct" && <p className="text-sm leading-relaxed text-muted-foreground">{sa.modeDirectDesc}</p>}
            {mode === "smtp" && (
              <div className="space-y-4">
                <div className="space-y-2">
                  <p className="text-sm font-medium">{sa.provider}</p>
                  <CustomSelect
                    aria-label={sa.provider}
                    variant="filled"
                    triggerClassName="bg-muted/50 hover:bg-muted"
                    value={relay.provider}
                    options={RELAY_PRESETS.map(provider => ({
                      value: provider.id,
                      label: providerLabel(provider),
                      icon: provider.logo || provider.logoSrc
                        ? <AppLogo slug={provider.logo} src={provider.logoSrc} className="size-4" />
                        : <UiIcon name="server" className="size-4" />,
                    }))}
                    onChange={id => { if (id !== relay.provider) setRelay(smtpDefaults(id)); }}
                  />
                  {preset.hint && <p className="text-xs text-muted-foreground">{preset.hint}</p>}
                </div>
                <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_8rem]">
                  {spec.id === "ses" ? (
                    <RegionSelect regions={AWS_SMTP_REGIONS} value={relay.region} onChange={(region) => setRelay({ ...relay, region })} label={interpolate(sa.regionFor, { provider: spec.label })} />
                  ) : spec.regional ? (
                    <RelayField label={interpolate(sa.regionFor, { provider: spec.label })} value={relay.region}
                      onChange={region => setRelay({ ...relay, region })} placeholder="us-east-1" />
                  ) : (
                    <RelayField label={sa.host} value={relay.host}
                      onChange={host => setRelay({ ...relay, host })} placeholder="smtp.example.com" />
                  )}
                  <RelayField label={sa.port} value={relay.port} onChange={port => setRelay({ ...relay, port })}
                    placeholder="587" invalid={!relayPortOk} />
                </div>
                <div key={relay.provider} className="grid gap-4 sm:grid-cols-2">
                  <RelayField label={rl.username} value={relay.username} onChange={username => setRelay({ ...relay, username })} placeholder={spec.username || "smtp-user"} />
                  <RelayField label={rl.password} value={relay.password} onChange={password => setRelay({ ...relay, password })} type="password" />
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">{rl.perDomainNote}</p>
              </div>
            )}
          </section>
          {sender && (
            <section className="rounded-2xl bg-card p-5 sm:p-6">
              <SenderDomainVerification key={sender.id} sender={sender} onVerified={updateSender} disabled={running} />
            </section>
          )}
        </div>

        <aside className="min-w-0 space-y-4 lg:sticky lg:top-6">
          <section className="space-y-5 rounded-2xl bg-card p-5">
            <h2 className="text-lg font-medium">{t.emailsAdmin.overview.mailServer}</h2>
            <dl className="space-y-5">
              {([
                { icon: "globe", label: t.emailsAdmin.overview.hostname, value: mailHostname(name || copy.domainPlaceholder) },
                { icon: "mail", label: t.emailsAdmin.mailboxes.postmaster, value: "postmaster@" + (name || copy.domainPlaceholder) },
                { icon: "send", label: sa.title, value: delivery },
              ] as const).map(item => (
                <div key={item.label} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5">
                  <dt className="contents">
                    <span className="row-span-2 grid size-9 place-items-center self-center rounded-xl bg-muted/60 text-foreground/80">
                      <UiIcon name={item.icon} className="size-4.5" />
                    </span>
                    <span className="text-xs text-muted-foreground">{item.label}</span>
                  </dt>
                  <dd className="wrap-anywhere text-sm font-medium"><bdi>{item.value}</bdi></dd>
                </div>
              ))}
            </dl>
            <div className="space-y-2">
              {setupAction()}
              {managed && (
                <Button variant="ghost" size="sm" className="w-full" onClick={() => setDialog("plans")}>{t.emails.cloudClient.browsePlans}</Button>
              )}
            </div>
          </section>
          <SetupDetails direct={mode === "direct"} />
          <Button variant="link" className="h-auto w-full whitespace-normal text-muted-foreground" onClick={() => setAdoptOpen(true)} disabled={running}>
            {copy.adoptCta}
          </Button>
        </aside>
      </div>

      {dialog && (
        <SetupSendingPlans
          key={scope}
          atLimit={dialog === "limit" && !!managed}
          onClose={() => setDialog(null)}
          onSelect={(plan, summary) => {
            setSelection({ scope, plan, summary });
            setDialog(null);
          }}
        />
      )}
      <AdoptMailModal isOpen={adoptOpen} onClose={() => setAdoptOpen(false)} onAdopted={onAdopted} />
    </MailPlanScope>
  );
}

function SetupDetails({ direct }: { direct: boolean }) {
  const { t } = useI18n();
  const copy = t.emails.setup;
  const f = copy.features;
  return (
    <div className="space-y-3 rounded-2xl bg-card px-5 py-4 text-sm">
      <details>
        <DisclosureSummary className="font-medium">{copy.prerequisites}</DisclosureSummary>
        <ul className="mt-3 list-disc space-y-2 ps-5 text-muted-foreground">
          <li>{copy.prereq1}</li>
          <li>{direct ? copy.prereq2 : copy.prereq2Relay}</li>
          <li>{copy.prereq3}</li>
        </ul>
      </details>
      <details>
        <DisclosureSummary className="font-medium">{copy.whatInstalled}</DisclosureSummary>
        <dl className="mt-3 space-y-3">
          {[[f.stackLabel, f.stackDesc], [f.sslLabel, f.sslDesc], [f.dnsLabel, f.dnsDesc], [f.adminLabel, f.adminDesc]].map(([label, desc]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd className="text-xs text-muted-foreground">{desc}</dd>
            </div>
          ))}
        </dl>
      </details>
    </div>
  );
}

function ConnectSetupDomain({ domain, disabled, onConnected }: {
  domain: string;
  disabled: boolean;
  onConnected: (sender: SendingDomainStatus) => void;
}) {
  const { t } = useI18n();
  const api = useSendingApi();
  const { busy, error, execute } = useScopedMutation();
  async function connect() {
    const result = await execute(() => api.domain(domain));
    if (result) onConnected(result);
  }
  return (
    <>
      <Button className="w-full" disabled={disabled || busy || !isValidInboxDomain(domain)} onClick={connect}>
        {t.emails.cloudClient.connectSender}<UiIcon name="arrow-right" className="rtl:rotate-180" />
      </Button>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    </>
  );
}

function RelayField({ label, value, onChange, placeholder, type = "text", invalid, generate }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  type?: "text" | "password";
  invalid?: boolean;
  generate?: boolean;
}) {
  const { t } = useI18n();
  const [revealed, setRevealed] = useState(false);
  const password = type === "password";
  const id = useId();
  return (
    <div className="min-w-0 space-y-2">
      <label htmlFor={id} className="block text-sm font-medium">{label}</label>
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Input
            id={id}
            variant="filled"
            aria-label={label}
            aria-invalid={invalid}
            type={password && !revealed ? "password" : "text"}
            dir="ltr"
            autoComplete={password ? "new-password" : "off"}
            spellCheck={false}
            value={value}
            onChange={event => onChange(event.target.value)}
            placeholder={placeholder}
            className={cn("bg-background aria-invalid:ring-2 aria-invalid:ring-danger/60", password && "pe-11")}
          />
          {password && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="absolute right-1 top-1/2 -translate-y-1/2"
              onClick={() => setRevealed(current => !current)}
              aria-label={revealed ? t.auth.hidePassword : t.auth.showPassword}
            >
              <UiIcon name={revealed ? "eye-off" : "eye"} />
            </Button>
          )}
        </div>
        {generate && (
          <Button
            type="button"
            variant="secondary"
            className="h-11 px-3"
            title={t.emails.setup.generateTitle}
            onClick={() => { onChange(generatePassword()); setRevealed(true); }}
          >
            <UiIcon name="sparkles" />{t.emails.setup.generate}
          </Button>
        )}
      </div>
    </div>
  );
}
