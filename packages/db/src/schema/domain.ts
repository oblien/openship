import {
  pgTable,
  text,
  timestamp,
  boolean,
  integer,
  index,
  uniqueIndex,
  foreignKey,
  primaryKey,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { project } from "./project";
import { credential } from "./credential";
import { service } from "./service";
import { webhookSource } from "./webhook-source";

// A hosted alias can outlive the deployment that created it. Retain the exact
// provider identity independently of release history and the current zone list.
export const hostedDnsRecord = pgTable("hosted_dns_record", {
  organizationId: text("organization_id").notNull(),
  projectId: text("project_id").notNull(),
  hostname: text("hostname").notNull(),
  target: text("target").notNull(),
  credentialId: text("credential_id").notNull(),
  provider: text("provider").notNull(),
  zoneId: text("zone_id").notNull(),
  zoneName: text("zone_name").notNull(),
  recordId: text("record_id").notNull(),
}, t => [
  primaryKey({ columns: [t.organizationId, t.projectId, t.hostname, t.credentialId, t.zoneId] }),
  foreignKey({ columns: [t.projectId, t.organizationId], foreignColumns: [project.id, project.organizationId], name: "hosted_dns_record_project_fk" }).onDelete("cascade"),
  foreignKey({ columns: [t.organizationId, t.credentialId], foreignColumns: [credential.organizationId, credential.id], name: "hosted_dns_record_credential_fk" }),
  index("hosted_dns_record_credential_idx").on(t.organizationId, t.credentialId),
]);

// ─── Domains ─────────────────────────────────────────────────────────────────

/**
 * Custom domains linked to a project, a webhook source, OR a mail server
 * (polymorphic owner). Each domain goes through a verification flow (DNS TXT
 * record check) before becoming active and getting SSL provisioned.
 */
export const domain = pgTable(
  "domain",
  {
    id: text("id").primaryKey(), // "dom_..."
    /**
     * Owner discriminator: "project" (the default — routes to a deployed app),
     * "webhook" (routes to the inbound webhook receiver for `webhookSourceId`), or
     * "mail" (the `mail.<domain>` host of a mail server — `mailServerId`).
     * Existing rows backfill to "project" via the column default.
     */
    ownerType: text("owner_type").notNull().default("project"),
    /** Owning project — NULL for a webhook- or mail-owned domain. */
    projectId: text("project_id").references(() => project.id, { onDelete: "cascade" }),
    /** Owning webhook source — set when ownerType='webhook'; routes to the receiver. */
    webhookSourceId: text("webhook_source_id").references(() => webhookSource.id, {
      onDelete: "cascade",
    }),
    //
    // NOTE: a mail-owned row (ownerType='mail') carries NO owner FK. Its server is
    // derived from the hostname instead — `mail.<domain>` → `mail_servers.domain` →
    // `server_id` — because `mail.<base>` is already the system-wide convention (the
    // wizard builds it, and step 13 symlinks certs by it). That keeps this table free
    // of a fourth owner column, and the mail_servers row is already the canonical
    // "this server is a mail server for this domain" record, so the two cannot drift.
    // Why a mail host is in this table at all: it's what the renewal sweep reads
    // (`findExpiringSsl` → `renewExpiringCerts`), and without a row the mail
    // certificate was invisible to the renewer and expired ~90 days after install.
    /** Service ID for service-scoped domain routing (null = project-level / main service) */
    serviceId: text("service_id").references(() => service.id, { onDelete: "cascade" }),

    /** The custom domain (e.g. "app.example.com") */
    hostname: text("hostname").notNull().unique(),
    /** Internal target port this hostname should route to */
    targetPort: integer("target_port"),
    /** Static output subpath this hostname should serve */
    targetPath: text("target_path"),
    /** Route kind: managed/free subdomain or custom domain */
    domainType: text("domain_type"),
    /** Is this the primary domain for the project? */
    isPrimary: boolean("is_primary").notNull().default(false),

    /**
     * Canonical redirect: when set, this hostname does NOT serve the app — its
     * vhost answers `redirect_status` (null = 301) pointing at
     * `https://<redirect_to><original path+query>`.
     *
     * The target must be ANOTHER hostname of the same project (enforced by
     * lib/domain-redirect.ts, which also rejects self-targets and redirect cycles —
     * a cycle is an instant outage, and an unconstrained target would turn the
     * operator's own verified domain into an open redirect).
     *
     * A redirecting host still needs its own DNS record, its own verification and
     * its own certificate: it has to serve a valid `https://` before it can 301.
     * That independence is the point — this is how `www.example.com` becomes an
     * ordinary domain that happens to point at its apex, instead of a flag on it.
     */
    redirectTo: text("redirect_to"),
    /** 301 | 302 | 307 | 308. Null = 301. */
    redirectStatus: integer("redirect_status"),

    /**
     * Externally-managed ingress + TLS. When true, an upstream (Cloudflare Tunnel,
     * a load balancer, etc.) terminates TLS and forwards HTTP to this box, so the
     * hostname does NOT resolve to the server's (possibly Tailscale) SSH address.
     * Openship then: verifies ownership via TXT only (no A-record check), skips
     * certbot, and serves a plain-HTTP OpenResty route. DNS/LB/firewall stay
     * outside Openship.
     */
    externalIngress: boolean("external_ingress").notNull().default(false),
    /** The operator owns the origin vhost. External TLS alone still needs our route. */
    operatorManagedOrigin: boolean("operator_managed_origin").notNull().default(false),

    /**
     * Origin TLS from an operator-supplied certificate (bring-your-own /
     * Cloudflare Origin CA) instead of certbot. When true we serve HTTPS from
     * the uploaded cert and never run ACME — this is what lets an
     * externalIngress domain (Cloudflare Full-strict, L4 passthrough LB) hold a
     * real cert at origin even though DNS points upstream. Orthogonal to
     * externalIngress; also valid on a direct domain that supplies its own cert.
     * The cert itself lives on disk (see the SSL block); this flag is the
     * route-planner signal and survives verify/recheck (which would otherwise
     * relabel sslIssuer back to "certbot").
     */
    manualSsl: boolean("manual_ssl").notNull().default(false),

    /* ── Verification ───────────────────────────────────────────────────── */
    /** pending | dns_unconfirmed (live HTTPS, opaque DNS target) | active | failed | removing */
    status: text("status").notNull().default("pending"),
    /** DNS TXT verification value (e.g. "openship-verify=abc123") */
    verificationToken: text("verification_token"),
    /** Whether DNS verification has passed */
    verified: boolean("verified").notNull().default(false),
    verifiedAt: timestamp("verified_at"),
    /**
     * Verification/TLS retry state. `verifyAttempts`
     * counts consecutive failed checks (reset to 0 on success); `lastVerifyError`
     * is the most recent human-readable failure reason; `lastCheckedAt` is when
     * a check last completed (manual or automatic). Failed checks remain eligible
     * for automatic retry with persisted backoff; success resets the counter.
     */
    verifyAttempts: integer("verify_attempts").notNull().default(0),
    lastVerifyError: text("last_verify_error"),
    lastCheckedAt: timestamp("last_checked_at"),

    /* ── SSL ─────────────────────────────────────────────────────────────── */
    /** SSL status: none | provisioning | active | expired | error */
    sslStatus: text("ssl_status").notNull().default("none"),
    /** SSL challenge mechanism: http-01 | dns-01 */
    sslChallenge: text("ssl_challenge").notNull().default("http-01"),
    /** Manual DNS needs a new TXT confirmation at renewal; never start it in a sweep. */
    sslDnsMode: text("ssl_dns_mode").$type<"automatic" | "manual">().notNull().default("automatic"),
    /** Issuer (e.g. "letsencrypt", "oblien") */
    sslIssuer: text("ssl_issuer"),
    /** When the current certificate expires */
    sslExpiresAt: timestamp("ssl_expires_at"),

    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    // A primary is a project-wide routing choice, including service-scoped
    // domain rows. NULL project ids belong to webhook/mail owners and are not
    // part of this invariant.
    uniqueIndex("uq_domain_project_primary")
      .on(t.projectId)
      .where(sql`${t.isPrimary} = true AND ${t.projectId} IS NOT NULL`),
    // Routing hot path — every request that resolves a hostname hits this.
    index("idx_domain_project").on(t.projectId),
    index("idx_domain_project_hostname").on(t.projectId, t.hostname),
    index("idx_domain_webhook_source").on(t.webhookSourceId),
  ],
);
