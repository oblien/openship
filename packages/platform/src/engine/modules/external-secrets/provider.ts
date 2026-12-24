import { ValidationError, type ExternalSecretRef, type SecretStoreProvider } from "@repo/core";
import { env } from "../../config/env";
import { safeFetch } from "../../lib/safe-fetch";

function encodedPath(path: string) {
  return path
    .split("/")
    .filter(Boolean)
    .map((segment) => {
      if (segment === "." || segment === ".." || /[\\%?#\u0000-\u001f]/u.test(segment))
        throw new ValidationError("Invalid secret path.");
      return encodeURIComponent(segment);
    })
    .join("/");
}

export function validateSecretLocator(
  provider: SecretStoreProvider,
  ref: Pick<ExternalSecretRef, "path" | "field">,
) {
  if (!ref.field || ref.field.length > 256 || /[\u0000-\u001f]/u.test(ref.field))
    throw new ValidationError("Invalid secret field.");
  if (
    provider === "infisical" &&
    (ref.field === "." || ref.field === ".." || /[\\/%?#]/.test(ref.field))
  )
    throw new ValidationError("Invalid Infisical secret name.");
  const path = encodedPath(ref.path);
  if (provider === "openbao" && !path) throw new ValidationError("Enter the KV secret path.");
  return path;
}

type Fields = Record<string, string>;
export type VersionedValue = { value: string; version: number; identity: string };
export type ReadSecret = (ref: ExternalSecretRef, version?: number) => Promise<VersionedValue>;

export async function openSecretStore(
  provider: SecretStoreProvider,
  endpoint: string | null,
  fields: Fields,
  secrets: Fields,
): Promise<ReadSecret> {
  const base = new URL(endpoint ?? "");
  if (
    base.protocol !== "https:" ||
    base.username ||
    base.password ||
    base.pathname !== "/" ||
    base.search ||
    base.hash
  )
    throw new ValidationError("Enter the HTTPS origin of your secret store.");

  const request = async (path: string, headers: Fields, body?: Fields) => {
    const response = await safeFetch(base.origin + path, {
      method: body ? "POST" : "GET",
      headers: { ...headers, "Content-Type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
      allowPrivate: !env.CLOUD_MODE,
      maxBodyBytes: 256 * 1024,
    });
    if (!response.ok) throw new Error("Secret store request failed.");
    return response.json();
  };

  if (provider === "openbao") {
    const mount = encodedPath(fields.mount);
    if (!mount) throw new ValidationError("Enter the KV v2 mount.");
    const login = (await request(
      "/v1/auth/approle/login",
      {},
      {
        role_id: fields.roleId,
        secret_id: secrets.secretId,
      },
    )) as { auth?: { client_token?: string } };
    const token = login?.auth?.client_token;
    if (typeof token !== "string" || !token) throw new Error("OpenBao authentication failed.");
    return async (ref, version) => {
      const path = validateSecretLocator(provider, ref);
      const result = (await request(
        "/v1/" + mount + "/data/" + path + (version ? "?version=" + version : ""),
        {
          "X-Vault-Token": token,
        },
      )) as { data?: { data?: Fields; metadata?: { version: number; created_time: string } } };
      const kv = result?.data;
      if (!kv?.data || !kv.metadata || !Object.hasOwn(kv.data, ref.field))
        throw new Error("OpenBao field unavailable.");
      return checkedValue(
        kv.data[ref.field],
        kv.metadata.version,
        kv.metadata.created_time,
        version,
      );
    };
  }

  const login = (await request(
    "/api/v1/auth/universal-auth/login",
    {},
    {
      clientId: fields.clientId,
      clientSecret: secrets.clientSecret,
    },
  )) as { accessToken?: string };
  if (typeof login?.accessToken !== "string" || !login.accessToken)
    throw new Error("Infisical authentication failed.");
  return async (ref, version) => {
    validateSecretLocator(provider, ref);
    const query = new URLSearchParams({
      projectId: fields.project,
      environment: fields.environment,
      secretPath: "/" + ref.path.split("/").filter(Boolean).join("/"),
      expandSecretReferences: "false",
      includeImports: "false",
    });
    if (version) query.set("version", String(version));
    const result = (await request(
      "/api/v4/secrets/" + encodeURIComponent(ref.field) + "?" + query,
      {
        Authorization: "Bearer " + login.accessToken,
      },
    )) as {
      secret?: {
        secretKey: string;
        secretValue: string;
        secretValueHidden?: boolean;
        version: number;
        id: string;
      };
    };
    const secret = result?.secret;
    if (secret?.secretKey !== ref.field || secret.secretValueHidden)
      throw new Error("Infisical secret unavailable.");
    return checkedValue(secret.secretValue, secret.version, secret.id, version);
  };
}

function checkedValue(
  value: string,
  version: number,
  identity: string,
  requested?: number,
): VersionedValue {
  if (
    typeof value !== "string" ||
    value.includes("\0") ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    typeof identity !== "string" ||
    !identity ||
    (requested !== undefined && requested !== version)
  )
    throw new Error("The secret store returned an invalid value or version.");
  return { value, version, identity };
}
