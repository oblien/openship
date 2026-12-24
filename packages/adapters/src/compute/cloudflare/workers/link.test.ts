import { expect, it } from "vitest";
import { checkLinkedUpload } from "./link";

it("inherits only approved pre-link secrets and drops removed project secrets", () => {
  const body = new FormData();
  body.set("metadata", JSON.stringify({ main_module: "index.js", bindings: [] }));
  const live = {
    name: "web",
    version: "v",
    fingerprint: "f",
    customDomains: [],
    domains: [],
    schedules: [],
    queues: [],
    blocked: [],
    workersDev: true,
    previews: false,
    bindings: ["ORIGINAL", "REMOVED"].map((name) => ({ name, type: "secret_text" })),
  };
  checkLinkedUpload(body, live, false, ["ORIGINAL"]);
  const metadata = JSON.parse(String(body.get("metadata")));
  expect(metadata.keep_bindings).toBeUndefined();
  expect(metadata.bindings).toEqual([{ type: "inherit", name: "ORIGINAL" }]);
  expect(() => checkLinkedUpload(body, live, false, ["MISSING"])).toThrow(/missing/);
});

it("requires the chosen runtime action and keeps other inherited secrets", () => {
  const live = {
    name: "web",
    version: "v",
    fingerprint: "f",
    customDomains: [],
    domains: [],
    schedules: [],
    queues: [],
    blocked: [],
    workersDev: true,
    previews: false,
    bindings: ["KEEP", "MOVE", "OLD"].map((name) => ({ name, type: "secret_text" })),
  };
  const actions = [
    { name: "MOVE", action: "manage" },
    { name: "OLD", action: "remove" },
  ] as const;
  const upload = (...names: string[]) => {
    const body = new FormData();
    body.set(
      "metadata",
      JSON.stringify({
        main_module: "app.js",
        bindings: names.map((name) => ({ name, type: "secret_text" })),
      }),
    );
    checkLinkedUpload(body, live, false, ["KEEP"], [...actions]);
    return JSON.parse(String(body.get("metadata"))).bindings;
  };
  expect(() => upload()).toThrow(/runtime secret/);
  expect(() => upload("MOVE", "OLD")).toThrow(/retiring/);
  expect(upload("MOVE")).toEqual([
    { name: "MOVE", type: "secret_text" },
    { name: "KEEP", type: "inherit" },
  ]);
});
