import { parseArgs } from "node:util";
import { mailMarketingPolicy } from "@repo/platform/engine/modules/managed-mail/sending-policy";

const usage = `bun run --cwd apps/api mail:marketing status --organization <org_id>
bun run --cwd apps/api mail:marketing enable --organization <org_id> --rate <recipients-per-second>
bun run --cwd apps/api mail:marketing pause --organization <org_id>`;

async function run() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { organization: { type: "string" }, rate: { type: "string" }, help: { type: "boolean" } },
  });
  if (values.help) return console.log(usage);
  const [action] = positionals;
  if (
    !values.organization || positionals.length !== 1 ||
    (action !== "enable" && action !== "pause" && action !== "status") ||
    (action === "enable" ? !/^[1-9]\d*$/.test(values.rate ?? "") : values.rate !== undefined)
  ) throw new Error(usage);

  const { getOblienClient } = await import("@repo/platform/engine/lib/oblien-client");
  const policy = await mailMarketingPolicy(getOblienClient().mail.tenants, values.organization,
    action === "enable" ? { action, rate: Number(values.rate) } : { action });
  console.log(JSON.stringify({ organization: values.organization, revision: policy.revision, marketing: policy.marketing }));
}

run().catch((error) => {
  console.error(error instanceof Error ? error.message : "Could not read or change the marketing policy.");
  process.exitCode = 1;
});
