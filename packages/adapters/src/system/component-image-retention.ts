import { DEFAULT_IMAGE_REGISTRY } from "@repo/core";
import { reportCaughtError } from "@repo/core/diagnostics";
import type Docker from "dockerode";
import type { CommandExecutor } from "../types";
import { isRuntimeNotFoundError } from "./errors";
import { sq } from "./local-shell";

export type ReleaseComponent = "api" | "dashboard" | "edge" | "buildkit";
const markerRegistry = "openship-retention.invalid";
const stableVersion = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const imageId = /^sha256:[a-f0-9]{64}$/;

function repository(component: ReleaseComponent) {
  return `${DEFAULT_IMAGE_REGISTRY}/openship-${component}`;
}

/** Save a receipt on this daemon only after the component passed its startup check.
 * The two pointers preserve activation order, including skipped versions and downgrades.
 * A cache or tracking error must never roll back a healthy component. */
export async function recordComponentImage(
  executor: Pick<CommandExecutor, "exec">,
  component: ReleaseComponent,
  container: string,
): Promise<void> {
  try {
    const state = await executor.exec(
      `docker container inspect --format '{{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.Config.Image}} {{.Image}}' ${sq(container)}`, { timeout: 5_000 },
    );
    const [running, health, ref, id] = state.trim().split(" ");
    const prefix = repository(component) + ":";
    if (running !== "true" || (health !== "none" && health !== "healthy") || !ref?.startsWith(prefix) || !id || !imageId.test(id)) return;
    const version = ref.slice(prefix.length);
    if (!stableVersion.test(version)) return;
    const markers = `${markerRegistry}/${component}`;
    // Read the old pointer via a successful list: a failed inspect over SSH is
    // not proof this is the first activation. Persist the version before advancing.
    await executor.exec([
      "set -eu",
      `old=$(docker image ls --no-trunc --filter ${sq(`reference=${markers}:current`)} --format '{{.ID}}')`,
      `[ "$old" != ${sq(id)} ] || exit 0`,
      `[ -z "$old" ] || docker image tag "$old" ${sq(markers + ":previous")}`,
      `docker image tag ${sq(id)} ${sq(markers + ":used-" + version)}`,
      `docker image tag ${sq(id)} ${sq(markers + ":current")}`,
    ].join("\n"), { timeout: 10_000 });
  } catch (error) {
    reportCaughtError(error, "adapters/component-image-retention");
  }
}

export async function collectComponentImages(
  docker: Docker,
  referencedByRelease: (references: string[], digests: string[]) => Promise<boolean>,
): Promise<number> {
  const images = await docker.listImages({ filters: { reference: [`${markerRegistry}/*:used-*`] } });
  let removed = 0;
  for (const img of images) {
    for (const receipt of img.RepoTags ?? []) {
      const match = /^openship-retention\.invalid\/(api|dashboard|edge|buildkit):used-(.+)$/.exec(receipt);
      if (!match || !stableVersion.test(match[2]!)) continue;
      const component = match[1] as ReleaseComponent;
      const markers = `${markerRegistry}/${component}`;
      const ref = `${repository(component)}:${match[2]}`;
      try {
        // Check pointer identities again for each candidate. An incomplete
        // upgrade, an adopted image or a manually retagged reference stays put.
        const [current, previous, candidate] = await Promise.all([
          docker.getImage(markers + ":current").inspect(),
          docker.getImage(markers + ":previous").inspect(),
          docker.getImage(receipt).inspect(),
        ]);
        if (candidate.Id !== img.Id || candidate.Id === current.Id || candidate.Id === previous.Id ||
            current.Id === previous.Id) continue;
        const tags = candidate.RepoTags ?? [];
        const digests = candidate.RepoDigests ?? [];
        if (tags.some(tag => tag !== ref && tag !== receipt && !digests.includes(tag))) continue;
        if (digests.some(digest => !digest.startsWith(repository(component) + "@") && !digest.startsWith(markers + "@"))) continue;
        if (await referencedByRelease([ref, candidate.Id], digests)) continue;
        if ((await docker.listContainers({ all: true, filters: { ancestor: [candidate.Id] } })).length) continue;
        // Recheck the version immediately before untagging it. Use only the
        // recorded names and let Docker refuse any conflicting removal.
        if (tags.includes(ref)) {
          if ((await docker.getImage(ref).inspect()).Id !== candidate.Id) continue;
          await docker.getImage(ref).remove({ force: false, noprune: true });
        }
        await docker.getImage(receipt).remove({ force: false, noprune: true });
        removed++;
      } catch (error) {
        if (!isRuntimeNotFoundError(error) && (error as { statusCode?: number })?.statusCode !== 409) throw error;
      }
    }
  }
  return removed;
}
