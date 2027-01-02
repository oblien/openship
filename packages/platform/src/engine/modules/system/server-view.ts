import type { CloudWorkspaceSummary, ServerGpu } from "@repo/contracts";
import { effectiveGpu, type ComputeProvider, type HostCapacity } from "@repo/core";
import { repos, type Server } from "@repo/db";
import { env } from "../../config";
import { countryForIp } from "../../lib/geo-ip";

/**
 * GPU annotation for a server row. `capacity` is the daemon probe (`null` when it could not be read),
 * the row's `gpuOverride` is the manual mark. Pure, so the "manual wins in both directions" rule is
 * testable without a daemon.
 */
export function serverGpu(
  override: "yes" | "no" | null | undefined,
  capacity: HostCapacity | null,
): ServerGpu {
  const probed = !!capacity && capacity.source !== "unknown";
  const eff = effectiveGpu(probed ? capacity : null, override ?? null);
  const seen = probed ? effectiveGpu(capacity, null) : null;
  const detected = seen?.hasGpu ?? false;
  return {
    available: eff.hasGpu,
    detected,
    // The probed card count is a fact about the machine; a manual "no" hides the card from
    // scheduling but must not erase how many the daemon reported.
    count: eff.count ?? seen?.count ?? null,
    override: override ?? null,
    probed,
  };
}

export function attachedProviderAccount(server: Pick<Server, "oblienCredentialId" | "sourceMachine">) {
  if (server.oblienCredentialId) return { provider: "oblien" as const, credentialId: server.oblienCredentialId };
  if (server.sourceMachine) return { provider: server.sourceMachine.provider, credentialId: server.sourceMachine.credentialId };
}

/** Public shape - what the controller returns to clients (no SSH secrets). */
export function serializeServer(
  s: Awaited<ReturnType<typeof repos.server.get>>,
  cloud: CloudWorkspaceSummary | null = null,
  capacity: HostCapacity | null = null,
  destination?: { id: string; provider: ComputeProvider; credentialId: string | null },
) {
  if (!s) return null;
  return {
    id: s.id,
    source: "local" as const,
    purpose: s.purpose,
    name: s.name,
    // The auto-registered host row (VPS / server-host mode). The dashboard
    // badges it "This Server" and hides SSH-credential fields for it.
    isLocal: s.isLocal,
    sshHost: s.sshHost,
    sshPort: s.sshPort,
    sshUser: s.sshUser,
    sshAuthMethod: s.sshAuthMethod,
    sshKeyPath: s.sshKeyPath,
    // Never return the key material itself — only whether one is stored, so the
    // edit form can offer "a key is stored; leave blank to keep it" (same idea as
    // the password field, which is simply absent from this shape).
    hasStoredKeyMaterial: !!s.sshPrivateKey,
    sshJumpHost: s.sshJumpHost,
    sshTransport: s.sshTransport ?? "direct",
    sshArgs: s.sshArgs,
    createdAt: s.createdAt.toISOString(),
    // ISO country for the row's flag; null for hostnames/private IPs or until
    // the geo DB is warmed (callers prime it via primeGeo before serializing).
    country: s.sshHost ? countryForIp(s.sshHost) : null,
    cloudResource: destination?.credentialId ? { provider: destination.provider, credentialId: destination.credentialId, destinationId: destination.id }
      : attachedProviderAccount(s),
    connection: s.oblienCredentialId ? "oblien" as const : s.workspaceId ? "cloud" as const : s.isLocal ? "local" as const : "ssh" as const,
    ...(s.oblienCredentialId && s.oblienVmId && !s.workspaceId && s.purpose === "deployment" ? { providerConsole: { vmId: s.oblienVmId } } : {}),
    managed: cloud,
    // Managed (cloud) servers have no GPU model; everything else gets the annotation.
    ...(cloud || s.workspaceId || s.purpose === "build_only" ? {} : { gpu: serverGpu(s.gpuOverride, capacity) }),
    // Remote deployment and dedicated build servers build in managed BuildKit workers; the local row builds
    // through the host daemon's native cache, so a budget there would have no effect.
    ...(supportsBuildCacheBudget(s) ? { buildCacheBudgetBytes: s.buildCacheBudgetBytes ?? null } : {}),
    terminalSessionLimit: cloud || s.oblienCredentialId ? 1 : env.TERMINAL_MAX_SESSIONS_PER_USER,
    capabilities: {
      monitor: s.purpose === "deployment",
      terminal: s.purpose === "deployment",
      exec: s.purpose === "deployment",
      hostConfiguration: !s.oblienCredentialId && !s.workspaceId && s.purpose === "deployment",
      ssh: !s.oblienCredentialId && !s.workspaceId && !s.isLocal && s.purpose === "deployment",
      networkSettings: !!cloud,
    },
  };
}

/** Servers whose builds use managed BuildKit caches, so a per-server budget applies. */
export function supportsBuildCacheBudget(
  s: Pick<NonNullable<Awaited<ReturnType<typeof repos.server.get>>>, "isLocal" | "workspaceId" | "purpose"> & { oblienCredentialId?: string | null },
): boolean {
  return !s.oblienCredentialId && !s.isLocal && !s.workspaceId && (s.purpose === "deployment" || s.purpose === "build_only");
}
