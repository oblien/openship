import { Hono } from "hono";
import { mailMcpRoutes } from "../../src/mail/mcp";

export const mcpApp = new Hono().route("/mcp", mailMcpRoutes);
export const mcpRequest = (
  token: string,
  method: string,
  params = {},
  extra: Record<string, string> = {},
  origin = "",
) =>
  mcpApp.request(origin + "/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...extra,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

export const callTool = async (token: string, name: string, args: object = {}, origin?: string) => {
  const response = await mcpRequest(token, "tools/call", { name, arguments: args }, {}, origin);
  if (!response.ok) throw new Error("MCP request failed with HTTP " + response.status);
  const { result } = await response.json();
  return result;
};

export const toolCaller =
  (token: string, origin?: string) =>
  async (name: string, args: object = {}) => {
    const result = await callTool(token, name, args, origin);
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
