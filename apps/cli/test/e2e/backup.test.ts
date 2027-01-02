import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../../src/lib/config", () => ({ getApiUrl: () => "http://api.test", getToken: () => "token" }));
import { backupCommand } from "../../src/commands/backup";
import { setJsonMode } from "../../src/lib/output";
import { runCommand, stubFetch, type FetchStub } from "../helpers/harness";
import { backupPolicyFixture } from "../../../../packages/contracts/test/fixtures";

let fetchStub: FetchStub;
afterEach(() => { fetchStub?.restore(); setJsonMode(false); });

describe("backup commands through named SDK operations", () => {
  it("submits a validated policy and preserves caller-selected retention", async () => {
    fetchStub = stubFetch(request => {
      expect(request.url).toBe("http://api.test/api/projects/project%2Fa/backup-policies");
      expect(request.body).toMatchObject({ destinationId: "destination-a", serviceId: null, retainCount: 3, retainDays: 0 });
      return { json: { data: { ...backupPolicyFixture(), retainCount: 3 } } };
    });
    setJsonMode(true);
    const result = await runCommand(backupCommand, ["policy", "create", "--project", "project/a", "--destination", "destination-a", "--retain-count", "3", "--retain-days", "0"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ retainCount: 3 });
    expect(fetchStub.calls).toHaveLength(1);
  });

  it.each([
    ["--retain-count", "1e2"],
    ["--retain-days", "3.5"],
    ["--retain-count", "10days"],
    ["--retain-days", "9007199254740993"],
  ])("rejects %s %s before creating a policy", async (flag, value) => {
    fetchStub = stubFetch(() => ({ json: { data: backupPolicyFixture() } }));
    const result = await runCommand(backupCommand, [
      "policy", "create", "--project", "project-a", "--destination", "destination-a", flag, value,
    ]);
    expect(result.code).toBe(1);
    expect(result.err).toContain(flag);
    expect(fetchStub.calls).toHaveLength(0);
  });

  it.each([
    ["succeeded", "failed", 1],
    ["succeeded", "cancelled", 1],
    ["succeeded", "server_error", 1],
    ["succeeded", "queued", 1],
    ["failed", "succeeded", 1],
    ["succeeded", "succeeded", 0],
  ] as const)("follows both policy runs when they report %s and %s", async (first, second, code) => {
    fetchStub = stubFetch(request => {
      if (request.method === "POST") {
        return { json: { data: { runId: "alpha", runIds: ["alpha", "beta"] } } };
      }
      const status = request.url.includes("/alpha/") ? first : second;
      const event = status === "queued" ? { type: "snapshot", run: { status } } : { type: "complete", status };
      return new Response(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    setJsonMode(true);
    const result = await runCommand(backupCommand, ["policy", "run", "project-a", "--follow"]);
    expect(result.code).toBe(code);
    expect(fetchStub.calls.slice(1).map(call => call.url)).toEqual([
      "http://api.test/api/backup-runs/alpha/stream",
      "http://api.test/api/backup-runs/beta/stream",
    ]);
    const events = result.out.trim().split("\n").map(line => JSON.parse(line));
    expect(events.map(event => event.runId)).toEqual(["alpha", "beta"]);
    if (code === 1) expect(result.err).toContain(first === "failed" ? "alpha" : "beta");
  });

  it("reports a broken stream and still follows each remaining run once", async () => {
    fetchStub = stubFetch(request => {
      if (request.method === "POST") {
        return { json: { data: { runId: "alpha", runIds: ["alpha", "beta", "beta"] } } };
      }
      if (request.url.includes("/alpha/")) return new Response("offline", { status: 404 });
      return new Response('event: complete\ndata: {"type":"complete","status":"succeeded"}\n\n', {
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    setJsonMode(true);
    const result = await runCommand(backupCommand, ["policy", "run", "project-a", "--follow"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("alpha");
    expect(JSON.parse(result.out)).toMatchObject({ runId: "beta", status: "succeeded" });
    expect(fetchStub.calls).toHaveLength(3);
  });

  it("keeps single-run follow output for older servers without runIds", async () => {
    fetchStub = stubFetch(request => request.method === "POST"
      ? { json: { data: { runId: "alpha" } } }
      : new Response('event: complete\ndata: {"type":"complete","status":"succeeded"}\n\n', {
        headers: { "Content-Type": "text/event-stream" },
      }));
    setJsonMode(true);
    const result = await runCommand(backupCommand, ["policy", "run", "project-a", "--follow"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual({ type: "complete", status: "succeeded" });
  });

  it.each([
    ["snapshot", "sha256", "SHA-256 verified"],
    ["snapshot", "size-only", "checked by size only"],
    ["snapshot", "deferred", "Checksum verification was deferred"],
    ["transition", "size-only", "checked by size only"],
    ["transition", "deferred", "Checksum verification was deferred"],
    ["snapshot", undefined, "waiting for apply confirmation"],
  ] as const)("reports prepared integrity once from %s (%s)", async (type, integrity, expected) => {
    const prepared = { status: "prepared", meta: integrity ? { integrity } : null };
    const events = type === "snapshot"
      ? [{ type, restore: prepared }]
      : [
          { type: "snapshot", restore: { status: "preparing" } },
          { type: "warning", message: "Transient advisory" },
          { type, ...prepared },
        ];
    fetchStub = stubFetch(request => request.method === "POST"
      ? { json: { data: { restoreId: "restore-a", confirmationToken: "confirmation-token" } } }
      : new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
          headers: { "Content-Type": "text/event-stream" },
        }));
    const result = await runCommand(backupCommand, ["run", "restore", "run-a", "--follow"]);
    expect(result.code).toBe(0);
    expect(result.out).toBe("");
    expect(result.err.split(expected)).toHaveLength(2);
    if (integrity !== "sha256") expect(result.err).not.toContain("SHA-256 verified");
  });

  it("stops following preparation at prepared and closes the stream", async () => {
    const cancelled = vi.fn();
    fetchStub = stubFetch(request => request.method === "POST"
      ? { json: { data: { restoreId: "restore-a", confirmationToken: "confirmation-token" } } }
      : new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: snapshot\ndata: {"type":"snapshot","restore":{"status":"preparing"}}\n\nevent: transition\ndata: {"type":"transition","status":"prepared","meta":{"integrity":"size-only"}}\n\n'));
        }, cancel: cancelled,
      }), { headers: { "Content-Type": "text/event-stream" } }));
    setJsonMode(true);
    const result = await runCommand(backupCommand, ["run", "restore", "run-a", "--follow"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain('"prepared"');
    expect(result.out).toContain('"integrity": "size-only"');
    expect(result.err).toBe("");
    expect(cancelled).toHaveBeenCalledOnce();
    expect(fetchStub.calls.map(call => call.url)).toEqual([
      "http://api.test/api/backup-runs/run-a/restore/prepare", "http://api.test/api/backup-restores/restore-a/stream",
    ]);
  });

  it("reports a pending destructive cancellation without claiming the worker stopped", async () => {
    const data = { ok: true, accepted: true, status: "applying", destructive: true, forced: false };
    fetchStub = stubFetch(() => ({ json: { data } }));
    setJsonMode(true);
    const result = await runCommand(backupCommand, ["restore", "cancel", "restore-a"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual(data);
    expect(result.err).toBe("");
  });

  it.each(["10oops", "1e2", "3.5", "-1"])("rejects --limit %s before listing runs", async value => {
    fetchStub = stubFetch(() => ({ json: { data: [] } }));
    const result = await runCommand(backupCommand, ["run", "list", "--project", "project-a", "--limit", value]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("--limit");
    expect(fetchStub.calls).toHaveLength(0);
  });
});
