import { createHash } from "node:crypto";
import { AppError } from "@repo/core";
import type { ManagedBackupStorage } from "@repo/adapters";
import { CloudflareApiError, cloudflareFetch, cloudflareTokenOwner } from "../../../lib/cloudflare-api";

const sessionSeconds = 3600;
const accessError = () =>
  new AppError(
    "Enable R2 in this Cloudflare account and connect an active account or user API token with Workers R2 Storage Write permission.",
    400,
    "R2_ACCESS_REQUIRED",
  );

/** Saving a connection only reads a single page. Provisioning and the write
 * probe belong to the explicit add-destination action. */
export async function checkCloudflareR2Access(accountId: string, token: string) {
  if (!/^[a-f0-9]{32}$/i.test(accountId)) throw accessError();
  const result = await cloudflareFetch<{ buckets: unknown[] }>(
    token,
    `/accounts/${accountId}/r2/buckets?per_page=1`,
  );
  if (!Array.isArray(result?.buckets)) throw new CloudflareApiError(502, "Invalid R2 bucket list.");
}

// R2 uses the API token's ID as its parent S3 access key ID. The token value
// stays in the Cloudflare client, never in a destination row or an S3 client.
async function parentKeyId(account: string, token: string) {
  const owner = cloudflareTokenOwner(token);
  const verify = (path: string) =>
    cloudflareFetch<{ id: string; status: string }>(token, `${path}/tokens/verify`);
  const info = await verify(owner === "account" ? account : "/user").catch((error) => {
    // Unprefixed tokens can belong to either identity.
    if (
      !owner &&
      error instanceof CloudflareApiError &&
      [400, 401, 403, 404].includes(error.providerStatus)
    )
      return verify(account);
    throw error;
  });
  if (info?.status !== "active" || !/^[a-f0-9]{32}$/i.test(info.id)) throw accessError();
  return info.id;
}

async function r2Operation<T>(bucket: string, run: () => Promise<T>) {
  if (!/^openship-backup-[a-f0-9]{32}$/.test(bucket))
    throw new AppError("Invalid managed R2 backup bucket.", 400, "R2_INVALID_BUCKET");
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof CloudflareApiError)) throw error;
    // Never forward response bodies from token verification or session creation.
    if ([400, 401, 402, 403].includes(error.providerStatus)) throw accessError();
    if (error.providerStatus === 404)
      throw new AppError(
        "Check that R2 is enabled and the backup bucket still exists in this account.",
        409,
        "R2_BUCKET_MISSING",
      );
    throw new AppError(
      "Cloudflare R2 could not complete the request. Try again.",
      502,
      "R2_UNAVAILABLE",
    );
  }
}

export function cloudflareBackupStorage(accountId: string, token: string): ManagedBackupStorage {
  token = token.trim();
  if (!/^[a-f0-9]{32}$/i.test(accountId) || !token) throw accessError();
  const account = `/accounts/${accountId}`;
  const buckets = `${account}/r2/buckets`;
  let keyId: string | undefined;
  const request = <T>(path: string, options?: RequestInit) => cloudflareFetch<T>(token, path, options);
  const marker = (bucket: string) =>
    "openship-uploads-" + createHash("sha256").update(`${account}/${bucket}`).digest("hex").slice(0, 32);

  async function createIfMissing(bucket: string) {
    const path = `${buckets}/${bucket}`;
    try {
      await request(path);
      return;
    } catch (error) {
      if (!(error instanceof CloudflareApiError) || error.providerStatus !== 404) throw error;
    }
    const created = await request<{ name: string }>(buckets, {
      method: "POST",
      body: JSON.stringify({ name: bucket }),
    }).catch((error) => {
      if (error instanceof CloudflareApiError && error.providerStatus === 409) return null;
      throw error;
    });
    if (created?.name !== bucket) return;

    // R2 has no bucket tags. Name the standard seven-day incomplete upload
    // cleanup rule on a confirmed new bucket only. Never alter existing rules
    // on retries or races, and leave completed backup retention to OpenShip.
    const rule = {
      id: marker(bucket),
      enabled: true,
      conditions: { prefix: "" },
      abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 7 * 86400 } },
    };
    const mark = () =>
      request(`${path}/lifecycle`, {
        method: "PUT",
        body: JSON.stringify({ rules: [rule] }),
      });
    // A fresh bucket with an unconfirmed marker cannot be adopted later.
    // Only retry this idempotent PUT while we still have proof of creation.
    await mark().catch((error) => {
      if (error instanceof CloudflareApiError && error.providerStatus >= 500) return mark();
      throw error;
    });
  }

  async function checkBucket(bucket: string, operation: "provision" | "credentials") {
    const path = `${buckets}/${bucket}`;
    const [lifecycle, managed, custom] = await Promise.all([
      request<{ rules: { id: string; enabled: boolean; deleteObjectsTransition?: unknown }[] }>(
        `${path}/lifecycle`,
      ),
      request<{ enabled: boolean }>(`${path}/domains/managed`),
      request<{ domains: { enabled: boolean }[] }>(`${path}/domains/custom`),
    ]);
    const owner = marker(bucket);
    if (!Array.isArray(lifecycle?.rules) || !lifecycle.rules.some((rule) => rule?.id === owner))
      throw new AppError(
        `OpenShip could not verify ownership of ${bucket}. Check its lifecycle rules in Cloudflare R2.` +
          (operation === "provision"
            ? " If you confirm that an interrupted OpenShip setup created this empty, unused bucket, remove it and retry."
            : ""),
        409,
        "R2_UNMANAGED_BUCKET",
      );
    if (
      managed?.enabled !== false ||
      !Array.isArray(custom?.domains) ||
      custom.domains.some((domain) => domain?.enabled !== false)
    )
      throw new AppError(
        "Disable public access through r2.dev and custom domains on the R2 backup bucket.",
        409,
        "R2_PUBLIC_BUCKET",
      );
    // Reject premature expiration during setup. Existing destinations need
    // the same session for restores and retention even if their rules change.
    if (
      operation === "provision" &&
      lifecycle.rules.some((rule) => rule?.enabled && rule.deleteObjectsTransition != null)
    )
      throw new AppError(
        `Cloudflare R2 lifecycle rules on ${bucket} can delete backups early. Disable object deletion and keep the OpenShip multipart cleanup rule.`,
        409,
        "R2_OBJECT_EXPIRATION",
      );
  }

  return {
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    region: "auto",
    provision: (bucket: string) =>
      r2Operation(bucket, async () => {
        keyId ??= await parentKeyId(account, token);
        await createIfMissing(bucket);
        await checkBucket(bucket, "provision");
      }),
    credentials: (bucket: string) =>
      r2Operation(bucket, async () => {
        keyId ??= await parentKeyId(account, token);
        await checkBucket(bucket, "credentials");
        const expiration = new Date(Date.now() + sessionSeconds * 1000);
        const session = await request<{
          accessKeyId: string;
          secretAccessKey: string;
          sessionToken: string;
        }>(`${account}/r2/temp-access-credentials`, {
          method: "POST",
          body: JSON.stringify({
            bucket,
            parentAccessKeyId: keyId,
            permission: "object-read-write",
            ttlSeconds: sessionSeconds,
          }),
        });
        const { accessKeyId, secretAccessKey, sessionToken } = session ?? {};
        if (
          ![accessKeyId, secretAccessKey, sessionToken].every(
            (key) => typeof key === "string" && key.trim(),
          )
        )
          throw new AppError(
            "Cloudflare R2 returned an incomplete backup session. Try again.",
            502,
            "R2_INVALID_SESSION",
          );
        return { accessKeyId, secretAccessKey, sessionToken, expiration };
      }),
  };
}
