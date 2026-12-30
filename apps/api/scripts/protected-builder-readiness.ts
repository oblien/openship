import { pinnedBuildKitImage } from "@repo/platform/engine/lib/buildkit-image";
import { resolvePublicImageDigest } from "@repo/platform/engine/lib/image-registry";

/** Run before switching Cloud traffic. A warm Docker cache can hide an
 * unpublished tag from a smoke test on an existing customer server. */
export async function checkProtectedBuilder(): Promise<string> {
  const image = pinnedBuildKitImage({ published: true });
  const digest = await resolvePublicImageDigest(image);
  const pin = image.indexOf("@");
  if (
    !digest ||
    !/^sha256:[a-f0-9]{64}$/.test(digest) ||
    (pin >= 0 && image.slice(pin + 1) !== digest)
  ) {
    throw new Error(
      "Cannot verify the protected BuildKit manifest. Keep the current API live until the matching worker is available.",
    );
  }
  return digest;
}
