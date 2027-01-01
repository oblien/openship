import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { z } from "zod";
import { createPrivateKey } from "crypto";
import { assertCloudBillingEnvironment } from "./cloud-billing-env";
import { oidcEndpointAllowed } from "../lib/oidc-endpoint";
import {
  requireEncryptionSecret,
  runtimeTarget,
  runtimeTargetId,
  cloudRuntimeTarget,
  cloudRuntimeTargetId,
  dashboardRuntimeOrigins,
  AWS_IAM_ROLE_ARN,
  AWS_LAMBDA_CONNECTOR_ARN,
  LOCAL_WEB_URL,
} from "@repo/core";

export { runtimeTarget, runtimeTargetId, cloudRuntimeTarget, cloudRuntimeTargetId };

/**
 * Parse a string env var as boolean. Accepts "true"/"1" → true,
 * "false"/"0"/"" → false. Defaults match the surrounding semantics.
 */
const envBool = (defaultValue: "true" | "false" | "" = "") =>
  z
    .enum(["true", "false", "1", "0", ""])
    .default(defaultValue)
    .transform((v) => v === "true" || v === "1");

/**
 * API configuration - loaded from environment variables.
 *
 * CLOUD_MODE=true enables billing, metering, and multi-tenant features.
 * Runtime URL/port values are hardcoded in @repo/core runtime targets.
 * DATABASE_URL is read directly from `process.env` by @repo/db (not
 * routed through this schema).
 */
const envSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),

  /* ---------- Listen port ---------- */
  /**
   * Honored when set so a SINGLE docker-compose service definition works
   * regardless of OPENSHIP_TARGET — the container binds a fixed internal
   * port and the reverse proxy maps the public domain to it. Unset, empty,
   * or invalid (non-integer / ≤0) falls back to the runtime target's port
   * (local=4000, saas=4100) via `.catch()`.
   */
  PORT: z.coerce.number().int().positive().catch(runtimeTarget.ports.api),

  /**
   * Extra origins to trust for CORS / origin-guard / auth, comma-separated.
   * The desktop app runs the dashboard on a DYNAMIC free port, so its origin
   * isn't in the static runtime-target table — Electron passes it here at
   * spawn (e.g. "http://localhost:51234,http://127.0.0.1:51234").
   */
  OPENSHIP_EXTRA_TRUSTED_ORIGINS: z.string().optional(),

  /**
   * Dashboard origin for auth redirects (desktop-login/claim, cloud-callback).
   * The desktop dashboard runs on a DYNAMIC port Electron injects here; unset
   * elsewhere → falls back to the static runtime-target dashboard URL.
   */
  OPENSHIP_LOCAL_DASHBOARD_URL: z.string().optional(),

  /**
   * Set when this instance is served on a PUBLIC URL (e.g. `openship up
   * --public-url https://ops.example.com` on a VPS). Two security effects:
   *   - zero-auth is refused outright (a network-exposed control plane must
   *     require login — the loopback guard is meaningless once a same-box
   *     reverse proxy forwards remote traffic as loopback), and
   *   - the default auth mode for a fresh install becomes "local".
   * Presence, not the value, is the signal.
   */
  OPENSHIP_PUBLIC_URL: z.string().optional(),

  /**
   * The origin THIS API is actually reachable at — used ONLY to construct
   * absolute auth/OAuth URLs (discovery issuer, authorize, token) so external
   * MCP clients get a reachable origin instead of the static `runtimeTarget.api`
   * fallback. The desktop app runs the API on a dynamic loopback port and passes
   * `http://127.0.0.1:<apiPort>` here.
   *
   * SECURITY: this is a URL-CONSTRUCTION signal only. Unlike OPENSHIP_PUBLIC_URL
   * it must NEVER feed the zero-auth / auth-mode / cookie / trustedOrigins-security
   * gates — that's the whole point (it lets desktop advertise a reachable origin
   * WITHOUT tripping `zeroAuthAllowed`'s "publicly-served" rejection).
   */
  OPENSHIP_ADVERTISED_ORIGIN: z.string().optional(),

  /**
   * Force login (no zero-auth) even in desktop DEPLOY_MODE. The CLI sets this
   * for every `openship up` — a CLI-managed instance always requires a real
   * admin account (created by the CLI's setup), unlike the Electron desktop app
   * which keeps loopback zero-auth. Presence, not value, is the signal.
   */
  OPENSHIP_REQUIRE_AUTH: envBool("false"),

  /**
   * The instance's auth mode, DECLARED by whoever launches the API. When set it is
   * the ONLY source — `getAuthMode()` returns it without reading the DB, without a
   * fallback, and without inferring anything from DEPLOY_MODE.
   *
   * This exists because authMode decides whether a request needs a login at all,
   * and it used to be *inferred*: a mutable `instanceSettings.authMode` row on top
   * of a `DEPLOY_MODE === "desktop" ? "none" : "local"` guess on top of a catch-all
   * default. A single stale row was enough to send the loopback-only desktop app to
   * a remote sign-in screen with no way back.
   *
   * `.optional()` with NO default is deliberate: unset means "not declared", which
   * keeps the DB-backed path for self-hosted instances that legitimately change
   * mode at runtime (bootstrap-admin, upgrade-to-auth). An invalid value fails the
   * boot rather than quietly degrading — see the DEPLOY_MODE=desktop assertion
   * further down.
   *
   * NOT a bypass: `zeroAuthAllowed()` still independently requires desktop (or an
   * explicit OPENSHIP_ALLOW_ZERO_AUTH) AND a kernel-reported loopback peer, so
   * declaring "none" on a network-reachable box grants nothing on its own.
   */
  OPENSHIP_AUTH_MODE: z.enum(["none", "local", "cloud"]).optional(),

  /**
   * Managed edge: at boot, install OpenResty + certbot on THIS machine and
   * route OPENSHIP_PUBLIC_URL's host → the local dashboard with a free Let's
   * Encrypt cert (reusing the app-deploy route/SSL pipes). Set by the CLI
   * wizard's "managed edge" path; off = bring-your-own reverse proxy.
   */
  OPENSHIP_MANAGED_EDGE: envBool("false"),
  /** Loopback dashboard port the managed edge proxies to (defaults 3001). */
  OPENSHIP_DASHBOARD_PORT: z.coerce.number().int().positive().catch(3001),
  /** ACME account contact email (defaults to the admin during guided setup). */
  OPENSHIP_ACME_EMAIL: z.string().optional(),
  /** Alternate ACME directory URL. Unset keeps Certbot's Let's Encrypt default. */
  OPENSHIP_ACME_DIRECTORY_URL: z.string().url().optional(),
  /** External Account Binding credentials (must be configured as a pair). */
  OPENSHIP_ACME_EAB_KID: z.string().optional(),
  OPENSHIP_ACME_EAB_HMAC_KEY: z.string().optional(),
  /** Certificate private-key algorithm and size. */
  OPENSHIP_ACME_KEY_TYPE: z.enum(["ec256", "ec384", "rsa2048", "rsa4096"]).optional(),
  /** CA root bundle path as seen by the Certbot process. */
  OPENSHIP_ACME_CA_BUNDLE: z.string().optional(),
  /** Non-interactive issuance requires explicit terms acceptance; historic default is true. */
  OPENSHIP_ACME_TOS_AGREED: envBool("true"),
  /**
   * How long a deploy may HOLD waiting for a user decision (port conflict, edge
   * 80/443 takeover) before it gives up and aborts. Milliseconds; default 5 min
   * (see PROMPT_TIMEOUT_MS in lib/prompt-gateway).
   *
   * Exists for API-driven deploys: a human sees the modal instantly, but a client
   * has to poll to notice the prompt at all, so the human-tuned window can expire
   * before it ever looks. The deadline is published on the prompt as `expiresAt`.
   */
  OPENSHIP_PROMPT_TIMEOUT_MS: z.coerce.number().int().positive().optional(),

  /**
   * Escape hatch for the container health watch's Docker event streams (one
   * persistent `/events` subscription per server, which is what cuts failure
   * detection from ~90s to ~10s — see modules/monitoring/container-events).
   *
   * Setting this does NOT disable monitoring: the once-a-minute poll keeps running
   * and every alert still fires, just at the slower cadence. It exists for a box
   * where the persistent connection itself is the problem (a flaky link that
   * reconnect-storms, an audited daemon), so nobody has to choose between "no
   * event stream" and "no health watch". To mute monitoring entirely, disable the
   * `services:health-watch` job — which also drains these streams.
   */
  OPENSHIP_DISABLE_CONTAINER_EVENTS: envBool("false"),

  /* ---------- Mode ---------- */
  CLOUD_MODE: envBool("false"),
  /** Cloud control-plane telemetry. Credentials are never sent to browsers or native workers. */
  OPENSHIP_BYTESMAP_ENABLED: envBool("false"),
  OPENSHIP_BYTESMAP_ENDPOINT: z.string().optional(),
  OPENSHIP_BYTESMAP_DATASET: z.string().optional(),
  OPENSHIP_BYTESMAP_TOKEN: z.string().optional(),
  // Validate optional telemetry only after the Cloud/enable guards; it cannot block local startup.
  OPENSHIP_BYTESMAP_SAMPLE_RATE: z.string().optional(),
  OPENSHIP_BYTESMAP_POLL_MODE: z.string().optional(),
  OPENSHIP_BYTESMAP_ENVIRONMENT: z.string().optional(),
  /**
   * MASTER switch for the whole Openship Cloud billing feature (subscriptions,
   * top-ups). OFF by default → the billing state reports
   * `billing.status = "coming_soon"` and every purchase endpoint fails
   * closed with a `BILLING_NOT_ENABLED` 403. Flip to `true` on the SaaS to make
   * billing live — no dashboard release, no self-hosted change (self-hosted +
   * local proxy their billing to the cloud, so the cloud alone owns this flag).
   * Reads (state, usage, plans) stay open regardless so the UI can render the
   * "coming soon" surface and live usage/capacity.
   */
  BILLING_ENABLED: envBool("false"),
  REFERRALS_ENABLED: z.preprocess(value => value ?? process.env.AFFILIATES_ENABLED, envBool("false")),
  REFERRAL_NAMESPACE: z.string().max(128).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).default(process.env.OBLIEN_AFFILIATE_NAMESPACE ?? "openship"),
  /**
   * Sub-switch for one-time credit top-ups WITHIN billing. Top-ups are
   * available only when BILLING_ENABLED is also on. OFF by default → the state
   * reports `topups.status = "coming_soon"` and `POST /topup` fails closed with
   * `BILLING_TOPUPS_NOT_ENABLED`. Lets subscriptions launch before top-ups.
   */
  BILLING_TOPUPS_ENABLED: envBool("false"),
  /**
   * Openship Cloud only: hard cap on projects per user (a cloud org maps 1:1
   * to its owning SaaS user, so per-org == per-user here). Enforced at project
   * create + ensure. Self-hosted ignores this and uses the high
   * SYSTEM.PROJECTS.MAX_PER_USER safety cap instead. Default 2 for now.
   */
  CLOUD_MAX_PROJECTS_PER_USER: z.coerce.number().int().min(1).default(2),
  /**
   * Deployment mode - determines the runtime + infrastructure combination:
    *   - "docker"  (default) → Docker runtime + OpenResty routing/SSL (self-hosted)
    *   - "bare"              → Process runtime + OpenResty routing/SSL (self-hosted)
   *   - "cloud"             → Oblien cloud API for everything (auto-set when CLOUD_MODE=true)
   *   - "desktop"           → Bare runtime, no routing/SSL (desktop app)
   */
  DEPLOY_MODE: z.enum(["docker", "bare", "cloud", "desktop"]).default("docker"),
  /**
   * Which PRODUCT this instance presents itself as — the INSTANCE DEFAULT, which
   * `instance_settings.product_mode` may override (so an operator can flip it
   * from the dashboard without editing env and restarting).
   *
   *   - "platform" (default) → the full deploy platform
   *   - "mail"               → Openship Mail: the dashboard's left rail becomes
   *                            the mail control plane, the platform nav is hidden
   *
   * Orthogonal to DEPLOY_MODE: mail mode says what the UI presents, DEPLOY_MODE
   * says how workloads run. Mail mode still needs the full deploy runtime, since
   * the mail installer and webmail both ride it.
   *
   * Always read through resolveProductMode() (lib/product-mode.ts), never
   * directly — that resolver owns the settings-override and CLOUD_MODE rules.
   */
  OPENSHIP_PRODUCT: z.enum(["platform", "mail"]).default("platform"),

  /* ---------- Auth (Better Auth) ---------- */
  BETTER_AUTH_SECRET: z.string().transform(requireEncryptionSecret),
  BETTER_AUTH_COOKIE_DOMAIN: z.string().optional(),
  /**
   * Gate that ENABLES the option to toggle `authMode → "none"` (zero-auth)
   * via the settings endpoint on non-desktop deployments. The operator
   * must explicitly set this to `true` to opt in — without it, the
   * PATCH /api/system/settings endpoint refuses to accept `"none"` on
   * non-desktop deployments. This is intentional: zero-auth on a
   * network-reachable instance means anyone who can hit the API can act
   * as admin, so flipping it must be a deliberate two-step (env var +
   * settings write) rather than a single dashboard click. Desktop
   * deployments ignore this flag — zero-auth is the default there.
   */
  OPENSHIP_ALLOW_ZERO_AUTH: envBool("false"),
  /**
   * Cloud-session IP/UA pinning policy. Applied by cloudSessionAuth
   * middleware when a local instance presents a cloud_session_token.
   *
   *   - "off"            → log mismatches as warnings, allow the request.
   *                        Friendly to mobile carriers/VPN switches.
   *   - "warn" (default) → same as "off" but also emits an audit log
   *                        entry per mismatch (for SOC review).
   *   - "strict"         → 401 on IP OR User-Agent mismatch with the
   *                        IP/UA stored when the session was created.
   *                        Higher security, may break legit users that
   *                        change network/device.
   */
  CLOUD_SESSION_PINNING: z
    .enum(["off", "warn", "strict"])
    .default("warn"),

  /* ---------- OAuth Providers ---------- */
  GITHUB_CLIENT_ID: z.string().optional(),
  GITHUB_CLIENT_SECRET: z.string().optional(),
  /**
   * Client id used for the GitHub DEVICE flow (browser code + verification URL),
   * when the operator has not registered their own OAuth app.
   *
   * Separate from GITHUB_CLIENT_ID on purpose: that one is the operator's OAuth
   * app and needs a SECRET to complete a redirect flow. The device flow has no
   * secret at all — the user's approval in their browser IS the credential — so a
   * client id can ship publicly and still be safe. Without this, a fresh
   * self-hosted instance had no in-UI GitHub login at all: it fell through to
   * "SSH into the box and run `gh auth login`".
   *
   * @see DEVICE_FLOW_CLIENT_ID for the shipped default.
   */
  GITHUB_DEVICE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  /** Generic OIDC issuer. Registered only together with client id and secret. */
  OIDC_ISSUER: z.string().optional(),
  OIDC_CLIENT_ID: z.string().optional(),
  OIDC_CLIENT_SECRET: z.string().optional(),
  /** Login button label. Defaults to "SSO" when the provider is registered. */
  OIDC_DISPLAY_NAME: z.string().optional(),

  /**
   * X (Twitter) OAuth 2.0 app for the X notification channel. The client id is
   * required to offer "Connect X"; the secret is only set for a confidential
   * client (X "Web App" type) and is sent as HTTP Basic on token requests. The
   * app's callback URL must be `<API public URL>/api/notifications/x/callback`.
   */
  X_CLIENT_ID: z.string().optional(),
  X_CLIENT_SECRET: z.string().optional(),

  /* ---------- GitHub Auth Strategy ---------- */
  /**
   * Controls how the API authenticates with GitHub:
   *   - "auto"  (default) → local GitHub App when fully configured, then
   *                          Openship Cloud App, then the local identity
   *   - "app"             → GitHub App installation tokens (SaaS or a
   *                          self-hosted operator-owned App)
   *   - "oauth"           → Better Auth OAuth flow only (self-hosted with OAuth)
   *   - "cli"             → `gh auth login` token from the machine (local/desktop)
   *   - "token"           → static GITHUB_TOKEN env var (CI, scripts)
   */
  GITHUB_AUTH_MODE: z.enum(["auto", "app", "oauth", "cli", "token"]).default("auto"),
  /** Static GitHub personal access token - used when GITHUB_AUTH_MODE="token" */
  GITHUB_TOKEN: z.string().optional(),

  /* ---------- Redis ---------- */
  REDIS_URL: z.string().default("redis://localhost:6379"),

  /* ---------- Stripe (Cloud only) ---------- */
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),

  /* ---------- GitHub App ---------- */
  GITHUB_APP_ID: z.string().optional(),
  GITHUB_APP_SLUG: z.string().default("openship-io"),
  /** PEM private key - raw multi-line string */
  GITHUB_PRIVATE_KEY: z.string().optional(),
  /** PEM private key - base64-encoded (single-line, for env vars) */
  GITHUB_PRIVATE_KEY_BASE64: z.string().optional(),
  GITHUB_WEBHOOK_SECRET: z.string().optional(),

  /* ---------- System email ---------- */
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().default("Openship <noreply@openship.io>"),
  /** Public contact intake fails closed until a production Turnstile widget is configured. */
  CONTACT_TURNSTILE_SECRET: z.string().trim().optional(),
  CONTACT_TURNSTILE_HOSTNAMES: z.string().default("openship.io,www.openship.io"),
  CONTACT_EMAIL: z.string().email().default("contact@openship.io"),

  /* ---------- Network (self-hosted) ---------- */
  /**
   * Operator-controlled toggle gating trust of `x-real-ip` /
   * `x-forwarded-for` headers (MEDIUM cleanup). When the API is behind
   * a reverse proxy (openresty, nginx, traefik) that strips/rewrites
   * these headers, set true. When the API is the edge listener,
   * leave false — otherwise a malicious client can lie about its IP
   * and bypass per-IP rate limiting / audit attribution.
   *
   * Defaults false. Loopback peers ALWAYS keep header trust (local
   * dev) regardless of this flag.
   */
  TRUST_PROXY: envBool("false"),
  /**
   * Trust an upstream edge/proxy to enforce rate limiting, and skip the
   * app-level pre-auth flood guard (middleware/rate-limiter.ts `floodGuard`)
   * as redundant. Set true when this API sits behind something that already
   * rate-limits — the Openship Edge, or your own reverse proxy with limits.
   * Auto-implied under CLOUD_MODE (the cloud Edge has default limits). Leave
   * false on a standalone self-hosted API so the flood guard still protects
   * the pre-auth session lookup.
   */
  OPENSHIP_TRUST_EDGE: envBool("false"),
  /**
   * Allow outbound notification webhooks to target internal/loopback/LAN hosts.
   * Default false → the SSRF guard (assertPublicUrl) runs on self-hosted too, so
   * a member can't point a channel at 127.0.0.1 / metadata / the private network.
   * Single-tenant self-hosts that intentionally notify a LAN endpoint can opt in.
   * Ignored under CLOUD_MODE (multi-tenant always guards).
   */
  NOTIFY_WEBHOOK_ALLOW_INTERNAL: envBool("false"),
  /** Public IP of the server - used for A record instructions in self-hosted mode. */
  SERVER_IP: z.string().optional(),
  /**
   * Base domain for the self-hosted instance (e.g. "example.com").
   * Deployments get a free subdomain: slug.HOST_DOMAIN (e.g. "myapp.example.com").
   * SSL is NOT auto-provisioned for these - only for custom domains.
   */
  HOST_DOMAIN: z.string().optional(),

  /** Public controller IAM role shown in the cross-account setup instructions. */
  OPENSHIP_AWS_PROVISIONER_ROLE_ARN: z.string().trim().regex(AWS_IAM_ROLE_ARN).optional(),
  OPENSHIP_AWS_EGRESS_ORGANIZATION_ID: z.string().trim().min(1).optional(),
  OPENSHIP_AWS_EGRESS_PROJECT_ID: z.string().trim().min(1).optional(),
  OPENSHIP_AWS_EGRESS_NETWORK_CONNECTOR_ARN: z.string().trim().regex(AWS_LAMBDA_CONNECTOR_ARN).optional(),

  /* ---------- Oblien Cloud ---------- */
  OPENSHIP_MAIL_DEDICATED_FLEET: z.string().optional(),
  OPENSHIP_MAIL_DEDICATED_PROVISIONER_TOKEN_ID: z.string().min(1).optional(),
  OPENSHIP_MAIL_HOSTED_ENROLLMENT_ENABLED: envBool("false"),
  OPENSHIP_MAIL_SHARED_PILOT_ORGS: z.string().optional(),
  OPENSHIP_MAIL_DEDICATED_PILOT_ORGS: z.string().optional(),
  OPENSHIP_MAIL_ENGINES: z.string().optional(),
  OPENSHIP_MAIL_PLAN_GRANTS: z.string().optional(),
  OPENSHIP_SYSTEM_MAIL_API_KEY: z.string().min(1).optional(),
  OBLIEN_TOKEN: z.string().trim().optional(),
  OBLIEN_SERVICE_ID: z.string().trim().regex(/^[a-f0-9]{32}$/).optional(),
  OBLIEN_SERVICE_TOKEN: z.string().trim().regex(/^obl_v2_[a-f0-9]{96}$/).optional(),
  OBLIEN_SERVICE_NAMESPACES: z.string().transform(value => value.split(","))
    .pipe(z.array(z.string().trim().max(255).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)))
    .transform(slugs => new Set(slugs)).optional(),
  /** Enable once Oblien enforces direct-upload limits in customer workspaces. */
  OPENSHIP_STATIC_UPLOADS_ENABLED: envBool("false"),
  /** Control-plane endpoint. Override only for an Oblien staging installation. */
  OBLIEN_API_URL: z.url().optional(),
  OBLIEN_RUNTIME_URL: z.url().default("https://vm.oblien.com"),
  /** Optional published software preset for NEW managed Docker workspaces. */
  OBLIEN_DOCKER_PRESET: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
  /**
   * Shared secret we hand Oblien when registering our webhook via
   * `webhooks.create` (see `ensureOblienWebhook`). Oblien signs each delivery
   * as `X-Webhook-Signature = HMAC-SHA256(secret, rawBody)` (hex, body only —
   * no timestamp). The receiver at /api/billing/oblien-webhook verifies it in
   * constant time; missing secret → 503 (never silently accept unverified
   * traffic). CLOUD_MODE only — self-hosted never registers Oblien webhooks.
   */
  OBLIEN_WEBHOOK_SECRET: z.string().optional(),
  /** Full public API callback URL; set explicitly for staging/reverse proxies. */
  OBLIEN_WEBHOOK_URL: z.url().optional(),

  /* ---------- Backup destinations ---------- */
  /**
   * Allow `kind: 'local'` backup destinations. Defaults OFF everywhere
   * (including self-hosted single-operator installs) - the operator must
   * explicitly opt in with BACKUP_ALLOW_LOCAL_DESTINATION=true.
   */
  BACKUP_ALLOW_LOCAL_DESTINATION: envBool(),
  /**
   * Absolute path that bounds every `kind: 'local'` destination.
   * Endpoints must resolve to a subpath of this root. Default
   * /var/lib/openship/backups. Symlinks are resolved before the check.
   */
  BACKUP_LOCAL_ROOT: z.string().default("/var/lib/openship/backups"),

  /**
   * Colon-separated extra roots accepted for `server.sshKeyPath`. The
   * default allowlist already includes /var/lib/openship/ssh-keys and
   * /etc/openship/ssh-keys — set this for installs that keep their
   * SSH keys somewhere else.
   */
  SSH_KEY_PATH_ROOTS: z.string().default(""),

  /* ---------- Screenshots (optional) ---------- */
  SCREENSHOT_SERVICE_URL: z.string().optional(),
  CDN_UPLOAD_URL: z.string().optional(),

  /* ---------- Internal (Electron ↔ API) ---------- */
  /** Shared secret for Electron → API calls (set by desktop app on startup) */
  INTERNAL_TOKEN: z.string().optional(),

  /* ---------- Mail webmail (Zero) ---------- */
  /**
   * Base URL of the Zero webmail server reachable from openship's API.
   * The Zero server owns its branding storage and exposes
   * `/branding.json` (public) + `/admin/branding` (token-auth). Openship
   * proxies dashboard branding writes here. Can be on the same VPS as
   * iRedMail, on a separate host, or even cross-region - wherever the
   * operator runs Zero.
   */
  MAIL_WEBMAIL_URL: z.string().default("http://localhost:3030"),
  /**
   * Shared secret matching the Zero server's `BRANDING_ADMIN_TOKEN`.
   * Sent as `X-Branding-Admin-Token` on writes. Never reaches the
   * browser; openship API holds it, dashboard talks to openship.
   */
  MAIL_WEBMAIL_ADMIN_TOKEN: z.string().optional(),

  /** Enables verbose timing logs for SSH/system checks and environment detection */
  SYSTEM_DEBUG_LOGS: envBool(),

  /* ---------- Interactive terminal (xterm over WebSocket → ssh2 PTY) ---------- */
  /**
   * Idle timeout - kill a terminal session that goes this long without
   * receiving any client input (stdin bytes). Defaults to 15 minutes.
   * Bound at 1min minimum so an operator can't accidentally disable it.
   */
  TERMINAL_IDLE_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .default(15 * 60_000),
  /**
   * Hard cap - terminate a session after this absolute wall-clock duration
   * regardless of activity. Defaults to 1 hour. Limits long-lived
   * sessions from accumulating across operator forgetting to close tabs.
   */
  TERMINAL_HARD_CAP_MS: z.coerce.number().int().min(60_000).default(60 * 60_000),
  /**
   * Maximum concurrent terminal sessions per user across all servers.
   * Enforced at handshake against the audit table (rows with endedAt IS
   * NULL). Defaults to 3.
   */
  TERMINAL_MAX_SESSIONS_PER_USER: z.coerce.number().int().min(1).max(50).default(3),
  /**
   * TTL for the one-shot WS handshake ticket. The dashboard requests a
   * ticket from a normal authenticated endpoint, then presents it in
   * `Sec-WebSocket-Protocol` when opening the WS. Tickets are single-use
   * and consumed by the WS server before the channel opens. Defaults to
   * 30 seconds - long enough to survive a slow handshake, short enough
   * that a leaked ticket has near-zero replay window.
   */
  TERMINAL_TICKET_TTL_MS: z.coerce.number().int().min(5_000).max(300_000).default(30_000),
  /**
   * Per-session server-side scrollback buffer cap in bytes. Every PTY
   * output chunk is appended to a ring buffer up to this size; older
   * bytes are dropped from the head when over. On resume (page reload,
   * tab swap, network blip), the WHOLE buffer is replayed to the new
   * WebSocket BEFORE any live output flows — so the user sees the
   * screen state as it was when they disconnected.
   *
   * Default 524288 bytes (512KB) ≈ 2000-3000 lines depending on width
   * and ANSI density. Bound at 16KB minimum (replay would be pointless
   * smaller) and 8MB maximum (memory budget per parked session).
   */
  TERMINAL_SCROLLBACK_BYTES: z.coerce
    .number()
    .int()
    .min(16 * 1024)
    .max(8 * 1024 * 1024)
    .default(512 * 1024),
}).superRefine((cfg, ctx) => {
  if (cfg.OBLIEN_SERVICE_ID || cfg.OBLIEN_SERVICE_TOKEN || cfg.OBLIEN_SERVICE_NAMESPACES) {
    if (!cfg.CLOUD_MODE || !cfg.OBLIEN_TOKEN || !cfg.OBLIEN_SERVICE_ID ||
        !cfg.OBLIEN_SERVICE_TOKEN || cfg.OBLIEN_SERVICE_TOKEN === cfg.OBLIEN_TOKEN ||
        !cfg.OBLIEN_SERVICE_NAMESPACES?.size) {
      ctx.addIssue({
        code: "custom", path: ["OBLIEN_SERVICE_ID"],
        message: "Cloud delegation requires a separate owner token, service ID, service token and explicit namespaces.",
      });
    }
    if (cfg.OBLIEN_API_URL && cfg.OBLIEN_API_URL.replace(/\/+$/, "") !== "https://api.oblien.com/v2") {
      ctx.addIssue({
        code: "custom", path: ["OBLIEN_API_URL"],
        message: "Use the production Oblien API for service delegation.",
      });
    }
  }
  const egress = [
    cfg.OPENSHIP_AWS_EGRESS_ORGANIZATION_ID,
    cfg.OPENSHIP_AWS_EGRESS_PROJECT_ID,
    cfg.OPENSHIP_AWS_EGRESS_NETWORK_CONNECTOR_ARN,
  ];
  if (egress.some(Boolean) && !egress.every(Boolean)) {
    ctx.addIssue({
      code: "custom", path: ["OPENSHIP_AWS_EGRESS_NETWORK_CONNECTOR_ARN"],
      message: "Set the AWS egress connector ARN, organization ID and project ID together.",
    });
  }
  // Fail ACME misconfiguration HERE, at boot, with the variable named — not at
  // the first deploy, where NginxProvider's constructor re-checks the same rules
  // (that check stays: the adapter also serves non-env callers). Empty/whitespace
  // values count as unset, matching resolveAcmeProviderOptions.
  const kid = cfg.OPENSHIP_ACME_EAB_KID?.trim();
  const hmac = cfg.OPENSHIP_ACME_EAB_HMAC_KEY?.trim();
  const bundle = cfg.OPENSHIP_ACME_CA_BUNDLE?.trim();
  if (!!kid !== !!hmac) {
    ctx.addIssue({
      code: "custom",
      path: [kid ? "OPENSHIP_ACME_EAB_HMAC_KEY" : "OPENSHIP_ACME_EAB_KID"],
      message: "OPENSHIP_ACME_EAB_KID and OPENSHIP_ACME_EAB_HMAC_KEY must be set together",
    });
  }
  if (kid && (!/^[\x20-\x7E]+$/.test(kid) || kid.length > 512)) {
    ctx.addIssue({
      code: "custom",
      path: ["OPENSHIP_ACME_EAB_KID"],
      message: "must be printable ASCII (maximum 512 characters)",
    });
  }
  if (hmac && !/^[A-Za-z0-9_-]+={0,2}$/.test(hmac)) {
    ctx.addIssue({
      code: "custom",
      path: ["OPENSHIP_ACME_EAB_HMAC_KEY"],
      message: "must be the base64url-encoded value supplied by the CA",
    });
  }
  if (bundle && !bundle.startsWith("/")) {
    ctx.addIssue({
      code: "custom",
      path: ["OPENSHIP_ACME_CA_BUNDLE"],
      message: "must be an absolute path in the Certbot environment",
    });
  }
});

type Env = z.infer<typeof envSchema>;

export const env: Env = envSchema.parse(process.env);
assertCloudBillingEnvironment(env, runtimeTarget.api);

/** Instance-wide OIDC is for self-hosted local accounts, never the Cloud SaaS. */
export const selfHostedOidcAllowed = runtimeTarget.selfHosted && !env.CLOUD_MODE;

/**
 * One configuration verdict shared by auth mode resolution, capabilities,
 * webhook routing and boot validation. A self-hosted App is intentionally an
 * environment-level secret: the PEM and webhook secret never enter the DB or
 * cross the dashboard API boundary.
 */
const localGitHubAppPrivateKey =
  env.GITHUB_PRIVATE_KEY ??
  (env.GITHUB_PRIVATE_KEY_BASE64
    ? Buffer.from(env.GITHUB_PRIVATE_KEY_BASE64, "base64").toString("utf8")
    : "");
const localGitHubAppIntent =
  !env.CLOUD_MODE &&
  (env.GITHUB_AUTH_MODE === "app" ||
    Boolean(env.GITHUB_APP_ID) ||
    Boolean(env.GITHUB_PRIVATE_KEY) ||
    Boolean(env.GITHUB_PRIVATE_KEY_BASE64));

export const localGitHubAppConfiguration = (() => {
  const missing: string[] = [];
  if (!env.GITHUB_APP_ID?.trim()) missing.push("GITHUB_APP_ID");
  if (!env.GITHUB_APP_SLUG?.trim()) missing.push("GITHUB_APP_SLUG");
  if (!localGitHubAppPrivateKey.trim()) {
    missing.push("GITHUB_PRIVATE_KEY or GITHUB_PRIVATE_KEY_BASE64");
  }
  if (!env.GITHUB_WEBHOOK_SECRET?.trim()) missing.push("GITHUB_WEBHOOK_SECRET");
  // A GitHub App's client id/secret drive the user-authorization leg. That
  // token is how the setup callback proves the reported installation really
  // belongs to the user who initiated it (GitHub explicitly says not to trust
  // installation_id from the browser redirect by itself).
  if (!env.GITHUB_CLIENT_ID?.trim()) missing.push("GITHUB_CLIENT_ID");
  if (!env.GITHUB_CLIENT_SECRET?.trim()) missing.push("GITHUB_CLIENT_SECRET");
  return {
    intended: localGitHubAppIntent,
    configured: !env.CLOUD_MODE && missing.length === 0,
    missing,
  } as const;
})();

if (localGitHubAppConfiguration.intended && !localGitHubAppConfiguration.configured) {
  throw new Error(
    `Self-hosted GitHub App configuration is incomplete. Missing: ` +
      `${localGitHubAppConfiguration.missing.join(", ")}. ` +
      `Either configure the complete App or remove GITHUB_APP_ID/private-key settings.`,
  );
}

if (localGitHubAppConfiguration.configured) {
  if (!/^\d+$/.test(env.GITHUB_APP_ID!) || Number(env.GITHUB_APP_ID) <= 0) {
    throw new Error("GITHUB_APP_ID must be a positive integer.");
  }
  try {
    createPrivateKey(localGitHubAppPrivateKey);
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "platform/engine/config/env");
    throw new Error(
      "The configured GitHub App private key is not a valid PEM key. " +
        "Use GITHUB_PRIVATE_KEY_BASE64 for a single-line environment value.",
    );
  }
}

// Print resolution at MODULE LOAD, before any handler runs. If
// boot crashes (e.g. EADDRINUSE on listen), this still shows. The
// runtime-target row is resolved in @repo/core/runtime-config from
// OPENSHIP_TARGET; no NODE_ENV magic, no CLOUD_MODE inference here.
console.log(
  `[env] OPENSHIP_TARGET=${process.env.OPENSHIP_TARGET ?? "(unset, default local)"}  ` +
    `→ self=${runtimeTargetId} (${runtimeTarget.api})  ` +
    `cloud=${cloudRuntimeTargetId} (${cloudRuntimeTarget.api})`,
);

/**
 * Redis REQUIRED — when true the job runner, cache-store and rate-limit store
 * force their Redis-backed implementations and SKIP the reachability probe, so
 * there is NO silent in-memory fallback (which would break shared state across
 * replicas). Defaults ON whenever CLOUD_MODE is set — a multi-tenant SaaS must
 * share job queue / cache / rate-limit state across every instance. Self-hosted
 * single-box installs keep the auto-probe + in-memory fallback. Explicit
 * override: OPENSHIP_REQUIRE_REDIS=true|false (read raw so "unset" ≠ "false").
 */
const requireRedisRaw = (process.env.OPENSHIP_REQUIRE_REDIS ?? "").toLowerCase().trim();
export const REDIS_REQUIRED =
  requireRedisRaw === "true" || requireRedisRaw === "1"
    ? true
    : requireRedisRaw === "false" || requireRedisRaw === "0"
      ? false
      : env.CLOUD_MODE;

// ─── INTERNAL_TOKEN required outside desktop (CRITICAL #5) ─────────────────
//
// The internal-auth middleware fronts trusted Electron↔API endpoints
// (/setup, /desktop-auth-start). If INTERNAL_TOKEN is unset on a
// non-desktop deployment, every one of those routes silently becomes
// open. Refuse to boot.
if (env.DEPLOY_MODE !== "desktop" && !env.INTERNAL_TOKEN) {
  throw new Error(
    `INTERNAL_TOKEN is required when DEPLOY_MODE="${env.DEPLOY_MODE}". ` +
      `Set a 32+ byte random secret in the environment, or run the API in desktop mode.`,
  );
}

// ─── desktop must DECLARE its auth mode ───────────────────────────────────
//
// getAuthMode() no longer infers "none" from DEPLOY_MODE — the launcher says so.
// If the desktop app ever spawned the API without declaring it, the unpinned path
// would resolve "local" and present a login screen on a box that has no admin
// account: an unrecoverable lockout. Fail at boot with something actionable
// instead. Electron sets this in apps/desktop/src/main/services.ts, and the two
// are built + packaged in one stage.ts run so they cannot drift apart in a real
// install. NODE_ENV=test is exempt so unit tests can exercise the unpinned path.
if (env.DEPLOY_MODE === "desktop" && !env.OPENSHIP_AUTH_MODE && env.NODE_ENV !== "test") {
  throw new Error(
    `OPENSHIP_AUTH_MODE is required when DEPLOY_MODE="desktop". ` +
      `The launcher must declare the auth mode (the desktop app sets "none"); ` +
      `it is no longer inferred from the deploy mode.`,
  );
}

// ─── "desktop" belongs to Electron alone ──────────────────────────────────
//
// DEPLOY_MODE=desktop is a POSTURE, not a convenience: it relaxes the zero-auth
// gate (zero-auth-guard.ts), makes INTERNAL_TOKEN optional (internal-auth.ts),
// silences the zero-auth banner, and reports `isServerHost: false` so the
// dashboard stops treating the box as a deploy target.
//
// The CLI used to claim it on a bare VPS install purely to get an in-process job
// runner. The result: a server-host install that identified as a laptop — no
// "This Server" row (its startup hook is gated on modes:["selfhosted"]), a deploy
// wizard offering only Openship Cloud, and a relaxed auth posture on a networked
// box. The job runner never needed it (Redis reachability decides that).
//
// Electron declares BOTH DEPLOY_MODE=desktop and OPENSHIP_LOCAL_DASHBOARD_URL (it
// serves the dashboard on a dynamic loopback port and must tell the API where).
// Nothing else does. So a `desktop` claim without it is a launcher bug: warn
// loudly rather than refuse, since a refusal here would brick the desktop app if
// that pairing ever changes, and zeroAuthAllowed() still independently requires a
// kernel-reported loopback peer.
if (
  env.DEPLOY_MODE === "desktop" &&
  !env.OPENSHIP_LOCAL_DASHBOARD_URL &&
  env.NODE_ENV !== "test"
) {
  errorDiagnostics.warn("platform/engine/config/env",
    `[env] DEPLOY_MODE="desktop" but OPENSHIP_LOCAL_DASHBOARD_URL is unset — ` +
      `"desktop" is for the Electron app only. A server install should declare ` +
      `DEPLOY_MODE="bare" (host processes) or "docker" (compose); claiming desktop ` +
      `relaxes the zero-auth + internal-token gates and hides this box as a deploy target.`,
  );
}

// ─── non-App auth modes are forbidden on the SaaS host ────────────────────
//
// Multi-tenant Cloud has one GitHub integration: the Openship App. CLI, static
// PAT, and OAuth-only modes either use shared host credentials or bypass the
// installation/workspace boundary. Runtime resolvers also hard-floor Cloud to
// `app`; refusing invalid configuration at boot makes the mistake visible.
if (
  env.CLOUD_MODE &&
  env.GITHUB_AUTH_MODE !== "auto" &&
  env.GITHUB_AUTH_MODE !== "app"
) {
  throw new Error(
    `GITHUB_AUTH_MODE="${env.GITHUB_AUTH_MODE}" is not allowed when CLOUD_MODE=true. ` +
      `The SaaS host uses the GitHub App exclusively — set GITHUB_AUTH_MODE to "auto" or "app".`,
  );
}

// ─── OPENSHIP_ALLOW_ZERO_AUTH wiring (CRITICAL #4) ─────────────────────────
//
// `getAuthMode()` already gates the SETTINGS write on this flag. The
// runtime guard in authMiddleware ALSO refuses the zero-auth fallback
// unless the flag is true (desktop is exempt — zero-auth is default
// there). Logging here surfaces the misconfiguration in the boot
// banner so the operator sees it.
if (
  env.DEPLOY_MODE !== "desktop" &&
  !env.OPENSHIP_ALLOW_ZERO_AUTH &&
  env.NODE_ENV !== "test"
) {
  console.log(
    `[env] OPENSHIP_ALLOW_ZERO_AUTH=false (default) — zero-auth fallback disabled on this non-desktop instance.`,
  );
}

// ─── BETTER_AUTH_COOKIE_DOMAIN validation (HIGH F25) ──────────────────────
//
// A misconfigured cookie domain leaks the session cookie to every
// host that shares the suffix. Reject anything that doesn't look
// like ".example.com" with ≥2 labels AND end with the runtime
// target's eTLD+1.
if (env.BETTER_AUTH_COOKIE_DOMAIN) {
  validateCookieDomain(env.BETTER_AUTH_COOKIE_DOMAIN);
}

// ─── OPENSHIP_PUBLIC_URL validation ───────────────────────────────────────
//
// It's used to build absolute callback URLs handed to external services
// (GitHub webhooks) and injected into trustedOrigins. A malformed value would
// register a dead webhook and pollute the CORS allowlist with a junk origin, so
// fail-loud at boot instead of silently later (mirrors the cookie-domain guard).
if (env.OPENSHIP_PUBLIC_URL) {
  const raw = env.OPENSHIP_PUBLIC_URL.trim();
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "platform/engine/config/env");
    throw new Error(
      `OPENSHIP_PUBLIC_URL="${raw}" is not a valid absolute URL (expected e.g. https://ops.example.com).`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `OPENSHIP_PUBLIC_URL must use http or https (got "${parsed.protocol}" in "${raw}").`,
    );
  }
}

// ─── OPENSHIP_ADVERTISED_ORIGIN validation ────────────────────────────────
// URL-construction only (see the field doc). Same fail-loud shape as
// OPENSHIP_PUBLIC_URL so a malformed origin can't produce junk discovery URLs.
if (env.OPENSHIP_ADVERTISED_ORIGIN) {
  const raw = env.OPENSHIP_ADVERTISED_ORIGIN.trim();
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "platform/engine/config/env");
    throw new Error(
      `OPENSHIP_ADVERTISED_ORIGIN="${raw}" is not a valid absolute URL (expected e.g. http://127.0.0.1:54777).`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `OPENSHIP_ADVERTISED_ORIGIN must use http or https (got "${parsed.protocol}" in "${raw}").`,
    );
  }
}

// ─── OIDC_ISSUER validation ───────────────────────────────────────────────
// Validate that OIDC_ISSUER, when provided, is a valid URL so discovery
// requests to `${OIDC_ISSUER}/.well-known/openid-configuration` fail fast at boot.
// Production requires HTTPS. Development/test HTTP is limited to loopback.
// Discovered endpoints are checked again at runtime.
if (selfHostedOidcAllowed && env.OIDC_ISSUER) {
  const raw = env.OIDC_ISSUER.trim();
  if (raw) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "platform/engine/config/env");
      throw new Error(
        `OIDC_ISSUER="${raw}" is not a valid absolute URL (expected e.g. https://idp.example.com).`,
      );
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(
        `OIDC_ISSUER must use http or https (got "${parsed.protocol}" in "${raw}").`,
      );
    }
    if (!oidcEndpointAllowed(parsed, env.NODE_ENV) || parsed.search) {
      throw new Error(
        "OIDC_ISSUER must use HTTPS without credentials, query or fragment. " +
          "HTTP is allowed only on loopback during development or tests.",
      );
    }
  }
}

function validateCookieDomain(raw: string): void {
  const value = raw.trim();
  if (!value.startsWith(".")) {
    throw new Error(
      `BETTER_AUTH_COOKIE_DOMAIN must start with "." (got "${raw}").`,
    );
  }
  const labels = value.slice(1).split(".").filter(Boolean);
  if (labels.length < 2) {
    throw new Error(
      `BETTER_AUTH_COOKIE_DOMAIN must have at least 2 labels (got "${raw}"). ` +
        `Single-label domains (e.g. ".com") would leak cookies to every site under that TLD.`,
    );
  }

  // Compute the runtime target's eTLD+1 (rightmost 2 labels) and
  // require the cookie domain ends with it. Avoids cross-product
  // leaks (".openship.io" on an instance whose API runs at
  // "api.example.com").
  let apiHostname: string;
  try {
    apiHostname = new URL(runtimeTarget.api).hostname;
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "platform/engine/config/env");
    throw new Error(
      `runtimeTarget.api ("${runtimeTarget.api}") is not a valid URL — cannot validate BETTER_AUTH_COOKIE_DOMAIN.`,
    );
  }
  const apiLabels = apiHostname.split(".").filter(Boolean);
  if (apiLabels.length < 2) {
    // Localhost / single-label hosts (dev mode) — skip the suffix check.
    return;
  }
  const apiSuffix = "." + apiLabels.slice(-2).join(".");
  if (!value.endsWith(apiSuffix)) {
    throw new Error(
      `BETTER_AUTH_COOKIE_DOMAIN "${raw}" does not end with the API's eTLD+1 "${apiSuffix}". ` +
        `The cookie domain must be a parent of the API hostname.`,
    );
  }
}

/**
 * Trusted origins for CORS + Better Auth. Runtime-target URLs are
 * hardcoded clean origins from `@repo/core` (no trailing slashes,
 * always http(s)) so we just dedupe them — no normalization needed.
 */
const extraTrustedOrigins = (env.OPENSHIP_EXTRA_TRUSTED_ORIGINS ?? "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

export const trustedOrigins = [
  ...new Set([
    runtimeTarget.dashboard,
    runtimeTarget.api,
    // Public serving (openship up --public-url): the browser's origin is the
    // operator's public URL, so it must be trusted for CORS, the origin guard,
    // and Better Auth's login CSRF check — otherwise remote login is rejected.
    ...(env.OPENSHIP_PUBLIC_URL ? [env.OPENSHIP_PUBLIC_URL.replace(/\/+$/, "")] : []),
    ...extraTrustedOrigins,
    ...(env.NODE_ENV === "production"
      ? []
      : [LOCAL_WEB_URL, ...dashboardRuntimeOrigins]),
  ]),
];

/**
 * Dashboard origin for auth redirects (desktop-login/claim, cloud-callback).
 * Desktop injects the dynamic dashboard port via OPENSHIP_LOCAL_DASHBOARD_URL;
 * otherwise the static runtime-target dashboard URL.
 */
export const localDashboardUrl =
  env.OPENSHIP_LOCAL_DASHBOARD_URL?.trim() || runtimeTarget.dashboard;

/** Internal loopback URL for the API (used by nginx webhook proxy, etc.) */
export const internalApiUrl = `http://127.0.0.1:${env.PORT}`;

/**
 * proxy_pass target for the `/_openship/hooks/` webhook location injected into a
 * project's nginx vhost. Single source so the deploy-time and edit-time route
 * builders can't drift.
 */
export const webhookProxyTarget = `${internalApiUrl}/api/webhooks/`;
