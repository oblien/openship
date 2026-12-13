import { OblienError, type Oblien } from "@repo/adapters";
import { managedMailNamespacePattern } from "@repo/contracts/managed-mail";

/** A provider key can submit outside OpenShip. Check all namespaces, including older
 * installations, without printing credential names, addresses or key material. */
export async function inspectMailSending(client: Pick<Oblien, "namespaces" | "mail">) {
  const direct: string[] = [];
  const seen = new Set<string>();
  let provisioned = 0, unprovisioned = 0;
  let offset = 0;
  for (;;) {
    const page = await client.namespaces.list({ search: "openship-mail-", limit: 100, offset, sortBy: "created_at", sortOrder: "ASC" });
    if (!page.success || page.pagination.offset !== offset || (!page.data.length && offset < page.pagination.total))
      throw new Error("Incomplete namespace inventory.");
    for (const { slug } of page.data) {
      if (seen.has(slug)) throw new Error("Namespace inventory changed during review.");
      seen.add(slug);
      if (!managedMailNamespacePattern.test(slug)) continue;
      try {
        await client.mail.tenants.get(slug);
      } catch (error) {
        if (!(error instanceof OblienError && error.status === 404 && error.code === "mail_not_found")) throw error;
        unprovisioned++;
        continue;
      }
      provisioned++;
      const keys = await client.mail.keys.list(slug, { limit: 1 });
      if (!keys.success) throw new Error("Unable to verify mail credentials.");
      if (keys.data.length || keys.nextCursor) direct.push(slug);
    }
    offset += page.data.length;
    if (offset >= page.pagination.total) return { provisioned, unprovisioned, direct };
  }
}
