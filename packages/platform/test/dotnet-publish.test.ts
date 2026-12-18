import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zipSync, strToU8, type Zippable } from "fflate";
import { extract } from "tar";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { preparePublish, retainPublish } from "../src/dotnet-publish";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "publish-test-"));
  await mkdir(join(dir, "context"));
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); });

function app(name = "Demo", version = "8.0") {
  return {
    [name + ".dll"]: strToU8("assembly"),
    [name + ".runtimeconfig.json"]: strToU8(JSON.stringify({
      runtimeOptions: { tfm: "net" + version, frameworks: [
        { name: "Microsoft.NETCore.App", version: version + ".0" },
        { name: "Microsoft.AspNetCore.App", version: version + ".0" },
      ] },
    })),
    [name + ".deps.json"]: strToU8(JSON.stringify({ runtimeTarget: { name: ".NETCoreApp,Version=v" + version } })),
  };
}
async function prepare(files: Zippable | Uint8Array, selection = "") {
  const path = join(dir, "app.zip");
  await writeFile(path, files instanceof Uint8Array ? files : zipSync(files));
  return preparePublish(path, join(dir, "files"), join(dir, "context"), selection);
}

it("selects the matching runtime and preserves nested publish content", async () => {
  const result = await prepare({
    ...app("dist/Other"), ...app("dist/Api.Web", "6.0"),
    "dist/wwwroot/js/site.js": strToU8("asset"),
    "dist/reports/en/template": strToU8("report"),
  }, "dist/Api.Web.dll");
  expect(result.runtime).toBe("6.0");
  expect(result.digest).toMatch(/^[a-f0-9]{64}$/);
  const recipe = await readFile(join(dir, "context/Dockerfile"), "utf8");
  expect(recipe).toContain("aspnet:6.0");
  expect(recipe).toContain("dotnet Api.Web.dll");
  expect(recipe).not.toMatch(/sdk|restore|RUN/);
  await extract({ file: join(dir, "context/publish.tar.gz"), cwd: dir });
  expect(await readFile(join(dir, "wwwroot/js/site.js"), "utf8")).toBe("asset");
  expect(await readFile(join(dir, "reports/en/template"), "utf8")).toBe("report");
});
it("detects one application", async () => {
  expect(await prepare(app())).toMatchObject({ entry: "Demo.dll", runtime: "8.0" });
});
it("lists ambiguous applications", async () => {
  await expect(prepare({ ...app(), ...app("Other") })).rejects.toThrow(/Demo.dll.*Other.dll/);
});
it.each([
  { ...app(), "../escape": strToU8("bad") },
  { ...app(), link: [strToU8("dest"), { os: 3, attrs: 0xa1ff0000 }] },
  { ...app(), "Demo.runtimeconfig.json": strToU8('{"runtimeOptions":{"includedFrameworks":[]}}') },
  { ...app(), "Demo.deps.json": strToU8('{"runtimeTarget":{"name":".NETCoreApp,Version=v8.0/win-x64"}}') },
  app("Unsupported", "5.0"),
  app("unsafe;name"),
  { "Demo.dll": strToU8("alone") },
  zipSync(app()).slice(0, -8),
] as (Zippable | Uint8Array)[])("rejects invalid upload %#", async files => {
  await expect(prepare(files)).rejects.toThrow();
});

it("retains exact bytes beyond session expiry and refuses changed payloads", async () => {
  const { retainPublish, verifyPublish } = await import("../src/dotnet-publish");
  const appInfo = await prepare(app());
  const staging = join(dir, "context");
  await writeFile(join(staging, "publish.zip"), await readFile(join(dir, "app.zip")));
  const context = await retainPublish(dir, "project", staging, appInfo);
  await rm(staging, { recursive: true });
  await verifyPublish(context, appInfo);
  await writeFile(join(context, "publish.tar.gz"), "changed");
  await expect(verifyPublish(context, appInfo)).rejects.toThrow(/missing or changed/);
});

it("rejects incomplete and mixed-root publishes", async () => {
  await expect(prepare({ ...app("wrapper/Api"), "other.txt": strToU8("outside") })).rejects.toThrow(/wrapper/);
});

it("keeps an interrupted session retryable and scans only the validated Docker input", async () => {
  vi.stubEnv("INTERNAL_TOKEN", crypto.randomUUID());
  const { acceptRelayUpload } = await import("../src/engine/modules/projects/folder/folder.service");
  const { sourceDependencies } = await import("../src/engine/modules/projects/folder/folder.operations");
  const { putFolderSession, deleteFolderSession } = await import("../src/engine/modules/projects/folder/session-store");
  const session = {
    id: "publish", orgId: "org", userId: "user", mode: "api-relay" as const, dotnetZip: {},
    uploaded: false, stagingDir: join(dir, "context"), createdAt: Date.now(), expiresAt: Date.now() + 60_000,
  };
  const context = { organizationId: "org" } as Parameters<typeof sourceDependencies.scan>[0];
  putFolderSession(session);
  try {
    await expect(acceptRelayUpload(session, new ReadableStream({
      start(controller) { controller.error(new Error("interrupted")); },
    }))).rejects.toThrow("interrupted");
    expect(session.uploaded).toBe(false);
    await expect(sourceDependencies.scan(context, session.id, {})).rejects.toThrow(/Finish uploading/);
    await acceptRelayUpload(session, new Response(zipSync(app())).body!);
    expect(await sourceDependencies.scan(context, session.id, {})).toMatchObject({
      stack: "docker", projectType: "docker", productionPaths: [], port: 8080, runtimeMode: "docker",
      buildCommand: "", installCommand: "", publishedApp: { entry: "Demo.dll", runtime: "8.0" },
    });
  } finally {
    deleteFolderSession(session.id);
  }
}, 30_000);

it.each(["rejected", "queued", "referenced", "unknown"])(
  "only reclaims a fresh publish after confirmed rejection (%s)",
  async outcome => {
    const { admitPublish, verifyPublish } = await import("../src/dotnet-publish");
    const { readdir } = await import("node:fs/promises");
    const info = await prepare(app());
    const staging = join(dir, "context");
    await writeFile(join(staging, "publish.zip"), await readFile(join(dir, "app.zip")));
    const prior = await retainPublish(dir, "project", staging, info);
    const failure = new Error("queue failed");
    let path = "";
    const referenced = vi.fn(async () => {
      if (outcome === "unknown") throw new Error("lookup failed");
      return outcome === "referenced";
    });
    const admission = admitPublish({
      root: dir, projectId: "project", staging, app: info, referenced,
      queue: async context => {
        path = context;
        if (outcome !== "queued") throw failure;
        return "queued";
      },
    });
    if (outcome === "queued") await expect(admission).resolves.toBe("queued");
    else await expect(admission).rejects.toBe(failure);
    expect(referenced).toHaveBeenCalledTimes(outcome === "queued" ? 0 : 1);
    expect(path).not.toBe(prior);
    await verifyPublish(prior, info);
    if (outcome === "rejected") {
      await expect(readdir(dirname(path))).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      await verifyPublish(path, info);
    }
  },
);

it("reclaims only the last expired reference, preserving unrelated directories and links", async () => {
  const { reclaimPublishes, publishOwners } = await import("../src/publish-store");
  const { symlink, access } = await import("node:fs/promises");
  const info = await prepare(app());
  const staging = join(dir, "context");
  await writeFile(join(staging, "publish.zip"), await readFile(join(dir, "app.zip")));
  const first = await retainPublish(dir, "project", staging, info);
  const second = await retainPublish(dir, "project", staging, info);
  const bucket = dirname(dirname(first));
  const link = join(bucket, info.digest + "-123456");
  await symlink(staging, link);
  await mkdir(join(bucket, "unrelated"));
  expect(await publishOwners(dir)).toEqual(["project"]);
  const reference = { localPath: first, publishedApp: info };
  expect(await reclaimPublishes(dir, "project", [reference, reference])).toBe(1);
  await expect(access(second)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await reclaimPublishes(dir, "project", [reference])).toBe(0);
  await access(first);
  expect(await reclaimPublishes(dir, "project", [])).toBe(1);
  await access(link);
  await access(join(bucket, "unrelated"));
});

it("preserves an ambiguous bucket or incomplete snapshot", async () => {
  const { reclaimPublishes, publishOwners } = await import("../src/publish-store");
  const info = await prepare(app());
  const staging = join(dir, "context");
  await writeFile(join(staging, "publish.zip"), await readFile(join(dir, "app.zip")));
  const path = await retainPublish(dir, "project", staging, info);
  expect(await reclaimPublishes(dir, "project", [{ publishedApp: info }])).toBe(0);
  expect(await reclaimPublishes(dir, "project", [{ publishedApp: info, localPath: staging }])).toBe(0);
  await writeFile(join(dirname(dirname(path)), ".project"), "other");
  expect(await publishOwners(dir)).toEqual([]);
  expect(await reclaimPublishes(dir, "project", [])).toBe(0);
  expect(await readFile(join(path, "Dockerfile"), "utf8")).toContain("aspnet:8.0");
});
