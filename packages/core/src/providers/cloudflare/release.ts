import type { HostingKind } from "../accounts";

export interface CloudflareReleaseDestination {
  credentialId: string;
  kind: HostingKind;
  entrypoint?: string;
}
