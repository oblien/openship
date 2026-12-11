import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/config", () => ({
  getApiUrl: () => "http://api.test",
  getToken: () => "tok-123",
  getActiveContext: () => "default",
}));

import { shipCommand } from "../../src/commands/ship";
import { stubFetch, type FetchStub } from "../helpers/harness";

let fetchStub: FetchStub;
let out: string[];
const run = (...args: string[]) => shipCommand.parseAsync(["domain", ...args], { from: "user" });

beforeEach(() => {
  out = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => { out.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  fetchStub?.restore();
  vi.restoreAllMocks();
});

describe("openship ship domain", () => {
  it("add posts the names and host, and prints the pull request URL", async () => {
    fetchStub = stubFetch(() => ({
      status: 201,
      json: {
        project: "demo", environment: "dev", service: "hello", file: "ship/apps/demo/dev/hello/values.yaml", branch: "main",
        hosts: ["a.example.com", "hello.example.com"], host: "hello.example.com",
        changeBranch: "openship/changes/ship-domain-x", commitSha: "b".repeat(40), pullRequestUrl: "https://github.com/acme/ship-apps/pull/9",
      },
    }));
    await run("add", "hello", "Hello.Example.com", "--env", "dev", "--project", "demo");
    expect(fetchStub.calls).toHaveLength(1);
    expect(fetchStub.calls[0].method).toBe("POST");
    expect(new URL(fetchStub.calls[0].url).pathname).toBe("/api/ship/domains");
    expect(fetchStub.calls[0].body).toEqual({ project: "demo", environment: "dev", service: "hello", host: "hello.example.com" });
    expect(out.join("")).toBe("https://github.com/acme/ship-apps/pull/9\n");
  });

  it("list prints one host per line", async () => {
    fetchStub = stubFetch(() => ({
      json: { project: "demo", environment: "dev", service: "hello", file: "f", branch: "main", hosts: ["a.example.com", "b.example.com"] },
    }));
    await run("list", "hello", "--env", "dev", "--project", "demo");
    expect(Object.fromEntries(new URL(fetchStub.calls[0].url).searchParams)).toEqual({ project: "demo", environment: "dev", service: "hello" });
    expect(out.join("")).toBe("a.example.com\nb.example.com\n");
  });

  it("rejects a URL instead of a hostname before calling the API", async () => {
    fetchStub = stubFetch(() => ({ json: {} }));
    const domain = shipCommand.commands.find((c) => c.name() === "domain")!;
    const add = domain.commands.find((c) => c.name() === "add")!;
    add.exitOverride();
    await expect(run("add", "hello", "https://x.example.com", "--env", "dev", "--project", "demo")).rejects.toThrow(/not a hostname/);
    expect(fetchStub.calls).toHaveLength(0);
  });
});
