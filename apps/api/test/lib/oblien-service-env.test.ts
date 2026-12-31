import { afterEach, beforeEach, expect, it, vi } from "vitest";

const key = "obl_v2_" + "a".repeat(96);

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("BILLING_ENABLED", "false");
  vi.stubEnv("CLOUD_MODE", "true");
  vi.stubEnv("OBLIEN_TOKEN", "account");
  vi.stubEnv("OBLIEN_API_URL", undefined);
  vi.stubEnv("OBLIEN_SERVICE_ID", "a".repeat(32));
  vi.stubEnv("OBLIEN_SERVICE_TOKEN", key);
  vi.stubEnv("OBLIEN_SERVICE_NAMESPACES", "space-a, space-b");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it("parses an exact set of assigned Cloud namespaces", async () => {
  const { env } = await import("@repo/platform/engine/config/env");
  expect(env.OBLIEN_SERVICE_NAMESPACES).toEqual(new Set(["space-a", "space-b"]));
});

it.each([
  ["CLOUD_MODE", "false"],
  ["OBLIEN_TOKEN", undefined],
  ["OBLIEN_TOKEN", key],
  ["OBLIEN_SERVICE_ID", undefined],
  ["OBLIEN_SERVICE_ID", "../wrong"],
  ["OBLIEN_SERVICE_TOKEN", undefined],
  ["OBLIEN_SERVICE_TOKEN", "retired"],
  ["OBLIEN_SERVICE_NAMESPACES", undefined],
  ["OBLIEN_SERVICE_NAMESPACES", "*"],
  ["OBLIEN_SERVICE_NAMESPACES", "space-a,"],
  ["OBLIEN_API_URL", "https://provider.example/v2"],
] as const)("rejects an unsafe or incomplete %s at startup", async (name, value) => {
  vi.stubEnv(name, value);
  await expect(import("@repo/platform/engine/config/env")).rejects.toThrow(/OBLIEN/);
});
