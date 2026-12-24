/**
 * Schema bootstrap - `CREATE TABLE IF NOT EXISTS` for every app-state
 * table at server startup.
 *
 * Why not `drizzle-kit migrate`:
 *   - This is a self-hosted app. Operators don't run `bun db:migrate`
 *     between releases; they pull, restart, and expect it to work.
 *   - Schema changes are additive. Preserve the database and encryption
 *     key across upgrades, including jobs, subscriptions and opt-outs.
 *   - One file < a `./migrations` directory full of SQL files
 *     that have to stay in lockstep with `schema.ts`.
 *
 * If you change `schema.ts`:
 *   - Adding a table → add another `CREATE TABLE IF NOT EXISTS` here.
 *   - Adding a column → inspect PRAGMA table_info before ALTER TABLE.
 *   - Renaming/dropping → write a one-shot migration in here gated
 *     by a `PRAGMA user_version` bump.
 *
 * `IF NOT EXISTS` everywhere keeps this idempotent so it runs at every
 * boot with zero observable cost on already-bootstrapped DBs.
 */

import type { Database } from 'bun:sqlite';

const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS newsletter_list (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS newsletter_list_owner ON newsletter_list(owner, name COLLATE NOCASE)`,
  `CREATE TABLE IF NOT EXISTS newsletter_contact (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, address BLOB NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS newsletter_contact_owner ON newsletter_contact(owner)`,
  `CREATE TABLE IF NOT EXISTS newsletter_member (
    id TEXT PRIMARY KEY, list_id TEXT NOT NULL REFERENCES newsletter_list(id),
    contact_id TEXT NOT NULL REFERENCES newsletter_contact(id), joined_at INTEGER NOT NULL, left_at INTEGER
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS newsletter_membership ON newsletter_member(contact_id, list_id)`,
  `CREATE INDEX IF NOT EXISTS newsletter_audience ON newsletter_member(list_id, left_at, joined_at)`,
  `CREATE TABLE IF NOT EXISTS newsletter_campaign (
    id TEXT PRIMARY KEY, list_id TEXT NOT NULL REFERENCES newsletter_list(id), content BLOB NOT NULL,
    state TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL,
    scheduled_at INTEGER, finished_at INTEGER, next_at INTEGER, lease TEXT,
    origin TEXT, credentials BLOB, issue TEXT, workspace TEXT, grant_id TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS newsletter_history ON newsletter_campaign(list_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS newsletter_due ON newsletter_campaign(next_at)`,
  `CREATE INDEX IF NOT EXISTS newsletter_in_flight ON newsletter_campaign(list_id, next_at) WHERE lease IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS newsletter_pacing (
    owner TEXT PRIMARY KEY, next_at INTEGER NOT NULL, throttled INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS newsletter_delivery (
    campaign_id TEXT NOT NULL REFERENCES newsletter_campaign(id),
    member_id TEXT NOT NULL REFERENCES newsletter_member(id), state TEXT NOT NULL DEFAULT 'pending',
    receipt TEXT, unsubscribed_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, updated_at INTEGER,
    PRIMARY KEY (campaign_id, member_id)
  )`,
  `CREATE INDEX IF NOT EXISTS newsletter_pending ON newsletter_delivery(campaign_id, state)`,
  `CREATE INDEX IF NOT EXISTS newsletter_recent ON newsletter_delivery(updated_at, campaign_id) WHERE state='submitted'`,
  `CREATE TABLE IF NOT EXISTS mail_notification_authorization (
    session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
    provider TEXT NOT NULL, state_hash TEXT NOT NULL, phase TEXT NOT NULL,
    payload BLOB NOT NULL, expires_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, provider)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mail_notification_authorization_expiry ON mail_notification_authorization(expires_at)`,
  `CREATE TABLE IF NOT EXISTS mail_notification_channel (
    id TEXT PRIMARY KEY, mailbox_id TEXT NOT NULL, config BLOB NOT NULL, credentials BLOB,
    uid_validity TEXT NOT NULL, next_uid INTEGER NOT NULL, next_at INTEGER,
    revision INTEGER NOT NULL DEFAULT 1, pending TEXT, failures INTEGER NOT NULL DEFAULT 0,
    issue TEXT, last_sent_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mail_notification_due ON mail_notification_channel(next_at)`,
  `CREATE INDEX IF NOT EXISTS idx_mail_notification_owner ON mail_notification_channel(mailbox_id)`,
  `CREATE TABLE IF NOT EXISTS sending_domain (
    domain TEXT PRIMARY KEY, namespace TEXT NOT NULL, key_id TEXT NOT NULL, secret BLOB NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS mail_assistant_connection (
    mailbox_id TEXT PRIMARY KEY, agent TEXT NOT NULL, name TEXT NOT NULL,
    model TEXT, custom_provider TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS mail_assistant_provider (
    mailbox_id TEXT PRIMARY KEY REFERENCES mail_assistant_connection(mailbox_id) ON DELETE CASCADE,
    secret BLOB NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS mail_instance (id TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS mail_grant (
    id TEXT PRIMARY KEY, mailbox_id TEXT NOT NULL, name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, credentials BLOB,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER,
    internal INTEGER NOT NULL DEFAULT 0, parent_id TEXT, last_used_at INTEGER, oauth TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mail_grant_mailbox ON mail_grant(mailbox_id)`,
  `CREATE INDEX IF NOT EXISTS idx_mail_grant_expiry ON mail_grant(expires_at)`,
  `CREATE TABLE IF NOT EXISTS mail_job (
    id TEXT PRIMARY KEY, mailbox_id TEXT NOT NULL, grant_id TEXT, direct_send INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
    payload BLOB NOT NULL, credentials BLOB, due_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, error TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mail_job_due ON mail_job(state, due_at)`,
  `CREATE INDEX IF NOT EXISTS idx_mail_job_retention ON mail_job(state, updated_at)`,
  `CREATE INDEX IF NOT EXISTS idx_mail_job_mailbox ON mail_job(mailbox_id)`,
  `CREATE TABLE IF NOT EXISTS mail_assistant (
    mailbox_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, allow_send INTEGER NOT NULL DEFAULT 0,
    chat_id TEXT NOT NULL, history BLOB NOT NULL, active_request TEXT, active_until INTEGER, active_grant TEXT, consent_grant TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS session (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    name TEXT,
    encrypted_password BLOB NOT NULL,
    imap_host TEXT NOT NULL,
    imap_port INTEGER NOT NULL,
    smtp_host TEXT NOT NULL,
    smtp_port INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_session_email ON session(email)`,
  `CREATE INDEX IF NOT EXISTS idx_session_expires_at ON session(expires_at)`,

  `CREATE TABLE IF NOT EXISTS user_settings (
    email TEXT PRIMARY KEY,
    settings TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS user_hotkeys (
    email TEXT NOT NULL,
    shortcut_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (email, shortcut_id)
  )`,

  `CREATE TABLE IF NOT EXISTS email_template (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    name TEXT NOT NULL,
    subject TEXT,
    body TEXT,
    "to" TEXT,
    cc TEXT,
    bcc TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_email_template_email ON email_template(email)`,

  `CREATE TABLE IF NOT EXISTS cookie_consent (
    email TEXT PRIMARY KEY,
    consent TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
];

export function bootstrapSchema(sqlite: Database): void {
  for (const sql of STATEMENTS) {
    sqlite.exec(sql);
  }
  const campaigns = sqlite.query<{ name: string }, []>('PRAGMA table_info(newsletter_campaign)').all();
  if (!campaigns.some(f => f.name === 'workspace')) sqlite.exec('ALTER TABLE newsletter_campaign ADD COLUMN workspace TEXT');
  if (!campaigns.some(f => f.name === 'grant_id')) sqlite.exec('ALTER TABLE newsletter_campaign ADD COLUMN grant_id TEXT');
  sqlite.exec('CREATE INDEX IF NOT EXISTS newsletter_grant ON newsletter_campaign(grant_id) WHERE grant_id IS NOT NULL');
  sqlite.exec('CREATE INDEX IF NOT EXISTS newsletter_workspace ON newsletter_campaign(workspace, state)');
  const fields = sqlite.query<{ name: string }, []>('PRAGMA table_info(mail_grant)').all();
  if (!fields.some(f => f.name === 'last_used_at')) sqlite.exec('ALTER TABLE mail_grant ADD COLUMN last_used_at INTEGER');
  if (!fields.some(f => f.name === 'oauth')) sqlite.exec('ALTER TABLE mail_grant ADD COLUMN oauth TEXT');
  const jobs = sqlite.query<{ name: string }, []>('PRAGMA table_info(mail_job)').all();
  if (!jobs.some(f => f.name === 'direct_send')) sqlite.exec('ALTER TABLE mail_job ADD COLUMN direct_send INTEGER NOT NULL DEFAULT 0');
}
