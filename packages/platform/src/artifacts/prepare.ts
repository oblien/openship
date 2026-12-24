import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { create } from "tar";
import { ValidationError, type ArtifactInfo } from "@repo/contracts";
import { sha256 } from "../publish-store";
import { extractArtifactZip } from "../source-archive";
import { dotnet } from "./dotnet";

/** Only the server creates recipes. The retained snapshot contains digests, never commands. */
export type UploadedArtifact = ArtifactInfo & { payloadDigest: string; recipeDigest: string };
export interface PreparedArtifact {
  artifact: UploadedArtifact;
  dockerfile: string;
  port: number;
}

export interface ArtifactAdapter {
  kind: string;
  matches(entry: string, files: ReadonlySet<string>): boolean;
  inspect(directory: string, filename: string, files: ReadonlySet<string>): Promise<
    Pick<ArtifactInfo, "runtime" | "architecture"> & { dockerfile: string; port: number }
  >;
}

const adapters: readonly ArtifactAdapter[] = [dotnet];

/** Package the complete output once. Never scan its contents as source or
 * allow a Dockerfile, .dockerignore or project config inside it to control the build. */
export async function preparePublish(archive: string, root: string, staging: string): Promise<PreparedArtifact[]> {
  try {
    const files = await extractArtifactZip(archive, root);
    const candidates = [];
    for (const entry of files) {
      if (entry.split("/").length > 2) continue;
      const adapter = adapters.find(a => a.matches(entry, files));
      if (adapter) candidates.push({ adapter, entry });
      if (candidates.length > 20) throw new ValidationError("Too many application entry points in the ZIP");
    }
    if (!candidates.length) throw new ValidationError("No supported application found. Upload the complete published output.");
    const directory = dirname(candidates[0]!.entry);
    if (directory !== "." && [...files].some(file => !file.startsWith(directory + "/")))
      throw new ValidationError("Put the complete published app at the ZIP root or in one wrapper directory.");
    const cwd = join(root, directory);
    const recipes = [];
    for (const { adapter, entry } of candidates) {
      if (dirname(entry) !== directory) throw new ValidationError("Use a single application directory per ZIP.");
      const { dockerfile, port, ...runtime } = await adapter.inspect(cwd, basename(entry), files);
      recipes.push({ kind: adapter.kind, entry, dockerfile, port, ...runtime });
    }
    const payload = join(staging, "publish.tar.gz");
    await create({ cwd, file: payload, gzip: true, strict: true, portable: true, noMtime: true }, ["."]);
    const [digest, payloadDigest] = await Promise.all([sha256(archive), sha256(payload)]);
    return recipes.map(({ dockerfile, port, ...metadata }) => ({
      port, dockerfile,
      artifact: {
        ...metadata, digest, payloadDigest,
        recipeDigest: createHash("sha256").update(dockerfile).digest("hex"),
      },
    }));
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw new ValidationError("Invalid or incomplete application ZIP");
  }
}
