import type { KnownValueText } from "./diagnostics/known-value-text";

// Provider SDK failures can include request headers and signed URLs. Apply the
// same treatment to persisted operation errors and diagnostic reports.
export function redactAuthentication(input: string): string;
export function redactAuthentication(input: string | KnownValueText): string | KnownValueText;
export function redactAuthentication(input: string | KnownValueText) {
  return input
    .replace(
      /-----BEGIN [^-]*(?:PRIVATE KEY|CERTIFICATE)-----[\s\S]*?(?:-----END [^-]+-----|$)/g,
      "[REDACTED PEM]",
    )
    .replace(
      /\b(?:authorization|proxy-authorization|cookie|set-cookie|x-internal-token|x-api-key|x-auth-key|x-auth-token|x-amz-security-token|private-token)["']?\s*[:=][^\r\n]*/gi,
      "[REDACTED HEADER]",
    )
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "[REDACTED AUTH]")
    .replace(
      /\b(?:x-amz-(?:credential|signature)|x-goog-(?:credential|signature)|access[_-]?token|refresh[_-]?token|api[_-]?token|client[_-]?secret|secret[_-]?access[_-]?key|session[_-]?token|access[_-]?key[_-]?id)["']?\s*[:=][^\r\n]*/gi,
      "[REDACTED CREDENTIAL]",
    );
}
