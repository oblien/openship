import { ensureDaemonBinary } from "mindwire";

// The SDK's default URL points at the private source repository.
export const MINDWIRE_PUBLIC_RELEASES = "https://github.com/oblien/mindwire-dist/releases/download";

export function remoteDaemonBinary(platform: "linux" | "darwin", arch: "x64" | "arm64") {
  return ensureDaemonBinary({
    platform,
    arch,
    exactVersion: true,
    releaseBaseUrl: process.env.MINDWIRE_RELEASE_BASE_URL || MINDWIRE_PUBLIC_RELEASES,
    fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(60_000) }),
  });
}
