import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("tsup"))("esbuild") as typeof import("esbuild");

/**
 * tsup inlines every workspace package, so one import of the `@repo/adapters` barrel puts
 * all runtimes, all cloud providers and their SDKs in the published CLI, and every command
 * loads them. Use `@repo/adapters/host` or `@repo/adapters/proxy` instead.
 */
it("does not bundle the adapters barrel or cloud provider SDKs", async () => {
  const { metafile } = await build({
    entryPoints: [fileURLToPath(new URL("../../src/index.ts", import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    metafile: true,
    external: ["ssh2", "dockerode", "cpu-features"],
  });
  const modules = Object.keys(metafile.inputs);
  expect(modules.some((path) => path.endsWith("packages/adapters/src/host.ts"))).toBe(true);
  expect(
    modules.filter(
      (path) =>
        path.endsWith("packages/adapters/src/index.ts") || path.includes("node_modules/@aws-sdk/"),
    ),
  ).toEqual([]);
});
