import { describe, expect, it } from "vitest";
import { addShipHost, isShipHost, parseShipHost, shipHostsFromValues } from "../../../src/modules/ship/ship-domain";

// ship-apps values.yaml for demo/dev/hello before hello-k3s PR #4.
const VALUES = `# Service config for demo/dev/hello. Change it through a pull request; Argo CD syncs main.
image:
  # Built by ship/build (Argo Workflows) from this repo; Image Updater updates it by PR.
  spec: localhost:5000/hello-k3s@sha256:0d6d202ce82297e74ac0d0811ca6bd30c9cd0bcbf7f8c456fa6bf01f94a5d7ff

port: 8080
replicas: 1
size: S

env: {}

domain:
  hosts: []
`;

describe("isShipHost", () => {
  it.each(["app.example.com", "hello.custom.localhost", "a-b.c-d.io", "x.y"])("accepts %s", (host) => {
    expect(isShipHost(host)).toBe(true);
  });
  it.each(["localhost", "*.example.com", "App.example.com", "1.2.3.4", "a..b", "-a.b", "a-.b", "a.b:80",
    "https://a.b", "a.b/x", "a.b.", `${"a".repeat(64)}.com`, `${"a.".repeat(127)}com`])("rejects %s", (host) => {
    expect(isShipHost(host)).toBe(false);
  });
  it("explains a rejected host", () => {
    expect(() => parseShipHost("https://a.b")).toThrow(/lowercase DNS name/);
  });
});

describe("addShipHost", () => {
  it("adds to an empty list exactly like the hand-made change (block list, comments kept)", () => {
    const { content, hosts, changed } = addShipHost(VALUES, "hello.custom.localhost");
    expect(changed).toBe(true);
    expect(hosts).toEqual(["hello.custom.localhost"]);
    expect(content).toBe(VALUES.replace("  hosts: []\n", "  hosts:\n    - hello.custom.localhost\n"));
  });

  it("appends to an existing list and never folds long values", () => {
    const once = addShipHost(VALUES, "a.example.com").content;
    const twice = addShipHost(once, "b.example.com");
    expect(twice.hosts).toEqual(["a.example.com", "b.example.com"]);
    expect(twice.content).toContain("    - a.example.com\n    - b.example.com\n");
    expect(twice.content).toContain("  spec: localhost:5000/hello-k3s@sha256:0d6d202ce82297e74ac0d0811ca6bd30c9cd0bcbf7f8c456fa6bf01f94a5d7ff\n");
  });

  it("is a no-op for a host already present", () => {
    const once = addShipHost(VALUES, "a.example.com").content;
    expect(addShipHost(once, "a.example.com")).toEqual({ content: once, hosts: ["a.example.com"], changed: false });
  });

  it("creates domain.hosts when missing", () => {
    const { content, hosts } = addShipHost("port: 8080\n", "a.example.com");
    expect(hosts).toEqual(["a.example.com"]);
    expect(shipHostsFromValues(content)).toEqual(["a.example.com"]);
  });

  it.each([
    ["port: [8080\n", /not valid YAML/],
    ["- a\n- b\n", /must be a mapping/],
    ["domain: x\n", /domain in values.yaml must be a mapping/],
    ["domain:\n  hosts: a.example.com\n", /must be a list/],
  ])("refuses malformed values (%j)", (text, message) => {
    expect(() => addShipHost(text, "a.example.com")).toThrow(message);
  });
});
