import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkerPublicationProgress } from "@repo/core";
import type { CloudflareBuildOutput, WorkerAlias } from "@repo/adapters/compute";
import { createProvisionLock } from "../src/engine/lib/provision-lock";
import { cloudflareWorkerAccount } from "../src/engine/modules/compute/cloudflare/workers";

vi.mock("../src/engine/lib/provision-lock", () => ({
  createProvisionLock: vi.fn(() => ({ run: (callback: () => Promise<unknown>) => callback() })),
}));

const account = "a".repeat(32),
  zone = "b".repeat(32),
  token = "fixture-credential";
const hostname = "demo.example.org";
const bytes = (value: string) => new TextEncoder().encode(value);
const site: CloudflareBuildOutput = {
  assets: [{ path: "/index.html", contentType: "text/html", bytes: bytes("fixture") }],
  modules: [],
  compatibilityDate: "2026-07-01",
  compatibilityFlags: [],
  next: false,
  spa: true,
  redirects: "/start / 302",
  headers: "/*\n  X-Test: ok",
};
const node: CloudflareBuildOutput = {
  ...site,
  assets: [],
  spa: false,
  mainModule: "index.mjs",
  compatibilityFlags: ["nodejs_compat"],
  modules: [
    {
      name: "index.mjs",
      contentType: "application/javascript+module",
      bytes: bytes("export default {}"),
    },
    {
      name: "chunks/data.wasm",
      contentType: "application/wasm",
      bytes: new Uint8Array([0, 97, 115, 109]),
    },
  ],
};
const response = (result: unknown, status = 200) =>
  Response.json({ result, success: status < 400 }, { status });

function fixture() {
  const remote = {
    service: "",
    tags: undefined as string[] | undefined,
    aliases: [] as WorkerAlias[],
    domainAccount: account,
    records: [] as string[],
    uploads: [] as FormData[],
    cached: false,
    loseUpload: false,
    loseConfirmation: false,
    missingConfirmation: false,
    denyConfirmation: false,
    replaceDuringDomainLookup: false,
    deploymentReadStatus: 200,
    replaceOwner: false,
    schedules: [] as { cron: string }[],
    onPauseUpload: () => {},
    bucketStatus: 200,
    replaceBucketOnUpload: false,
    failUpload: false,
    failedActivation: false,
    enabled: false,
    previews: false,
    activations: 0,
    nameChanged: false,
    tagFailure: "" as "" | "rejected" | "lost" | "replaced",
    assetUploads: 0,
    deleted: [] as string[],
    manifests: [] as Record<string, { hash: string; size: number }>[],
    deployments: [
      { id: "release", versions: [{ version_id: "first", percentage: 100 }], annotations: {} },
    ],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      expect(init).not.toHaveProperty("timeoutMs");
      const { pathname, searchParams } = new URL(url);
      const path = pathname.slice("/client/v4".length);
      const method = init.method ?? "GET";
      const auth = new Headers(init.headers).get("authorization");
      const payload = () => JSON.parse(String(init.body));
      if (path.endsWith("/workers/assets/upload")) {
        expect(auth).toBe("Bearer temporary-assets");
        expect(searchParams.get("base64")).toBe("true");
        const hash = remote.manifests.at(-1)!["/index.html"].hash;
        const file = (init.body as FormData).get(hash) as Blob;
        expect(await file.text()).toBe(Buffer.from("fixture").toString("base64"));
        expect(file.type).toBe("text/html");
        remote.assetUploads++;
        return response({ jwt: "complete" }, 201);
      }
      expect(auth).toBe("Bearer " + token);
      if (path === "/zones") {
        expect(searchParams.get("account.id")).toBe(account);
        return response([
          {
            id: zone,
            account: { id: remote.domainAccount },
            status: "active",
            name: "example.org",
          },
        ]);
      }
      if (path === "/zones/" + zone + "/dns_records")
        return response(
          remote.records.map((type) => ({ type, name: hostname, content: "192.0.2.1" })),
        );
      if (path === "/accounts/" + account + "/r2/buckets") {
        const replaced = remote.replaceBucketOnUpload && remote.uploads.length > 0;
        return response(
          {
            buckets: [
              {
                name: "uploads",
                creation_date: replaced ? "2026-10-01T00:00:00Z" : "2026-09-01T00:00:00Z",
              },
            ],
          },
          remote.bucketStatus,
        );
      }
      const base = "/accounts/" + account + "/workers";
      if (path === base + "/subdomain") return response({ subdomain: "fixture" });
      if (path === base + "/domains") {
        if (method === "PUT") {
          const row = { id: "domain-" + remote.aliases.length, ...payload() };
          remote.aliases.push(row);
          return response(row);
        }
        if (remote.replaceDuringDomainLookup) remote.tags = ["replacement-owner"];
        return response(remote.aliases);
      }
      if (path.startsWith(base + "/domains/") && method === "DELETE") {
        remote.deleted.push(path);
        remote.aliases = remote.aliases.filter((alias) => !path.endsWith("/" + alias.id));
        return response(null);
      }
      if (path.startsWith(base + "/workers/" + remote.service + "/versions/")) {
        const id = path.split("/").at(-1);
        const index = id === "first" ? 0 : Number(id) - 1;
        const form = remote.uploads[index];
        return form
          ? response({ id, annotations: JSON.parse(String(form.get("metadata"))).annotations })
          : response(null, 404);
      }
      const service = path.split("/scripts/")[1].split("/")[0];
      const script = base + "/scripts/" + service;
      if (path === script + "/settings") {
        if (remote.denyConfirmation && remote.uploads.length > 1) return response(null, 403);
        if (remote.missingConfirmation && remote.uploads.length) return response(null, 404);
        if (remote.loseConfirmation && remote.uploads.length) return response(null, 503);
        return remote.tags ? response({ tags: remote.tags }) : response(null, 404);
      }
      if (path === script + "/assets-upload-session") {
        const { manifest } = payload();
        remote.manifests.push(manifest);
        if (remote.nameChanged) remote.tags = ["claimed-while-uploading"];
        return response(
          remote.cached
            ? { jwt: "complete", buckets: [] }
            : { jwt: "temporary-assets", buckets: [[manifest["/index.html"].hash]] },
        );
      }
      if (path === script && method === "PUT") {
        if (remote.failUpload) return response(null, 400);
        const form = init.body as FormData;
        remote.uploads.push(form);
        if (remote.uploads.length > 1)
          remote.deployments.unshift({
            id: "deployment-" + remote.uploads.length,
            versions: [{ version_id: String(remote.uploads.length), percentage: 100 }],
            annotations: {},
          });
        remote.tags = remote.replaceOwner
          ? ["foreign"]
          : JSON.parse(String(form.get("metadata"))).tags;
        remote.service = service;
        if (remote.loseUpload) throw new Error("Connection lost");
        return response({});
      }
      if (path === script + "/schedules" && method === "GET")
        return response({ schedules: remote.schedules });
      if (path === script + "/subdomain") {
        if (method === "GET")
          return response({ enabled: remote.enabled, previews_enabled: remote.previews });
        expect(payload()).toMatchObject({ enabled: true, previews_enabled: false });
        remote.activations++;
        if (remote.failedActivation) return response(null, 503);
        remote.enabled = true;
        return response({});
      }
      if (path === script + "/script-settings") {
        if (remote.tagFailure === "replaced") remote.aliases[0].id = "external";
        if (remote.tagFailure === "rejected" || remote.tagFailure === "replaced")
          return response(null, 400);
        remote.tags = payload().tags;
        if (remote.tagFailure === "lost") throw new Error("Lost tag update response");
        return response({ tags: remote.tags });
      }
      if (path === script && method === "DELETE") {
        remote.deleted.push(path);
        remote.tags = undefined;
        return response(null);
      }
      if (path === script + "/versions") {
        const form = init.body as FormData;
        const metadata = JSON.parse(String(form.get("metadata")));
        expect(metadata.keep_bindings).toEqual(["secret_text"]);
        expect(metadata.assets).toBeUndefined();
        expect(await (form.get(metadata.main_module) as Blob).text()).toMatch(/status:503/);
        remote.onPauseUpload();
        return response({ id: "paused" });
      }
      if (path === script + "/deployments") {
        if (method === "POST")
          remote.deployments.unshift({ id: "d-" + remote.deployments.length, ...payload() });
        return response({ deployments: remote.deployments }, remote.deploymentReadStatus);
      }
      throw new Error("Unexpected request to " + url);
    }),
  );
  const worker = cloudflareWorkerAccount(account, token).managed;
  const publish = (deployment = "one", output = site) =>
    worker.publish("project", deployment, output, { USER_SECRET: "runtime-only" });
  return {
    remote,
    worker,
    publish,
    last: () => JSON.parse(String(remote.uploads.at(-1)!.get("metadata"))),
  };
}
afterEach(() => vi.unstubAllGlobals());

describe("managed Worker publication", () => {
  it("refuses to shadow runtime secrets or assets with approved storage before staging assets", async () => {
    const { worker, remote } = fixture();
    for (const binding of ["TOKEN", "FILES", "REGION"]) {
      await expect(
        worker.publish(
          "project",
          "one",
          {
            ...node,
            assets: site.assets,
            native: {
              compatibilityDate: node.compatibilityDate,
              compatibilityFlags: node.compatibilityFlags,
              vars: { REGION: "west" },
              assets: { binding: "FILES" },
            },
          },
          { TOKEN: "runtime-only" },
          undefined,
          undefined,
          { storage: [{ binding, kind: "KV", target: "a".repeat(32) }] },
        ),
      ).rejects.toThrow(/conflicts/);
    }
    expect(remote.uploads).toHaveLength(0);
    expect(remote.assetUploads).toBe(0);
  });
  it("publishes native Worker variables, asset routing and runtime overrides", async () => {
    const { publish, last } = fixture();
    await publish("native", {
      ...node,
      assets: site.assets,
      native: {
        compatibilityDate: node.compatibilityDate,
        compatibilityFlags: node.compatibilityFlags,
        vars: { REGION: "west", OPTIONS: { size: 5 }, USER_SECRET: "default" },
        assets: { binding: "FILES", run_worker_first: true },
      },
    });
    const metadata = last();
    expect(metadata.bindings).toEqual([
      { type: "assets", name: "FILES" },
      { type: "plain_text", name: "REGION", text: "west" },
      { type: "json", name: "OPTIONS", json: { size: 5 } },
      { type: "secret_text", name: "USER_SECRET", text: "runtime-only" },
    ]);
    expect(metadata.assets.config.run_worker_first).toBe(true);
  });
  it("allows more time for multipart uploads while keeping control requests bounded", async () => {
    const { publish } = fixture();
    const timer = vi.spyOn(globalThis, "setTimeout");
    try {
      await publish();
      const timeouts = timer.mock.calls.map(([, duration]) => duration);
      expect(timeouts.filter((ms) => ms === 120_000)).toHaveLength(2);
      expect(timeouts).toContain(15_000);
    } finally {
      timer.mockRestore();
    }
  });

  it("publishes assets once, handles a lost response, and reuses content and hostname for subsequent deployments", async () => {
    const { worker, remote, publish, last } = fixture();
    remote.loseUpload = true;
    const first = await publish();
    expect(first.url).toBe("https://" + first.resource + ".fixture.workers.dev");
    expect(last()).not.toHaveProperty("main_module");
    expect(last()).not.toHaveProperty("bindings");
    expect(last().assets).toMatchObject({
      jwt: "complete",
      config: {
        not_found_handling: "single-page-application",
        _headers: site.headers,
        _redirects: site.redirects,
      },
    });
    expect(remote.manifests[0]["/index.html"].size).toBe(7);
    remote.loseUpload = false;
    await expect(publish()).resolves.toEqual(first);
    expect(remote.uploads).toHaveLength(1);
    remote.cached = true;
    const second = await publish("two");
    expect(second.url).toBe(first.url);
    expect(second.revision).not.toBe(first.revision);
    expect(remote.manifests).toHaveLength(2);
    expect(remote.assetUploads).toBe(1);
    expect(remote.uploads).toHaveLength(2);
    await expect(worker.domains("someone-else", new URL(first.url).hostname)).rejects.toThrow(
      /another destination/,
    );
  });

  it("recovers a bare Worker from upload intent when PUT and confirmation responses are lost", async () => {
    const { worker, remote } = fixture();
    const progress: WorkerPublicationProgress[] = [];
    const save = async (entry: WorkerPublicationProgress) => {
      progress.push(entry);
    };
    remote.loseUpload = remote.loseConfirmation = true;
    await expect(
      worker.publish("project", "one", node, {}, undefined, undefined, { checkpoint: { save } }),
    ).rejects.toMatchObject({ code: "MANAGED_RELEASE_PENDING" });
    expect(progress.map((entry) => entry.stage)).toEqual(["uploading"]);
    remote.loseConfirmation = false;
    const result = await worker.recover("project", "one", undefined, { saved: progress[0], save });
    expect(progress.map((entry) => entry.stage)).toEqual([
      "uploading",
      "configuring",
      "configuring",
      "activating",
      "verifying",
      "verified",
    ]);
    expect(progress.slice(2).every((entry) => entry.versionId === "first")).toBe(true);
    expect(
      progress.every(
        (entry) => entry.revision === result.revision && entry.resource === result.resource,
      ),
    ).toBe(true);
    expect(remote.uploads).toHaveLength(1);
    expect(remote.activations).toBe(1);
  });

  it.each([false, true])(
    "records an unconfirmed upload when settings return 404, recovering=%s",
    async (recovering) => {
      const { worker, remote } = fixture();
      const progress: WorkerPublicationProgress[] = [];
      const save = async (entry: WorkerPublicationProgress) => {
        progress.push(entry);
      };
      remote.loseUpload = true;
      remote.missingConfirmation = !recovering;
      remote.loseConfirmation = recovering;
      await expect(
        worker.publish("project", "one", node, {}, undefined, undefined, { checkpoint: { save } }),
      ).rejects.toMatchObject({
        code: recovering ? "MANAGED_RELEASE_PENDING" : "CLOUDFLARE_API_ERROR",
      });
      if (recovering) {
        remote.loseConfirmation = false;
        remote.missingConfirmation = true;
        await expect(
          worker.recover("project", "one", undefined, { saved: progress[0], save }),
        ).rejects.toMatchObject({ code: "HOSTING_RELEASE_MISMATCH" });
      }
      expect(progress).toEqual([
        expect.objectContaining({ stage: "uploading" }),
        { ...progress[0], stage: "unconfirmed" },
      ]);
      expect(remote.uploads).toHaveLength(1);
      expect(remote.activations).toBe(0);
    },
  );

  it("checks the owner again before activating an uploaded bare Worker", async () => {
    const { publish, remote } = fixture();
    remote.replaceOwner = true;
    await expect(publish("one", node)).rejects.toMatchObject({ code: "COMPUTE_OWNERSHIP" });
    expect(remote.uploads).toHaveLength(1);
    expect(remote.activations).toBe(0);
  });

  it.each([401, 403])(
    "settles a repeated %i after upload without enabling routing or reuploading",
    async (status) => {
      const { worker, remote } = fixture();
      const progress: WorkerPublicationProgress[] = [];
      const save = async (entry: WorkerPublicationProgress) => {
        progress.push(entry);
      };
      remote.deploymentReadStatus = status;
      await expect(
        worker.publish("project", "one", node, {}, undefined, undefined, { checkpoint: { save } }),
      ).rejects.toMatchObject({ code: "MANAGED_RELEASE_PENDING" });
      const saved = progress.at(-1)!;
      expect(saved.stage).toBe("unverified");
      await expect(
        worker.recover("project", "one", undefined, { saved, save }),
      ).rejects.toMatchObject({ code: "WORKER_VERIFICATION_DENIED" });
      expect(remote.activations).toBe(0);
      expect(remote.uploads).toHaveLength(1);
    },
  );

  it("blocks first activation if the approved R2 bucket was replaced during upload", async () => {
    const { worker, remote } = fixture();
    remote.replaceBucketOnUpload = true;
    await expect(
      worker.publish(
        "project",
        "one",
        {
          ...node,
          native: {
            compatibilityDate: node.compatibilityDate,
            compatibilityFlags: node.compatibilityFlags,
            vars: {},
          },
        },
        {},
        undefined,
        undefined,
        {
          storage: [
            { kind: "R2", binding: "FILES", target: "uploads", createdAt: "2026-09-01T00:00:00Z" },
          ],
        },
      ),
    ).rejects.toMatchObject({ code: "WORKER_STORAGE_CONFLICT" });
    expect(remote.uploads).toHaveLength(1);
    expect(remote.activations).toBe(0);
  });

  it("retries storage outages and warns about replaced storage on an already serving release", async () => {
    const { publish, worker, remote } = fixture();
    const { resource, revision, versionId } = await publish("one", node);
    const save = vi.fn(async (_entry: WorkerPublicationProgress) => {});
    const saved = { resource, revision, versionId, stage: "activating" as const };
    const recover = () =>
      worker.recover("project", "one", undefined, { saved, save }, undefined, [
        { kind: "R2", binding: "FILES", target: "uploads", createdAt: "2026-08-01T00:00:00Z" },
      ]);
    remote.bucketStatus = 503;
    await expect(recover()).rejects.toMatchObject({ retryable: true });
    expect(save).not.toHaveBeenCalled();
    remote.bucketStatus = 200;
    await expect(recover()).resolves.toMatchObject({
      versionId,
      setupWarning: expect.stringMatching(/storage.*R2 bucket was replaced/),
    });
    expect(save).toHaveBeenCalledWith({ ...saved, stage: "incomplete" });
    expect(remote.activations).toBe(1);
    expect(remote.uploads).toHaveLength(1);
  });

  it("keeps a lost upload read-only after a denial and refuses to promote a rollback", async () => {
    const { worker, remote, publish } = fixture();
    await publish("one", node);
    const progress: WorkerPublicationProgress[] = [];
    const save = async (entry: WorkerPublicationProgress) => {
      progress.push(entry);
    };
    remote.loseUpload = remote.denyConfirmation = true;
    await expect(
      worker.publish("project", "two", node, {}, undefined, undefined, { checkpoint: { save } }),
    ).rejects.toMatchObject({ code: "MANAGED_RELEASE_PENDING" });
    const saved = progress.at(-1)!;
    expect(saved.stage).toBe("unconfirmed");
    remote.denyConfirmation = false;
    remote.deployments.shift();
    await expect(
      worker.recover("project", "two", undefined, { saved, save }),
    ).rejects.toMatchObject({ code: "HOSTING_RELEASE_MISMATCH" });
    expect(remote.uploads).toHaveLength(2);
    expect(remote.activations).toBe(1);
    expect(progress.at(-1)).toEqual(saved);
  });

  it("rechecks Worker ownership before deleting the first custom domain", async () => {
    const { publish, remote, worker } = fixture();
    const domain = new URL((await publish()).url).hostname;
    const { revision } = await worker.domains("project", domain);
    await worker.domains("project", domain, { hostnames: [hostname], revision });
    remote.replaceDuringDomainLookup = true;
    await expect(worker.remove("project")).rejects.toMatchObject({ code: "COMPUTE_OWNERSHIP" });
    expect(remote.deleted).toEqual([]);
    expect(remote.aliases).toHaveLength(1);
  });

  it("resumes verification without enabling the Worker a second time", async () => {
    const { worker, publish, remote } = fixture();
    const { resource, revision } = await publish("one", node);
    const save = vi.fn(async (_entry: WorkerPublicationProgress) => {});
    const saved = { resource, revision, stage: "verifying" as const };
    await worker.recover("project", "one", undefined, { saved, save });
    expect(save).toHaveBeenCalledWith({
      resource,
      revision,
      versionId: "first",
      stage: "verified",
    });
    expect(remote.activations).toBe(1);
    await expect(
      worker.recover("project", "one", undefined, {
        saved: { ...saved, revision: "other" },
        save,
      }),
    ).rejects.toMatchObject({ code: "HOSTING_RELEASE_MISMATCH" });
    remote.enabled = false;
    await expect(
      worker.recover("project", "one", undefined, { saved, save }),
    ).rejects.toMatchObject({ code: "WORKER_ROUTING_DISABLED" });
    expect(remote.activations).toBe(1);
    expect(remote.uploads).toHaveLength(1);
  });

  it("does not duplicate a published revision when the workers.dev enable step is retried", async () => {
    const { remote, publish } = fixture();
    remote.failedActivation = true;
    await expect(publish("one", node)).rejects.toThrow();
    remote.failedActivation = false;
    await publish("one", node);
    expect(remote.uploads).toHaveLength(1);
  });

  it("recovers a committed publication after interruption, without rebuilding or publishing again", async () => {
    const { remote, publish, worker } = fixture();
    remote.failedActivation = true;
    await expect(publish()).rejects.toThrow();
    remote.failedActivation = false;
    const receipt = await worker.recover("project", "one");
    expect(receipt.resource).toBe(remote.service);
    expect(receipt.url).toBe("https://" + remote.service + ".fixture.workers.dev");
    expect(remote.tags).toContain(receipt.revision);
    expect(remote.activations).toBe(2);
    expect(remote.manifests).toHaveLength(1);
    expect(remote.uploads).toHaveLength(1);
  });

  it("reconciles a lost activation response only if the release and workers.dev settings match", async () => {
    const { remote, publish, worker } = fixture();
    const first = await publish();
    remote.failedActivation = true;
    await expect(worker.recover("project", "one")).resolves.toEqual(first);
    remote.previews = true;
    await expect(worker.recover("project", "one")).resolves.toMatchObject({
      ...first,
      setupWarning: expect.stringMatching(/preview URL/),
    });
    remote.previews = false;
    remote.enabled = false;
    await expect(worker.recover("project", "one")).rejects.toThrow();
    expect(remote.uploads).toHaveLength(1);
  });

  it("keeps an enabled release visible when preview verification fails", async () => {
    const { remote, publish } = fixture();
    remote.previews = true;
    const result = await publish();
    expect(result.setupWarning).toMatch(/preview URL/);
    expect(remote.enabled).toBe(true);
  });

  it.each(["rollback", "split"])(
    "rejects a %s after pinning before writing a cron",
    async (drift) => {
      const { remote, worker } = fixture();
      const send = vi.mocked(fetch).getMockImplementation()!;
      const writes: string[] = [];
      vi.mocked(fetch).mockImplementation(async (url, init) => {
        if (String(url).endsWith("/schedules")) {
          if (init?.method === "PUT") writes.push("cron");
          // Simulate an external traffic change with unchanged script tags.
          remote.deployments[0].versions =
            drift === "rollback"
              ? [{ version_id: "previous", percentage: 100 }]
              : [
                  { version_id: "first", percentage: 90 },
                  { version_id: "previous", percentage: 10 },
                ];
        }
        return send(url, init);
      });
      await expect(
        worker.publish(
          "project",
          "one",
          {
            ...node,
            native: { compatibilityDate: node.compatibilityDate, compatibilityFlags: [], vars: {} },
          },
          {},
          undefined,
          undefined,
          { approval: { config: { triggers: { crons: ["0 * * * *"] } }, queues: [] } },
        ),
      ).rejects.toMatchObject({ code: "HOSTING_RELEASE_MISMATCH" });
      expect(writes).toEqual([]);
      expect(remote.activations).toBe(0);
    },
  );

  it("refuses split traffic and an older version despite current script tags", async () => {
    const { remote, publish, worker } = fixture();
    const first = await publish();
    const next = await publish("two");
    expect(first.versionId).not.toBe(next.versionId);
    const current = remote.deployments[0];
    current.versions = [
      { version_id: "first", percentage: 10 },
      { version_id: "2", percentage: 90 },
    ];
    await expect(worker.recover("project", "two")).rejects.toMatchObject({
      code: "HOSTING_RELEASE_MISMATCH",
    });
    current.versions = [{ version_id: "first", percentage: 100 }];
    await expect(worker.recover("project", "two")).rejects.toThrow(
      /confirm the uploaded Worker version/,
    );
    expect(remote.activations).toBe(2);
    expect(remote.uploads).toHaveLength(2);
  });

  it("never enables a missing, superseded or foreign Worker during recovery", async () => {
    const { remote, worker, publish } = fixture();
    const recover = () => worker.recover("project", "one");
    await expect(recover()).rejects.toMatchObject({ code: "HOSTING_RELEASE_MISMATCH" });
    const first = await publish();
    await publish("two");
    await expect(recover()).rejects.toMatchObject({ code: "HOSTING_RELEASE_MISMATCH" });
    remote.tags = ["someone-else", first.revision];
    await expect(recover()).rejects.toMatchObject({ code: "COMPUTE_OWNERSHIP" });
    expect(remote.activations).toBe(2);
    expect(remote.uploads).toHaveLength(2);
  });

  it.each(["node", "opennext", "vinext"])(
    "publishes %s modules with secret bindings and a single asset version",
    async (kind) => {
      const { remote, publish, last } = fixture();
      const next = kind !== "node";
      const release = await publish("one", {
        ...node,
        next,
        vinext: kind === "vinext",
        assets: next ? site.assets : [],
      });
      const metadata = last();
      expect(metadata.main_module).toBe("index.mjs");
      expect(metadata.compatibility_flags).toContain("nodejs_compat");
      const chunk = remote.uploads[0].get("chunks/data.wasm") as Blob;
      expect(chunk.type).toBe("application/wasm");
      expect(Array.from(new Uint8Array(await chunk.arrayBuffer()))).toEqual([0, 97, 115, 109]);
      expect(metadata.bindings).toContainEqual({
        type: "secret_text",
        name: "USER_SECRET",
        text: "runtime-only",
      });
      if (next) {
        expect(metadata.assets.jwt).toBe("complete");
        expect(metadata.bindings).toContainEqual({ type: "assets", name: "ASSETS" });
        expect(metadata.bindings).toContainEqual({ type: "images", name: "IMAGES" });
      } else expect(metadata.assets).toBeUndefined();
      if (kind === "opennext")
        expect(metadata.bindings).toContainEqual({
          type: "service",
          name: "WORKER_SELF_REFERENCE",
          service: release.resource,
        });
      if (kind === "vinext")
        expect(metadata.assets.config.run_worker_first).toContain("!/_next/static/*");
      expect(JSON.stringify(release)).not.toContain("runtime-only");
    },
  );

  it("refuses to overwrite a Worker claimed during the asset upload or remove it", async () => {
    const { worker, remote, publish } = fixture();
    remote.nameChanged = true;
    await expect(publish()).rejects.toThrow(/another destination/);
    await expect(worker.remove("project")).rejects.toThrow(/another destination/);
    expect(remote.uploads).toHaveLength(0);
    expect(remote.deleted).toHaveLength(0);
  });

  it("preserves the old publication when an update fails", async () => {
    const { remote, publish } = fixture();
    const first = await publish("one", node);
    remote.failUpload = true;
    await expect(publish("two", node)).rejects.toThrow();
    expect(remote.tags).toContain(first.revision);
    expect(remote.uploads).toHaveLength(1);
  });

  it("reserves initial domain tags without mistaking slots for ownership or retaining unused slots", async () => {
    const { worker, remote, publish } = fixture();
    const { url } = await worker.publish("project", "one", site, {}, undefined, undefined, {
      initialDomainCount: 2,
    });
    const domain = new URL(url).hostname;
    const { revision } = await worker.domains("project", domain);
    const pending = () => remote.tags!.filter((tag) => tag.startsWith("openship-pending-domain-"));
    expect(pending()).toHaveLength(2);
    expect(remote.tags).toHaveLength(4);
    await worker.domains("project", domain, { hostnames: [hostname], revision });
    expect(pending()).toHaveLength(1);
    expect(remote.tags).toHaveLength(4);
    await publish("two");
    expect(pending()).toEqual([]);
    expect(remote.tags).toHaveLength(3);
    expect((await worker.domains("project", domain)).aliases).toEqual([hostname]);
  });

  it("honors the project mutation guard and locks the same account and hostname for cleanup", async () => {
    const { worker, remote, publish } = fixture();
    const domain = new URL((await publish()).url).hostname;
    const { revision } = await worker.domains("project", domain);
    const change = { hostnames: [hostname], revision };
    const lock = vi.mocked(createProvisionLock).mockClear();
    await expect(
      worker.domains("project", domain, {
        ...change,
        withMutation: async () => {
          throw new Error("Project is no longer active");
        },
      }),
    ).rejects.toThrow(/no longer active/);
    expect(lock).not.toHaveBeenCalled();
    expect(remote.aliases).toHaveLength(0);
    await worker.domains("project", domain, change);
    await worker.remove("project");
    const scope = "compute:worker-domain:" + account + ":" + hostname;
    expect(lock.mock.calls).toEqual([[scope], [scope]]);
    expect(remote.aliases).toHaveLength(0);
  });

  it("keeps aliases across releases, then detaches only an alias identified by its original domain ID", async () => {
    const { worker, remote, publish } = fixture();
    const receipt = await publish();
    const domain = new URL(receipt.url).hostname;
    const { revision } = await worker.domains("project", domain);
    const result = await worker.domains("project", domain, { hostnames: [hostname], revision });
    expect(result.aliases).toEqual([hostname]);
    expect(result.zones).toEqual({ [hostname]: zone });
    expect(remote.aliases[0]).toMatchObject({
      service: receipt.resource,
      zone_id: zone,
      enabled: true,
    });
    await publish("two");
    expect((await worker.domains("project", domain)).aliases).toEqual([hostname]);
    await expect(
      worker.domains("project", domain, { hostnames: [hostname], revision }),
    ).rejects.toThrow(/changed/);
    remote.aliases[0].id = "replacement";
    await expect(worker.remove("project")).rejects.toThrow(/independently/);
    await expect(worker.detach("project", domain, hostname)).rejects.toThrow(/does not own/);
    expect(remote.deleted).toEqual([]);
    remote.aliases[0].id = "domain-0";
    await worker.remove("project");
    await worker.remove("project");
    expect(remote.deleted).toHaveLength(2);
    expect(remote.deleted[0]).toMatch(/domains\/domain-0$/);
    expect(remote.deleted[1]).toMatch(/scripts\/os-site-/);
  });

  it("leaves existing DNS and domains under another account untouched", async () => {
    const { worker, remote, publish } = fixture();
    const domain = new URL((await publish()).url).hostname;
    const { revision } = await worker.domains("project", domain);
    const attach = () => worker.domains("project", domain, { hostnames: [hostname], revision });
    remote.records.push("A");
    await expect(attach()).rejects.toThrow(/existing DNS/);
    remote.records = [];
    remote.domainAccount = "c".repeat(32);
    await expect(attach()).rejects.toThrow(/same Cloudflare account/);
    expect(remote.aliases).toHaveLength(0);
    expect(remote.deleted).toEqual([]);
  });

  it.each(["lost", "rejected", "replaced"] as const)(
    "handles a %s domain tag write without orphaning or deleting another route",
    async (failure) => {
      const { worker, remote, publish } = fixture();
      const domain = new URL((await publish()).url).hostname;
      const { revision } = await worker.domains("project", domain);
      remote.tagFailure = failure;
      const attach = worker.domains("project", domain, { hostnames: [hostname], revision });
      if (failure === "lost") {
        await expect(attach).resolves.toMatchObject({ aliases: [hostname] });
        delete remote.aliases[0].environment;
        await expect(worker.domains("project", domain)).resolves.toMatchObject({
          aliases: [hostname],
        });
        expect(remote.deleted).toEqual([]);
      } else {
        await expect(attach).rejects.toThrow();
        if (failure === "rejected") {
          expect(remote.aliases).toHaveLength(0);
          expect(remote.deleted).toEqual([expect.stringMatching(/domains\/domain-0$/)]);
        } else {
          expect(remote.deleted).toEqual([]);
          expect(remote.aliases[0].id).toBe("external");
        }
      }
    },
  );

  it("allows pause for an explicitly disabled cron list but blocks other event markers", async () => {
    const { worker, remote } = fixture();
    const { url } = await worker.publish(
      "project",
      "one",
      {
        ...node,
        native: { compatibilityDate: node.compatibilityDate, compatibilityFlags: [], vars: {} },
      },
      {},
      undefined,
      undefined,
      { approval: { config: { triggers: { crons: [] } }, queues: [] } },
    );
    const release = { project: "project", kind: "node" as const, url };
    remote.tags!.push("openship-events-other");
    await expect(worker.delivery.setEnabled(release, false)).rejects.toThrow(/event-driven/);
    remote.tags!.pop();
    remote.schedules.push({ cron: "0 * * * *" });
    await expect(worker.delivery.setEnabled(release, false)).rejects.toThrow(
      /unapproved schedules/,
    );
    remote.schedules = [];
    await worker.delivery.setEnabled(release, false);
    expect(remote.deployments[0].versions[0].version_id).toBe("paused");
  });

  it.each(["schedule", "ownership"])(
    "rechecks %s after uploading the pause version",
    async (drift) => {
      const { worker, remote, publish } = fixture();
      const { url } = await publish();
      remote.onPauseUpload = () => {
        if (drift === "schedule") remote.schedules.push({ cron: "0 * * * *" });
        else remote.tags!.push("changed");
      };
      await expect(
        worker.delivery.setEnabled({ project: "project", kind: "node", url }, false),
      ).rejects.toThrow(drift === "schedule" ? /unapproved schedules/ : /ownership/);
      expect(remote.deployments).toHaveLength(1);
    },
  );

  it("pauses every route with a temporary version and restores the original deployment idempotently", async () => {
    const { worker, remote, publish } = fixture();
    const { url } = await publish();
    const release = { project: "project", kind: "static" as const, url };
    for (const enabled of [false, false, true, true]) {
      await worker.delivery.setEnabled(release, enabled);
      const state = await worker.delivery.inspect(release);
      expect(state.topology.nodes).toMatchObject([
        { id: "edge", service: "cloudflare" },
        { id: "worker", service: "worker", name: "Workers Static Assets" },
      ]);
      expect(state.topology.nodes[0].state).toBe(enabled ? "configured" : "disabled");
      expect(remote.deployments[0].versions[0].version_id).toBe(enabled ? "first" : "paused");
    }
    expect(remote.deployments).toHaveLength(3);
    expect(remote.deleted).toEqual([]);
  });
});
