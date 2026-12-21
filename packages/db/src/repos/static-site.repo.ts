import { and, eq } from "drizzle-orm";
import type { Database } from "../client";
import { staticSite } from "../schema";

export type StaticSiteRecord = typeof staticSite.$inferSelect;

export function createStaticSiteRepo(db: Database) {
  const owned = (organizationId: string, revision: string) =>
    and(eq(staticSite.organizationId, organizationId), eq(staticSite.revision, revision));
  return {
    async find(organizationId: string) {
      return (await db.select().from(staticSite).where(eq(staticSite.organizationId, organizationId)))[0];
    },
    async reserve(input: typeof staticSite.$inferInsert) {
      return (await db.insert(staticSite).values(input).returning())[0]!;
    },
    async publish(site: StaticSiteRecord, next: Pick<StaticSiteRecord, "revision" | "bytes" | "files">) {
      const [row] = await db.update(staticSite).set({ ...next, publishedAt: new Date() })
        .where(owned(site.organizationId, site.revision)).returning();
      if (!row) throw new Error("Static site reservation changed");
      return row;
    },
    async release(site: StaticSiteRecord) {
      await db.delete(staticSite).where(owned(site.organizationId, site.revision));
    },
  };
}
