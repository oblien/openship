import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync, strToU8, type Zippable } from "fflate";
import { extract } from "tar";
import { afterEach, beforeEach, expect, it } from "vitest";
import { preparePublish } from "../src/dotnet-publish";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "publish-test-"));
  await mkdir(join(dir, "context"));
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

function app(name = "Demo", version = "8.0") {
  return {
    [name + ".dll"]: strToU8("assembly"),
    [name + ".runtimeconfig.json"]: strToU8(JSON.stringify({
      runtimeOptions: { tfm: "net" + version, frameworks: [
        { name: "Microsoft.NETCore.App", version: version + ".0" },
        { name: "Microsoft.AspNetCore.App", version: version + ".0" },
      ] },
    })),
    [name + ".deps.json"]: strToU8(JSON.stringify({ runtimeTarget: { name: ".NETCoreApp,Version=v" + version } })),
  };
}
async function prepare(files: Zippable | Uint8Array, selection = "") {
  const path = join(dir, "app.zip");
  await writeFile(path, files instanceof Uint8Array ? files : zipSync(files));
  return preparePublish(path, join(dir, "files"), join(dir, "context"), selection);
}

it("selects the matching runtime and preserves nested publish content", async () => {
  const result = await prepare({
    ...app("dist/Other"), ...app("dist/Api.Web", "6.0"),
    "dist/wwwroot/js/site.js": strToU8("asset"),
    "dist/reports/en/template": strToU8("report"),
  }, "dist/Api.Web.dll");
  expect(result.runtime).toBe("6.0");
  expect(result.digest).toMatch(/^[a-f0-9]{64}$/);
  const recipe = await readFile(join(dir, "context/Dockerfile"), "utf8");
  expect(recipe).toContain("aspnet:6.0");
  expect(recipe).toContain("dotnet Api.Web.dll");
  expect(recipe).not.toMatch(/sdk|restore|RUN/);
  await extract({ file: join(dir, "context/publish.tar.gz"), cwd: dir });
  expect(await readFile(join(dir, "wwwroot/js/site.js"), "utf8")).toBe("asset");
  expect(await readFile(join(dir, "reports/en/template"), "utf8")).toBe("report");
});
it("detects one application", async () => {
  expect(await prepare(app())).toMatchObject({ entry: "Demo.dll", runtime: "8.0" });
});
it("lists ambiguous applications", async () => {
  await expect(prepare({ ...app(), ...app("Other") })).rejects.toThrow(/Demo.dll.*Other.dll/);
});
it.each([
  { ...app(), "../escape": strToU8("bad") },
  { ...app(), link: [strToU8("dest"), { os: 3, attrs: 0xa1ff0000 }] },
  { ...app(), "Demo.runtimeconfig.json": strToU8('{"runtimeOptions":{"includedFrameworks":[]}}') },
  { ...app(), "Demo.deps.json": strToU8('{"runtimeTarget":{"name":".NETCoreApp,Version=v8.0/win-x64"}}') },
  app("Unsupported", "5.0"),
  app("unsafe;name"),
  { "Demo.dll": strToU8("alone") },
  zipSync(app()).slice(0, -8),
] as (Zippable | Uint8Array)[])("rejects invalid upload %#", async files => {
  await expect(prepare(files)).rejects.toThrow();
});

it("retains exact bytes beyond session expiry and refuses changed payloads", async () => {
  const { retainPublish, verifyPublish } = await import("../src/dotnet-publish");
  const appInfo = await prepare(app());
  const staging = join(dir, "context");
  await writeFile(join(staging, "publish.zip"), await readFile(join(dir, "app.zip")));
  const context = await retainPublish(dir, "project", staging, appInfo);
  await rm(staging, { recursive: true });
  await verifyPublish(context, appInfo);
  await writeFile(join(context, "publish.tar.gz"), "changed");
  await expect(verifyPublish(context, appInfo)).rejects.toThrow(/missing or changed/);
});
