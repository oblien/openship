import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, it } from "vitest";
import { releaseBuildSpec } from "../aws-release/buildspec";
import { imageBuildInput } from "./build-input";

it.each(["success", "build-failure", "escape"])(
  "runs checkout and the actual CodeBuild Docker recipe with local service boundaries (%s)",
  (mode) => {
    const dir = mkdtempSync(join(tmpdir(), "openship-aws-compose-"));
    try {
      const job = "arn:aws:codebuild:us-east-1:123456789012:build/owned:job";
      const registry = "123456789012.dkr.ecr.us-east-1.amazonaws.com";
      const argument = "fixture $(touch ran) with spaces";
      const zip = imageBuildInput("store", job, registry + "/project-images", [
        {
          name: "api",
          tag: "a",
          context: "apps/api",
          dockerfile: "Containerfile",
          args: { ARG: argument },
        },
        { name: "worker", tag: "b", context: ".", dockerfile: "Dockerfile", args: {} },
      ]);
      const work = join(dir, "work");
      mkdirSync(work);
      writeFileSync(join(dir, "builder.zip"), zip);
      writeFileSync(join(dir, "checkout.version"), "version-id");
      writeFileSync(
        join(dir, "checkout.json"),
        JSON.stringify({
          method: "git",
          url: "https://fixture.invalid/repo",
          commit: "a".repeat(40),
          auth: { username: "user", token: "fixture-git-token" },
        }),
      );
      writeFileSync(
        join(dir, "aws"),
        `#!/bin/bash
set -eu
if [[ "$1" == "ecr" ]]; then
    [[ "$2 $3 $4" = "get-login-password --region us-east-1" ]]
    echo fixture-ecr-token
    exit
fi
[[ "$6" == "source/$CODEBUILD_BUILD_ARN/"* ]]
source="$FIXTURE/\${6##*/}"
if [[ "$source" == */checkout.json ]]; then [[ "$8" == version-id ]]; fi
if [[ "$2" == get-object ]]; then
    cp "$source" "\${!#}"
else
    [[ "$2" == delete-object && "$source" == */checkout.json ]]
    rm "$source"
fi
`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(dir, "git"),
        `#!/bin/bash
set -eu
case " $* " in
    *" init "*) mkdir "\${!#}";;
    *" fetch "*) [[ -n "$GIT_CONFIG_VALUE_0" && "\${!#}" == "${"a".repeat(40)}" ]];;
    *" rev-parse "*) echo "${"a".repeat(40)}";;
    *" checkout "*)
        mkdir -p apps/api
        echo 'FROM scratch' > Dockerfile
        if [[ "$MODE" == escape ]]; then
            ln -s "$FIXTURE/aws" apps/api/Containerfile
        else
            cp Dockerfile apps/api/Containerfile
        fi;;
    *) exit 42;;
esac
`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(dir, "docker"),
        `#!/bin/bash
set -eu
[[ ! -e "$FIXTURE/checkout.json" && -z "\${GIT_CONFIG_VALUE_0:-}" ]]
[[ ! -f builder.zip && ! -f images.json && -d "$DOCKER_CONFIG" ]]
echo "$1" >> "$FIXTURE/calls"
case "$1" in
    login)
        [[ "$*" == "login --username AWS --password-stdin ${registry}" ]]
        read -r token
        [[ "$token" == "fixture-ecr-token" ]];;
    build)
        [[ "$DOCKER_BUILDKIT" == 1 && "$3" == --platform=linux/amd64 ]]
        [[ "$4" == --file && "\${5%/*}" == "\${!#}" ]]
        if [[ "\${!#}" == */api ]]; then
            [[ "$8" == --build-arg && "$9" == 'ARG=${argument}' ]]
            echo "$9"
        else
            [[ "$#" == 8 ]]
            if [[ "$MODE" == build-failure ]]; then exit 17; fi
        fi;;
    push) [[ "$2" == "${registry}/project-images:"* ]];;
    *) exit 42;;
esac
`,
        { mode: 0o755 },
      );
      const spec = JSON.parse(releaseBuildSpec("store", "compose"));
      const script = [
        spec.phases.pre_build.commands[0],
        spec.phases.build.commands[0],
        'echo "Times=$OPENSHIP_CHECKOUT_MS:$OPENSHIP_COMMAND_TIMES"',
      ].join("\n");
      const result = spawnSync("bash", ["-ec", script], {
        cwd: work,
        env: {
          PATH: dir + delimiter + process.env.PATH,
          MODE: mode,
          FIXTURE: dir,
          CODEBUILD_BUILD_ARN: job,
          CODEBUILD_SRC_DIR: work,
          AWS_DEFAULT_REGION: "us-east-1",
        },
        encoding: "utf8",
        timeout: 25_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.stdout + result.stderr).not.toMatch(/fixture-(git|ecr)-token|touch ran/);
      expect(existsSync(join(work, "ran"))).toBe(false);
      const calls = join(dir, "calls");
      if (mode === "escape") {
        expect(result.status).not.toBe(0);
        expect(existsSync(calls)).toBe(false);
      } else if (mode === "build-failure") {
        expect(result.status).not.toBe(0);
        expect(result.stdout).toContain("Docker build failed for worker");
        expect(readFileSync(calls, "utf8")).toBe("build\nbuild\n");
      } else {
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain("[OpenShip] [api] ARG=***");
        expect(result.stdout).toMatch(/Times=\d+:,\d+,\d+/);
        expect(readFileSync(calls, "utf8")).toBe("build\nbuild\nlogin\npush\npush\n");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
