import { hkdfSync } from "node:crypto";
import { SignJWT, errors as joseErrors, jwtVerify } from "jose";
import { z } from "zod";
import { AppError, staticSiteIssue, STATIC_SITE_MAX_BYTES, STATIC_SITE_MAX_FILES } from "@repo/core";
import type { ExecutionContext } from "../../../context";
import { env } from "../../config/env";
import { STATIC_UPLOAD_TTL_SECONDS } from "../cloud/static-publisher";

const archiveMetadata = z.strictObject({
  // Allow ZIP headers, duplicate path names and deflate overhead at the raw site limit.
  size: z.number().int().positive().max(STATIC_SITE_MAX_BYTES + 2 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

const Manifest = z.strictObject({
  name: z.string().max(255).optional(),
  serverId: z.string().min(1).max(128).optional(),
  expected: z.string().min(1).max(128),
  archive: archiveMetadata,
  files: z.array(z.strictObject({ path: z.string().min(1).max(512), size: z.number().int().nonnegative() })).max(STATIC_SITE_MAX_FILES),
});

const receipt = z.object({
  projectId: z.string(), organizationId: z.string(), serverId: z.string(), workspaceId: z.string(),
  tokenId: z.string().nullable().default(null),
  expected: z.string().nullable(), uploadId: z.uuidv4(), previousId: z.uuidv4().nullable(),
  archive: archiveMetadata,
  files: z.number().int().positive().max(STATIC_SITE_MAX_FILES), bytes: z.number().int().positive().max(STATIC_SITE_MAX_BYTES),
});
export type UploadReceipt = z.infer<typeof receipt>;
const audience = "openship:pages:publish";
const signingKey = () => new Uint8Array(hkdfSync("sha256", env.BETTER_AUTH_SECRET, "", audience, 32));

export type UploadManifest = z.infer<typeof Manifest>;

export function parseUploadManifest(input: unknown): UploadManifest {
  const parsed = Manifest.safeParse(input);
  if (!parsed.success) {
    if (parsed.error.issues.some(issue => issue.code === "too_big" && issue.path.length === 1 && issue.path[0] === "files"))
      throw new AppError(`Static sites can contain up to ${STATIC_SITE_MAX_FILES.toLocaleString("en-US")} files.`, 413, "STATIC_SITE_FILE_LIMIT");
    throw new AppError("Invalid site manifest.", 400, "STATIC_SITE_INVALID");
  }
  const { files } = parsed.data;
  const issue = staticSiteIssue(files);
  if (issue?.kind === "tooLarge") throw new AppError(`Static sites can be up to ${STATIC_SITE_MAX_BYTES / 1_000_000} MB.`, 413, "STATIC_SITE_SIZE_LIMIT");
  if (issue) throw new AppError(issue.kind === "unsupported"
    ? `Free hosting cannot publish "${issue.path}". Choose a folder containing only public site files.`
    : "Choose a built site with index.html at the root and only public browser assets.", 400, "STATIC_SITE_INVALID");
  return parsed.data;
}

function actor(ctx: ExecutionContext) {
  return { organizationId: ctx.organizationId, tokenId: ctx.tokenScope?.tokenId ?? null };
}

/** A receipt authenticates the upload details. Permissions are checked separately at publication. */
export function signUploadReceipt(ctx: ExecutionContext, upload: Omit<UploadReceipt, "organizationId" | "tokenId">) {
  return new SignJWT({ ...upload, ...actor(ctx) }).setProtectedHeader({ alg: "HS256" }).setIssuer(audience)
    .setSubject(ctx.userId).setAudience(audience).setIssuedAt().setExpirationTime(`${STATIC_UPLOAD_TTL_SECONDS}s`).sign(signingKey());
}

export async function verifyUploadReceipt(ctx: ExecutionContext, input: unknown): Promise<UploadReceipt> {
  const invalid = () => new AppError("Upload a new site folder to continue.", 404, "STATIC_SITE_SOURCE_REQUIRED");
  const request = z.strictObject({ sessionId: z.string().max(4096) }).safeParse(input);
  if (!request.success) throw invalid();
  const { payload } = await jwtVerify(request.data.sessionId, signingKey(), {
    issuer: audience, audience, subject: ctx.userId, algorithms: ["HS256"], maxTokenAge: STATIC_UPLOAD_TTL_SECONDS,
  }).catch((error: unknown) => {
    if (error instanceof joseErrors.JOSEError) throw invalid();
    throw error;
  });
  const claim = receipt.safeParse(payload);
  const { organizationId, tokenId } = actor(ctx);
  if (!claim.success || claim.data.organizationId !== organizationId || claim.data.tokenId !== tokenId) throw invalid();
  return claim.data;
}
