import { createPrivateKey, sign } from "node:crypto";
import { readBoundedResponseText } from "@repo/core/bounded-response";
import { AppError, isGoogleProjectId, isGoogleServiceAccountKey } from "@repo/core";

const tokenUrl = "https://oauth2.googleapis.com/token";
const base = "https://compute.googleapis.com/compute/v1/";
export const gcpName = /^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/;

export interface GoogleProjectOptions {
  project: string;
  serviceAccountKey: string;
  administratorAccess?: boolean;
  region: string;
}

export interface GoogleOperation {
  targetId?: string;
  operationType?: string;
  clientOperationId?: string;
  status: string;
  error?: { errors?: { code?: string }[] };
}

function rejected(status: number, code?: string): never {
  if (status === 403 || status === 401)
    throw new AppError(
      "Google Cloud denied access. Check the service account permissions and that the Compute Engine API is enabled.",
      status,
      "COMPUTE_GCP_ACCESS",
    );
  if (status === 429)
    throw new AppError(
      "Google Cloud is limiting requests. OpenShip will check again.",
      429,
      "COMPUTE_GCP_BUSY",
    );
  if (code?.includes("QUOTA"))
    throw new AppError(
      "Google Compute Engine quota was exceeded. Check the project's regional quotas.",
      409,
      "COMPUTE_GCP_QUOTA",
    );
  if (status === 409 || status === 412)
    throw new AppError(
      "Google Cloud is processing a conflicting resource change. OpenShip will check again.",
      503,
      "COMPUTE_GCP_BUSY",
    );
  throw new AppError(
    "Google Compute Engine could not complete the resource operation. Check the project's Compute Engine operations.",
    status >= 500 ? 503 : 400,
    "COMPUTE_GCP_OPERATION",
  );
}

export function checkGoogleOperation(operation?: GoogleOperation) {
  if (operation?.error) rejected(400, operation.error.errors?.[0]?.code);
}

/** Only these fixed Google endpoints receive tokens. User-supplied credential URLs are ignored. */
export function googleProject({ project, serviceAccountKey }: GoogleProjectOptions) {
  if (!isGoogleProjectId(project))
    throw new AppError("Enter a valid Google Cloud project ID.", 400, "COMPUTE_GCP_PROJECT");
  let identity;
  try {
    const key = JSON.parse(serviceAccountKey);
    if (!isGoogleServiceAccountKey(key)) throw new Error();
    const privateKey = createPrivateKey(key.private_key);
    if (privateKey.asymmetricKeyType !== "rsa") throw new Error();
    identity = { email: key.client_email, privateKey };
  } catch {
    // diagnostics-ignore: key parser errors and the original input are secret.
    throw new AppError("Paste a valid Google service account JSON key.", 400, "COMPUTE_GCP_KEY");
  }
  const { email, privateKey } = identity;
  let cached: Promise<{ token: string; expires: number }> | undefined;
  async function issue(scope = "https://www.googleapis.com/auth/compute") {
    const iat = Math.floor(Date.now() / 1000);
    const encode = (obj: object) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const payload =
      encode({ alg: "RS256", typ: "JWT" }) +
      "." +
      encode({
        iss: email,
        scope,
        aud: tokenUrl,
        iat,
        exp: iat + 3600,
      });
    const assertion =
      payload + "." + sign("RSA-SHA256", Buffer.from(payload), privateKey).toString("base64url");
    const res = await fetch(tokenUrl, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }),
    });
    if (res.status >= 500 || res.status === 429) rejected(res.status);
    if (!res.ok)
      throw new AppError(
        "Google could not authenticate the service account key.",
        401,
        "COMPUTE_GCP_KEY",
      );
    const data = JSON.parse(
      await readBoundedResponseText(res, 64_000, "Google authentication response"),
    ) as { access_token?: string; expires_in?: number };
    if (typeof data.access_token !== "string" || !data.access_token) rejected(401);
    return { token: data.access_token, expires: Date.now() + Number(data.expires_in) * 1000 };
  }
  async function request<T>(
    path: string,
    method = "GET",
    body?: unknown,
    query?: URLSearchParams,
  ): Promise<T | undefined> {
    const url = new URL(base + "projects/" + project + (path ? "/" + path : ""));
    if (query) url.search = query.toString();
    let auth = await (cached ??= issue());
    if (auth.expires <= Date.now() + 60000) auth = await (cached = issue());
    const res = await fetch(url, {
      method,
      headers: { authorization: "Bearer " + auth.token, "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(20000),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 404 && (method === "GET" || method === "DELETE")) return undefined;
    if (!res.ok) rejected(res.status);
    return JSON.parse(
      await readBoundedResponseText(res, 16_000_000, "Compute Engine response"),
    ) as T;
  }
  async function write(path: string, method: string, body: unknown, requestId: string) {
    const operation = await request<GoogleOperation>(
      path,
      method,
      body,
      new URLSearchParams({ requestId }),
    );
    checkGoogleOperation(operation);
  }
  async function verifyOwner(expected: boolean) {
    const auth = await issue("https://www.googleapis.com/auth/cloud-platform");
    const action = expected ? "getIamPolicy" : "testIamPermissions";
    const permission = "resourcemanager.projects.setIamPolicy";
    const res = await fetch(
      `https://cloudresourcemanager.googleapis.com/v1/projects/${project}:${action}`,
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: { authorization: "Bearer " + auth.token, "content-type": "application/json" },
        body: JSON.stringify(
          expected ? { options: { requestedPolicyVersion: 3 } } : { permissions: [permission] },
        ),
      },
    );
    const missingOwner =
      "Grant the service account Owner on the selected Google Cloud project, then verify again.";
    if (expected && res.status === 403) throw new AppError(missingOwner, 403, "COMPUTE_GCP_OWNER");
    if (!res.ok) rejected(res.status);
    const policy: {
      bindings?: { role: string; members?: string[]; condition?: unknown }[];
      permissions?: string[];
    } = JSON.parse(await readBoundedResponseText(res, 2_000_000, "Google project access"));
    if (
      expected &&
      !policy.bindings?.some(
        (binding) =>
          binding.role === "roles/owner" &&
          !binding.condition &&
          binding.members?.includes("serviceAccount:" + email),
      )
    )
      throw new AppError(missingOwner, 403, "COMPUTE_GCP_OWNER");
    if (!expected && policy.permissions?.includes(permission))
      throw new AppError(
        "Limited access is selected. Remove project IAM administration from this service account or use a dedicated Compute Admin service account, then verify again.",
        403,
        "COMPUTE_GCP_OWNER",
      );
  }
  return { project, request, write, verifyOwner };
}
export type GoogleProject = ReturnType<typeof googleProject>;
