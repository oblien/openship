export * from "./factory";
import { createRepositories } from "./factory";
import { db, storageEncryption, type DatabaseTransaction } from "../client";

export const repos = createRepositories(db, storageEncryption);

/** Reuse repository queries without escaping the caller's transaction. */
export function repositoriesForTransaction(tx: DatabaseTransaction) {
  return createRepositories(tx, storageEncryption);
}
