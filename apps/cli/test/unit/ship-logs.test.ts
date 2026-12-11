import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/config", () => ({
  getApiUrl: () => "http://api.test",
  getToken: () => "tok-123",
  getActiveContext: () => "default",
}));

import { shipCommand } from "../../src/commands/ship";
import { CommandExit } from "../../src/lib/command-exit";
import { stubFetch, type FetchStub } from "../helpers/harness";

let fetchStub: FetchStub;
let out: string[];
const line = (ts: string, text: string, pod = "hello-a") => ({
  ts, time: new Date(Number(BigInt(ts) / 1_000_000n)).toISOString(), pod, container: "app", line: text,
});
const page = (lines: ReturnType<typeof line>[], extra: Record<string, unknown> = {}) => ({
  project: "demo", environment: "dev", service: "hello", query: '{namespace="ship-demo-dev", app="hello"}',
  start: "2026-12-11T11:00:00.000Z", end: "2026-12-11T12:00:00.000Z", lines, truncated: false, ...extra,
});
const run = (...args: string[]) => shipCommand.parseAsync(["logs", ...args], { from: "user" });
const params = (i: number) => new URL(fetchStub.calls[i].url).searchParams;

beforeEach(() => {
  out = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => { out.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  fetchStub?.restore();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("openship ship logs", () => {
  it("sends only names, window and limit, and prints the lines", async () => {
    fetchStub = stubFetch(() => ({ json: page([line("1796990400000000001", "first"), line("1796990400000000002", "second\n")]) }));
    await run("hello", "--env", "dev", "--project", "demo", "--since", "6h", "-n", "50");
    expect(fetchStub.calls).toHaveLength(1);
    const url = new URL(fetchStub.calls[0].url);
    expect(url.pathname).toBe("/api/ship/logs");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      project: "demo", environment: "dev", service: "hello", since: "6h", limit: "50",
    });
    expect(out.join("")).toMatch(/hello-a first\n.*hello-a second\n$/s);
  });

  it("uses the only readable project when --project is omitted", async () => {
    fetchStub = stubFetch((req) => req.url.includes("/ship/access")
      ? { json: { subject: "s", scopes: [{ project: "demo", environments: "non-prod", group: "ship-demo" }, { project: "demo", environments: "prod", group: "ship-demo-prod" }] } }
      : { json: page([]) });
    await run("hello", "--env", "dev", "--raw");
    expect(params(1).get("project")).toBe("demo");
  });

  it("asks for --project when several are readable", async () => {
    fetchStub = stubFetch(() => ({ json: { subject: "s", scopes: [
      { project: "demo", environments: "non-prod", group: "ship-demo" },
      { project: "billing", environments: "non-prod", group: "ship-billing" },
    ] } }));
    await expect(run("hello", "--env", "dev")).rejects.toBeInstanceOf(CommandExit);
    expect(fetchStub.calls).toHaveLength(1);
  });

  it("follows: re-reads a lookback window, prints each line once, stops on a 4xx", async () => {
    vi.useFakeTimers();
    let n = 0;
    fetchStub = stubFetch(() => {
      n++;
      if (n === 1) return { json: page([line("1796990400000000001", "a")]) };
      if (n === 2) return { json: page([line("1796990400000000001", "a"), line("1796990401000000000", "b")]) };
      return { status: 403, json: { error: "No Ship access" } };
    });
    const done = run("hello", "--env", "dev", "--project", "demo", "-f", "--raw").catch((e) => e);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await done).toBeInstanceOf(CommandExit);
    expect(out.join("")).toBe("a\nb\n");
    // Polls go forward from (newest line seen, or the window end - lookback).
    expect(params(1).get("direction")).toBe("forward");
    expect(params(1).get("since")).toBeNull();
    expect(BigInt(params(1).get("start")!)).toBe(1796990400000000001n - 15_000_000_000n);
    expect(BigInt(params(2).get("start")!)).toBe(1796990401000000000n - 15_000_000_000n);
  });
});
