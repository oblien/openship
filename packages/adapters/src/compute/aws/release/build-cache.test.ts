import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { expect, it } from "vitest";
import { buildCachePrefix } from "./build-cache";
import { unpackBuildInput } from "../../../../test/helpers/codebuild-input";

it("isolates cached inputs by source, environment, build recipe and project", () => {
  const request = {
    cacheSource: ["git", "owner", "repo", "", "production", "main"],
    projectId: "project",
    instructions: {
      kind: "node" as const,
      install: "npm ci",
      output: "dist",
      root: ".",
      build: "npm run build",
    },
    buildEnv: { A: "a", B: "b" },
  };
  const prefix = buildCachePrefix(request);
  expect(prefix).toMatch(/^staging\/build-cache\/[a-f0-9]{64}$/);
  const nextBuild = { ...request, deploymentId: "another", buildEnv: { B: "b", A: "a" } };
  expect(buildCachePrefix(nextBuild)).toBe(prefix);
  for (const change of [
    { projectId: "other" },
    { buildEnv: { A: "changed" } },
    { cacheSource: ["other"] },
    { instructions: { ...request.instructions, build: "other" } },
  ])
    expect(buildCachePrefix({ ...request, ...change })).not.toBe(prefix);
  expect(buildCachePrefix({ ...request, cacheSource: undefined })).toBeUndefined();
  expect(
    buildCachePrefix({ ...request, instructions: { ...request.instructions, buildCache: false } }),
  ).toBeUndefined();
});

it("reuses only successful cache snapshots across fresh builders and recovers from corruption and competing uploads", () => {
  const temp = mkdtempSync(join(tmpdir(), "os-cache-"));
  try {
    const storage = join(temp, "s3");
    mkdirSync(storage);
    writeFileSync(
      join(temp, "aws"),
      `#!/usr/bin/env python3
import os, sys, json, hashlib, shutil
from pathlib import Path
a=sys.argv
if a[1:3] == ["s3","cp"]:
    if a[4].endswith("/environment.json"): Path(a[4]).write_text("{}")
    else: assert (Path(a[3])/"index.html").is_file()
    sys.exit()
key=Path(os.environ["STORE"]) / Path(a[a.index("--key")+1]).name
if a[2] == "get-object":
    if not key.is_file(): sys.exit(1)
    shutil.copyfile(key, a[-1])
    print(json.dumps({"ETag":hashlib.sha256(key.read_bytes()).hexdigest()}))
elif a[2] == "put-object":
    if os.environ.get("CONCURRENT") == "yes": sys.stderr.write("PreconditionFailed"); sys.exit(1)
    assert a[a.index("--if-none-match")+1] == "*"
    shutil.copyfile(a[a.index("--body")+1], key)
else: sys.exit(2)
`,
      { mode: 0o755 },
    );
    let job = 0;
    const run = (
      lock: string,
      expected: string,
      options: { fail?: boolean; race?: boolean; off?: boolean } = {},
    ) => {
      const dir = join(temp, "job-" + ++job);
      const root = join(dir, "openship-source");
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "package-lock.json"), lock);
      const instructions = {
        root: ".",
        output: "out",
        stack: "nextjs",
        kind: "static" as const,
        install: "echo install-ran",
        build: `set -u
test ! -e .next/cache/fetch-cache/private
if [ -f .next/cache/webpack/input ]; then cat .next/cache/webpack/input; else echo cold; fi
mkdir -p .next/cache/webpack .next/cache/fetch-cache out
echo job-${job} > .next/cache/webpack/input
echo secret > .next/cache/fetch-cache/private
echo ready > out/index.html
${options.fail ? "exit 1" : ""}`,
      };
      const spec = unpackBuildInput(
        dir,
        "bucket",
        "job-" + job,
        instructions,
        options.off ? undefined : "staging/build-cache/test",
      );
      const result = spawnSync("bash", ["-ec", spec.phases.build.commands[0]], {
        encoding: "utf8",
        env: {
          ...process.env,
          CODEBUILD_SRC_DIR: dir,
          STORE: storage,
          CONCURRENT: options.race ? "yes" : "no",
          PATH: temp + delimiter + process.env.PATH,
        },
      });
      expect(result.status, result.stdout + result.stderr).toBe(options.fail ? 1 : 0);
      expect(result.stdout).toContain("[OpenShip] install-ran");
      expect(result.stdout).toContain("[OpenShip] " + expected);
      return result.stdout;
    };
    expect(run("lock-1", "cold")).toContain("Saved build cache");
    const file = join(storage, readdirSync(storage)[0]);
    expect(
      execFileSync("python3", ["-m", "zipfile", "-l", file], { encoding: "utf8" }),
    ).not.toContain("private");
    const original = readFileSync(file);
    run("lock-1", "job-1", { fail: true });
    expect(readFileSync(file)).toEqual(original);
    expect(run("lock-1", "job-1", { race: true })).toContain(
      "A cache snapshot is already staged for this job",
    );
    expect(readFileSync(file)).toEqual(original);
    run("lock-1", "job-1");
    run("lock-2", "cold");
    run("lock-1", "cold", { off: true });
    writeFileSync(file, "damaged");
    expect(run("lock-1", "cold")).toContain("continuing the build");
    run("lock-1", "job-7");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
