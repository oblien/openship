import type Dockerode from "dockerode";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// Resolve only shipped assets. The API can be running on a different CPU
// or OS from the Docker daemon that selected the Alpine image.
export function volumeArchiveAsset(arch: string): string {
  if (arch !== "amd64" && arch !== "arm64")
    throw new Error(`Unsupported Docker backup helper architecture: ${arch}`);
  const name = `${arch}.tar.gz`;
  // Source distributions keep assets in the adapter package. The public
  // native SDK shares the adjacent CLI server's copy.
  const candidates = [join(here, "assets/volume-archive", name)];
  if (basename(here) === "native")
    candidates.push(join(here, "../server/assets/volume-archive", name));
  if (basename(here) === "common")
    candidates.push(join(here, "../../../volume-archive/dist", name));
  const asset = candidates.find((path) => existsSync(path));
  if (!asset) {
    throw new Error(
      `Missing volume backup helper for Linux ${arch}. Rebuild OpenShip or run node packages/adapters/volume-archive/build.mjs from source.`,
    );
  }
  return asset;
}

/** Install only in the disposable helper's writable layer, before starting it. */
export async function installVolumeArchive(
  helper: Dockerode.Container,
  image: Dockerode.Image,
): Promise<void> {
  const { Architecture } = await image.inspect();
  const archive = await readFile(volumeArchiveAsset(Architecture));
  await helper.putArchive(archive, { path: "/tmp" });
}
