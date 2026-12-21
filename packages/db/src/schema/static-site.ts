import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { organization } from "./organization";
import { cloudWorkspace } from "./cloud-workspace";

// One reservation per account, including interrupted first publications.
// A workspace attributes the hostname quota only. It never runs this site.
export const staticSite = pgTable("static_site", {
  organizationId: text("organization_id").primaryKey().references(() => organization.id, { onDelete: "restrict" }),
  workspaceId: text("workspace_id").references(() => cloudWorkspace.id, { onDelete: "set null" }),
  hostname: text("hostname").notNull().unique(),
  namespace: text("namespace").notNull(),
  publisherId: text("publisher_id").notNull(),
  revision: text("revision").notNull(),
  bytes: integer("bytes").notNull().default(0),
  files: integer("files").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  publishedAt: timestamp("published_at"),
});
