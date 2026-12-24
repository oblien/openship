import { ensureDaemonBinary } from "mindwire";

export function remoteDaemonBinary(platform: "linux" | "darwin", arch: "x64" | "arm64") {
  return ensureDaemonBinary({
    platform,
    arch,
    exactVersion: true,
    fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(60_000) }),
  });
}
