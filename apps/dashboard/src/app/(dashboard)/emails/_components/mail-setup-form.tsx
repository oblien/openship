"use client";

import { Icon as UiIcon } from "@repo/ui/icons";

import { useState } from "react";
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
import { MAIL_PROVIDERS, mailProvider, type MailProviderId } from "@/lib/mail-providers";
import { AppLogo } from "@/components/AppLogo";
import { useI18n, interpolate } from "@/components/i18n-provider";

// Smarthost-capable presets only — the send-only relays plus a plain SMTP
// server. Same filter the Sending tab uses; Gmail/Fastmail are mailbox
// providers, not smarthosts, so they never appear here.
const RELAY_PRESETS = MAIL_PROVIDERS.filter((p) => p.sendOnly || p.id === "custom");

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
  const [relay, onRelayChange] = useState(() => smtpDefaults("custom"));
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
  return (
    <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_380px] gap-6">
      {/* Setup form */}
      <div className="bg-card rounded-2xl border border-border/50 p-6">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-10 h-10 rounded-xl bg-violet-500/10 flex items-center justify-center">
            <UiIcon name="mail" className="size-5 text-violet-500" />
          </div>
          <div>
            <h2 className="text-lg font-medium text-foreground">{t.emails.setup.title}</h2>
            <p className="text-sm text-muted-foreground">
              {t.emails.setup.subtitle}
            </p>
          </div>
        </div>

        {/* Always show the server picker. Even when the page auto-selected the
            sole server, the operator must be able to confirm WHICH server mail
            installs on, switch to a different one, or add a new server (the
            selector's built-in "Add server" opens the panel as a modal, so mail
            setup survives). Auto-select is a convenient default, not a reason to
            hide the choice. */}
        <ServerSelector value={selectedServerId} onSelect={onServerSelect} />

        <div className="space-y-4 mb-6">
          <div>
            <label className="block text-sm font-medium text-foreground mb-1.5">
              {t.emails.setup.domainLabel}
            </label>
            <input
              type="text"
              aria-label={t.emails.setup.domainLabel}
              value={domain}
              onChange={(e) => onDomainChange(e.target.value)}
              placeholder={t.emails.setup.domainPlaceholder}
              className="w-full px-3 py-2.5 rounded-xl border border-border bg-background text-sm placeholder:text-muted-foreground/50 focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
            />
            <p className="text-xs text-muted-foreground mt-1.5">
              {t.emails.setup.willBeAtBefore}
              <strong className="break-all">{mailHostname(domain || "example.com")}</strong>
            </p>
          </div>

          <div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 mb-1.5">
              <label className="block text-sm font-medium text-foreground">
                {t.emails.setup.adminPasswordLabel}
              </label>
              <span className="min-w-0 break-all text-xs text-muted-foreground/70">
                postmaster@{domain || "your-domain.com"}
              </span>
            </div>
            <PasswordField
              value={adminPassword}
              onChange={onPasswordChange}
              placeholder={t.emails.setup.passwordPlaceholder}
            />
            <p className="text-xs text-muted-foreground mt-1.5">
              {t.emails.setup.passwordHint}
            </p>
          </div>

          <section className="space-y-3 border-t border-border/60 pt-4">
            <div>
              <h3 className="text-sm font-medium">{sa.title}</h3>
              <p className="mt-1 text-xs text-muted-foreground">{sa.subtitle}</p>
            </div>
            <div role="group" aria-label={sa.title} className="flex flex-wrap gap-2">
              {(["managed", "smtp", "direct"] as const).map(choice => (
                <Button key={choice} type="button" variant="secondary" aria-pressed={mode === choice}
                  className="h-auto min-h-10 whitespace-normal border border-transparent aria-pressed:border-primary/40 aria-pressed:bg-primary/10"
                  onClick={() => setMode(choice)} disabled={running}>
                  {choice === "managed" ? <Logo size={16} /> : <UiIcon name={choice === "smtp" ? "server" : "send"} className="size-4" />}
                  {choice === "managed" ? rl.managed : choice === "smtp" ? rl.custom : sa.modeDirectTitle}
                </Button>
              ))}
            </div>
            {mode === "managed" && <p className="text-xs leading-relaxed text-muted-foreground">{t.emails.cloudClient.apiRelayHint}</p>}
            {mode === "direct" && <p className="text-xs text-muted-foreground">{sa.modeDirectDesc}</p>}
            {mode === "smtp" && (
              <div className="space-y-3">
                {/* Provider picker */}
                <div className="flex flex-wrap gap-2">
                  {RELAY_PRESETS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => { if (relay.provider !== p.id) onRelayChange(smtpDefaults(p.id)); }}
                      aria-pressed={relay.provider === p.id}
                      className={`inline-flex items-center gap-2 rounded-xl border px-3 py-2 text-sm transition-all ${
                        relay.provider === p.id
                          ? "border-primary/40 bg-primary/[0.06] text-foreground"
                          : "border-border/50 text-muted-foreground hover:bg-muted/30"
                      }`}
                    >
                      {p.logo || p.logoSrc
                        ? <AppLogo slug={p.logo} src={p.logoSrc} className="size-4" />
                        : <UiIcon name="server" className="size-4" />}
                      {p.id === "oblien" ? "Oblien SMTP" : p.label}
                    </button>
                  ))}
                </div>
                {preset.hint && <p className="text-xs text-muted-foreground/80">{preset.hint}</p>}

                <div className="grid gap-3 sm:grid-cols-2">
                  {spec.regional ? (
                    <RelayField
                      label={interpolate(sa.regionFor, { provider: spec.label })}
                      value={relay.region}
                      onChange={(v) => onRelayChange({ ...relay, region: v })}
                      placeholder="us-east-1"
                    />
                  ) : (
                    <RelayField
                      label={sa.host}
                      value={relay.host}
                      onChange={(v) => onRelayChange({ ...relay, host: v })}
                      placeholder="smtp.example.com"
                    />
                  )}
                  <RelayField
                    label={sa.port}
                    value={relay.port}
                    onChange={(v) => onRelayChange({ ...relay, port: v })}
                    placeholder="587"
                    invalid={!relayPortOk}
                  />
                  <RelayField label={rl.username} value={relay.username} onChange={(v) => onRelayChange({ ...relay, username: v })} placeholder={spec.username || "smtp-user"} />
                  <RelayField label={rl.password} value={relay.password} onChange={(v) => onRelayChange({ ...relay, password: v })} placeholder="" type="password" />
                  <p className="sm:col-span-2 text-xs text-muted-foreground/80">{rl.perDomainNote}</p>
                </div>
              </div>
            )}
          </section>
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {mode === "managed" ? (
            <ManagedSetup domain={domain.trim().toLowerCase()} canStart={canStart} running={running} onStart={onStart} />
          ) : (
            <Button type="button" onClick={startManualSetup} disabled={!canStart || (mode === "smtp" && !smtpReady)}>
              <UiIcon name="play" className="size-4" />
              {t.emails.setup.startSetup}
            </Button>
          )}
          {/* Disaster recovery: re-adopt a mail server already installed on a
              server (e.g. after losing the orchestrator PC) without reinstalling. */}
          <button
            type="button"
            onClick={() => setAdoptOpen(true)}
            disabled={running}
            className="text-sm text-muted-foreground hover:text-foreground underline-offset-2 hover:underline disabled:opacity-50"
          >
            {t.emails.setup.adoptCta}
          </button>
        </div>
      </div>

      <AdoptMailModal
        isOpen={adoptOpen}
        onClose={() => setAdoptOpen(false)}
        onAdopted={onAdopted}
      />

      {/* Info sidebar */}
      <div className="space-y-4">
        <div className="bg-card rounded-2xl border border-border/50 p-5">
          <p className="text-xs text-muted-foreground/60 uppercase tracking-wider font-semibold mb-4">
            {t.emails.setup.whatInstalled}
          </p>
          <div className="space-y-3">
            {[
              { icon: "server" as const, label: t.emails.setup.features.stackLabel, desc: t.emails.setup.features.stackDesc },
              { icon: "shield" as const, label: t.emails.setup.features.sslLabel, desc: t.emails.setup.features.sslDesc },
              { icon: "globe" as const, label: t.emails.setup.features.dnsLabel, desc: t.emails.setup.features.dnsDesc },
              { icon: "key" as const, label: t.emails.setup.features.adminLabel, desc: t.emails.setup.features.adminDesc },
            ].map((item) => (
              <div key={item.label} className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center shrink-0">
                  <UiIcon name={item.icon} className="size-4 text-muted-foreground" />
                </div>
                <div>
                  <p className="text-sm font-medium text-foreground">{item.label}</p>
                  <p className="text-xs text-muted-foreground">{item.desc}</p>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="bg-warning-bg border border-warning-border rounded-2xl p-5">
          <div className="flex items-start gap-3">
            <UiIcon name="warning" className="size-4 text-warning mt-0.5 shrink-0" />
            <div>
              <p className="text-sm font-medium text-foreground">{t.emails.setup.prerequisites}</p>
              <ul className="text-xs text-muted-foreground mt-1.5 space-y-1 list-disc list-inside">
                <li>{t.emails.setup.prereq1}</li>
                {/* With a relay, outbound never touches :25 (it goes through the
                    provider's submission port), so the provider-block prereq no
                    longer applies — but :25 is still how this server RECEIVES mail. */}
                <li>{mode === "direct" ? t.emails.setup.prereq2 : t.emails.setup.prereq2Relay}</li>
                <li>{t.emails.setup.prereq3}</li>
              </ul>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

type ManagedSetupProps = Pick<MailSetupFormProps, "domain" | "running" | "onStart"> & { canStart: boolean };

function ManagedSetup(props: ManagedSetupProps) {
  const { t } = useI18n();
  const [dialog, setDialog] = useState<"plans" | "limit" | null>(null);
  const scope = useResourceScope();
  const [selection, setSelection] = useState<{ scope: string; plan: SendingPlanOption; summary: ManagedMailSummary }>();
  const plan = selection?.scope === scope ? selection.plan : undefined;
  const serviceId = plan?.value === "account" ? undefined : plan?.value;
  return (
    <>
      {plan ? (
        <div className="w-full space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="break-words">{plan.label}</span>
            <Button variant="link" size="sm" onClick={() => setDialog("plans")}>{t.emails.cloudClient.browsePlans}</Button>
          </div>
          <MailPlanScope
            serviceId={serviceId}
            summary={serviceId ? undefined : selection?.summary}
            onSendingLimit={!serviceId && selection?.summary.plan === "included" ? () => setDialog("limit") : undefined}
          >
            <SetupSender key={props.domain} {...props} serviceId={serviceId} />
          </MailPlanScope>
        </div>
      ) : (
        <Button type="button" aria-haspopup="dialog" disabled={props.running} onClick={() => setDialog("plans")}>
          {t.deploy.targetStep.continue}<UiIcon name="arrow-right" className="size-4 rtl:rotate-180" />
        </Button>
      )}
      {dialog && (
        <SetupSendingPlans
          key={scope}
          atLimit={dialog === "limit" && !!plan}
          onClose={() => setDialog(null)}
          onSelect={(plan, summary) => {
            setSelection({ scope, plan, summary });
            setDialog(null);
          }}
        />
      )}
    </>
  );
}

function SetupSender({ domain, running, canStart, serviceId, onStart }: ManagedSetupProps & { serviceId?: string }) {
  const { t } = useI18n();
  const api = useSendingApi();
  const { busy, error, execute } = useScopedMutation();
  const [sender, setSender] = useState<SendingDomainStatus>();
  async function connect() {
    const result = await execute(() => api.domain(domain));
    if (result) setSender(result);
  }
  return (
    <>
      {sender ? (
        <SenderDomainVerification sender={sender} onVerified={setSender} disabled={running} />
      ) : (
        <Button type="button" disabled={running || busy || !isValidInboxDomain(domain)} onClick={connect}>
          {t.emails.cloudClient.connectSender}
        </Button>
      )}
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      {sender?.state === "ready" && sender.domain === domain && (
        <Button type="button" disabled={!canStart} onClick={() => onStart({ kind: "managed", senderId: sender.id, serviceId })}>
          <UiIcon name="play" className="size-4" />{t.emails.setup.startSetup}
        </Button>
      )}
    </>
  );
}

// ─── Simple labeled field (relay setup) ─────────────────────────────────────

function RelayField({
  label,
  value,
  onChange,
  placeholder,
  type = "text",
  invalid,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  type?: string;
  invalid?: boolean;
}) {
  const { t } = useI18n();
  const isPassword = type === "password";
  const [revealed, setRevealed] = useState(false);
  const inputType = isPassword ? (revealed ? "text" : "password") : type;
  return (
    <div className="space-y-1.5">
      <label className="block text-xs font-medium text-foreground">{label}</label>
      <div className="relative">
        <input
          type={inputType}
          aria-label={label}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          className={`w-full rounded-lg border bg-background px-3 py-2 text-sm placeholder:text-muted-foreground/50 focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary ${
            invalid ? "border-danger/50" : "border-border/60"
          } ${isPassword ? "pe-10" : ""}`}
        />
        {isPassword && (
          <button
            type="button"
            onClick={() => setRevealed((v) => !v)}
            tabIndex={-1}
            className="absolute end-2 top-1/2 -translate-y-1/2 p-1 text-muted-foreground/70 transition-colors hover:text-foreground"
            aria-label={revealed ? t.auth.hidePassword : t.auth.showPassword}
          >
            {revealed ? <UiIcon name="eye-off" className="size-4" /> : <UiIcon name="eye" className="size-4" />}
          </button>
        )}
      </div>
    </div>
  );
}

// ─── Password field with reveal + generate ───────────────────────────────────

/**
 * Password input bundled with two affordances the user expects from a
 * "create credentials" form: a reveal toggle (so you can verify what you
 * typed) and a Generate button (so you can opt out of choosing one). The
 * generated value is auto-revealed so the user can read + copy it from
 * the field before submitting.
 */
function PasswordField({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  const { t } = useI18n();
  const [revealed, setRevealed] = useState(false);

  const generate = () => {
    onChange(generatePassword());
    setRevealed(true);
  };

  return (
    <div className="relative flex items-stretch gap-2">
      <div className="relative min-w-0 flex-1">
        <input
          type={revealed ? "text" : "password"}
          aria-label={t.emails.setup.adminPasswordLabel}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          className="w-full px-3 py-2.5 pe-10 rounded-xl border border-border bg-background text-sm font-mono placeholder:font-sans placeholder:text-muted-foreground/50 focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
        />
        <button
          type="button"
          onClick={() => setRevealed((v) => !v)}
          className="absolute end-2 top-1/2 -translate-y-1/2 p-1.5 text-muted-foreground/70 hover:text-foreground transition-colors"
          title={revealed ? t.emails.setup.hide : t.emails.setup.reveal}
        >
          {revealed ? <UiIcon name="eye-off" className="size-4" /> : <UiIcon name="eye" className="size-4" />}
        </button>
      </div>
      <button
        type="button"
        onClick={generate}
        className="inline-flex items-center gap-1.5 px-3 py-2.5 rounded-xl border border-border/60 bg-background text-xs font-medium text-foreground hover:bg-muted/40 transition-colors"
        title={t.emails.setup.generateTitle}
      >
        <UiIcon name="sparkles" className="size-3.5" />
        {t.emails.setup.generate}
      </button>
    </div>
  );
}
