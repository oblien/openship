import type { DnsCertificateProvider } from "@repo/adapters";
import { repos } from "@repo/db";
import { decryptSecretField, encryptSecretField } from "../../lib/credential-encryption";
import type { MatchedDnsManager } from "../dns/dns-credential.service";
import { isOpenshipManaged } from "../dns/types";
import { reportCaughtError } from "@repo/core/diagnostics";
import { setTimeout as delay } from "node:timers/promises";

export async function prepareOrganizationDnsOrder(
  org: string,
  hostname: string,
  provider: DnsCertificateProvider,
  assertOwned?: () => Promise<void>,
) {
  const account = await repos.domainDnsChallenge.account(
    org,
    provider.directoryUrl,
    encryptSecretField(await provider.createAccountKey())!,
  );
  await assertOwned?.();
  const accountKey = decryptSecretField(account.keyEnc)!;
  return {
    accountId: account.id,
    accountKey,
    result: await provider.prepare(hostname, accountKey),
  };
}

/** Run account-authorized DNS calls on the controller. The edge receives only the issued certificate. */
export async function issueManagedDnsCertificate(
  org: string,
  hostname: string,
  manager: MatchedDnsManager,
  provider: DnsCertificateProvider,
) {
  const { result, accountKey } = await prepareOrganizationDnsOrder(org, hostname, provider);
  const expected = "_acme-challenge." + hostname.replace(/^\*\./, "").toLowerCase();
  if (result.record.name.toLowerCase().replace(/\.$/, "") !== expected)
    throw new Error("Unexpected ACME challenge name.");
  const dns = manager.provider,
    credentials = manager.credentials,
    zone = manager.zone.id;
  const record = await dns.upsertRecord(credentials, zone, {
    name: expected,
    type: "TXT",
    content: result.record.value,
    append: true,
    ttl: 60,
  });
  try {
    const { dnsChallengeVisible } = await import("./domain-dns-challenge.service");
    for (let attempt = 0; attempt < 30; attempt++) {
      if (await dnsChallengeVisible(expected, result.record.value))
        return await provider.complete(hostname, accountKey, result.state);
      await delay(2000);
    }
    throw new Error("The certificate challenge did not propagate. Retry after DNS propagation.");
  } finally {
    if (isOpenshipManaged(record))
      await dns
        .deleteRecord(credentials, zone, record.id)
        .catch((error) => reportCaughtError(error, "platform/domains/dns-order-cleanup"));
  }
}
