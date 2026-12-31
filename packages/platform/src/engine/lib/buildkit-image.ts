import { join } from "node:path";
import { buildImageRef } from "@repo/core";
import { APP_VERSION } from "./app-version";
import { detectBuildContext, devFallbackTag } from "./managed-images";

export function buildKitBuildSpec(): { context: string; dockerfile: string } | undefined {
  return detectBuildContext(
    join("packages", "adapters", "Dockerfile.buildkit"),
    "OPENSHIP_BUILDKIT_BUILD_CONTEXT",
  );
}

/** A release check run from a checkout must resolve the same published
 * worker as the packaged API, without the checkout-only development tag. */
export function pinnedBuildKitImage(options?: { published?: boolean }): string {
  return buildImageRef(
    {
      fallbackTag: options?.published
        ? APP_VERSION
        : devFallbackTag(APP_VERSION, buildKitBuildSpec(), [
            "packages/adapters/Dockerfile.buildkit",
            "packages/adapters/scripts/render-buildkit-guard.ts",
            "packages/core/src/build-metadata-policy.ts",
          ]),
    },
    {
      name: "openship-buildkit",
      imageOverride: process.env.OPENSHIP_BUILDKIT_IMAGE,
      tagOverride: process.env.OPENSHIP_BUILDKIT_TAG,
    },
  );
}
