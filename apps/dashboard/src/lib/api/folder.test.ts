// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { getApiBaseUrl, setActiveOrganizationId } from "./client";
import { folderApi } from "./folder";

afterEach(() => {
  setActiveOrganizationId(null);
  vi.unstubAllGlobals();
});

it("scopes archive uploads to the selected organization without forwarding its ID to external targets", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ success: true })).mockResolvedValueOnce(new Response());
  vi.stubGlobal("fetch", fetch);
  setActiveOrganizationId("active-org");
  const url = "projects/folder/upload/abc";
  const session = {
    sessionId: "abc",
    expiresAt: Date.now() + 60_000,
    upload: {
      url, absoluteUrl: new URL(url, getApiBaseUrl()).href, method: "POST" as const,
      headers: { "x-upload-ticket": "ticket", "Content-Type": "application/gzip" },
      requiresAuth: true, withCredentials: true,
    },
  };
  const archive = new Blob(["archive"]);
  await folderApi.upload(session, archive);
  const [, request] = fetch.mock.calls[0]!;
  expect(request.body).toBe(archive);
  const headers = new Headers(request.headers);
  expect(headers.get("X-Organization-Id")).toBe("active-org");
  expect(headers.get("x-upload-ticket")).toBe("ticket");
  expect(headers.get("Content-Type")).toBe("application/gzip");

  await folderApi.upload({
    ...session,
    upload: { ...session.upload, url: "https://uploads.example.org/archive", withCredentials: false, requiresAuth: false },
  }, archive);
  const [, external] = fetch.mock.calls[1]!;
  expect(external.credentials).toBe("omit");
  expect(new Headers(external.headers).has("X-Organization-Id")).toBe(false);
});
