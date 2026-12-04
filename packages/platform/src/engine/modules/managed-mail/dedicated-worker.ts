import { AppError } from "@repo/core";
import { z } from "zod";

const worker = z
  .object({
    origin: z.url().refine((value) => {
      const url = new URL(value);
      return url.protocol === "https:" && url.origin === value;
    }),
    token: z.string().min(1),
    sshPublicKey: z.string().regex(/^ssh-ed25519 [A-Za-z0-9+/=]+(?: [^\r\n]+)?$/).optional(),
  })
  .strict();
// Keep the existing flat operator configuration compatible. A worker alone
// uses customer-managed DNS. A partially configured DNS provider is invalid.
const operatorFleet = worker.extend({
  domain: z.hostname(),
  dnsProvider: z.enum(["cloudflare", "digitalocean"]),
  dnsToken: z.string().min(1),
  zoneId: z.string().min(1),
  provisionTechnicalDomains: z.boolean().optional(),
  webmailIngressIPv4: z.ipv4().optional(),
}).transform(({ domain, dnsProvider, dnsToken, zoneId, provisionTechnicalDomains, ...settings }) => ({
  ...settings, dns: { domain, provider: dnsProvider, token: dnsToken, zoneId, provisionTechnicalDomains },
}));
const config = z.union([operatorFleet, worker.transform(settings => ({ ...settings, dns: null }))]);
export type DedicatedMailFleet = z.infer<typeof config>;

export function parseDedicatedMailFleet(value?: string) {
  if (!value) return null;
  try {
    return config.parse(JSON.parse(value));
  } catch {
    throw new AppError("Dedicated mail fleet configuration is invalid.", 503);
  }
}

const serverRecord = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  name: z.string().nullable(),
  sshHost: z.string().nullable(),
  sshUser: z.string().nullable(),
  sshPort: z.number().optional(),
  sshAuthMethod: z.string().nullable().optional(),
  sshJumpHost: z.string().nullable(),
});

async function workerServers(fleet: DedicatedMailFleet, body?: object, id?: string) {
  const result = await fetch(new URL("/api/system/servers" + (id ? "/" + encodeURIComponent(id) : ""), fleet.origin), {
    method: id ? "PATCH" : body ? "POST" : "GET",
    redirect: "error",
    signal: AbortSignal.timeout(45_000),
    headers: { authorization: "Bearer " + fleet.token, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  if (result.status === 401 || result.status === 403)
    throw new AppError("The mail worker denied VM registration.", 503, "MAIL_WORKER_ACCESS_DENIED");
  if (!result.ok)
    throw new AppError("Could not register the dedicated VM with the mail worker.", 502);
  return result.json() as Promise<unknown>;
}

export async function listDedicatedWorkerServers(fleet: DedicatedMailFleet) {
  return z.array(serverRecord).parse(await workerServers(fleet));
}

/** The provider delegates password access to one VM. The worker verifies its gateway
 * before accepting the password and pins the same key on subsequent connections. */
export async function connectDedicatedWorkerServer(
  fleet: DedicatedMailFleet,
  name: string,
  vmId: string,
  ticket: { delegated: boolean; expires_at: string; ssh: { host: string; port: number; username: string; password: string; host_key_fingerprint: string } },
  existingId?: string,
) {
  const { ssh } = ticket;
  const expires = Date.parse(ticket.expires_at);
  if (!ticket.delegated || !Number.isFinite(expires) || expires < Date.now() + 120_000 ||
      !ssh || ssh.username !== vmId || !z.hostname().safeParse(ssh.host).success ||
      !Number.isInteger(ssh.port) || ssh.port < 1 || ssh.port > 65535 ||
      !ssh.password || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(ssh.host_key_fingerprint))
    throw new AppError("The provider did not issue an SSH connection for the dedicated VM.", 503);

  const matches = (server: z.infer<typeof serverRecord>) =>
    server.name === name && server.sshHost === ssh.host && server.sshUser === vmId &&
    server.sshPort === ssh.port && !server.sshJumpHost && server.sshAuthMethod === "password";
  const body = { name, sshHost: ssh.host, sshPort: ssh.port, sshUser: vmId, sshAuthMethod: "password",
    sshPassword: ssh.password, sshHostFingerprint: ssh.host_key_fingerprint };
  const saved = serverRecord.parse(await workerServers(fleet, body, existingId));
  if (!matches(saved) || (existingId && saved.id !== existingId))
    throw new AppError("The worker did not confirm the dedicated VM connection.", 409);
  return { id: saved.id, expiresAt: new Date(expires).toISOString() };
}
