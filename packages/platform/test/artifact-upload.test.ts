import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zipSync, strToU8, type Zippable } from "fflate";
import { extract } from "tar";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { extractArtifactZip } from "../src/source-archive";
import { sourceFileEntries } from "../src/source-files";
import { preparePublish } from "../src/artifacts/prepare";
import { admitPublish, publishOwners, reclaimPublishes, retainPublish, verifyPublish } from "../src/publish-store";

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
  const entries = await preparePublish(path, join(dir, "files"), join(dir, "context"));
  return selection ? entries.find(row => row.artifact.entry === selection)! : entries[0]!;
}

it("selects the matching runtime and preserves nested publish content", async () => {
  const result = await prepare({
    ...app("dist/Other"), ...app("dist/Api.Web", "6.0"),
    "dist/wwwroot/js/site.js": strToU8("asset"),
    "dist/reports/en/template": strToU8("report"),
  }, "dist/Api.Web.dll");
  expect(result.artifact.runtime).toBe("ASP.NET Core 6.0");
  expect(result.artifact.digest).toMatch(/^[a-f0-9]{64}$/);
  const recipe = result.dockerfile;
  expect(recipe).toContain("aspnet:6.0");
  expect(recipe).toContain("USER 1654:1654");
  expect(recipe).toContain('"Api.Web.dll"');
  expect(recipe).not.toMatch(/sdk|restore|RUN/);
  await extract({ file: join(dir, "context/publish.tar.gz"), cwd: dir });
  expect(await readFile(join(dir, "wwwroot/js/site.js"), "utf8")).toBe("asset");
  expect(await readFile(join(dir, "reports/en/template"), "utf8")).toBe("report");
});
it("detects one application", async () => {
  expect(await prepare(app())).toMatchObject({ artifact: { entry: "Demo.dll", kind: "dotnet", runtime: "ASP.NET Core 8.0" } });
});
it.each(["x64", "arm64"])("retains the %s RID for Docker admission", async arch => {
  const { artifact } = await prepare({
    ...app(), "Demo.deps.json": strToU8(JSON.stringify({ runtimeTarget: { name: ".NETCoreApp,Version=v8.0/linux-" + arch } })),
  });
  expect(artifact.architecture).toBe(arch);
});
it.each([
  { ...app(), "../escape": strToU8("bad") },
  { ...app(), link: [strToU8("dest"), { os: 3, attrs: 0xa1ff0000 }] },
  { ...app(), "Demo.runtimeconfig.json": strToU8('{"runtimeOptions":{"includedFrameworks":[]}}') },
  { ...app(), "Demo.deps.json": strToU8('{"runtimeTarget":{"name":".NETCoreApp,Version=v8.0/win-x64"}}') },
  { ...app(), "libcoreclr.so": strToU8("self-contained") },
  { ...app(), "Demo.dll": strToU8("") },
  { ...app(), "Demo.deps.json": strToU8('{"runtimeTarget":{"name":".NETCoreApp,Version=v8.0/linux-musl-x64"}}') },
  app("Unsupported", "5.0"),
  app("unsafe;name"),
  { "Demo.dll": strToU8("alone") },
  zipSync(app()).slice(0, -8),
] as (Zippable | Uint8Array)[])("rejects invalid upload %#", async files => {
  await expect(prepare(files)).rejects.toThrow();
});

it("retains exact bytes beyond session expiry and refuses changed payloads", async () => {
  const appInfo = await prepare(app());
  const staging = join(dir, "context");
  await writeFile(join(staging, "publish.zip"), await readFile(join(dir, "app.zip")));
  const context = await retainPublish(dir, "project", staging, appInfo);
  await rm(staging, { recursive: true });
  await verifyPublish(dir, "project", context, appInfo.artifact);
  await expect(verifyPublish(dir, "another-project", context, appInfo.artifact)).rejects.toThrow(/missing or changed/);
  await writeFile(join(context, "Dockerfile"), "FROM scratch");
  await expect(verifyPublish(dir, "project", context, appInfo.artifact)).rejects.toThrow(/missing or changed/);
  await writeFile(join(context, "Dockerfile"), appInfo.dockerfile);
  await writeFile(join(context, "publish.tar.gz"), "changed");
  await expect(verifyPublish(dir, "project", context, appInfo.artifact)).rejects.toThrow(/missing or changed/);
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
    id: "publish", orgId: "org", userId: "user", mode: "api-relay" as const, artifactUpload: true,
    uploaded: false, stagingDir: join(dir, "context"), createdAt: Date.now(), expiresAt: Date.now() + 60_000,
  };
  const context = { organizationId: "org", userId: "user" } as Parameters<typeof sourceDependencies.scan>[0];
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
      buildCommand: "", installCommand: "", artifact: { entry: "Demo.dll", runtime: "ASP.NET Core 8.0" },
    });
  } finally {
    deleteFolderSession(session.id);
  }
}, 30_000);

it.each(["rejected", "queued", "referenced", "unknown"])(
  "only reclaims a fresh publish after confirmed rejection (%s)",
  async outcome => {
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
    await verifyPublish(dir, "project", prior, info.artifact);
    if (outcome === "rejected") {
      await expect(readdir(dirname(path))).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      await verifyPublish(dir, "project", path, info.artifact);
    }
  },
);

it("reclaims only the last expired reference, preserving unrelated directories and links", async () => {
  const { symlink, access } = await import("node:fs/promises");
  const info = await prepare(app());
  const staging = join(dir, "context");
  await writeFile(join(staging, "publish.zip"), await readFile(join(dir, "app.zip")));
  const first = await retainPublish(dir, "project", staging, info);
  const second = await retainPublish(dir, "project", staging, info);
  const bucket = dirname(dirname(first));
  const link = join(bucket, info.artifact.digest + "-123456");
  await symlink(staging, link);
  await mkdir(join(bucket, "unrelated"));
  expect(await publishOwners(dir)).toEqual(["project"]);
  const reference = { localPath: first, uploadedArtifact: info.artifact };
  expect(await reclaimPublishes(dir, "project", [reference, reference])).toBe(1);
  await expect(access(second)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await reclaimPublishes(dir, "project", [reference])).toBe(0);
  await access(first);
  expect(await reclaimPublishes(dir, "project", [])).toBe(1);
  await access(link);
  await access(join(bucket, "unrelated"));
});

it("preserves an ambiguous bucket or incomplete snapshot", async () => {
  const info = await prepare(app());
  const staging = join(dir, "context");
  await writeFile(join(staging, "publish.zip"), await readFile(join(dir, "app.zip")));
  const path = await retainPublish(dir, "project", staging, info);
  expect(await reclaimPublishes(dir, "project", [{ uploadedArtifact: info.artifact }])).toBe(0);
  expect(await reclaimPublishes(dir, "project", [{ uploadedArtifact: info.artifact, localPath: staging }])).toBe(0);
  await writeFile(join(dirname(dirname(path)), ".project"), "other");
  expect(await publishOwners(dir)).toEqual([]);
  expect(await reclaimPublishes(dir, "project", [])).toBe(0);
  expect(await readFile(join(path, "Dockerfile"), "utf8")).toContain("aspnet:8.0");
});

it("selects an inspected entry in one upload, binds it once and hides internal material", async () => {
  vi.stubEnv("INTERNAL_TOKEN", crypto.randomUUID());
  const { sourceDependencies } = await import("../src/engine/modules/projects/folder/folder.operations");
  const { putFolderSession, deleteFolderSession } = await import("../src/engine/modules/projects/folder/session-store");
  const { selectedArtifact } = await import("../src/engine/modules/deployments/uploaded-source");
  const session = {
    id: "multi", orgId: "org", userId: "user", mode: "api-relay" as const, artifactUpload: true,
    uploaded: false, uploadTicket: "ticket", stagingDir: join(dir, "context"), createdAt: Date.now(), expiresAt: Date.now() + 60_000,
  };
  const ctx = { organizationId: "org", userId: "user" } as Parameters<typeof sourceDependencies.scan>[0];
  const body = () => new Response(zipSync({
    ...app("dist/A"), ...app("dist/B", "10.0"),
    "dist/Dockerfile": strToU8("FROM scratch"), "dist/openship.json": strToU8("{}"),
  })).body!;
  putFolderSession(session);
  try {
    await expect(sourceDependencies.upload(ctx, session.id, "bad", body())).rejects.toThrow(/ticket/);
    const colleague = { ...ctx, userId: "someone-else" };
    await expect(sourceDependencies.upload(colleague, session.id, "ticket", body())).rejects.toThrow(/not found/i);
    await sourceDependencies.upload(ctx, session.id, "ticket", body());
    await expect(sourceDependencies.scan(colleague, session.id, { entry: "dist/A.dll" })).rejects.toThrow(/not found/i);
    await expect(sourceDependencies.upload(ctx, session.id, "ticket", body())).rejects.toThrow(/already/);
    await expect(sourceDependencies.scan({ ...ctx, organizationId: "other" }, session.id, {})).rejects.toThrow();
    const scan = (entry?: string) => sourceDependencies.scan(ctx, session.id, { entry });
    expect((await scan()).artifactEntries).toEqual(["dist/A.dll", "dist/B.dll"]);
    expect(() => selectedArtifact(session)).toThrow();
    await expect(scan("../B.dll")).rejects.toThrow();
    const chosen = await scan("dist/B.dll");
    expect(chosen.artifact).toMatchObject({ entry: "dist/B.dll", kind: "dotnet", runtime: "ASP.NET Core 10.0" });
    expect(JSON.stringify(chosen)).not.toMatch(/recipeDigest|payloadDigest|FROM scratch|publish.tar.gz/);
    expect(selectedArtifact(session).dockerfile).toContain("aspnet:10.0");
    expect(selectedArtifact(session).dockerfile).toContain("USER $APP_UID");
    await expect(scan("dist/A.dll")).rejects.toThrow();
    expect(await scan()).toEqual(chosen);
  } finally {
    deleteFolderSession(session.id);
  }
}, 30000);

it("keeps Git metadata out of artifact ZIPs and generated source", async () => {
  const files = { "nested/.git": strToU8("metadata") };
  const archive = join(dir, "payload.zip");
  await writeFile(archive, zipSync(files));
  await expect(extractArtifactZip(archive, join(dir, "context"))).rejects.toThrow(/Git/);
  expect(() => sourceFileEntries({ type: "files", files })).toThrow(/Git/);
  expect(sourceFileEntries({ type: "files", files: { ".gitignore": "ignored" } })).toHaveLength(1);
});

it("only recognizes the original project's retained context outside native source roots", async () => {
  vi.stubEnv("INTERNAL_TOKEN", crypto.randomUUID());
  const { assertProjectSourceAccess } = await import("../src/engine/lib/local-source-authority");
  vi.stubEnv("OPENSHIP_NATIVE", "true");
  vi.stubEnv("OPENSHIP_DATA_DIR", dir);
  const recipe = await prepare(app());
  const staging = join(dir, "context");
  await writeFile(join(staging, "publish.zip"), await readFile(join(dir, "app.zip")));
  const localPath = await retainPublish(dir, "project", staging, recipe);
  const ctx = {} as Parameters<typeof assertProjectSourceAccess>[0];
  const check = (id: string, path: string, digest: string, projectPath?: string) =>
    assertProjectSourceAccess(ctx, { id, localPath: projectPath }, { localPath: path, uploadedArtifact: { digest } });
  const digest = recipe.artifact.digest;
  await expect(check("project", localPath, digest)).resolves.toBeUndefined();
  await expect(check("another", localPath, digest)).rejects.toMatchObject({ code: "SOURCE_PATH_NOT_ALLOWED" });
  await expect(check("project", localPath, "0".repeat(64))).rejects.toMatchObject({ code: "SOURCE_PATH_NOT_ALLOWED" });
  await expect(check("project", dir, digest)).rejects.toMatchObject({ code: "SOURCE_PATH_NOT_ALLOWED" });
  await expect(check("project", localPath, digest, dir)).rejects.toMatchObject({ code: "SOURCE_PATH_NOT_ALLOWED" });
});

it("only recognizes release snapshots at the project's exact version directory", async () => {
  vi.stubEnv("INTERNAL_TOKEN", crypto.randomUUID());
  vi.stubEnv("OPENSHIP_NATIVE", "true");
  vi.stubEnv("OPENSHIP_DATA_DIR", dir);
  const { assertProjectSourceAccess } = await import("../src/engine/lib/local-source-authority");
  const ctx = {} as Parameters<typeof assertProjectSourceAccess>[0];
  const check = (id: string, releaseVersion: string, localPath: string) =>
    assertProjectSourceAccess(ctx, { id }, { releaseVersion, localPath });
  const path = join(dir, "project-dist", "v1.0.0-rc.1");
  await mkdir(path, { recursive: true });
  await expect(check("project", "1.0.0-rc.1", path)).resolves.toBeUndefined();
  for (const pending of [
    () => check("another", "1.0.0-rc.1", path),
    () => check("project", "2.0.0", path),
    () => check("project", "1.0.0-rc.1", dir),
  ]) await expect(pending()).rejects.toMatchObject({ code: "SOURCE_PATH_NOT_ALLOWED" });
});

it("refuses Cloud, managed workspaces and bare targets before Docker runs", async () => {
  vi.stubEnv("INTERNAL_TOKEN", crypto.randomUUID());
  const { env } = await import("../src/engine/config/env");
  const { assertArtifactTarget, applyUploadedArtifact } = await import("../src/engine/modules/deployments/uploaded-source");
  const { createFolderSession } = await import("../src/engine/modules/projects/folder/folder.service");
  const { artifact } = await prepare(app());
  for (const deployTarget of ["cloud", "cluster", "other"])
    expect(() => assertArtifactTarget({ deployTarget })).toThrow(/self-hosted/);
  expect(() => assertArtifactTarget({ deployTarget: "server", runtimeMode: "bare" })).toThrow(/self-hosted/);
  expect(() => applyUploadedArtifact({ managedWorkspaceId: "w" } as Parameters<typeof applyUploadedArtifact>[0], artifact, dir))
    .toThrow(/self-hosted/);
  const cloud = env.CLOUD_MODE;
  try {
    env.CLOUD_MODE = true;
    await expect(createFolderSession({ orgId: "org", userId: "user", artifact: true })).rejects.toThrow(/self-hosted/);
    expect(() => assertArtifactTarget({ deployTarget: "local", runtimeMode: "docker" })).toThrow(/self-hosted/);
  } finally {
    env.CLOUD_MODE = cloud;
  }
});
