import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { FolderSessionResult } from "@repo/contracts";
import { archiveSourceDirectory } from "@repo/platform/source-files";
import { gunzipSync } from "node:zlib";
import { installFakeRunner, seedOwner, type SeededOwner } from "../jobs/_harness";
import { projectRoutes } from "../../../src/modules/projects/project.routes";
import { handleApiError } from "../../../src/middleware/error-handler";
import { env } from "@repo/platform/engine/config/env";
import { deleteFolderSession, getFolderSession } from "@repo/platform/engine/modules/projects/folder/session-store";
import {
  assertBuildMinutesAvailable, assertCloudProjectQuota, assertPlanAllowsServices,
  getFreeSubdomainUsage, listFreeSubdomains,
} from "@repo/platform/engine/lib/plan-guard";
import { cancelBuildSession } from "@repo/platform/engine/modules/deployments/build.service";
import { OblienError } from "@repo/adapters";
import { repos } from "@repo/db";
import { STATIC_SITE_MAX_BYTES, type StaticUploadProject } from "@repo/core";

const h = vi.hoisted(() => ({
  token: vi.fn(), get: vi.fn(), create: vi.fn(), deploy: vi.fn(), remove: vi.fn(),
  upload: vi.fn(), mkdir: vi.fn(), cleanup: vi.fn(), vm: vi.fn(), access: vi.fn(),
}));
vi.mock("@repo/platform/engine/lib/oblien-client", () => ({
  getOblienClient: () => ({ tokens: { create: h.token } }),
}));
vi.mock("@repo/adapters", async original => ({
  ...(await original<typeof import("@repo/adapters")>()),
  Oblien: class {
    constructor(opts: { token: string }) { expect(opts.token).toBe("exporter-only"); }
    pages = { get: h.get, create: h.create, deploy: h.deploy, delete: h.remove };
    vms = { get: h.vm, apiAccess: { getToken: h.access } };
  },
  OblienRuntime: class {
    constructor(opts: { token: string }) { expect(opts.token).toBe("runtime-only"); }
    transfer = { upload: h.upload };
    files = { mkdir: h.mkdir, delete: h.cleanup };
  },
}));

installFakeRunner();
const app = new Hono().onError(handleApiError).route("/api/projects", projectRoutes);
const sessions: string[] = [];
let owner: SeededOwner;
const configuration = {
  CLOUD_MODE: true, OBLIEN_CLIENT_ID: "test", OBLIEN_CLIENT_SECRET: "test",
  OBLIEN_STATIC_PUBLISHER_VM_ID: "publisher", OBLIEN_STATIC_PUBLISHER_NAMESPACE: "os-static-publisher",
};
const initial = Object.fromEntries(Object.keys(configuration).map(key => [key, Reflect.get(env, key)]));

beforeEach(async () => {
  vi.resetAllMocks();
  Object.assign(env, configuration);
  owner = await seedOwner();
  h.token.mockResolvedValue({ success: true, scope: "namespace", token: "exporter-only" });
  h.access.mockResolvedValue({ success: true, token: "runtime-only" });
  h.vm.mockResolvedValue({ id: "publisher", namespace: "os-static-publisher" });
  h.mkdir.mockResolvedValue({ success: true });
  h.upload.mockResolvedValue({ success: true, files_extracted: 1 });
  h.cleanup.mockResolvedValue({ success: true });
  h.get.mockRejectedValue(new OblienError("Absent", 404));
  h.create.mockImplementation(({ slug, domain, path, namespace, vm_id }) => {
    const page = { slug, domain, namespace, source_vm_id: vm_id, exported_path: path, status: "active" };
    h.get.mockResolvedValue({ page });
    return { success: true, page: { ...page, namespace: undefined } };
  });
  h.deploy.mockImplementation(async (slug, { path }) => {
    const { page } = await h.get(slug);
    const next = { ...page, exported_path: path };
    h.get.mockResolvedValue({ page: next });
    return { success: true, page: next };
  });
  h.remove.mockResolvedValue({ success: true });
});

afterEach(async () => {
  Object.assign(env, initial);
  for (const id of sessions.splice(0)) {
    const session = deleteFolderSession(id);
    if (session?.stagingDir) await rm(session.stagingDir, { recursive: true, force: true });
  }
});

function request(path = "", method = "GET", account = owner) {
  return app.request("/api/projects/folder/static" + path, { method, headers: account.auth });
}

function removeProject(id: string, account = owner) {
  return app.request("/api/projects/" + id, { method: "DELETE", headers: account.auth });
}

async function stage(files: Record<string, string> = { "index.html": "<h1>First version</h1>" }) {
  const response = await app.request("/api/projects/folder/files", {
    method: "POST", headers: { ...owner.auth, "Content-Type": "application/json" },
    body: JSON.stringify({ files }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const { sessionId } = await response.json() as { sessionId: string };
  sessions.push(sessionId);
  return sessionId;
}

it("uses the plan's project allowance while keeping free compute, builds and service stacks closed", async () => {
  const id = await stage();
  const { managedWorkspaceId: space, serverId } = getFolderSession(id)!;
  const org = owner.orgId;
  await expect(assertCloudProjectQuota(org, space, "static-upload")).resolves.toBeUndefined();
  await expect(assertCloudProjectQuota(org, space, "compute")).rejects.toMatchObject({ reason: "project-limit" });
  await expect(assertBuildMinutesAvailable(org, space, serverId)).rejects.toMatchObject({ reason: "build-minutes-exhausted" });
  await expect(assertPlanAllowsServices(org, space, serverId)).rejects.toMatchObject({ reason: "static-only" });
  const result = await request(`/${id}/new`, "POST");
  expect(result.status, await result.clone().text()).toBe(200);
  const project = await result.json() as StaticUploadProject;
  expect(await repos.project.countGroupsForOrganization(org, space)).toBe(1);
  await expect(assertCloudProjectQuota(org, space, "static-upload")).rejects.toMatchObject({ reason: "project-limit" });
  expect((await removeProject(project.projectId)).status).toBe(200);
  await expect(assertCloudProjectQuota(org, space, "static-upload")).resolves.toBeUndefined();
});

it("accepts an authenticated folder archive up to the exact 25 MB uncompressed limit", async () => {
  const opened = await app.request("/api/projects/folder/session", {
    method: "POST", headers: { ...owner.auth, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "dist" }),
  });
  expect(opened.status).toBe(200);
  const session = await opened.json() as FolderSessionResult;
  sessions.push(session.sessionId);
  const root = await mkdtemp(join(tmpdir(), "openship-static-"));
  try {
    const index = "<h1>Site</h1>";
    await writeFile(join(root, "index.html"), index);
    await writeFile(join(root, "image.jpg"), randomBytes(STATIC_SITE_MAX_BYTES - index.length));
    const packed = await archiveSourceDirectory(root);
    try {
      const uploaded = await app.request("/api/" + session.upload.url, {
        method: "POST", headers: { ...owner.auth, ...session.upload.headers },
        body: new Uint8Array(await readFile(packed.path)),
      });
      expect(uploaded.status, await uploaded.clone().text()).toBe(200);
    } finally {
      await packed.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  h.upload.mockResolvedValueOnce({ success: true, files_extracted: 2 });
  const response = await request(`/${session.sessionId}/new`, "POST");
  expect(response.status, await response.clone().text()).toBe(200);
  const result = await response.json() as StaticUploadProject;
  expect((await repos.deployment.findById(result.activeDeploymentId!))?.meta)
    .toMatchObject({ pagesPublication: { bytes: STATIC_SITE_MAX_BYTES, files: 2 } });
}, 20_000);

it("deploys the upload as a project, keeps version history and releases the domain on normal project deletion", async () => {
  const status = await request();
  expect(await status.json()).toEqual({ available: true, project: null });
  const sessionId = await stage();
  const published = await request(`/${sessionId}/new`, "POST");
  expect(published.status, await published.clone().text()).toBe(200);
  const site = await published.json() as StaticUploadProject;
  expect(site).toMatchObject({ hostname: expect.stringMatching(/^site-[a-f0-9]+\.opsh\.io$/), projectId: expect.any(String), activeDeploymentId: expect.any(String) });
  expect(h.token).toHaveBeenCalledWith({ scope: "namespace", namespace: "os-static-publisher", ttl: 300 });
  expect(gunzipSync(h.upload.mock.calls[0]![0].body).toString()).toContain("<h1>First version</h1>");
  expect(h.cleanup).toHaveBeenCalledWith({ path: h.upload.mock.calls[0]![0].dest });
  expect(await repos.cloudWorkspace.listByOrganization(owner.orgId)).toMatchObject([{ planTierId: "free", operation: null }]);
  const project = await repos.project.findById(site.projectId);
  expect(project).toMatchObject({
    organizationId: owner.orgId, gitProvider: "upload", framework: "static", cloudStaticHosting: "pages",
    hasBuild: false, hasServer: false, workloadType: "static", activeDeploymentId: site.activeDeploymentId,
    serverId: site.serverId, groupId: expect.any(String),
  });
  expect(await repos.deployment.findById(site.activeDeploymentId!)).toMatchObject({
    projectId: site.projectId, status: "ready", version: 1, url: `https://${site.hostname}`,
    meta: { source: "upload", workload: "static", hasBuild: false, deployTarget: "cloud" },
  });
  expect(await repos.domain.getPrimaryByProject(site.projectId)).toMatchObject({
    hostname: site.hostname, isPrimary: true, verified: true, status: "active",
  });
  expect(await getFreeSubdomainUsage(owner.orgId)).toMatchObject({ used: 1 });
  expect(await listFreeSubdomains(owner.orgId)).toMatchObject([{ hostname: site.hostname, projectId: site.projectId, projectName: project!.name }]);
  expect((await request(`/${sessionId}/new`, "POST")).status).toBe(409);
  const home = await app.request("/api/projects/home", { headers: owner.auth });
  expect(home.status, await home.clone().text()).toBe(200);
  expect(await home.json()).toMatchObject({
    projects: [{ id: site.projectId, primaryDomain: site.hostname, latestDeploymentId: site.activeDeploymentId, latestDeploymentStatus: "ready" }],
  });
  const next = await stage({ "index.html": "<h1>Updated</h1>" });
  const edit = await request(`/${next}/${site.activeDeploymentId}`, "POST");
  expect(edit.status, await edit.clone().text()).toBe(200);
  const updated = await edit.json() as StaticUploadProject;
  expect(updated.hostname).toBe(site.hostname);
  expect(updated.activeDeploymentId).not.toBe(site.activeDeploymentId);
  expect(h.create).toHaveBeenCalledTimes(1);
  expect(updated.projectId).toBe(site.projectId);
  expect((await request(`/${next}/${site.activeDeploymentId}`, "POST")).status).toBe(409);
  expect((await repos.deployment.listReadyOrderedDesc(site.projectId)).map(row => row.version)).toEqual([2, 1]);
  const deleted = await removeProject(site.projectId);
  expect(deleted.status, await deleted.clone().text()).toBe(200);
  expect(await repos.project.findById(site.projectId)).toBeUndefined();
  expect(h.remove).toHaveBeenCalledWith(site.hostname.split(".")[0]);
  expect(await getFreeSubdomainUsage(owner.orgId)).toMatchObject({ used: 0 });
});

it("allows renames but rejects runtime and source changes before overwriting the uploaded project", async () => {
  const site = await (await request(`/${await stage()}/new`, "POST")).json() as StaticUploadProject;
  const edit = (fields: object, ensure = false) => app.request("/api/projects/" + (ensure ? "ensure" : site.projectId), {
    method: ensure ? "POST" : "PATCH", headers: { ...owner.auth, "Content-Type": "application/json" },
    body: JSON.stringify(fields),
  });
  const rename = await edit({ name: "Portfolio" });
  expect(rename.status, await rename.clone().text()).toBe(200);
  const routes = await edit({ publicEndpoints: [] });
  expect(routes.status, await routes.clone().text()).toBe(409);
  const source = await edit({ projectId: site.projectId, name: "New project", framework: "node" }, true);
  expect(source.status, await source.clone().text()).toBe(409);
  expect(await repos.project.findById(site.projectId)).toMatchObject({ name: "Portfolio", framework: "static" });
  expect(await repos.domain.getPrimaryByProject(site.projectId)).toMatchObject({ hostname: site.hostname });
  expect((await request(`/${await stage()}/${site.activeDeploymentId}`, "POST")).status).toBe(200);
  expect((await removeProject(site.projectId)).status).toBe(200);
});

it("rejects cross-account, project-bound and expired sessions", async () => {
  const id = await stage();
  expect((await request(`/${id}/new`, "POST", await seedOwner())).status).toBe(404);
  const session = getFolderSession(id)!;
  session.projectId = "other";
  expect((await request(`/${id}/new`, "POST")).status).toBe(404);
  session.projectId = undefined;
  session.expiresAt = 1;
  expect((await request(`/${id}/new`, "POST")).status).toBe(404);
  expect(h.token).not.toHaveBeenCalled();
});

it("publishes every Next route payload and public asset, including source-excluded paths", async () => {
  const files = {
    "index.html": "<script src='/data/chart.js'></script>",
    "data/chart.js": "renderChart()",
    "assets/vendor/theme.css": "main { color: navy }",
    "dist/main.js": "boot()",
    "build/app.css": "p { margin: 0 }",
    "index.txt": "navigation payload",
    "__next._tree.txt": "segment tree",
    "guide/start.html": "<h1>Start</h1>",
    "guide/start.txt": "start route",
    "guide/start/__next._full.txt": "start segment",
    "_next/static/demo/_buildManifest.js": "self.__BUILD_MANIFEST = {}",
    "_next/data/demo/index.json": "{}",
  };
  const id = await stage(files);
  const count = Object.keys(files).length;
  h.upload.mockResolvedValueOnce({ success: true, files_extracted: count });
  const published = await request(`/${id}/new`, "POST");
  expect(published.status, await published.clone().text()).toBe(200);
  const tar = gunzipSync(h.upload.mock.calls[0]![0].body).toString();
  for (const path of Object.keys(files)) expect(tar).toContain(path);
  const result = await published.json() as StaticUploadProject;
  expect((await repos.deployment.findById(result.activeDeploymentId!))?.meta)
    .toMatchObject({ pagesPublication: { files: count } });
});

it("rejects unrelated text and JSON in a Next export before reserving a project", async () => {
  for (const path of ["data/backup.txt", "settings.json", "_next/data/wrong/index.json", "admin/__next._tree.txt"]) {
    const id = await stage({
      "index.html": "ok", "index.txt": "route", "_next/static/demo/_buildManifest.js": "manifest", [path]: "private",
    });
    const response = await request(`/${id}/new`, "POST");
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "STATIC_SITE_INVALID", error: expect.stringContaining(path) });
  }
  expect(await repos.project.findStaticUpload(owner.orgId)).toBeUndefined();
  expect(h.upload).not.toHaveBeenCalled();
});

it("refuses source trees, hidden files and oversize content before talking to Pages", async () => {
  for (const file of ["package.json", "server.js", "vite.config.js", "server.php", ".env", "src/.secret.js"]) {
    const id = await stage({ "index.html": "ok", [file]: "private" });
    expect((await request(`/${id}/new`, "POST")).status).toBe(400);
  }
  const id = await stage();
  const path = join(getFolderSession(id)!.stagingDir!, "large.png");
  await symlink("index.html", path);
  expect((await request(`/${id}/new`, "POST")).status).toBe(400);
  await rm(path);
  await writeFile(path, "");
  await truncate(path, STATIC_SITE_MAX_BYTES + 1);
  expect((await request(`/${id}/new`, "POST")).status).toBe(413);
  expect(await repos.project.findStaticUpload(owner.orgId)).toBeUndefined();
  expect(h.upload).not.toHaveBeenCalled();
});

it("serializes creates, refuses foreign routes and keeps the prior revision on transfer failure", async () => {
  const id = await stage();
  const results = await Promise.all([request(`/${id}/new`, "POST"), request(`/${id}/new`, "POST")]);
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  const site = await repos.project.findStaticUpload(owner.orgId);
  h.upload.mockResolvedValueOnce({ success: true, files_extracted: 0 });
  expect((await request(`/${id}/${site!.activeDeploymentId}`, "POST")).status).toBe(503);
  expect(h.cleanup).toHaveBeenCalledTimes(2);
  expect(h.deploy).not.toHaveBeenCalled();
  expect((await repos.project.findById(site!.id))?.activeDeploymentId).toBe(site!.activeDeploymentId);
  expect(await repos.deployment.findLatestByProject(site!.id)).toMatchObject({ status: "failed" });
  expect(await repos.deployment.findById(site!.activeDeploymentId!)).toMatchObject({ status: "ready" });
  h.get.mockResolvedValue({ page: { namespace: "another" } });
  expect((await removeProject(site!.id)).status).toBe(409);
  expect(h.remove).not.toHaveBeenCalled();
});

it("reconciles a lost reply and retries an interrupted first publish on the same reservation", async () => {
  const id = await stage();
  h.create.mockRejectedValueOnce(new Error("export unavailable"));
  expect((await request(`/${id}/new`, "POST")).status).toBe(503);
  const pending = (await request().then(res => res.json()) as { project: StaticUploadProject }).project;
  expect(pending.activeDeploymentId).toBeNull();
  h.create.mockImplementationOnce(({ slug, domain, path, namespace, vm_id }) => {
    h.get.mockResolvedValue({ page: { slug, domain, namespace, source_vm_id: vm_id, exported_path: path, status: "active" } });
    throw new Error("reply lost");
  });
  const res = await request(`/${id}/${pending.projectId}`, "POST");
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ hostname: pending.hostname, projectId: pending.projectId, activeDeploymentId: expect.any(String) });
  expect(h.cleanup).toHaveBeenCalledTimes(2);
});

it.each([
  { namespace: "different-publisher" },
  { status: "disabled" },
  { custom_domain: "company.example.org" },
])("blocks replacement when the Page changes during upload (%j)", async change => {
  const id = await stage();
  const site = await (await request(`/${id}/new`, "POST")).json() as StaticUploadProject;
  const { page } = await h.get();
  h.upload.mockImplementationOnce(async () => {
    h.get.mockResolvedValue({ page: { ...page, ...change } });
    return { success: true, files_extracted: 1 };
  });
  expect((await request(`/${id}/${site.activeDeploymentId}`, "POST")).status).toBe(409);
  expect(h.deploy).not.toHaveBeenCalled();
  expect(h.cleanup).toHaveBeenCalledTimes(2);
  expect((await repos.project.findStaticUpload(owner.orgId))?.activeDeploymentId).toBe(site.activeDeploymentId);
});

it("reconciles a lost replacement reply only when Pages serves the new snapshot", async () => {
  const id = await stage();
  const site = await (await request(`/${id}/new`, "POST")).json() as StaticUploadProject;
  const replace = () => request(`/${id}/${site.activeDeploymentId}`, "POST");
  h.deploy.mockRejectedValueOnce(new Error("lost before write"));
  expect((await replace()).status).toBe(503);
  expect((await repos.project.findStaticUpload(owner.orgId))?.activeDeploymentId).toBe(site.activeDeploymentId);

  const deploy = h.deploy.getMockImplementation()!;
  h.deploy.mockImplementationOnce(async (slug, source) => {
    await deploy(slug, source);
    throw new Error("lost after write");
  });
  const result = await replace();
  expect(result.status).toBe(200);
  expect((await result.json() as StaticUploadProject).activeDeploymentId).not.toBe(site.activeDeploymentId);
  expect(h.create).toHaveBeenCalledOnce();
  expect(h.cleanup).toHaveBeenCalledTimes(3);
});

it("retains the reservation on a refused removal and releases it when the Page is gone", async () => {
  const id = await stage();
  const site = await (await request(`/${id}/new`, "POST")).json() as StaticUploadProject;
  const remove = () => removeProject(site.projectId);
  h.remove.mockResolvedValueOnce({ success: false });
  expect((await remove()).status).toBe(503);
  expect((await repos.project.findStaticUpload(owner.orgId))?.activeDeploymentId).toBe(site.activeDeploymentId);

  h.get.mockRejectedValueOnce(new OblienError("Absent", 404));
  expect((await remove()).status).toBe(200);
  expect(h.remove).toHaveBeenCalledOnce();
  expect(await repos.project.findStaticUpload(owner.orgId)).toBeUndefined();
});

it("protects a publishing deployment against build cancellation during export", async () => {
  const id = await stage();
  let checked = false;
  h.upload.mockImplementationOnce(async () => {
    const project = await repos.project.findStaticUpload(owner.orgId);
    const [deployment] = await repos.deployment.listInFlightByProject(project!.id);
    await expect(cancelBuildSession(deployment!.id)).rejects.toMatchObject({ code: "MANAGED_RELEASE_PUBLISHING" });
    checked = true;
    return { success: true, files_extracted: 1 };
  });
  expect((await request(`/${id}/new`, "POST")).status).toBe(200);
  expect(checked).toBe(true);
});

it("keeps the project tied to its owner, Space and publisher across replacements", async () => {
  const id = await stage();
  const site = await (await request(`/${id}/new`, "POST")).json() as StaticUploadProject;
  const other = await seedOwner();
  expect(await (await request("", "GET", other)).json()).toEqual({ available: true, project: null });
  expect((await removeProject(site.projectId, other)).status).toBeGreaterThanOrEqual(400);
  const session = getFolderSession(id)!;
  const { serverId, managedWorkspaceId } = session;
  const second = await repos.cloudWorkspace.create({ organizationId: owner.orgId, name: "Second" });
  session.managedWorkspaceId = second.id;
  session.serverId = (await repos.server.findByWorkspace(second.id, owner.orgId))!.id;
  expect((await request(`/${id}/${site.activeDeploymentId}`, "POST")).status).toBe(409);
  Object.assign(session, { serverId, managedWorkspaceId });
  env.OBLIEN_STATIC_PUBLISHER_VM_ID = "reconfigured";
  expect((await request(`/${id}/${site.activeDeploymentId}`, "POST")).status).toBe(409);
  expect(h.token).toHaveBeenCalledTimes(1);
  expect(h.remove).not.toHaveBeenCalled();
  expect((await repos.project.findById(site.projectId))?.activeDeploymentId).toBe(site.activeDeploymentId);
});

it("requires verified ownership and a dedicated exporter with preconfigured API access", async () => {
  const id = await stage();
  await repos.user.update(owner.userId, { emailVerified: false });
  expect((await request(`/${id}/new`, "POST")).status).toBe(403);
  await repos.user.update(owner.userId, { emailVerified: true });
  env.OBLIEN_STATIC_PUBLISHER_NAMESPACE = "os-w-customer";
  expect((await request(`/${id}/new`, "POST")).status).toBe(503);
  expect(h.token).not.toHaveBeenCalled();
  Object.assign(env, configuration);
  h.access.mockResolvedValueOnce({ success: false });
  expect((await request(`/${id}/new`, "POST")).status).toBe(503);
  expect(h.upload).not.toHaveBeenCalled();
});

it("throttles publication per account while keeping site status and removal accessible", async () => {
  const id = await stage();
  const site = await (await request(`/${id}/new`, "POST")).json() as StaticUploadProject;
  for (let i = 1; i < 10; i++) expect((await request(`/${id}/new`, "POST")).status).toBe(409);
  expect((await request(`/${id}/${site.activeDeploymentId}`, "POST")).status).toBe(429);
  expect((await request()).status).toBe(200);
  expect((await removeProject(site.projectId)).status).toBe(200);
  expect((await request(`/${id}/new`, "POST", await seedOwner())).status).toBe(404);
});

it("never offers publication on self-hosted or unconfigured instances", async () => {
  const id = await stage();
  env.OBLIEN_STATIC_PUBLISHER_VM_ID = undefined;
  expect(await (await request()).json()).toMatchObject({ available: false });
  expect((await request(`/${id}/new`, "POST")).status).toBe(503);
  env.CLOUD_MODE = false;
  expect((await request(`/${id}/new`, "POST")).status).toBe(403);
  expect(h.token).not.toHaveBeenCalled();
});
