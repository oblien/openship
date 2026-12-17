import { afterEach, expect, it, vi } from "vitest";
import { decryptCredential, setBackupCredentialSecret } from "./credentials";

afterEach(() => {
  setBackupCredentialSecret(undefined);
  vi.unstubAllEnvs();
});

it("rejects the old example key in standalone backup processes", () => {
  vi.stubEnv("BETTER_AUTH_SECRET", "change-me-in-production");
  expect(() => decryptCredential("enc1:" + Buffer.alloc(32).toString("base64")))
    .toThrow(/BETTER_AUTH_SECRET/);
});

it("does not substitute the process key for an invalid injected key", () => {
  vi.stubEnv("BETTER_AUTH_SECRET", crypto.randomUUID());
  setBackupCredentialSecret("");
  expect(() => decryptCredential("enc1:" + Buffer.alloc(32).toString("base64")))
    .toThrow(/BETTER_AUTH_SECRET/);
});
