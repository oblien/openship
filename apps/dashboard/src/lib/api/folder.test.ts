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

it("stages the SDK ZIP with only its permit and verifies the final checksum", async () => {
  setActiveOrganizationId("active-org");
  const assets = [
    { path: "index.html", file: new File(["hello"], "index.html") },
    { path: "assets/main.js", file: new File(["app"], "main.js") },
  ];
  const { archive, zip } = await folderApi.prepareStatic(assets);
  expect(archive.size).toBe(zip.size);
  expect(archive.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(zip.type).toBe("application/zip");
  expect(await zip.slice(0, 2).text()).toBe("PK");
  expect((await folderApi.prepareStatic(assets.reverse())).archive).toEqual(archive);
  const id = "00000000-0000-4000-8000-000000000000";
  const ticket = { sessionId: "private-receipt", permit: { token: "once", upload: { id } } };
  const url = "https://cdn.oblien.com/api/staging/" + id;
  const progress = (received: number, sha256: string | null = null) => Response.json({
    upload: { id, size: zip.size, received, expectedSha256: archive.sha256, sha256, status: sha256 ? "ready" : "receiving" },
  });
  const fetch = vi.fn().mockResolvedValueOnce(progress(0)).mockResolvedValueOnce(progress(zip.size))
    .mockResolvedValueOnce(progress(zip.size, archive.sha256));
  vi.stubGlobal("fetch", fetch);
  await folderApi.uploadStatic(ticket, zip);
  expect(fetch.mock.calls.map(([target, init]) => [target, init.method])).toEqual([
    [url, "GET"], [url, "PUT"], [url + "/complete", "POST"],
  ]);
  for (const [, init] of fetch.mock.calls) {
    expect(init).toMatchObject({ credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer once");
    expect(headers.has("X-Organization-Id")).toBe(false);
    expect(JSON.stringify(init)).not.toContain(ticket.sessionId);
  }
  const chunk = fetch.mock.calls[1]![1];
  expect(chunk.headers).toMatchObject({ "Upload-Offset": "0", "Upload-Checksum": archive.sha256 });
  expect(new Uint8Array(await chunk.body.arrayBuffer())).toEqual(new Uint8Array(await zip.arrayBuffer()));

  fetch.mockResolvedValueOnce(progress(0)).mockResolvedValueOnce(progress(zip.size))
    .mockResolvedValueOnce(progress(zip.size, "b".repeat(64)));
  await expect(folderApi.uploadStatic(ticket, zip)).rejects.toMatchObject({ status: 409 });
});
