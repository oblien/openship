import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { releaseBuildInput, releaseBuildSpec, type AwsBuildInstructions } from "../../src/compute/aws/release/buildspec";

/** Stage the two job-owned scripts for fixtures that execute the build phase directly. */
export function unpackBuildInput(directory: string, bucket: string, release: string, config: AwsBuildInstructions, cacheScope?: string) {
  const files = unzipSync(releaseBuildInput(bucket, release, config, !!cacheScope, release).archive);
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(directory, name), bytes);
  return JSON.parse(releaseBuildSpec(bucket, config.kind));
}
