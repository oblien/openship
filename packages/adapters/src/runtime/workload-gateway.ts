import type Dockerode from "dockerode";
import { gzipSync } from "node:zlib";

/** The gateway only balances transport connections. The existing Edge owns HTTP/TLS policy. */
export function workloadGatewayConfig(
  targets: readonly string[],
  ports: readonly string[],
): string {
  if (!targets.length || targets.some((name) => !/^[a-z0-9][a-z0-9-]{0,200}$/.test(name)))
    throw new Error("Invalid gateway workload identity");
  // DNS resolution allocates peer records in each listener's shared upstream zone.
  // Reserve space for both existing and replacement addresses during a reload.
  const zoneKiB = 128 * Math.ceil(targets.length / 25);
  const streams = [...new Set(ports)].map((value) => {
    const match = /^(\d+)\/(tcp|udp)$/.exec(value);
    const [, port, protocol] = match ?? [];
    if (!match || Number(port) < 1 || Number(port) > 65535) throw new Error("Invalid gateway port");
    const upstream = `replicas_${port}_${protocol}`;
    // Upstream DNS errors retry on resolver_timeout; valid only controls cached answers.
    return `upstream ${upstream} { zone ${upstream} ${zoneKiB}k; resolver_timeout 2s; ${targets.map((name) => `server ${name}:${port} resolve max_fails=1 fail_timeout=5s;`).join(" ")} }
server { listen ${port}${protocol === "udp" ? " udp reuseport" : ""}; proxy_pass ${upstream}; proxy_connect_timeout 5s; proxy_timeout 1h; proxy_next_upstream on; }`;
  });
  return `worker_processes 1; error_log /dev/stderr warn; pid /tmp/nginx.pid; events { worker_connections 4096; } stream { resolver 127.0.0.11 valid=1s ipv6=off; ${streams.join("\n")} }`;
}

/** Shared container confinement for private Swarm and single-host replica gateways. */
export function workloadGatewayContainer(
  config: string,
): Pick<Dockerode.ContainerCreateOptions, "User" | "Entrypoint" | "Cmd" | "HostConfig"> {
  // Base64 expands the configuration, so compress large listener tables before
  // passing them as one argument. Small and Swarm gateways retain their usual limits.
  const large = Buffer.byteLength(config) > 64 * 1024;
  const payload = large ? gzipSync(config) : Buffer.from(config);
  return {
    User: "101:101",
    Entrypoint: [],
    Cmd: [
      "sh",
      "-c",
      `printf %s "$1" | base64 -d${large ? " | gzip -dc" : ""} > /tmp/workload.conf && exec openresty -c /tmp/workload.conf -g 'daemon off;'`,
      "openship-gateway",
      payload.toString("base64"),
    ],
    HostConfig: {
      RestartPolicy: { Name: "unless-stopped" },
      ReadonlyRootfs: true,
      Tmpfs: { "/tmp": "rw,nosuid,nodev,noexec,size=16m" },
      CapDrop: ["ALL"],
      Sysctls: { "net.ipv4.ip_unprivileged_port_start": "0" },
      SecurityOpt: ["no-new-privileges:true"],
      // A graceful reload briefly holds the old and new listener tables in memory.
      Memory: (large ? 128 : 64) * 1024 * 1024,
      PidsLimit: 32,
      LogConfig: { Type: "json-file", Config: { "max-size": "5m", "max-file": "2" } },
    },
  };
}
