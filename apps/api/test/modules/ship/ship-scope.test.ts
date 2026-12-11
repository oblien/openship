import { describe, expect, it } from "vitest";
import {
  parseShipLogsRequest,
  parseShipTime,
  shipHasScope,
  shipGroupFor,
  shipLogSelector,
  shipScopesFromGroups,
} from "../../../src/modules/ship/ship-scope";

describe("shipScopesFromGroups", () => {
  it("maps ship-<project> to non-prod and ship-<project>-prod to prod", () => {
    expect(shipScopesFromGroups(["ship-demo", "ship-demo-prod", "ship-api-gw"])).toEqual([
      { project: "api-gw", environments: "non-prod", group: "ship-api-gw" },
      { project: "demo", environments: "non-prod", group: "ship-demo" },
      { project: "demo", environments: "prod", group: "ship-demo-prod" },
    ]);
  });

  it("ignores unrelated and malformed groups", () => {
    expect(shipScopesFromGroups(["argocd-admins", "openship-users", "ship-", "ship-Demo", "ship--x", "Ship-demo"])).toEqual([]);
  });
});

describe("shipHasScope", () => {
  const scopes = shipScopesFromGroups(["ship-demo"]);
  it("allows every non-prod environment of the project", () => {
    expect(shipHasScope(scopes, "demo", "dev")).toBe(true);
    expect(shipHasScope(scopes, "demo", "staging")).toBe(true);
  });
  it("denies prod without the prod group, and other projects", () => {
    expect(shipHasScope(scopes, "demo", "prod")).toBe(false);
    expect(shipHasScope(scopes, "other", "dev")).toBe(false);
    expect(shipHasScope(shipScopesFromGroups(["ship-demo-prod"]), "demo", "prod")).toBe(true);
    // The prod group alone does not grant non-prod.
    expect(shipHasScope(shipScopesFromGroups(["ship-demo-prod"]), "demo", "dev")).toBe(false);
  });
  it("names the group a caller needs", () => {
    expect(shipGroupFor("demo", "dev")).toBe("ship-demo");
    expect(shipGroupFor("demo", "prod")).toBe("ship-demo-prod");
  });
});

describe("shipLogSelector", () => {
  it("builds the namespace/app selector", () => {
    expect(shipLogSelector("demo", "dev", "hello")).toBe('{namespace="ship-demo-dev", app="hello"}');
  });

  it.each([
    ["demo", "dev", 'hello"} or {namespace=~".+'],
    ["demo", "dev", "hello|x"],
    ["demo", "dev", "Hello"],
    ['demo",namespace=~".*', "dev", "hello"],
    ["demo", "dev-x", "hello"], // hyphenated environments would make namespaces ambiguous
    ["demo-prod", "dev", "hello"], // collides with group ship-demo-prod
    ["demo", "dev", ""],
  ])("rejects %s/%s/%s", (project, environment, service) => {
    expect(() => shipLogSelector(project, environment, service)).toThrow();
  });
});

describe("parseShipLogsRequest", () => {
  const now = Date.parse("2026-12-11T12:00:00Z");
  const base = { project: "demo", environment: "dev", service: "hello" };

  it("defaults to the last hour, 200 lines, newest first", () => {
    const r = parseShipLogsRequest(base, now);
    expect(r.endNs).toBe(BigInt(now) * 1_000_000n);
    expect(r.endNs - r.startNs).toBe(3_600_000_000_000n);
    expect(r.limit).toBe(200);
    expect(r.direction).toBe("backward");
  });

  it("accepts since, start/end and nanosecond cursors", () => {
    expect(parseShipLogsRequest({ ...base, since: "30m" }, now).startNs).toBe(BigInt(now - 1_800_000) * 1_000_000n);
    const startNs = BigInt(Date.parse("2026-12-11T11:00:00.123Z")) * 1_000_000n + 456_789n;
    const r = parseShipLogsRequest({ ...base, start: "2026-12-11T11:00:00.123456789Z", end: "2026-12-11T11:30:00Z" }, now);
    expect(r.startNs).toBe(startNs);
    expect(r.endNs).toBe(BigInt(Date.parse("2026-12-11T11:30:00Z")) * 1_000_000n);
    expect(parseShipLogsRequest({ ...base, start: startNs.toString() }, now).startNs).toBe(startNs);
  });

  it.each([
    [{ since: "8d" }, /7 days/],
    [{ since: "1h", start: "2026-12-11T11:00:00Z" }, /either since or start/],
    [{ start: "2026-12-11T13:00:00Z" }, /empty/],
    [{ start: "2026-12-11 11:00" }, /RFC 3339/],
    [{ since: "1w" }, /duration/],
    [{ limit: "0" }, /limit/],
    [{ limit: "5001" }, /limit/],
    [{ limit: "1.5" }, /limit/],
    [{ direction: "sideways" }, /direction/],
    [{ service: "a b" }, /service/],
  ])("rejects %o", (extra, message) => {
    expect(() => parseShipLogsRequest({ ...base, ...extra }, now)).toThrow(message);
  });

  it("parses RFC 3339 offsets", () => {
    expect(parseShipTime("2026-12-11T20:00:00+08:00", "start")).toBe(BigInt(Date.parse("2026-12-11T12:00:00Z")) * 1_000_000n);
  });
});
