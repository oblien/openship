import { parseArgs } from "node:util";
import { AppError } from "@repo/core";
import { createAdvisoryLocks, createDatabase, createManagedMailRepo } from "@repo/db/factory";
import { mailMarketingPolicy, sendingNamespace } from "@repo/platform/engine/modules/managed-mail/sending-policy";
import type { NewsletterAccessChange } from "@repo/platform/engine/modules/managed-mail/marketing-subscription";

const usage = `bun run --cwd apps/api mail:marketing status --organization <org_id>
bun run --cwd apps/api mail:marketing enable --organization <org_id> --rate <recipients-per-second> [--queue-seconds <30–60>]
bun run --cwd apps/api mail:marketing pause --organization <org_id>`;

// Never start an embedded instance or apply migrations from an operator command.
async function changeAccess(organization: string, change: NewsletterAccessChange) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new AppError("Set DATABASE_URL for the Cloud API before changing newsletter access.", 503);
  const { setNewsletterAccess } = await import("@repo/platform/engine/modules/managed-mail/marketing-subscription");
  const connection = await createDatabase({ driver: "pg", url, migrations: "verify", poolMax: 3, connectTimeoutMs: 5_000 });
  try {
    const locks = createAdvisoryLocks({ getDriver: () => "pg", getPgPool: () => connection.pool!, poolMax: 3 });
    return await setNewsletterAccess(organization, change, createManagedMailRepo(connection.db), locks.withAdvisoryLock);
  } finally {
    await connection.close();
  }
}

async function run() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      organization: { type: "string" }, rate: { type: "string" },
      "queue-seconds": { type: "string" }, help: { type: "boolean" },
    },
  });
  if (values.help) return console.log(usage);
  const [action] = positionals;
  const queue = values["queue-seconds"];
  if (
    !values.organization || positionals.length !== 1 ||
    (queue !== undefined && (action !== "enable" || !/^[0-9]{2}$/.test(queue))) ||
    (action !== "enable" && action !== "pause" && action !== "status") ||
    (action === "enable" ? !/^[1-9]\d*$/.test(values.rate ?? "") : values.rate !== undefined)
  ) throw new AppError(usage, 400);

  const { getOblienClient } = await import("@repo/platform/engine/lib/oblien-client");
  const client = getOblienClient();
  const organization = values.organization;
  const policy = action === "status" ? await mailMarketingPolicy(client.mail.tenants, organization, { action })
    : await changeAccess(organization, action === "enable" ? {
        action, rate: Number(values.rate), queueSeconds: queue === undefined ? undefined : Number(queue),
      } : { action });
  const limit = action === "status" ? (await client.mail.queue.get(sendingNamespace(organization))).marketingLimit : undefined;
  console.log(JSON.stringify({ organization, revision: policy.revision, marketing: policy.marketing, limit }));
}

run().catch((error) => {
  console.error(error instanceof AppError ? error.message
    : "Could not confirm the marketing policy. Check the Cloud database and provider, then read status before retrying.");
  process.exitCode = 1;
});
