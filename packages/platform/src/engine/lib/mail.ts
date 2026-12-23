import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { createHash, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import nodemailer, { type Transporter } from "nodemailer";
import { z } from "zod";
import { env } from "../config/env";
import { isSaasDeployment } from "../config/saas-deployment";
import { safeErrorMessage, SUPPORT_EMAIL, withTimeout } from "@repo/core";
import { MAIL_SEND_PATH, type MailSendRequest } from "@repo/contracts/managed-mail";
import { repos } from "@repo/db";
import { cloudClient } from "./cloud/client";
import { decrypt } from "./encryption";
import { isSmtpAuthFailure } from "../modules/mail/smtp-auth-error";

/**
 * Cloud system mail uses the configured mail plan or the platform's Oblien registration.
 * SMTP deployments try these sources in order for "auto":
 *
 *   1. Operator-configured instance SMTP (`instance_settings.smtp*`, set in
 *      Settings → Email). The deliberate, instance-wide transport for ALL
 *      system mail — password reset, verification, invites, notifications.
 *      Password decrypted from `smtpPasswordEncrypted`.
 *   2. The provisioned platform mailbox on this instance's mail server
 *      (`openship@<state.domain>`), via `ensureOpenshipPlatformMailbox`.
 *   3. Static env-configured SMTP (SMTP_HOST/USER/PASS) — deployment fallback.
 *
 * Delivery availability is checked at send time.
 */

export type SendMailSource = "platform" | "cloud" | "auto";

export type SendMailOptions = {
  to: string;
  subject: string;
  html: string;
  text?: string;
  /** Cloud customer welcomes use the Support mailbox as their From address. */
  sender?: "support";
  /** Display label for platform-authored messages. The sending address is selected separately. */
  fromName?: "OpenShip Accounts" | "OpenShip Password Reset" | "OpenShip Billing" | "OpenShip Support" | "Osama from OpenShip";
  /** Validated by the caller; never used as the SMTP envelope sender. */
  replyTo?: string;
  /** Stable identity for durable deliveries retried after a process restart. */
  messageId?: string;
  /** Marks Cloud-only support and billing outbox messages. */
  cloudOnly?: true;
  /**
   * Self-hosted only. "auto" uses the local SMTP chain. "platform" allows env
   * SMTP only as the sole transport. "cloud" uses the organization's invitation relay.
   */
  preferSource?: SendMailSource;
  /**
   * Organization ID for the cloud relay path. Required when
   * `preferSource === "cloud"` and we are NOT the SaaS — the cloudClient
   * uses it to resolve the org owner's cloud session token. Ignored on
   * other paths.
   */
  organizationId?: string;
};

// ─── Env-based transport (singleton) ─────────────────────────────────────────

export const CLOUD_MAIL_UNAVAILABLE = "Cloud email is temporarily unavailable. Please try again later.";

const envSmtpConfigured = !isSaasDeployment && !!(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);

const envTransport: Transporter | null = envSmtpConfigured
  ? nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT ?? 587,
      secure: (env.SMTP_PORT ?? 587) === 465,
      requireTLS: (env.SMTP_PORT ?? 587) !== 465,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
      auth: {
        user: env.SMTP_USER,
        pass: env.SMTP_PASS,
      },
    })
  : null;

const cloudMailConfigured = !!(env.CLOUD_MODE && env.OBLIEN_CLIENT_ID && env.OBLIEN_CLIENT_SECRET);
const submittedReceipt = z.object({
  id: z.string().min(1),
  state: z.enum(["queued", "dispatching", "accepted", "delayed", "delivered"]),
});

// ─── Platform transport (cached briefly per serverId) ────────────────────────

interface CachedPlatformTransport {
  transport: Transporter;
  from: string;
  fetchedAt: number;
}

const PLATFORM_TRANSPORT_TTL_MS = 60_000;
const platformTransportCache = new Map<string, CachedPlatformTransport>();
let platformTransportGeneration = 0;

/**
 * Resolving the platform mailbox SSHes into the mail server, so a server that is
 * slow, unreachable, or mid-install costs seconds per attempt. Two guards:
 *
 *   - a NEGATIVE cache, so one failure isn't re-probed by every subsequent
 *     caller (`GET /system/settings/email` is polled by the UI — without this a
 *     broken mail install made every read pay the full SSH timeout, ~23s each,
 *     and logged the same warning every time);
 *   - a hard time budget, so even a first attempt can't hold a read request
 *     open indefinitely. Mail sending has its own retries; a read that can't
 *     answer in time reports "no platform transport", which is the truth as far
 *     as this request is concerned.
 */
const PLATFORM_TRANSPORT_FAILURE_TTL_MS = 60_000;
const PLATFORM_ENSURE_TIMEOUT_MS = 8_000;
const platformTransportFailures = new Map<string, number>();

/**
 * `ensureOpenshipPlatformMailbox` reports `mail.<domain>` as the platform
 * mailbox's SMTP host - correct for an external mail client, and correct
 * for THIS process too when the api runs bare on the mail server box. But
 * when containerized, that hostname commonly resolves to a loopback address
 * via the HOST's own `/etc/hosts` self-entry (e.g. Ubuntu's default
 * `127.0.1.1 <hostname>`) - meaningful only in the host's network
 * namespace, not the container's. Connecting there fails immediately with
 * ECONNREFUSED before ever reaching Postfix.
 *
 * Detected generically (not by hardcoding any domain): resolve the reported
 * host and check if it's loopback. If so, and we have a working container
 * -> host bridge address (the same one the SSH manager already uses to
 * reach this box from inside a container), reconnect through that instead.
 * A genuinely remote mail server resolves to a real address and is passed
 * through untouched.
 */
async function resolveContainerReachableSmtpHost(reportedHost: string): Promise<string> {
  const bridgeHost = process.env.OPENSHIP_HOST_SSH_HOST?.trim();
  if (!bridgeHost) return reportedHost;
  try {
    const { address } = await dnsLookup(reportedHost);
    const isLoopback = address === "::1" || address.startsWith("127.");
    if (!isLoopback) return reportedHost;
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "platform/engine/lib/mail");
    // Unresolvable - fall through and let nodemailer's own lookup fail with
    // its normal error rather than silently substituting a guess.
    return reportedHost;
  }
  return bridgeHost;
}

/**
 * Locate the active mail server and (re)build its platform-mailbox
 * transport. Returns null if no mail server is provisioned, or if the
 * ensure*-call throws (we don't want a transient mail-server fault to
 * crash the caller; the env fallback will be tried).
 *
 * Cached for 60s per serverId so we don't hit ensure* on every send.
 */
async function getPlatformTransport(options?: { rotate?: boolean }): Promise<{
  transport: Transporter;
  from: string;
} | null> {
  // Hosted Cloud uses its configured system sender. Local mail-server records
  // must never bring the self-hosted SSH/provisioning path into this process.
  if (isSaasDeployment) return null;
  const generation = platformTransportGeneration;
  let mailServers: Array<{ serverId: string; installedAt: Date | null }>;
  try {
    mailServers = (await repos.mailServer.list()) as Array<{
      serverId: string;
      installedAt: Date | null;
    }>;
  } catch (err) {
    errorDiagnostics.warn("platform/engine/lib/mail", "[mail] mail-server lookup failed:", err);
    return null;
  }
  // ONLY a finished install can have a platform mailbox. Falling back to the
  // first row meant a half-installed mail server (row present, `installedAt`
  // null) sent every caller down the SSH path to fail on "Mail state not found —
  // finish the mail install", which is exactly the state that was costing a
  // polled settings read ~23s.
  const installed = mailServers.find((m) => m.installedAt != null);
  if (!installed) return null;

  const cacheKey = installed.serverId;
  if (!options?.rotate) {
    const cached = platformTransportCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < PLATFORM_TRANSPORT_TTL_MS) {
      return { transport: cached.transport, from: cached.from };
    }
    const failedAt = platformTransportFailures.get(cacheKey);
    if (failedAt && Date.now() - failedAt < PLATFORM_TRANSPORT_FAILURE_TTL_MS) {
      return null; // known-bad within the window — don't re-probe (or re-log)
    }
  }

  try {
    const { ensureOpenshipPlatformMailbox } =
      await import("../modules/mail/admin/platform-mailbox.service");
    const creds = await withTimeout(
      ensureOpenshipPlatformMailbox(installed.serverId, {
        rotate: options?.rotate === true,
      }),
      PLATFORM_ENSURE_TIMEOUT_MS,
      `platform mailbox lookup on ${installed.serverId}`,
    );
    const smtpHost = await resolveContainerReachableSmtpHost(creds.smtpHost);
    const transport = nodemailer.createTransport({
      host: smtpHost,
      port: creds.smtpPort,
      secure: creds.secure,
      requireTLS: !creds.secure,
      auth: {
        user: creds.email,
        pass: creds.password,
      },
      // When smtpHost got rewritten to the container->host bridge address,
      // the TCP connection no longer matches the certificate's name (it's
      // issued for the mail server's real hostname, e.g. mail.<domain>) -
      // pin SNI/cert verification to the ORIGINAL hostname so TLS still
      // validates against the right name while the socket itself reaches a
      // container-routable address.
      ...(smtpHost !== creds.smtpHost ? { tls: { servername: creds.smtpHost } } : {}),
    });
    const entry: CachedPlatformTransport = {
      transport,
      from: creds.from,
      fetchedAt: Date.now(),
    };
    if (generation === platformTransportGeneration) {
      platformTransportCache.set(cacheKey, entry);
      platformTransportFailures.delete(cacheKey);
    }
    return { transport, from: creds.from };
  } catch (err) {
    // Logged once per failure window (see the negative cache above) instead of
    // on every request.
    if (generation === platformTransportGeneration) {
      platformTransportFailures.set(cacheKey, Date.now());
    }
    errorDiagnostics.warn("platform/engine/lib/mail",
      `[mail] platform mailbox unavailable on ${installed.serverId}; using the next transport ` +
        `(retrying in ${PLATFORM_TRANSPORT_FAILURE_TTL_MS / 1000}s): ${safeErrorMessage(err)}`, err,
    );
    return null;
  }
}

/** Drop the cached platform transport + failure marker for a mail server, so the
 *  next send/read re-probes immediately instead of waiting out the window. Call
 *  after an install/repair finishes. */
export function invalidatePlatformTransport(serverId?: string): void {
  platformTransportGeneration += 1;
  if (!serverId) {
    platformTransportCache.clear();
    platformTransportFailures.clear();
    return;
  }
  platformTransportCache.delete(serverId);
  platformTransportFailures.delete(serverId);
}

// ─── Instance SMTP transport (operator-configured, DB-backed) ────────────────

const INSTANCE_TRANSPORT_TTL_MS = 60_000;
let instanceTransportCache: { transport: Transporter; from: string | undefined } | null = null;
let instanceTransportCheckedAt = 0;
let instanceTransportGeneration = 0;

/**
 * Operator-configured SMTP from `instance_settings` (Settings → Email). The
 * deliberate, instance-wide transport for ALL system mail — the highest
 * priority source in getActiveTransport.
 *
 * The password is decrypted from `smtpPasswordEncrypted`; a decrypt failure
 * (e.g. rotated ENCRYPTION_KEY) DISABLES this source (returns null) rather
 * than throwing, so it can't brick every outbound email. Result is cached
 * 60s (positive AND negative), invalidated on save via
 * invalidateInstanceTransportCache().
 */
async function getInstanceTransport(): Promise<{
  transport: Transporter;
  from: string | undefined;
} | null> {
  // Self-hosted only. On the SaaS (CLOUD_MODE) a stray instance_settings SMTP
  // row must never override the platform's own multi-tenant transport.
  if (isSaasDeployment) return null;
  const generation = instanceTransportGeneration;

  const now = Date.now();
  if (now - instanceTransportCheckedAt < INSTANCE_TRANSPORT_TTL_MS) {
    return instanceTransportCache; // may be null (cached "not configured")
  }
  instanceTransportCheckedAt = now;
  instanceTransportCache = null;

  let settings: Awaited<ReturnType<typeof repos.instanceSettings.get>>;
  try {
    settings = await repos.instanceSettings.get();
  } catch (err) {
    errorDiagnostics.warn("platform/engine/lib/mail", "[mail] instance-settings lookup failed:", err);
    return null;
  }

  const host = settings?.smtpHost?.trim();
  const user = settings?.smtpUser?.trim();
  const sealed = settings?.smtpPasswordEncrypted;
  if (!host || !user || !sealed) return null;

  let pass: string;
  try {
    pass = decrypt(sealed);
  } catch (err) {
    errorDiagnostics.warn("platform/engine/lib/mail",
      "[mail] instance SMTP password failed to decrypt - disabling instance transport:",
      err,
    );
    return null;
  }

  const port = settings?.smtpPort ?? 587;
  const transport = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    requireTLS: port !== 465,
    auth: { user, pass },
  });
  const resolved = { transport, from: settings?.smtpFrom?.trim() || user };
  if (generation === instanceTransportGeneration) instanceTransportCache = resolved;
  return resolved;
}

/**
 * Drop the cached instance transport so the next send re-reads
 * `instance_settings`. Call after saving the SMTP config.
 */
export function invalidateInstanceTransportCache(): void {
  instanceTransportGeneration += 1;
  instanceTransportCache = null;
  instanceTransportCheckedAt = 0;
}

/**
 * Send a verification email through the operator's configured instance SMTP.
 * Unlike sendMail (which swallows failures), this THROWS the real transport
 * error so the Settings → Email "Send test" button can surface it. Throws if
 * instance SMTP isn't configured.
 */
export async function sendInstanceTestEmail(to: string): Promise<void> {
  const active = await getInstanceTransport();
  if (!active) {
    throw new Error("Instance SMTP is not configured.");
  }
  await active.transport.sendMail({
    from: active.from,
    to,
    subject: "Openship SMTP test",
    text:
      "This is a test message from your Openship instance SMTP configuration. " +
      "If you received it, outbound email (password resets, invites, notifications) works.",
  });
}

// ─── Public surface ──────────────────────────────────────────────────────────

/** @deprecated Mail callbacks are always enabled. Use canSendMail() to check configuration. */
export const smtpEnabled = true;

/**
 * Stricter env-only flag for gating `requireEmailVerification`. Avoids
 * the lockout case where the platform mailbox temporarily fails and a
 * signup can't complete because no verification email got out.
 */
export const requireEmailVerificationStrict = cloudMailConfigured || envSmtpConfigured;

/** Runtime check — true if any source could currently deliver. */
export async function canSendMail(): Promise<boolean> {
  if (isSaasDeployment) return cloudMailConfigured;
  if (envSmtpConfigured) return true;
  if (await getInstanceTransport()) return true;
  const platform = await getPlatformTransport();
  return platform !== null;
}

interface ActiveTransport {
  transport: Transporter;
  from: string | undefined;
  source: "instance" | "platform" | "env";
}

/** Local delivery tries instance SMTP first, then the platform mailbox, then env SMTP. */
async function getTransportChain(
  preferSource: "platform" | "auto",
): Promise<ActiveTransport[]> {
  const chain: ActiveTransport[] = [];
  const instance = await getInstanceTransport();
  if (instance)
    chain.push({ transport: instance.transport, from: instance.from, source: "instance" });
  const platform = await getPlatformTransport();
  if (platform)
    chain.push({ transport: platform.transport, from: platform.from, source: "platform" });
  // A branded local invite prefers instance/platform SMTP. Use env SMTP if it is the sole transport.
  if (envTransport && (preferSource !== "platform" || chain.length === 0)) {
    chain.push({ transport: envTransport, from: env.SMTP_FROM, source: "env" });
  }
  return chain;
}

async function sendCloudSystemMail(opts: SendMailOptions): Promise<boolean> {
  if (!cloudMailConfigured) {
    errorDiagnostics.warn(
      "platform/engine/lib/mail",
      "[mail] Cloud email requires Cloud mode and configured Oblien provider credentials",
    );
    return false;
  }
  // A lost response can follow acceptance. Outbox retries must use the same
  // provider key and must never fall through to another transport.
  const idempotencyKey = opts.messageId
    ? createHash("sha256").update(opts.messageId).digest("hex")
    : randomUUID();
  const message = {
    from: opts.sender === "support" ? SUPPORT_EMAIL : "noreply@openship.io",
    fromName: opts.fromName ?? (opts.sender === "support" ? "OpenShip Support" : "OpenShip"),
    to: [opts.to],
    subject: opts.subject,
    ...(opts.html ? { html: opts.html } : {}),
    ...(opts.text ? { text: opts.text } : {}),
    ...(opts.replyTo ? { replyTo: [opts.replyTo] } : {}),
  } satisfies Omit<MailSendRequest, "idempotencyKey">;
  let receipt: unknown;
  if (env.OPENSHIP_SYSTEM_MAIL_API_KEY) {
    const response = await fetch(`http://127.0.0.1:${env.PORT}/api${MAIL_SEND_PATH}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        authorization: `Bearer ${env.OPENSHIP_SYSTEM_MAIL_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ...message, idempotencyKey }),
    });
    if (response.status !== 202) throw new Error(`Cloud email submission returned HTTP ${response.status}`);
    receipt = await response.json();
  } else {
    const { getOblienClient } = await import("./oblien-client");
    receipt = await getOblienClient().mail.messages.send("openship", message, { idempotencyKey });
  }
  if (!submittedReceipt.safeParse(receipt).success) {
    throw new Error("Cloud email submission could not be confirmed");
  }
  return true;
}

/** Returns true on submission, false for unavailable delivery, and throws on transport errors. */
export async function sendMail(opts: SendMailOptions): Promise<boolean> {
  if (isSaasDeployment) return sendCloudSystemMail(opts);
  if (opts.cloudOnly) throw new Error("Customer mail is Cloud-only");
  const preferSource = opts.preferSource ?? "auto";
  if (preferSource === "cloud") {
    if (!opts.organizationId) {
      errorDiagnostics.warn("platform/engine/lib/mail",
        "[mail] preferSource=cloud requires organizationId - skipping email to",
        opts.to,
      );
      return false;
    }
    const result = await cloudClient({
      organizationId: opts.organizationId,
    }).sendInvitation({
      to: opts.to,
      subject: opts.subject,
      html: opts.html,
      text: opts.text ?? stripHtmlForText(opts.html),
    });
    if (!result.ok) {
      errorDiagnostics.warn("platform/engine/lib/mail",
        `[mail] cloud invitation relay failed for org=${opts.organizationId}: ${result.error}`,
      );
      return false;
    }
    return true;
  }

  const chain = await getTransportChain(preferSource);
  if (chain.length === 0) {
    errorDiagnostics.warn("platform/engine/lib/mail",
      `[mail] no transport configured (preferSource=${preferSource}) - skipping email to`,
      opts.to,
    );
    return false;
  }

  // Try each transport in priority order; fail over to the next on a send
  // error so one broken source (e.g. wrong instance-SMTP creds) doesn't block
  // delivery when another can carry it. Throw only when every source fails.
  const message = {
    to: opts.to,
    subject: opts.subject,
    html: opts.html,
    ...(opts.text ? { text: opts.text } : {}),
    ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
    ...(opts.messageId ? { messageId: opts.messageId } : {}),
  };
  let lastErr: unknown = null;
  for (let i = 0; i < chain.length; i++) {
    const active = chain[i];
    try {
      await active.transport.sendMail({
        from: active.from,
        ...message,
      });
      return true;
    } catch (err) {
      lastErr = err;
      // A deleted/out-of-band-modified platform mailbox can invalidate a
      // transporter that was cached before the vmail row changed. EAUTH means
      // SMTP rejected before DATA, so it is safe to rotate once and retry the
      // same message without risking duplicate delivery. This keeps the normal
      // path cheap while making the stale-cache case self-healing immediately.
      if (active.source === "platform" && isSmtpAuthFailure(err)) {
        invalidatePlatformTransport();
        const repaired = await getPlatformTransport({ rotate: true });
        if (repaired) {
          try {
            await repaired.transport.sendMail({
              from: repaired.from,
              ...message,
            });
            return true;
          } catch (retryErr) {
            lastErr = retryErr;
            errorDiagnostics.warn("platform/engine/lib/mail", "[mail] send via repaired platform transport failed:", retryErr);
          }
        }
      }
      const more = i < chain.length - 1;
      errorDiagnostics.warn("platform/engine/lib/mail",
        `[mail] send via ${active.source} transport failed${more ? " - trying next source" : ""}:`,
        err,
      );
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("All mail transports failed");
}

/**
 * Minimal HTML → plaintext fallback for the cloud relay when a caller
 * supplied only HTML. The SaaS endpoint requires `text` (it never sees
 * the rendered HTML beyond passthrough), so we collapse tags so the
 * payload still validates.
 */
function stripHtmlForText(html: string): string {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
