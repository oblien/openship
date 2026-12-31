import { PLATFORM_LOCAL_PART } from "../mail/mail-domain";
import { TtlCache } from "../../../state/cache";
import { CUSTOMER_WEBMAIL_PROJECT_HEADER, MAIL_DEDICATED_VM_HEADER, MAIL_SERVICE_HEADER, MAIL_TENANT_TOKEN_PREFIX } from "@repo/contracts/managed-mail";
import { createHash } from "node:crypto";
import { diagnostics } from "@repo/core/diagnostics";
import { AppError } from "@repo/core";
import { isWebmailOnMailServer, type MailSetupStatusSchema } from "@repo/contracts";
import type { Static } from "@sinclair/typebox";
import type { MailEngine } from "./service";

export type MailTarget = MailEngine &
  ({ tenant?: undefined; serviceId?: undefined } | { tenant: string; serviceId: string; createVerifiedDomain(input: object): Promise<object> });
const credentials = new TtlCache<string>();

export function hostedMailboxScope(engine: MailTarget) {
  const primary = engine.hostname.toLowerCase().replace(/^mail\./, "");
  const ownsPrimary = !engine.tenant && engine.customerDomain === primary;
  const reservedAddresses = [`postmaster@${primary}`, `${PLATFORM_LOCAL_PART}@${primary}`];
  return { primary, ownsPrimary, reservedAddresses };
}

export async function sharedMailTarget(
  engine: MailEngine,
  tenant: string,
  serviceId: string,
): Promise<MailTarget> {
  const key = createHash("sha256")
    .update(JSON.stringify([engine.origin, engine.serverId, engine.token, tenant, serviceId]))
    .digest("hex");
  let token = credentials.get(key);
  if (!token) {
    const access = await engineRequest<{ token: string }>(
      engine,
      "/admin/" + encodeURIComponent(engine.serverId) + "/tenant-access",
      "POST",
      { namespace: tenant, serviceId, imapHost: engine.hostname },
    );
    if (typeof access.token !== "string" || !access.token.startsWith(MAIL_TENANT_TOKEN_PREFIX))
      throw new AppError("The worker did not issue shared mail access.", 502);
    token = access.token;
    credentials.set(key, token, 300);
  }
  // Only the Cloud operator can attest an externally verified claim. Every ordinary
  // account operation continues to use the narrower tenant credential.
  return { ...engine, token, tenant, serviceId, createVerifiedDomain: input =>
    engineRequest(engine, "/admin/" + encodeURIComponent(engine.serverId) + "/tenant-access/" +
      encodeURIComponent(tenant) + "/" + encodeURIComponent(serviceId) + "/domains", "POST", input),
  };
}

// The installer reports SSH transport failures in the JSON error field.
// Other worker failures must never trigger a credential refresh.
async function installerDisconnected(response: Response) {
  const body: unknown = await response.json().catch(() => {
    // diagnostics-ignore: an unreadable worker response keeps the redacted 502 and cannot trigger SSH renewal.
    return null;
  });
  if (!body || typeof body !== "object" || !("error" in body)) return false;
  const { error } = body;
  return typeof error === "string" && (
    error === "SSH connection lost" ||
    error.startsWith("SSH connection lost: ") ||
    error.startsWith("Server is unreachable — cooling down after repeated failures, retry in ")
  );
}

export async function engineResponse(
  engine: MailTarget,
  path: string,
  method = "GET",
  body?: unknown,
  timeout = 45_000,
) {
  await engine.ensureInstallerAccess?.();
  const prefix = engine.tenant
    ? "/api/mail/tenants/" + encodeURIComponent(engine.tenant)
    : "/api/mail";
  const signal = AbortSignal.timeout(timeout);
  const request = () => fetch(new URL(prefix + path, engine.origin), {
    method,
    redirect: "error",
    signal,
    headers: {
      authorization: "Bearer " + engine.token,
      "content-type": "application/json",
      ...(engine.customerProjectId && engine.placement === "dedicated" && !engine.tenant && path.includes("/webmail/") && { [CUSTOMER_WEBMAIL_PROJECT_HEADER]: engine.customerProjectId }),
      ...(engine.serviceId && { [MAIL_SERVICE_HEADER]: engine.serviceId }),
      ...(!engine.tenant && engine.placement === "dedicated" && engine.dedicatedServiceId && engine.providerVmId && {
        [MAIL_SERVICE_HEADER]: engine.dedicatedServiceId,
        [MAIL_DEDICATED_VM_HEADER]: engine.providerVmId,
      }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(() => {
    throw new AppError("Cannot reach your mail engine.", 503, "MAIL_ENGINE_UNAVAILABLE");
  });
  let result = await request();
  if (result.status === 500 && !engine.tenant && engine.placement === "dedicated" &&
      engine.ensureInstallerAccess && await installerDisconnected(result)) {
    await engine.ensureInstallerAccess("disconnected");
    // A write may already have reached the VM. Only retry a read, once.
    if (method === "GET") result = await request();
  }
  if (!result.ok) {
    if (result.status === 404)
      throw new AppError("Mail resource not found.", 404, "MAIL_NOT_FOUND");
    if (result.status === 409 && path.includes("/webmail/sending/"))
      throw new AppError("The mail server could not confirm the Webmail sending configuration. Check the linked Webmail app and retry.", 409);
    if (result.status === 409)
      throw new AppError("The mail resource conflicts with an existing account or alias.", 409);
    if (result.status === 400)
      throw new AppError("The mail engine rejected the account settings.", 400);
    throw new AppError("Your mail engine could not complete this operation.", 502);
  }
  return result;
}
export async function engineRequest<T>(
  engine: MailTarget,
  path: string,
  method = "GET",
  body?: unknown,
): Promise<T> {
  const response = await engineResponse(engine, path, method, body);
  return response.json() as Promise<T>;
}

export function workerStatus(engine: MailEngine) {
  return engineRequest<Static<typeof MailSetupStatusSchema>>(
    engine,
    "/status?serverId=" + encodeURIComponent(engine.serverId),
  );
}

export async function bindReadyMailEngine(engine: MailEngine, namespace: string, options?: {
  observed?: Awaited<ReturnType<typeof workerStatus>>;
  requireCustomerApp?: boolean;
  dedicatedMailAlreadyAssigned?: boolean;
  prepareCustomerApp?: () => Promise<string | null>;
}) {
  const slot = engine.hostname;
  const path = "/admin/" + encodeURIComponent(engine.serverId);
  const worker = options?.observed ?? await workerStatus(engine).catch(() => {
    diagnostics.warn("managed-mail", "Could not reach an unassigned mail worker.", { slot });
    return null;
  });
  if (
    !worker ||
    worker.active ||
    worker.observationError ||
    worker.serverId !== engine.serverId ||
    !worker.finishedAt ||
    !worker.engine?.running ||
    worker.engine.flavor !== "container" ||
    worker.domain !== engine.hostname.replace(/^mail\./, "")
  ) return false;
  const customerOwned = options?.requireCustomerApp || (options?.prepareCustomerApp && !worker.webmail?.projectId);
  if (customerOwned) {
    if (engine.shared || engine.placement !== "dedicated" || !engine.providerVmId ||
        worker.webmail?.projectId || worker.webmail?.installed || worker.webmail?.routingUnknown) return false;
  } else if (
    !worker.webmail?.projectId || worker.webmail.routingUnknown || !worker.webmail.installed ||
    (engine.placement === "dedicated" && !isWebmailOnMailServer(worker.webmail, engine.serverId)) ||
    !engine.webmailUrl || !URL.canParse(worker.webmail.url) ||
    new URL(worker.webmail.url).origin !== new URL(engine.webmailUrl).origin
  ) return false;
  if (!engine.shared) {
    const { domains } = await engineRequest<{ domains: { domain: string }[] }>(
      engine,
      path + "/domains",
    );
    // Once assigned, the owner can add more domains before installing Webmail.
    const hasInstallDomain = domains.some(({ domain }) => "mail." + domain === engine.hostname);
    if (!hasInstallDomain || (!options?.dedicatedMailAlreadyAssigned && domains.length !== 1)) {
      diagnostics.warn("managed-mail", "Skipping an occupied mail installation.", { slot });
      return false;
    }
  }
  if (customerOwned) {
    const projectId = await options?.prepareCustomerApp?.();
    if (!projectId) return false;
    engine = { ...engine, customerProjectId: projectId };
  }
  const dedicated = engine.placement === "dedicated";
  const hosted = await engineRequest<{ bound: boolean; apiRelay?: boolean }>(engine, path + "/webmail/hosting", "PUT", {
    ...(engine.shared ? { shared: true } : { namespace, ...(dedicated && { dedicated: true }) }),
    ...(engine.customerProjectId && { customerProjectId: engine.customerProjectId }),
    imapHost: engine.hostname,
  });
  return hosted.bound === true && hosted.apiRelay === true;
}
