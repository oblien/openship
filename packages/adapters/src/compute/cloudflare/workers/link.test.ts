import { expect, it } from "vitest";
import { checkLinkedUpload } from "./link";

it("inherits only approved pre-link secrets and drops removed project secrets", () => {
  const body = new FormData();
  body.set("metadata", JSON.stringify({ main_module: "index.js", bindings: [] }));
  const live = {
    name: "web", version: "v", fingerprint: "f", customDomains: [], domains: [], schedules: [], queues: [],
    blocked: [], workersDev: true, previews: false,
    bindings: ["ORIGINAL", "REMOVED"].map(name => ({ name, type: "secret_text" })),
  };
  checkLinkedUpload(body, live, false, ["ORIGINAL"]);
  const metadata = JSON.parse(String(body.get("metadata")));
  expect(metadata.keep_bindings).toBeUndefined();
  expect(metadata.bindings).toEqual([{ type: "inherit", name: "ORIGINAL" }]);
  expect(() => checkLinkedUpload(body, live, false, ["MISSING"])).toThrow(/missing/);
});
