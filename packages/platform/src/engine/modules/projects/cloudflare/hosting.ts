import {
  AppError,
  cloudflareDnsEnabled,
  projectDomainCapabilities,
  type ManagedDestination,
} from "@repo/core";

export function cloudflareHosting(
  destination: Extract<ManagedDestination, { provider: "cloudflare" }>,
) {
  return {
    dns: "provider" as const,
    customDomains: (providerUrl: string) =>
      projectDomainCapabilities({ cloudflareRelease: destination, providerUrl }).customDomains,
    compose: undefined,
    setup: undefined,
    assertDomainWrite(fields: Record<string, string>, certificateRef?: string) {
      if (!cloudflareDnsEnabled(fields) || certificateRef)
        throw new AppError(
          "Enable DNS on the Workers account. Cloudflare manages the certificate.",
          409,
          "WORKER_DOMAIN_ACCESS",
        );
    },
  };
}
