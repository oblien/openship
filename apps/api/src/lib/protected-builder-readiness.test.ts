import { afterEach, expect, it, vi } from "vitest";
import { APP_VERSION } from "@repo/platform/engine/lib/app-version";
import { checkProtectedBuilder } from "../../scripts/protected-builder-readiness";

const lookup = vi.hoisted(() => vi.fn());
vi.mock("@repo/platform/engine/lib/safe-fetch", () => ({ safeFetch: lookup }));

function response(value: string) {
  return { ok: true, status: 200, headers: { "docker-content-digest": value } };
}
const digest = "sha256:" + "1".repeat(64);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it("checks the packaged version even in a checkout and refuses a stale positive cache", async () => {
  for (const key of [
    "OPENSHIP_BUILDKIT_IMAGE",
    "OPENSHIP_BUILDKIT_TAG",
    "OPENSHIP_VERSION",
    "OPENSHIP_IMAGE_REGISTRY",
  ])
    vi.stubEnv(key, undefined);
  lookup.mockResolvedValueOnce(response(digest)).mockResolvedValueOnce({ ok: false, status: 404 });
  await expect(checkProtectedBuilder()).resolves.toBe(digest);
  await expect(checkProtectedBuilder()).rejects.toThrow("protected BuildKit manifest");
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(lookup).toHaveBeenLastCalledWith(
    `https://ghcr.io/v2/oblien/openship-buildkit/manifests/${APP_VERSION}`,
    expect.objectContaining({ method: "HEAD", allowPrivate: false }),
  );
});

it.each(["registry.test/worker", "registry.test:5000/worker:2.1.5"])(
  "checks the exact digest of %s and rejects malformed or mismatched results",
  async (name) => {
    const image = name + "@" + digest;
    vi.stubEnv("OPENSHIP_BUILDKIT_IMAGE", image);
    lookup
      .mockResolvedValueOnce(response("sha256:123"))
      .mockResolvedValueOnce(response("sha256:" + "2".repeat(64)))
      .mockResolvedValueOnce(response(digest));
    await expect(checkProtectedBuilder()).rejects.toThrow("protected BuildKit manifest");
    await expect(checkProtectedBuilder()).rejects.toThrow("protected BuildKit manifest");
    await expect(checkProtectedBuilder()).resolves.toBe(digest);
    const registry = name.split("/")[0];
    expect(lookup).toHaveBeenCalledWith(
      `https://${registry}/v2/worker/manifests/${encodeURIComponent(digest)}`,
      expect.objectContaining({ allowPrivate: false }),
    );
  },
);

it.each(["not a URL", "http://registry.test/token"])(
  "rejects an invalid token endpoint without making a second request (%s)",
  async (realm) => {
    vi.stubEnv("OPENSHIP_BUILDKIT_IMAGE", "registry.test/worker:stable");
    lookup.mockResolvedValueOnce({
      ok: false,
      status: 401,
      headers: { "www-authenticate": `Bearer realm="${realm}"` },
    });
    await expect(checkProtectedBuilder()).rejects.toThrow("protected BuildKit manifest");
    expect(lookup).toHaveBeenCalledTimes(1);
  },
);

it("keeps the anonymous token exchange on public addresses too", async () => {
  vi.stubEnv("OPENSHIP_BUILDKIT_IMAGE", "registry.test/worker:stable");
  lookup
    .mockResolvedValueOnce({
      ok: false,
      status: 401,
      headers: { "www-authenticate": 'Bearer realm="https://registry.test/token"' },
    })
    .mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify({ token: "temporary" }) })
    .mockResolvedValueOnce(response(digest));
  await expect(checkProtectedBuilder()).resolves.toBe(digest);
  expect(lookup).toHaveBeenNthCalledWith(
    2,
    "https://registry.test/token",
    expect.objectContaining({ allowPrivate: false }),
  );
  expect(lookup).toHaveBeenNthCalledWith(
    3,
    "https://registry.test/v2/worker/manifests/stable",
    expect.objectContaining({
      allowPrivate: false,
      headers: expect.objectContaining({ Authorization: "Bearer temporary" }),
    }),
  );
});
