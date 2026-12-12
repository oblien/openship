import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { unpackBuildInput } from "../../../../test/helpers/codebuild-input";
import { immutableSiteAsset, staticTemplate } from "./templates";

async function resolveRequest(release: string, uri: string, accept: string, spa = true) {
  const template = staticTemplate("bucket", "region", "store-arn");
  const code = template.Resources.ReleasePaths.Properties.FunctionCode;
  const store = { get: async () => ({ release, spa, sharedAssets: true }) };
  const run = new Function("cf", "event", code.replace("import cf from 'cloudfront';", "") + "\nreturn handler(event);");
  return (await run({ kvs: () => store }, {
    request: { uri, headers: { accept: { value: accept } } },
  })).uri;
}

it("delivers a compiled React site and keeps its content-hashed asset URL stable across releases", async () => {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../..");
  const workspace = mkdtempSync(join(repo, ".aws-react-fixture-"));
  const staged = mkdtempSync(join(tmpdir(), "aws-react-stage-"));
  try {
    const app = join(workspace, "openship-source");
    mkdirSync(app);
    writeFileSync(
      join(app, "package.json"),
      JSON.stringify({ name: "react-fixture", type: "module" }),
    );
    writeFileSync(
      join(app, "index.html"),
      '<div id="root"></div><script type="module" src="/main.jsx"></script>',
    );
    writeFileSync(
      join(app, "main.jsx"),
      'import React from "react"; import {createRoot} from "react-dom/client"; createRoot(document.getElementById("root")).render(<main>React release fixture</main>);',
    );
    writeFileSync(
      join(staged, "aws"),
      `#!/bin/sh
set -eu
case "$4" in
  */environment.json) echo '{}' > "$4" ;;
  */staging/release/) cp -R "$3" "$STAGED/site" ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o755 },
    );
    const spec = unpackBuildInput(workspace, "bucket", "release", {
      root: ".",
      output: "dist",
      kind: "static",
      stack: "vite",
      install: "",
      build: "vite build",
    });
    execFileSync("bash", ["-e", "-c", spec.phases.build.commands[0]], {
      env: {
        ...process.env,
        CODEBUILD_SRC_DIR: workspace,
        STAGED: staged,
        PATH: [staged, join(repo, "node_modules/.bin"), process.env.PATH].join(":"),
      },
    });
    const html = readFileSync(join(staged, "site", "index.html"), "utf8");
    const asset = html.match(/src="([^"]+\.js)"/)?.[1];
    expect(asset).toBeTruthy();
    expect(readFileSync(join(staged, "site", asset!), "utf8")).toContain("React release fixture");
    expect(immutableSiteAsset.test(asset!)).toBe(true);
    const stable = await resolveRequest("first", asset!, "*/*");
    expect(stable).toBe("/published/shared-assets" + asset);
    expect(await resolveRequest("second", asset!, "*/*")).toBe(stable);
    expect(await resolveRequest("second", "/settings/profile", "text/html")).toBe(
      "/published/second/index.html",
    );
    expect(await resolveRequest("second", "/missing.js", "*/*")).toBe("/published/second/missing.js");
    expect(await resolveRequest("second", "/settings/profile", "text/html", false)).toBe(
      "/published/second/settings/profile",
    );
  } finally {
    rmSync(staged, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
}, 30_000);
