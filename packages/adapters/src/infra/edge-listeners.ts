import { isIPv4 } from "node:net";
import { shellQuote } from "@repo/core";
import type { ExecOnly } from "../types";
import { ACME_HTTP01_PORT, EDGE_HOST_PATHS, OPENRESTY_DEFAULT_PATHS, OPENRESTY_MGMT_PORT } from "./openresty-lua";
import { edgeIpv6Include } from "./edge-ipv6";

export const EDGE_LISTENER_FILE = "_openship-listeners.txt";
export type EdgeListeners = Readonly<{ http: string; https: string; active?: boolean }>;
export const DEFAULT_EDGE_PORTS = [80, 443] as const;

export function listenerPort(endpoint: string) {
  return Number(endpoint.split(":")[1]);
}

/** Only an operator on the target can configure listeners. Never accept project
 * settings, hostnames, proxy directives or shell fragments here. */
export function parseEdgeListeners(raw: string): EdgeListeners {
  const endpoints = raw.replace(/\n$/, "").split(" ");
  if (raw.length > 64 || !/^[0-9.: ]+$/.test(endpoints.join(" ")) || endpoints.length !== 2 || !endpoints.every(endpoint => {
    const [ip, port] = endpoint.split(":");
    return ip && isIPv4(ip) && port && /^[1-9]\d{0,4}$/.test(port) && endpoint === `${ip}:${port}` &&
      Number(port) <= 65535 && ![ACME_HTTP01_PORT, OPENRESTY_MGMT_PORT].includes(Number(port));
  }) || listenerPort(endpoints[0]!) === listenerPort(endpoints[1]!))
    throw new Error(`Set ${EDGE_LISTENER_FILE} to two IPv4:port endpoints with distinct HTTP and HTTPS ports.`);
  return { http: endpoints[0]!, https: endpoints[1]! };
}

export async function readEdgeListeners(
  executor: ExecOnly,
  sitesDir: string = EDGE_HOST_PATHS.sitesDir,
): Promise<EdgeListeners | undefined> {
  // Empty output means absent. A second copy kept on the mount by the edge
  // protects a repair from accidentally falling back to public defaults.
  const result = await executor.exec(
    `dir=${shellQuote(sitesDir)}
file="$dir/${EDGE_LISTENER_FILE}"
listener_state=bind
if [ -d "$dir" ] && [ ! -x "$dir" ]; then exit 1; fi
if [ -e "$file.active" ] || [ -L "$file.active" ]; then
  [ -f "$file.active" ] && [ ! -L "$file.active" ] && [ -f "$file" ] && [ ! -L "$file" ] &&
    cmp -s "$file.active" "$file" || exit 1
  listener_state=active
fi
if [ -e "$file" ] || [ -L "$file" ]; then
  [ -f "$file" ] && [ ! -L "$file" ] && printf '%s ' "$listener_state" && head -c 128 "$file"
fi`,
    { timeout: 5_000 },
  );
  if (!result) return;
  if (result.startsWith("active ")) return { ...parseEdgeListeners(result.slice(7)), active: true };
  if (!result.startsWith("bind ")) throw new Error(`Cannot read ${EDGE_LISTENER_FILE} safely.`);
  return parseEdgeListeners(result.slice(5));
}

/** Only a configured edge has these snippets. A missing include fails nginx -t. */
export function bindEdgeVhost(content: string) {
  const bound = content
    .replaceAll(`    listen 80;\n    ${edgeIpv6Include("http")}`, "    include openship-bind/http.inc;")
    .replaceAll(`    listen 443 ssl;\n    ${edgeIpv6Include("https")}`, "    include openship-bind/https.inc;");
  if (/^\s*listen\s/m.test(bound))
    throw new Error("Unsupported edge listener in a custom-bound site.");
  return bound;
}

/** Check the two exact sockets without issuing requests to arbitrary IPs.
 * Linux exposes IPv4 addresses in host byte order in /proc/net/tcp. */
export function edgeHealthCommand(listeners?: EdgeListeners) {
  if (!listeners) return "curl -sS --max-time 2 -o /dev/null http://127.0.0.1:80/";
  const endpoints = parseEdgeListeners(`${listeners.http} ${listeners.https}`);
  return (["http", "https"] as const).map(kind => {
    const endpoint = endpoints[kind];
    const [ip, port] = endpoint.split(":");
    const bytes = ip!.split(".").map(n => Number(n).toString(16).padStart(2, "0"));
    const address = bytes.reverse().join("").toUpperCase();
    const socket = `${address}:${Number(port).toString(16).toUpperCase().padStart(4, "0")}`;
    const snippet = `${OPENRESTY_DEFAULT_PATHS.confDir}/openship-bind/${kind}.inc`;
    return `grep -Fxq "listen ${endpoint}${kind === "https" ? " ssl" : ""};" ${snippet} && ` +
      `grep -Eq "[[:space:]]${socket}[[:space:]]+[0-9A-F:]+[[:space:]]+0A[[:space:]]" /proc/net/tcp`;
  }).join(" && ");
}
