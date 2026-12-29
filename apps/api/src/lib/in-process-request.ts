/** Dispatch through the shared router after it has finished initializing. */
export async function inProcessRequest(request: Request): Promise<Response> {
  const { app } = await import("../app");
  // Internal MCP and assistant requests have no HTTP transport to add Host.
  // Supply it here only, never as a fallback on the network listener.
  if (!request.headers.has("host")) {
    const { env } = await import("@repo/platform/engine/config/env");
    if (env.DEPLOY_MODE === "desktop" || env.OPENSHIP_ALLOW_ZERO_AUTH) {
      request.headers.set("host", "127.0.0.1");
    }
  }
  return app.fetch(request);
}
