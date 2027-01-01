import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("tsup"))("esbuild") as typeof import("esbuild");

async function bundledModules(contents: string): Promise<string[]> {
  const result = await build({
    stdin: { contents, resolveDir: fileURLToPath(new URL("..", import.meta.url)) },
    bundle: true,
    format: "esm",
    metafile: true,
    platform: "node",
    write: false,
  });
  const [output] = Object.values(result.metafile.outputs);
  return Object.entries(output!.inputs)
    .filter(([, input]) => input.bytesInOutput > 0)
    .map(([path]) => path.replaceAll("\\", "/"));
}

describe("package sideEffects", () => {
  it("lets one barrel import drop the app catalog and every other unused module", async () => {
    const modules = await bundledModules(
      'import { DEFAULT_PORT } from "./src/index.ts"; console.log(DEFAULT_PORT);',
    );
    expect(modules.some((path) => path.endsWith("src/runtime-config.ts"))).toBe(true);
    expect(modules.filter((path) => /catalog\.json|zod|semver/.test(path))).toEqual([]);
  });

  it.each(["diagnostics/node", "runtime-config"])(
    "keeps the import-time work of %s",
    async (name) => {
      const modules = await bundledModules(`import "./src/${name}.ts";`);
      expect(modules.some((path) => path.endsWith(`src/${name}.ts`))).toBe(true);
    },
  );
});
