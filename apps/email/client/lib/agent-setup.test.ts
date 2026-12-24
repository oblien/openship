import { expect, it } from "bun:test";
import { agentSetup, clients, secureEndpoint } from "./agent-setup";

it("offers secret-free setup for the same eight MCP clients as the dashboard", () => {
  const url = "https://mail.example.test/mcp";
  expect(clients.map((c) => c.id)).toEqual([
    "claude",
    "codex",
    "cursor",
    "vscode",
    "desktop",
    "windsurf",
    "zed",
    "other",
  ]);
  for (const client of clients) {
    const setup = agentSetup(client.id, url);
    expect(setup.code).toContain(url);
    expect(setup.code).not.toMatch(/Authorization|Bearer|osm_/i);
    if (setup.install) {
      const config = new URL(setup.install).searchParams.get("config")!;
      expect(JSON.parse(atob(config))).toEqual({ url });
    }
  }
});

it("only offers secrets on a secure origin or local loopback", () => {
  for (const origin of [
    "https://mail.example.test",
    "http://localhost:3030",
    "http://127.0.0.1:3000",
    "http://[::1]",
  ])
    expect(secureEndpoint(origin)).toBe(true);
  for (const origin of [
    "",
    "http://example.test",
    "http://localhost.example.test",
    "file:///",
    "https://me@host",
    "https://host/path",
  ])
    expect(secureEndpoint(origin)).toBe(false);
});
