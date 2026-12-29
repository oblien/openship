import {
  mailPermissions as permissions,
  mailToolLabels,
  type MailScope as Scope,
} from "../../server/src/lib/mail-permissions";

export const clients = [
  { id: "claude", name: "Claude Code", icon: "claude" },
  { id: "codex", name: "Codex", icon: "openai" },
  { id: "cursor", name: "Cursor", icon: "cursor" },
  { id: "vscode", name: "VS Code", icon: "copilot" },
  { id: "desktop", name: "Claude Desktop", icon: "claude" },
  { id: "windsurf", name: "Windsurf", icon: "windsurf" },
  { id: "zed", name: "Zed", icon: "zed" },
  { id: "other", name: "Other", icon: "mcp" },
] as const;
export type Client = (typeof clients)[number]["id"];
export { permissions, mailToolLabels, type Scope };

export function hasFullMailboxAccess(scopes: readonly string[]) {
  return permissions.every(({ scope }) => scopes.includes(scope));
}

export function sendingSummary(scopes: readonly string[]) {
  if (hasFullMailboxAccess(scopes)) return "Full mailbox access · Can send without approval";
  if (scopes.includes("mail:newsletter-send"))
    return scopes.includes("mail:send-direct")
      ? "Can send email and newsletters without approval"
      : "Can send newsletters without approval";
  if (scopes.includes("mail:send-direct")) return "Can send without approval";
  if (scopes.includes("mail:send")) return "You approve each send in Scheduled";
  return "Sending is off";
}

export function secureEndpoint(origin: string) {
  if (!URL.canParse(origin)) return false;
  const url = new URL(origin);
  if (url.origin !== origin) return false;
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  );
}

export function agentSetup(id: Client, url: string) {
  const json = (value: object) => JSON.stringify(value, null, 2);
  switch (id) {
    case "claude":
      return {
        hint: "Run in your terminal, then open /mcp in Claude Code to sign in.",
        code: "claude mcp add --transport http openship_mail " + url,
      };
    case "codex":
      return {
        hint: "Run both commands in your terminal to connect Codex.",
        code: "codex mcp add openship_mail --url " + url + "\ncodex mcp login openship_mail",
      };
    case "vscode":
      return {
        hint: "Run in your terminal, then start the server in VS Code.",
        code:
          "code --add-mcp '" + JSON.stringify({ name: "openship_mail", type: "http", url }) + "'",
      };
    case "desktop":
      return {
        hint: "In Settings → Connectors, add a custom connector and paste this server URL.",
        code: url,
      };
    case "cursor":
      return {
        hint: "Add to ~/.cursor/mcp.json or install directly.",
        code: json({ mcpServers: { openship_mail: { url } } }),
        install:
          "cursor://anysphere.cursor-deeplink/mcp/install?name=openship_mail&config=" +
          encodeURIComponent(btoa(JSON.stringify({ url }))),
      };
    case "windsurf":
      return {
        hint: "Add to ~/.codeium/windsurf/mcp_config.json.",
        code: json({ mcpServers: { openship_mail: { serverUrl: url } } }),
      };
    case "zed":
      return {
        hint: "Add to your Zed settings.json.",
        code: json({ context_servers: { openship_mail: { url } } }),
      };
    case "other":
      return {
        hint: "Use this configuration with a Streamable HTTP client that supports browser sign-in.",
        code: json({ mcpServers: { openship_mail: { url } } }),
      };
  }
}
