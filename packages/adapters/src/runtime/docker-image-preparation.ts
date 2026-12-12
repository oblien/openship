import { AppError, isMutableImageRef, imageRepository, canonicalRegistryDigest } from "@repo/core";
import type { BuildLogger } from "./build-pipeline";

export interface PreparedDockerImage {
  imageId: string;
  deploymentRef: string;
  registryDigest?: string;
}

export interface DockerImagePreparationOptions {
  /** Pull a mutable tag even if the daemon has no registry digest for its cached copy. */
  force?: boolean;
  /** Refresh only a cached image with a digest for this exact repository. */
  refreshMutableTag?: boolean;
  /** Built, pinned and refresh artifacts must already exist; never pull substitutes. */
  requirePresent?: boolean;
  signal?: AbortSignal;
  logger?: BuildLogger;
}

interface ImageInspection {
  Id: string;
  RepoDigests?: string[] | null;
}

export function matchingRegistryDigest(
  ref: string,
  digests: readonly string[] | null = [],
): string | undefined {
  if (/^sha256:[a-f0-9]{64}$/.test(ref)) return undefined;
  const pinned = canonicalRegistryDigest(ref);
  if (pinned) return digests?.find(digest => canonicalRegistryDigest(digest) === pinned);
  const expected = imageRepository(ref);
  return digests?.find(digest => canonicalRegistryDigest(digest) && imageRepository(digest) === expected);
}

/** Acquire and freeze an image before activation. Unknown daemon state fails closed. */
export async function prepareDockerImage(
  ref: string,
  options: DockerImagePreparationOptions,
  io: {
    inspect(ref: string): Promise<ImageInspection>;
    pull(ref: string, options: { force: boolean }): Promise<void>;
  },
): Promise<PreparedDockerImage> {
  const checkCancellation = () => {
    if (options.signal?.aborted) throw new Error("Image preparation cancelled");
  };
  checkCancellation();
  let image: ImageInspection | undefined;
  try {
    image = await io.inspect(ref);
  } catch (error) {
    // An ownership denial can also be a 404; it is never permission to pull.
    if (error instanceof AppError || (error as { statusCode?: number })?.statusCode !== 404)
      throw error;
  }
  checkCancellation();
  if (!image && (options.requirePresent || /^sha256:[a-f0-9]{64}$/.test(ref))) {
    throw new AppError(
      `Retained image ${ref} is unavailable. Redeploy to rebuild it.`,
      409,
      "RETAINED_IMAGE_UNAVAILABLE",
    );
  }
  const mutable = isMutableImageRef(ref);
  const force = options.force === true && mutable;
  // A cached digest is useful for opportunistic redeploys. An explicit refresh
  // cannot depend on it: transferring a registry image can lose that metadata.
  const refresh =
    options.refreshMutableTag && mutable && !!matchingRegistryDigest(ref, image?.RepoDigests);
  if (!image || (!options.requirePresent && (force || refresh))) {
    await io.pull(ref, { force: force || !!image });
    checkCancellation();
    image = await io.inspect(ref);
  }
  checkCancellation();
  if (!/^sha256:[a-f0-9]{64}$/.test(image!.Id)) {
    throw new Error(
      `Cannot resolve an immutable Docker image ID for ${ref}; no service was activated.`,
    );
  }
  const registryDigest = matchingRegistryDigest(ref, image!.RepoDigests);
  return {
    imageId: image!.Id,
    deploymentRef: registryDigest ?? image!.Id,
    ...(registryDigest ? { registryDigest } : {}),
  };
}
