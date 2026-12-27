"use client";

import { useId, useState } from "react";
import { MAIL_SEND_PATH } from "@repo/contracts/managed-mail";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { usePlatform } from "@/context/PlatformContext";
import { getCloudApiOrigin, getMarketingOrigin } from "@/lib/api/urls";
import { MailCopyButton } from "./mail-api-keys";

// Generate every example from the same public inputs. This component never receives a key.
function mailExamples(origin: string, domain: string) {
  const endpoint = origin + "/api" + MAIL_SEND_PATH;
  const payload = JSON.stringify({
    from: "hello@" + domain,
    fromName: "Acme",
    to: ["reader@example.org"],
    subject: "Hello",
    text: "Hello from OpenShip Mail.",
    idempotencyKey: "hello-001",
  }, null, 2);
  const sdk = [
    "// npm install openship",
    'import { OpenshipClient } from "openship/client";',
    "",
    "const client = new OpenshipClient({",
    "  baseUrl: " + JSON.stringify(origin) + ",",
    "  token: process.env.OPENSHIP_MAIL_API_KEY,",
    "});",
    "",
    "await client.mail.send(" + payload + ");",
  ].join("\n");
  const skill = [
    "---",
    "name: openship-mail",
    "description: Connect an app to OpenShip Mail for transactional email using the server-side SDK.",
    "---",
    "",
    "# Connect OpenShip Mail",
    "",
    "Use the existing server-side mail service or create a small server-only module.",
    "Install openship with the project's package manager. For other runtimes, POST JSON to " + endpoint + ".",
    "Use a send-only key for " + domain + " from OPENSHIP_MAIL_API_KEY. If missing, ask the operator to set it in the server's secrets.",
    "Never request the key in chat, print it, commit it or bundle it in client code.",
    "Use a sender on " + domain + ". Replace sample data with the app's recipient and content.",
    "Use a unique idempotency key per message and reuse it for retries of that message.",
    "Test with a mocked transport. Do not send a live message during setup.",
    "",
    "```ts",
    sdk,
    "```",
  ].join("\n");
  const curl = [
    "curl " + endpoint,
    '  -H "Authorization: Bearer $OPENSHIP_MAIL_API_KEY"',
    "  -H 'Content-Type: application/json'",
    "  -d '" + payload + "'",
  ].join(" \\" + "\n");
  return { endpoint, sdk, skill, curl };
}

export function MailApiQuickstart({ domain }: { domain?: string }) {
  const { t } = useI18n();
  const c = t.emails.cloudClient;
  const { cloudAuthUrl, cloudApiUrl } = usePlatform();
  const docs = getMarketingOrigin(cloudAuthUrl) + "/docs/api/mail";
  const examples = mailExamples(getCloudApiOrigin(cloudApiUrl), domain ?? "example.com");
  const id = useId();
  const [open, setOpen] = useState<string>();
  const rows = [
    { name: "sdk", title: "TypeScript SDK", icon: "code", copy: c.copySdk },
    { name: "skill", title: c.agentSkill, icon: "bot", copy: c.copySkill },
    { name: "curl", title: c.curlExample, icon: "terminal", copy: t.referrals.copyCode },
  ] as const;
  return (
    <aside aria-label={c.sendFromApp} className="min-w-0 rounded-2xl bg-card p-5">
      <h2 className="flex items-center gap-2 text-base font-medium text-foreground">
        <Icon name="code" className="size-4 text-muted-foreground" />{c.sendFromApp}
      </h2>
      <div className="mt-4 flex min-w-0 items-center gap-2 rounded-xl bg-background py-1.5 ps-3 pe-1.5">
        <code dir="ltr" className="flex min-w-0 flex-1 items-center gap-3 text-sm">
          <span className="rounded-md bg-info/10 px-2 py-1 text-xs font-semibold text-info">POST</span>
          <span className="truncate" title={examples.endpoint}>{examples.endpoint}</span>
        </code>
        <MailCopyButton value={examples.endpoint} label={c.copyEndpoint} />
      </div>
      <div className="mt-2 divide-y divide-border/50">
        {rows.map(({ name, title, icon, copy }) => (
          <div key={name} className="min-w-0 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button type="button" className="flex min-h-9 min-w-0 flex-1 items-center gap-2.5 rounded-md text-start text-base font-medium text-foreground hover:text-foreground/75"
                aria-expanded={open === name} aria-controls={id + name} onClick={() => setOpen(open === name ? undefined : name)}>
                <Icon name={icon} className="size-4 shrink-0 text-muted-foreground" />
                {title}
                <Icon name="chevron-down" className={`size-4 shrink-0 text-muted-foreground motion-safe:transition-transform ${open === name ? "rotate-180" : ""}`} />
              </button>
              <MailCopyButton key={domain} value={examples[name]} label={copy} showLabel />
            </div>
            <pre id={id + name} hidden={open !== name} dir="ltr" tabIndex={0}
              className="mt-2 max-h-80 overflow-auto rounded-xl bg-background p-4 text-start font-mono text-sm leading-relaxed">{examples[name]}</pre>
          </div>
        ))}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-5 gap-y-1">
        {[[c.sdkExample, "sdk-example"], [c.apiReference, "send-email"]].map(([label, anchor]) => (
          <a key={anchor} href={docs + "#" + anchor} target="_blank" rel="noopener noreferrer"
            className="inline-flex min-h-8 items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground hover:underline">
            {label}<Icon name="arrow-up-right" className="size-4" />
          </a>
        ))}
      </div>
    </aside>
  );
}
