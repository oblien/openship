/**
 * `enc1:` envelope decrypt — matches the engine's credential-encryption.ts.
 *
 * Lives in @repo/adapters so destination factories can decrypt their own
 * credentials at construction time without an inbound dep from apps/api.
 * Key derivation uses BETTER_AUTH_SECRET (same SHA-256 key the API
 * layer uses), so a value encrypted by the API decrypts here.
 *
 * Encrypted form: "enc1:" + base64(iv16 || authTag16 || ciphertext)
 * Values without the prefix are returned verbatim.
 */

import { requireEncryptionSecret } from "@repo/core";
import { createDecipheriv, createHash } from "node:crypto";

const PREFIX = "enc1:" as const;
const ALGORITHM = "aes-256-gcm" as const;
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;

// Standalone backup processes read the same secret directly from the environment.
let injectedSecret: string | undefined;

/** Inject the API-resolved BETTER_AUTH_SECRET. Call once at app boot. */
export function setBackupCredentialSecret(secret: string | undefined): void {
  injectedSecret = secret;
}

function deriveKey(): Buffer {
  const secret = requireEncryptionSecret(injectedSecret ?? process.env.BETTER_AUTH_SECRET);
  return createHash("sha256").update(secret).digest();
}

export function decryptCredential(stored: string | null | undefined): string | undefined {
  if (stored == null || stored === "") return undefined;
  if (!stored.startsWith(PREFIX)) return stored;

  const packed = Buffer.from(stored.slice(PREFIX.length), "base64");
  if (packed.length < IV_LENGTH + AUTH_TAG_LENGTH) {
    throw new Error("Invalid credential ciphertext: too short");
  }
  const iv = packed.subarray(0, IV_LENGTH);
  const authTag = packed.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
  const ciphertext = packed.subarray(IV_LENGTH + AUTH_TAG_LENGTH);

  const decipher = createDecipheriv(ALGORITHM, deriveKey(), iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}
