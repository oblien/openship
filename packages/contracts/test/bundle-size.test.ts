import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("tsup"))("esbuild") as typeof import("esbuild");

async function bundle(contents: string) {
  const result = await build({
    stdin: { contents, resolveDir: fileURLToPath(new URL("..", import.meta.url)) },
    bundle: true,
    format: "esm",
    metafile: true,
    platform: "node",
    write: false,
  });
  const [output] = Object.values(result.metafile.outputs);
  return {
    code: result.outputFiles[0]!.text,
    modules: Object.entries(output!.inputs)
      .filter(([, input]) => input.bytesInOutput > 0)
      .map(([path]) => path.replaceAll("\\", "/"))
      .filter((path) => !path.includes("node_modules/") && !path.startsWith("<")),
  };
}

const run = (code: string) =>
  import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);

describe("package sideEffects", () => {
  it("lets one barrel import drop every schema it does not use", async () => {
    const { modules } = await bundle('export { ProjectHostingPaths } from "./src/index.ts";');
    expect(modules).toEqual(["src/provider-paths.ts"]);
  });

  it("keeps the TypeBox registrations that bundled schemas validate with", async () => {
    const { code } = await bundle(`
      import { Value } from "@sinclair/typebox/value";
      import { AppearanceSettingsSchema, Fail2banIpSchema } from "./src/index.ts";
      export const ip = (value) => Value.Check(Fail2banIpSchema, value);
      export const appearance = (value) => Value.Check(AppearanceSettingsSchema, { appearance: value });
    `);
    const { ip, appearance } = await run(code);
    expect([ip("192.0.2.1"), ip("2001:db8::1"), ip("example.com")]).toEqual([true, true, false]);
    expect([appearance(null), appearance({ unknown: true })]).toEqual([true, false]);
  });
});
