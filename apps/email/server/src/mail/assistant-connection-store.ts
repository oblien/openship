import { eq } from "drizzle-orm";
import { db, schema } from "../db";

export function assistantConnection(owner: string) {
  return db
    .select()
    .from(schema.mailAssistantConnection)
    .where(eq(schema.mailAssistantConnection.mailboxId, owner))
    .get();
}

export function hasMailboxProvider(owner: string) {
  return !!db.select({ owner: schema.mailAssistantProvider.mailboxId })
    .from(schema.mailAssistantProvider)
    .where(eq(schema.mailAssistantProvider.mailboxId, owner)).get();
}
