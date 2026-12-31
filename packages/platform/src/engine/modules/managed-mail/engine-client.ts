import { PLATFORM_LOCAL_PART } from "../mail/mail-domain";
import { TtlCache } from "../../../state/cache";
import {
  CUSTOMER_WEBMAIL_PROJECT_HEADER, MAIL_DEDICATED_VM_HEADER, MAIL_INSTALLER_ERRORS,
  MAIL_SERVICE_HEADER, MAIL_TENANT_TOKEN_PREFIX,
} from "@repo/contracts/managed-mail";
import { createHash } from "node:crypto";
import { diagnostics } from "@repo/core/diagnostics";
import { AppError, withTimeout } from "@repo/core";
import { readBoundedResponseText } from "@repo/core/bounded-response";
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

async function installerSshFailure(response: Response) {
  if (response.status !== 500 && response.status !== 503) return;
  let body: unknown;
  try {
    body = JSON.parse(await readBoundedResponseText(response, 8192, "Mail installer error"));
  } catch {
    // diagnostics-ignore: malformed worker errors keep the generic 502 and never trigger renewal.
    return;
  }
  if (!body || typeof body !== "object") return;
  if ("code" in body) {
    if (body.code === MAIL_INSTALLER_ERRORS.disconnected || body.code === MAIL_INSTALLER_ERRORS.cooldown)
      return body.code;
    return;
  }
  // Older installers only sent these two messages on HTTP 500.
  if (response.status !== 500 || !("error" in body) || typeof body.error !== "string") return;
  if (body.error === "SSH connection lost" || body.error.startsWith("SSH connection lost: "))
    return MAIL_INSTALLER_ERRORS.disconnected;
  if (/^Server is unreachable — cooling down after repeated failures, retry in ~\d+s\.$/.test(body.error))
    return MAIL_INSTALLER_ERRORS.cooldown;
}

const unavailable = () => new AppError("Cannot reach your mail engine.", 503, "MAIL_ENGINE_UNAVAILABLE");

async function installerRequest(
  access: NonNullable<MailEngine["ensureInstallerAccess"]>,
  request: () => Promise<Response>,
  method: string,
  signal: AbortSignal,
) {
  const lease = await access(signal);
  signal.throwIfAborted();
  const response = await request();
  const failure = await installerSshFailure(response);
  if (!failure) return response;

  signal.throwIfAborted();
  const current = await access(signal, lease);
  // A write may have reached the VM. An unchanged login leaves the worker's cooldown in force.
  if (method !== "GET" || (failure === MAIL_INSTALLER_ERRORS.cooldown && current === lease)) return response;
  signal.throwIfAborted();
  return request();
}

export async function engineResponse(
  engine: MailTarget,
  path: string,
  method = "GET",
  body?: unknown,
  timeout = 45_000,
) {
  const signal = AbortSignal.timeout(timeout);
  const dedicated = !engine.tenant && engine.placement === "dedicated";
  const prefix = engine.tenant
    ? "/api/mail/tenants/" + encodeURIComponent(engine.tenant)
    : "/api/mail";
  const request = () => fetch(new URL(prefix + path, engine.origin), {
    method,
    redirect: "error",
    signal,
    headers: {
      authorization: "Bearer " + engine.token,
      "content-type": "application/json",
      ...(dedicated && engine.customerProjectId && path.includes("/webmail/") && { [CUSTOMER_WEBMAIL_PROJECT_HEADER]: engine.customerProjectId }),
      ...(engine.serviceId && { [MAIL_SERVICE_HEADER]: engine.serviceId }),
      ...(dedicated && engine.dedicatedServiceId && engine.providerVmId && {
        [MAIL_SERVICE_HEADER]: engine.dedicatedServiceId,
        [MAIL_DEDICATED_VM_HEADER]: engine.providerVmId,
      }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(() => {
    throw unavailable();
  });
  // Bound the caller's wait even if the provider cannot cancel an in-flight credential update.
  const result = dedicated && engine.ensureInstallerAccess
    ? await withTimeout(installerRequest(engine.ensureInstallerAccess, request, method, signal),
        undefined, "Mail installer request timed out", signal).catch(error => {
          if (signal.aborted) throw unavailable();
          throw error;
        })
    : await request();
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
