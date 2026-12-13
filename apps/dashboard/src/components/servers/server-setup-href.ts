/** Continue standard component setup for any registered server. */
export const serverSetupHref = (serverId: string) =>
  "/servers/new?" + new URLSearchParams({ setup: serverId });
