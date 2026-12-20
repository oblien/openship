import { mailTierPrice, mailTierRecipients } from "@repo/core/managed-mail";
import { money, type CloudPricing } from "./pricing";
import { SITE_URL } from "./sitemap-builder";

const count = (value: number) => value.toLocaleString("en");
const rate = ({ recipientsPerMinute }: { recipientsPerMinute?: number }) =>
  recipientsPerMinute == null ? "—" : count(recipientsPerMinute);
const gb = (storageMB: number) => `${count(Math.round(storageMB / 1024))} GB`;

/** Plain-text OpenShip Mail page for /email.md. Prices come only from the live Cloud catalog;
 * when it is unavailable the file names no price and points to the /email page. */
export function emailMarkdown(pricing: CloudPricing): string {
  const sections = [
    `# OpenShip Mail\n\nURL: ${SITE_URL}/email`,
    "OpenShip Mail is email from OpenShip (openship.io), the Apache 2.0 deployment platform. It is not related to Openship (openship.org), an e-commerce order-routing app.",
    [
      "## Products",
      "",
      "- **Sending API:** send transactional email from your app through a verified domain, with a send-only API key per domain. No inboxes.",
      "- **Shared mailboxes:** inboxes hosted by OpenShip, with webmail, IMAP, aliases and forwarding. The Sending API is included.",
      "- **Dedicated mail server:** a new private VM for your inboxes, with the Sending API included. Mailboxes are limited by the VM's storage, not by a mailbox count.",
      "- **Mail with paid Cloud compute:** every paid OpenShip Cloud plan includes mailboxes and a monthly sending allowance on one domain.",
      "- **Self-hosted:** free under Apache 2.0. OpenShip installs and manages a mail server with webmail on your own server, sending directly or through an SMTP relay.",
      "",
      "Every plan has one monthly sending allowance. Each address in `to`, `cc` and `bcc` uses 1 send plus 10 extra sends per MB of attachments, rounded up.",
    ].join("\n"),
  ];

  const mail = pricing.mail;
  if (mail) {
    const tiers = mail.tiers.filter((tier) => tier.checkoutPlan);
    sections.push(
      [
        "## Sending API prices",
        "",
        "| Plan | Monthly | Sends/month | Sending domains | Recipients/min |",
        "| --- | --- | --- | --- | --- |",
        ...tiers.map(
          (tier) =>
            `| ${tier.name} | ${money(mailTierPrice(tier, "sending"))} | ${count(mailTierRecipients(tier, "sending"))} | ${count(tier.domains)} | ${rate(tier)} |`,
        ),
      ].join("\n"),
      [
        "## Shared mailbox prices",
        "",
        "| Plan | Monthly | Mailboxes | Storage | Mail domains | Sends/month | Recipients/min |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        ...tiers.map(
          (tier) =>
            `| ${tier.name} | ${money(mailTierPrice(tier, "mailboxes"))} | ${count(tier.mailboxes)} | ${gb(tier.storageMB)} | ${count(tier.domains)} | ${count(mailTierRecipients(tier, "mailboxes"))} | ${rate(tier)} |`,
        ),
      ].join("\n"),
    );
    const [smallest] = mail.dedicatedStorage;
    if (smallest) {
      sections.push(
        [
          "## Dedicated mail server prices",
          "",
          "The monthly price is the VM price plus the Sending API price of the chosen plan.",
          "",
          "| VM storage | VM monthly |",
          "| --- | --- |",
          ...mail.dedicatedStorage.map(
            (option) => `| ${count(option.storageGB)} GB | ${money(option.vmMonthlyCents)} |`,
          ),
          "",
          `| Plan | Monthly with ${count(smallest.storageGB)} GB | Sends/month | Sending domains | Recipients/min |`,
          "| --- | --- | --- | --- | --- |",
          ...tiers.map(
            (tier) =>
              `| ${tier.name} | ${money(mailTierPrice(tier, "dedicated", smallest))} | ${count(mailTierRecipients(tier, "dedicated"))} | ${count(tier.domains)} | ${rate(tier)} |`,
          ),
        ].join("\n"),
      );
    }
    if (mail.recipientPacks) {
      const { centsPerThousand, thousands } = mail.recipientPacks;
      sections.push(
        `## Extra sends\n\n${money(centsPerThousand)} per 1,000 sends on any plan, sold as one-time packs of ${thousands
          .map((size) => `${count(size * 1000)} (${money(size * centsPerThousand)})`)
          .join(", ")}. Unused extra sends expire at the end of the UTC calendar month.`,
      );
    }
  } else {
    sections.push(`## Prices\n\nCurrent OpenShip Mail prices are listed at ${SITE_URL}/email.`);
  }

  const withMail = pricing.tiers.filter((plan) => plan.includedMail);
  if (withMail.length > 0) {
    sections.push(
      [
        "## Mail included with paid Cloud compute",
        "",
        "One domain you own. The workspace gets the allowance of its highest paid Cloud plan.",
        "",
        "| Cloud plan | Monthly | Mailboxes | Storage | Sends/month | Recipients/min |",
        "| --- | --- | --- | --- | --- | --- |",
        ...withMail.map(
          (plan) =>
            `| ${plan.name} | ${money(plan.price.monthly)} | ${count(plan.includedMail!.mailboxes)} | ${gb(plan.includedMail!.storageMB)} | ${count(plan.includedMail!.recipients)} | ${rate(plan.includedMail!)} |`,
        ),
      ].join("\n"),
    );
  }

  sections.push(
    [
      "## Send email from your app",
      "",
      "```sh",
      "curl https://api.openship.io/api/mail/send \\",
      '  -H "Authorization: Bearer $OPENSHIP_MAIL_API_KEY" \\',
      "  -H 'Content-Type: application/json' \\",
      `  -d '{"from":"noreply@example.com","to":["reader@example.org"],"subject":"Welcome","text":"Your account is ready.","idempotencyKey":"welcome-user-123"}'`,
      "```",
      "",
      "Send from `from` to `to` with a `subject`, `text` or `html`, and an `idempotencyKey`. Transactional mail accepts up to 50 recipients across `to`, `cc` and `bcc`. Optional fields include `fromName`, `replyTo`, `metadata`, `attachments`, `inReplyTo` and `references`. The API doesn't accept arbitrary headers, scheduled sending, templates or batch requests, and has no delivery webhooks.",
      "OpenShip Cloud enables newsletters automatically for active plans with a verified sender ready to send. Send [one-click list mail](https://openship.io/docs/api/mail#one-click-unsubscribe) to one subscriber per request with `category` set to `marketing`, a personal `unsubscribeUrl` and an optional `listId`.",
      "",
      `- [Mail API](${SITE_URL}/docs/api/mail.md): fields, errors, sending limits and the TypeScript SDK.`,
      `- [Switch from Resend](${SITE_URL}/docs/guides/email-webmail/switch-from-resend.md): field mapping, side-by-side code and a dated price comparison at each volume.`,
    ].join("\n"),
    [
      "## AI with your mailbox",
      "",
      "- **Connected agents:** in webmail, Settings → AI & agents offers browser sign-in or a scoped mailbox token for Claude Code, Codex or another MCP client. Tools: `mail_search`, `mail_read`, `mail_save_draft`, and `mail_prepare_send`, which needs your approval before anything is sent.",
      "- **Mail assistant:** a chat assistant inside webmail that uses your own OpenAI, Anthropic or compatible API key. Included with dedicated mail servers and available on self-hosted installations.",
      "",
      `[Connect Claude or Codex to your mailbox](${SITE_URL}/docs/guides/email-webmail/ai-agents.md)`,
    ].join("\n"),
    [
      "## New mail alerts",
      "",
      `- [Webmail alerts](${SITE_URL}/docs/guides/email-webmail.md#get-new-mail-alerts-in-webmail) send counts to Slack, Telegram or Discord. Dedicated Mail and standalone Webmail also support HTTPS webhooks.`,
      `- [Mail server rules](${SITE_URL}/docs/dashboard/emails.md#notifications) can route matches to verified Slack, Telegram, Discord, Microsoft Teams, email or webhook channels. X posts are public.`,
    ].join("\n"),
    [
      "## More",
      "",
      `- [Email & webmail guide](${SITE_URL}/docs/guides/email-webmail.md): run your own mail server, DNS and webmail.`,
      `- [Email newsletters and campaigns](${SITE_URL}/docs/guides/email-webmail/newsletters.md) covers subscriber groups, scheduling, the sending queue and unsubscribe links.`,
      `- [Emails dashboard](${SITE_URL}/docs/dashboard/emails.md): sending domains, keys, usage and mail-server administration.`,
      `- [Mail feature](${SITE_URL}/features/mail.md): OpenShip Mail in the product catalog.`,
      `- [Pricing](${SITE_URL}/pricing.md): OpenShip Cloud compute plans.`,
    ].join("\n"),
  );

  return `${sections.join("\n\n")}\n`;
}
