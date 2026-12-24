/**
 * Env loader. Reads from process.env at startup and validates.
 *
 * This file is the only place that should touch process.env directly -
 * everywhere else imports `env` so a missing variable fails fast at
 * boot, not deep inside a request handler.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { appSendingSettings } from './mail/sending-credentials';

const IS_PROD = process.env.NODE_ENV === 'production';

/**
 * In-development persistent secrets store. Located at
 * `apps/email/server/.dev-secrets.json` (gitignored). The first `bun dev`
 * generates any missing dev-only values and writes them here so the next
 * run reuses the same ones - sessions survive restarts, you don't lose
 * login state mid-iteration.
 *
 * Production NEVER reads or writes this file: missing required vars throw,
 * full stop.
 */
const DEV_SECRETS_PATH = resolve(process.cwd(), '.dev-secrets.json');

function loadDevSecrets(): Record<string, string> {
  if (IS_PROD || !existsSync(DEV_SECRETS_PATH)) return {};
  try {
    return JSON.parse(readFileSync(DEV_SECRETS_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function saveDevSecret(name: string, value: string): void {
  if (IS_PROD) return;
  const current = loadDevSecrets();
  current[name] = value;
  mkdirSync(dirname(DEV_SECRETS_PATH), { recursive: true });
  writeFileSync(DEV_SECRETS_PATH, JSON.stringify(current, null, 2) + '\n', {
    mode: 0o600,
  });
}

const devSecrets = loadDevSecrets();

function required(name: string): string {
  const v = process.env[name];
  if (v) return v;
  if (IS_PROD) throw new Error(`Missing required env var: ${name}`);
  // Dev fallback: reuse the value from .dev-secrets.json if present,
  // otherwise mint a fresh 32-byte hex string and persist it.
  const existing = devSecrets[name];
  if (existing) return existing;
  const generated = randomBytes(32).toString('hex');
  saveDevSecret(name, generated);
  console.warn(
    `[env] ${name} not set - generated dev value (saved to .dev-secrets.json). DO NOT use this in production.`,
  );
  devSecrets[name] = generated;
  return generated;
}

function optional(name: string, fallback: string): string {
  return process.env[name] ?? fallback;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n)) throw new Error(`Env var ${name} must be an integer, got: ${raw}`);
  return n;
}

// The entire directory and all outstanding campaigns must fit on the mail host.
function newsletterLimit(name: string, fallback: number) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0)
    throw new Error(name + ' must be a positive integer');
  return value;
}

export interface Env {
  sendingAdminToken?: string;
  managedSending: ReturnType<typeof appSendingSettings>;
  NODE_ENV: 'development' | 'production' | 'test';
  PORT: number;

  COOKIE_DOMAIN: string;
  TRUSTED_ORIGINS: string[];
  TRUST_PROXY: boolean;

  SESSION_ENCRYPTION_KEY: string;
  SESSION_COOKIE_NAME: string;
  SESSION_TTL_SECONDS: number;

  DEFAULT_SIEVE_HOST: string | undefined;
  DEFAULT_SIEVE_PORT: number;
  DEFAULT_IMAP_HOST: string | undefined;
  DEFAULT_IMAP_PORT: number;
  DEFAULT_SMTP_HOST: string | undefined;
  DEFAULT_SMTP_PORT: number;

  SQLITE_PATH: string;
  NEWSLETTER_MAX_CONTACTS: number;
  NEWSLETTER_MAX_CAMPAIGNS: number;
  NEWSLETTER_MAX_PENDING: number;
  MAIL_PUBLIC_URL: string | undefined;
  MAIL_HUBSPOT_CLIENT_ID: string | undefined;
  MAIL_HUBSPOT_CLIENT_SECRET: string | undefined;
  MAIL_LOCAL_ASSISTANT: boolean;
  MAIL_ASSISTANT_PROVIDER_URLS: string[];
  MAIL_MINDWIRE_TARGETS: string;
  /** Dedicated mail runtime engine. Never inherited from the control plane. */
  MAIL_MINDWIRE_DOCKER_SOCKET: string | undefined;
  MAIL_MINDWIRE_DOCKER_NETWORK: string | undefined;
  MAIL_MINDWIRE_MCP_URL: string | undefined;
  /**
   * Filesystem root for white-label config. The directory contains
   *   config.json   - site/login/footer text
   *   assets/       - optional uploaded logo/favicon
   * The Zero server fully owns this directory: it serves `/branding.json`
   * publicly, and accepts authenticated `POST /admin/branding` writes
   * from openship via the shared `BRANDING_ADMIN_TOKEN`. Branding never
   * crosses host boundaries via SSH - openship calls the Zero server's
   * own HTTP API, so the Zero server can run anywhere reachable from
   * openship.
   */
  BRANDING_PATH: string;
  /**
   * Shared secret authenticating openship's branding writes. Sent in
   * the `X-Branding-Admin-Token` header on `POST /admin/branding`.
   * Generated in dev (persisted via dev-secrets) so `bun dev` works
   * without configuration; required in prod.
   */
  BRANDING_ADMIN_TOKEN: string;
}

export const env: Env = {
  managedSending: appSendingSettings(
    process.env.OPENSHIP_SENDING_KEY?.trim(),
    process.env.OPENSHIP_SENDING_NAMESPACE?.trim(),
    process.env.DEFAULT_IMAP_HOST?.trim(),
  ),
  sendingAdminToken: process.env.OPENSHIP_SENDING_ADMIN_TOKEN || undefined,
  NODE_ENV: (process.env.NODE_ENV as Env['NODE_ENV']) ?? 'development',
  PORT: int('PORT', 3030),

  COOKIE_DOMAIN: optional('COOKIE_DOMAIN', 'localhost'),
  // Defaults include the Zero client (:3000) and the openship dashboard
  // (:3001) - the dashboard writes branding here via tRPC and needs CORS
  // to succeed for the operator-facing admin panel.
  TRUSTED_ORIGINS: optional('TRUSTED_ORIGINS', 'http://localhost:3000,http://localhost:3001')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  TRUST_PROXY: process.env.TRUST_PROXY === 'true',

  SESSION_ENCRYPTION_KEY: required('SESSION_ENCRYPTION_KEY'),
  SESSION_COOKIE_NAME: optional('SESSION_COOKIE_NAME', 'zero_session'),
  SESSION_TTL_SECONDS: int('SESSION_TTL_SECONDS', 60 * 60 * 24 * 30),

  DEFAULT_SIEVE_HOST: process.env.DEFAULT_SIEVE_HOST?.trim() || undefined,
  DEFAULT_SIEVE_PORT: int('DEFAULT_SIEVE_PORT', 4190),
  DEFAULT_IMAP_HOST: process.env.DEFAULT_IMAP_HOST?.trim() || undefined,
  DEFAULT_IMAP_PORT: int('DEFAULT_IMAP_PORT', 993),
  DEFAULT_SMTP_HOST: process.env.DEFAULT_SMTP_HOST?.trim() || undefined,
  DEFAULT_SMTP_PORT: int('DEFAULT_SMTP_PORT', 587),

  SQLITE_PATH: optional('SQLITE_PATH', './data/zero.db'),
  NEWSLETTER_MAX_CONTACTS: newsletterLimit('NEWSLETTER_MAX_CONTACTS', 10_000),
  NEWSLETTER_MAX_CAMPAIGNS: newsletterLimit('NEWSLETTER_MAX_CAMPAIGNS', 32),
  NEWSLETTER_MAX_PENDING: newsletterLimit('NEWSLETTER_MAX_PENDING', 20_000),
  MAIL_PUBLIC_URL: process.env.MAIL_PUBLIC_URL?.trim() || undefined,
  MAIL_HUBSPOT_CLIENT_ID: process.env.MAIL_HUBSPOT_CLIENT_ID?.trim() || undefined,
  MAIL_HUBSPOT_CLIENT_SECRET: process.env.MAIL_HUBSPOT_CLIENT_SECRET?.trim() || undefined,
  MAIL_LOCAL_ASSISTANT: process.env.MAIL_LOCAL_ASSISTANT === 'true',
  MAIL_ASSISTANT_PROVIDER_URLS: (process.env.MAIL_ASSISTANT_PROVIDER_URLS ?? '').split(',').map(value => value.trim().replace(/\/+$/, "")).filter(Boolean),
  MAIL_MINDWIRE_TARGETS: optional('MAIL_MINDWIRE_TARGETS', '{}'),
  MAIL_MINDWIRE_DOCKER_SOCKET: process.env.MAIL_MINDWIRE_DOCKER_SOCKET,
  MAIL_MINDWIRE_DOCKER_NETWORK: process.env.MAIL_MINDWIRE_DOCKER_NETWORK,
  MAIL_MINDWIRE_MCP_URL: process.env.MAIL_MINDWIRE_MCP_URL,
  BRANDING_PATH: optional('BRANDING_PATH', './data/mail-branding'),
  BRANDING_ADMIN_TOKEN: required('BRANDING_ADMIN_TOKEN'),
};
