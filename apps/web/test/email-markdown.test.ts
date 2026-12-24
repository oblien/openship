import { describe, expect, test } from "bun:test";
import type { CloudPricing, MailPricing, PricedPlan } from "../src/lib/pricing";
import { emailMarkdown } from "../src/lib/email-markdown";

const tier = (
  id: "solo" | "scale",
  name: string,
  monthlyCents: number,
  sendingMonthlyCents: number,
  extra: { mailboxes: number; storageMB: number; domains: number; recipients: number; recipientsPerMinute?: number; mailboxRecipients?: number },
) => ({ id, name, description: "", popular: false, checkoutPlan: id, monthlyCents, sendingMonthlyCents, ...extra });

const mail = {
  sendingCentsPerThousand: 20,
  recipientPacks: { centsPerThousand: 50, thousands: [2, 10, 50] },
  features: { shared: [], dedicated: [], relay: [] },
  products: {
    mailboxes: { name: "Shared mailboxes", description: "" },
    dedicated: { name: "Dedicated mail server", description: "" },
    sending: { name: "Sending API", description: "" },
  },
  dedicatedStorage: [
    { storageGB: 100, vmMonthlyCents: 2400 },
    { storageGB: 200, vmMonthlyCents: 2900 },
  ],
  tiers: [
    tier("solo", "Solo", 300, 100, { mailboxes: 1, storageMB: 5120, domains: 10, recipients: 5000 }),
    tier("scale", "Scale", 4900, 4000, {
      mailboxes: 50, storageMB: 256000, domains: 1000, recipients: 200000, recipientsPerMinute: 600, mailboxRecipients: 300000,
    }),
  ],
} as unknown as MailPricing;

const compute = {
  id: "team",
  name: "Scale",
  price: { monthly: 11900, annual: 118800 },
  includedMail: { domains: 1, mailboxes: 50, storageMB: 51200, recipients: 100000, recipientsPerMinute: 360, dailyRecipients: 10000 },
  limits: {},
} as unknown as PricedPlan;

const pricing = (withMail: boolean): CloudPricing => ({
  available: true,
  annual: { enabled: true, monthsFree: 2 },
  tiers: [compute],
  customTiers: [],
  ...(withMail && { mail }),
});

describe("email markdown", () => {
  test("lists every mail product price from the live catalog", () => {
    const text = emailMarkdown(pricing(true));
    expect(text).toContain("| Scale | $40 | 200,000 | 1,000 | 600 |");
    expect(text).toContain("| Scale | $49 | 50 | 250 GB | 1,000 | 300,000 | 600 |");
    expect(text).toContain("| 100 GB | $24 |");
    expect(text).toContain("| Scale | $64 | 200,000 | 1,000 | 600 |");
    expect(text).toContain("$0.50 per 1,000 sends");
    expect(text).toContain("10 extra sends per MB of attachments");
    expect(text).toContain("Sends/month");
    expect(text).toContain("2,000 ($1)");
    // Ignore legacy Compute allowances even when an older API returns them.
    expect(text).not.toMatch(/Mail included with paid Cloud compute|\$119|100,000/);
    expect(text).toContain("mail_prepare_send");
    expect(text).toContain("/docs/guides/email-webmail/switch-from-resend.md");
    expect(text).toContain("enables newsletters automatically");
    expect(text).toContain("not related to Openship (openship.org)");
  });

  test("names no mail price when the mail catalog is unavailable", () => {
    const text = emailMarkdown({ ...pricing(false), tiers: [] });
    expect(text).not.toMatch(/\$\d/);
    expect(text).toContain("Current OpenShip Mail prices are listed at");
  });

  test("leaves parked topics out", () => {
    const text = emailMarkdown(pricing(true));
    expect(text).not.toMatch(/daily|per day|24 hours/i);
    expect(text).not.toMatch(/unlimited/i);
  });
});
