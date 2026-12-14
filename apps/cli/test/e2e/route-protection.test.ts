import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../src/lib/config", () => ({
  getApiUrl: () => "https://controller.example.test",
  getToken: () => "opsh_pat_fixture",
}));
import { projectRoutingCommand } from "../../src/commands/project-management";
import { setJsonMode } from "../../src/lib/output";
import { runCommand, stubFetch, type FetchStub } from "../helpers/harness";

let fetchStub: FetchStub;
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "openship-route-cli-"));
  setJsonMode(true);
  fetchStub = stubFetch(() => ({
    json: { data: { hostname: "private.test", enabled: true, status: "pending" } },
  }));
});
afterEach(() => {
  fetchStub.restore();
  setJsonMode(false);
  rmSync(directory, { recursive: true, force: true });
});

it("reads a password without losing spaces or echoing it and preserves pending edge status", async () => {
  const password = "  keep these password spaces  ";
  const file = join(directory, "password");
  writeFileSync(file, password + "\n", { mode: 0o600 });
  const result = await runCommand(projectRoutingCommand, [
    "protection",
    "protect",
    "proj_one",
    "private.test",
    "--password-file",
    file,
  ]);
  expect(result.code, result.err).toBe(0);
  expect(fetchStub.calls).toHaveLength(1);
  expect(fetchStub.calls[0]).toMatchObject({
    method: "PUT",
    url: "https://controller.example.test/api/projects/proj_one/route-protection",
    body: { hostname: "private.test", action: "protect", password },
  });
  expect(JSON.parse(result.out)).toMatchObject({ status: "pending" });
  expect(result.out + result.err).not.toContain(password);
});

it("requires confirmation before making a route public in automation", async () => {
  const args = ["protection", "unlock", "proj_one", "private.test"];
  expect((await runCommand(projectRoutingCommand, args)).code).toBe(1);
  expect(fetchStub.calls).toEqual([]);
  expect((await runCommand(projectRoutingCommand, [...args, "--yes"])).code).toBe(0);
  expect(fetchStub.calls[0].body).toEqual({ hostname: "private.test", action: "unlock" });
});

const API = "https://controller.example.test/api";

it.each([
  { json: false, status: "failed", code: 1 },
  { json: true, status: "failed", code: 1 },
  { json: false, status: "completed", code: 0 },
  { json: true, status: "completed", code: 0 },
])(
  "follows one $status routing retry in JSON=$json and exits $code",
  async ({ json, status, code }) => {
    setJsonMode(json);
    const data = { type: "complete", status };
    fetchStub = stubFetch(() => ({
      text: `event: complete\ndata: ${JSON.stringify(data)}\n\n`,
      headers: { "Content-Type": "text/event-stream" },
    }));
    const result = await runCommand(projectRoutingCommand, ["retry", "proj_one", "--follow"]);
    expect(result.code, result.err).toBe(code);
    expect(fetchStub.calls).toHaveLength(1);
    expect(fetchStub.calls[0]).toMatchObject({
      method: "POST",
      url: `${API}/projects/proj_one/routing/retry/stream`,
    });
    if (json) expect(JSON.parse(result.out)).toEqual({ event: "complete", data });
    else expect(result.out).toBe(`complete: ${JSON.stringify(data)}\n`);
    if (code === 1) expect(result.err).toContain("did not complete successfully");
    else expect(result.err).not.toContain("did not complete successfully");
  },
);

it.each([false, true])(
  "does not treat a dropped routing retry as success (json=%s)",
  async (json) => {
    setJsonMode(json);
    const data = { type: "log", message: "Applying routes" };
    fetchStub = stubFetch(() => ({
      text: `event: log\ndata: ${JSON.stringify(data)}\n\n`,
      headers: { "Content-Type": "text/event-stream" },
    }));
    const result = await runCommand(projectRoutingCommand, ["retry", "proj_one", "--follow"]);
    expect(result.code, result.err).toBe(1);
    expect(fetchStub.calls).toHaveLength(1);
    expect(fetchStub.calls[0].url).toBe(`${API}/projects/proj_one/routing/retry/stream`);
    expect(result.err).toContain("before completion was confirmed");
    if (json) expect(JSON.parse(result.out)).toEqual({ event: "log", data });
    else expect(result.out).toBe(`log: ${JSON.stringify(data)}\n`);
  },
);
