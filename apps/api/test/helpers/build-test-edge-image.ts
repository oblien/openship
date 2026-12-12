import { join } from "node:path";
import type Dockerode from "dockerode";

/** Build the shipped edge on the fixture's daemon, including its startup files. */
export async function buildTestEdgeImage(docker: Dockerode, tag: string): Promise<void> {
  const build = await docker.buildImage(
    {
      context: join(import.meta.dirname, "../../../.."),
      src: ["apps/edge", "packages/adapters/src/infra/lua", "apps/api/assets/geoip/GeoLite2-Country.mmdb"],
    },
    { dockerfile: "apps/edge/Dockerfile", t: tag },
  );
  await new Promise<void>((resolve, reject) =>
    docker.modem.followProgress(
      build,
      (error, events) => {
        if (error) return reject(error);
        const failure = events.find((event) => event.error)?.error;
        if (failure) return reject(new Error(failure));
        resolve();
      },
      (event: { stream?: string }) => {
        if (event.stream?.trim()) console.info(`[e2e:edge] ${event.stream.trim()}`);
      },
    ),
  );
}
