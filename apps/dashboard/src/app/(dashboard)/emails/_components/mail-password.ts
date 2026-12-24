/**
 * Browser-side strong-password generation. 18 random bytes →
 * base64url-encoded (24-char). Same scheme used in the change-password
 * modal so behavior is consistent across "set" and "rotate" flows.
 */
export function generatePassword(): string {
  const buf = new Uint8Array(18);
  crypto.getRandomValues(buf);
  return btoa(String.fromCharCode(...buf))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
