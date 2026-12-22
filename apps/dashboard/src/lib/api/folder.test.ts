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

it("sends the exact ordered file bytes directly, without OpenShip credentials or redirects", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetch);
  setActiveOrganizationId("active-org");
  const ticket = { sessionId: "private-receipt", upload: { url: "https://api.oblien.com/v2/pages/uploads/id/content", token: "once" } };
  await folderApi.uploadStatic(ticket, [new File(["one"], "index.html"), new File(["two"], "main.js")]);
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe(ticket.upload.url);
  expect(init).toMatchObject({ method: "PUT", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
  expect(init.headers).toEqual({ Authorization: "Bearer once", "Content-Type": "application/octet-stream" });
  expect(await init.body.text()).toBe("onetwo");
  fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(folderApi.uploadStatic(ticket, [])).rejects.toThrow();
});
