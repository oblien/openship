## Campaigns, automations, and product email in one workspace

[Mailquilt](https://mailquilt.com) is an open-source (AGPL-3.0) email platform that runs newsletters, event-driven automations, and transactional email from a single self-hosted instance. Connect your own sending provider (native Amazon SES, EU-sovereign Lettermint, Mailgun, Postmark, SendGrid, or SMTP) with unlimited subscribers and zero per-contact fees.

Every send runs behind built-in [deliverability checks](https://mailquilt.com/deliverability): live DKIM and DMARC gates before campaigns leave, SPF bulk checks, automatic `2.0%` hard-bounce and `0.08%` complaint circuit-breakers, per-mailbox-provider diagnostics, and per-event bot-click filtering for Verified Human CTR. Developers get a [transactional REST API](https://mailquilt.com/transactional-api), TypeScript SDK, CLI, drop-in SMTP relay, signed webhooks, and an OAuth MCP server with approval gates.

## First login and provider setup

Route Mailquilt behind an HTTPS domain before opening the dashboard. Browsers drop Mailquilt's `Secure` sign-in cookie over plain HTTP off localhost. On your first visit over HTTPS, create the instance admin account. Self-registration locks immediately afterward.

Once signed in, open **Settings → Providers** to connect your sending provider and verify your sending domain. Database migrations run automatically on boot behind a PostgreSQL advisory lock.

## Storage, backups, and scale

This template pairs one Mailquilt container with a private PostgreSQL 18 database and a persistent volume at `/var/lib/mailquilt/storage` for uploaded email images. For multi-node deploys or object storage, configure `S3_*` variables for AWS S3, Cloudflare R2, or MinIO in the **Settings** tab.

Back up `ENCRYPTION_KEY_HEX` from the **Connection** card alongside your PostgreSQL backups. Mailquilt derives `ENCRYPTION_KEYS` from that key on boot to seal provider credentials and signed unsubscribe/tracking links.

[Mailquilt](https://mailquilt.com) · [Deliverability](https://mailquilt.com/deliverability) · [Openship guide](https://mailquilt.com/docs/self-hosting/openship) · [Configuration](https://mailquilt.com/docs/self-hosting/configuration)
