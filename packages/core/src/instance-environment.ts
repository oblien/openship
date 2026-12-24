/** Validate before opening storage, including in processes that skip API boot. */
export function requireEncryptionSecret(secret: string | undefined): string {
  if (typeof secret !== "string" || !secret.trim() || secret.trim() === "change-me-in-production") {
    throw new TypeError(
      "BETTER_AUTH_SECRET is missing or set to the old example value. Generate a private secret for a new installation. Existing installations must retain their original key until encrypted data has been migrated.",
    );
  }
  // Whitespace is significant for keys already used to encrypt data.
  return secret;
}

/** Portable integration configuration, never process authority, database
 * addresses, host paths, Cloud reseller credentials, or encryption keys. */
export const INSTANCE_ENVIRONMENT_KEYS = [
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_USER",
  "SMTP_PASS",
  "SMTP_FROM",
  "SMTP_SECURE",
  "GITHUB_AUTH_MODE",
  "GITHUB_APP_ID",
  "GITHUB_APP_SLUG",
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "GITHUB_PRIVATE_KEY",
  "GITHUB_PRIVATE_KEY_BASE64",
  "GITHUB_WEBHOOK_SECRET",
  "GITHUB_STATE_SECRET",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "OIDC_ISSUER",
  "OIDC_CLIENT_ID",
  "OIDC_CLIENT_SECRET",
  "OIDC_DISPLAY_NAME",
] as const;

export function instanceEnvironment(values: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of INSTANCE_ENVIRONMENT_KEYS) {
    const value = values[key];
    if (typeof value === "string" && value) result[key] = value;
  }
  return result;
}
