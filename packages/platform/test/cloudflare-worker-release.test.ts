import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudflareBuildOutput, WorkerAlias } from "@repo/adapters/compute";
import { createProvisionLock } from "../src/engine/lib/provision-lock";
import { cloudflareWorkerAccount } from "../src/engine/modules/compute/cloudflare-workers";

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
      const base = "/accounts/" + account + "/workers";
      if (path === base + "/subdomain") return response({ subdomain: "fixture" });
      if (path === base + "/domains") {
        if (method === "PUT") {
          const row = { id: "domain-" + remote.aliases.length, ...payload() };
          remote.aliases.push(row);
          return response(row);
        }
        return response(remote.aliases);
      }
      if (path.startsWith(base + "/domains/") && method === "DELETE") {
        remote.deleted.push(path);
        remote.aliases = remote.aliases.filter((alias) => !path.endsWith("/" + alias.id));
        return response(null);
      }
      const service = path.split("/scripts/")[1].split("/")[0];
      const script = base + "/scripts/" + service;
      if (path === script + "/settings")
        return remote.tags ? response({ tags: remote.tags }) : response(null, 404);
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
        remote.tags = JSON.parse(String(form.get("metadata"))).tags;
        remote.service = service;
        if (remote.loseUpload) throw new Error("Connection lost");
        return response({});
      }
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
        return response({ id: "paused" });
      }
      if (path === script + "/deployments") {
        if (method === "POST")
          remote.deployments.unshift({ id: "d-" + remote.deployments.length, ...payload() });
        return response({ deployments: remote.deployments });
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
    await expect(worker.recover("project", "one")).rejects.toThrow();
    remote.previews = false;
    remote.enabled = false;
    await expect(worker.recover("project", "one")).rejects.toThrow();
    expect(remote.uploads).toHaveLength(1);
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
