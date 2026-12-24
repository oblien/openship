import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEncryption, encryptWithKey } from "./encryption";

describe("installation encryption", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([undefined, "", "   ", "change-me-in-production", " change-me-in-production "])(
    "rejects an absent or example key before standalone database startup (%s)",
    async (secret) => {
      expect(() => createEncryption(secret)).toThrow(/BETTER_AUTH_SECRET/);
      vi.stubEnv("BETTER_AUTH_SECRET", secret);
      await expect(import("./client")).rejects.toThrow(/BETTER_AUTH_SECRET/);
    },
  );

  it("keeps the original key derivation, including significant whitespace", () => {
    const secret = " existing installation secret ";
    const sealed = encryptWithKey(createHash("sha256").update(secret).digest(), "stored value");
    const cipher = createEncryption(secret);
    try {
      expect(cipher.decrypt(sealed)).toBe("stored value");
    } finally {
      cipher.close();
    }
  });
});
