import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { expect, it } from "vitest";
import { releaseBuildInput, releaseBuildSpec } from "./buildspec";
import { unpackBuildInput } from "../../../../test/helpers/codebuild-input";

it.each([
  ["node", "archive"],
  ["static", "archive"],
  ["static", "git"],
] as const)("executes the %s build with %s checkout inside the builder", (kind, method) => {
  const dir = mkdtempSync(join(tmpdir(), "aws-build-test-"));
  try {
    const fakeAws = `#!/usr/bin/env python3
import os, sys, shutil
from pathlib import Path
args = [a for a in sys.argv[1:] if not a.startswith("--")]
root = Path(os.environ["FIXTURE"])
if sys.argv[1] == "s3api":
    key = sys.argv[sys.argv.index("--key")+1].split("/")[-1]
    if sys.argv[2] == "get-object":
        shutil.copyfile(root / key, sys.argv[-1])
    else:
        assert sys.argv[2] == "delete-object" and key == "checkout.json"
        (root / key).unlink()
    sys.exit()
assert args[:2] == ["s3","cp"]
src, dst = args[2:4]
if src.startswith("s3://"):
    shutil.copyfile(root / src.split("/")[-1], dst)
elif Path(src).is_dir():
    shutil.copytree(src, root / "site")
else:
    shutil.copyfile(src, root / "app.zip")
`;
    writeFileSync(join(dir, "aws"), fakeAws, { mode: 0o755 });
    writeFileSync(join(dir, "env.json"), JSON.stringify({ GREETING: "fixture", SHARED_PHASE: "shared" }));
    execFileSync("python3", [
      "-c",
      `import zipfile,sys
with zipfile.ZipFile(sys.argv[1],"w") as z:
    z.writestr("github-sha/app/package.json", '{"scripts":{"start":"node dist/http.cjs"}}')
    z.writestr("github-sha/app/dist/http.cjs", """const http = require('node:http');
if (process.env.SERVE_ONLY !== 'lambda' || process.env.SHARED_PHASE !== 'shared' || 'GREETING' in process.env) throw Error('Invalid runtime environment');
const server = http.createServer((req, res) => {
  const headers = ['Content-Type', 'text/html', 'Cache-Control', 'public, s-maxage=120, max-age=5'];
  if (req.url === '/cookies') headers.push('Set-Cookie', 'one=1', 'Set-Cookie', 'two=2');
  if (req.url === '/vary') headers.push('Vary', 'CloudFront-Viewer-Country');
  res.writeHead(200, headers); res.end('served ' + req.url);
});
server.listen(+process.env.PORT, process.env.HOST, async () => {
  const res = await fetch('http://' + process.env.HOST + ':' + server.address().port + '/fixture');
  console.log(await res.text());
  if (process.env.TEST_EDGE) {
    for (const path of ['/fixture','/cookies','/vary']) {
      const response = await fetch('http://' + process.env.HOST + ':' + server.address().port + path, {
        headers: { 'x-openship-page-key': 'release/' + 'a'.repeat(64) }
      });
      console.log(JSON.stringify([response.headers.get('cache-control'), response.headers.getSetCookie()]));
    }
  }
  server.close();
});""")
    z.writestr("github-sha/app/index.html","hello")
    z.writestr("github-sha/app/.env","PRIVATE")
`,
      join(dir, "repo.zip"),
    ]);
    writeFileSync(join(dir, "checkout.version"), "fixture-version");
    const workspace = join(dir, "build");
    mkdirSync(workspace);
    if (method === "archive") {
      // Serve the fixture for this exact HTTPS request without contacting a provider.
      writeFileSync(
        join(dir, "sitecustomize.py"),
        `import os, urllib.request
class Fixture:
    def open(self, url, timeout):
        assert url == "https://fixture.test/pinned.zip"
        return open(os.path.join(os.environ["FIXTURE"], "repo.zip"), "rb")
urllib.request.build_opener = lambda *args: Fixture()
`,
      );
      writeFileSync(
        join(dir, "checkout.json"),
        JSON.stringify({ method, url: "https://fixture.test/pinned.zip" }),
      );
    } else {
      execFileSync("python3", ["-m", "zipfile", "-e", join(dir, "repo.zip"), dir]);
      const repo = join(dir, "github-sha");
      const git = (...args: string[]) =>
        execFileSync(
          "git",
          ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args],
          { cwd: repo },
        );
      git("init", "--quiet");
      git("add", ".");
      git("commit", "--quiet", "-m", "pinned");
      const commit = git("rev-parse", "HEAD").toString().trim();
      writeFileSync(join(repo, "app/index.html"), "newer head");
      git("commit", "-qam", "newer");
      const realGit = execFileSync("which", ["git"]).toString().trim();
      writeFileSync(
        join(dir, "git"),
        `#!/usr/bin/env python3
import base64,os,sys
args=sys.argv[1:]
if "fetch" in args:
    assert "http.followRedirects=false" in args
    assert os.environ["GIT_CONFIG_KEY_0"] == "http.https://fixture.test/site.git.extraHeader"
    assert os.environ["GIT_CONFIG_VALUE_0"] == "Authorization: Basic " + base64.b64encode(b"fixture-user:fixture-token").decode()
    assert "fixture-token" not in " ".join(args)
    args[args.index("https://fixture.test/site.git")] = os.path.join(os.environ["FIXTURE"], "github-sha")
    args[0:0] = ["-c", "protocol.file.allow=always"]
os.execv(${JSON.stringify(realGit)}, ["git", *args])
`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(dir, "checkout.json"),
        JSON.stringify({
          method,
          url: "https://fixture.test/site.git",
          commit,
          auth: { username: "fixture-user", token: "fixture-token" },
        }),
      );
    }
    const settings = {
      kind,
      root: "app",
      output: ".",
      startCommand: "npm start",
      install: "sleep 0.05",
      build:
        'test "$GREETING" = fixture && test "$SHARED_PHASE" = shared && test -z "${SERVE_ONLY+x}" && test ! -f "$FIXTURE/checkout.json" && test -z "${GIT_CONFIG_VALUE_0:-}" && echo built > result.txt',
    };
    const job = "arn:aws:codebuild:us-east-1:123456789012:build/shared-project:fixture";
    const input = releaseBuildInput("bucket", "release", settings, false, job);
    writeFileSync(join(dir, "builder.zip"), input.archive);
    const spec = JSON.parse(releaseBuildSpec("bucket", settings.kind));
    const env = {
      ...process.env,
      FIXTURE: dir,
      CODEBUILD_SRC_DIR: workspace,
      CODEBUILD_BUILD_ARN: job,
      ...(method === "git" && { OPENSHIP_CHECKOUT_DIR: join(dir, "stable-checkout") }),
      PYTHONPATH: dir,
      PATH: dir + delimiter + process.env.PATH,
    };
    const output = execFileSync(
      "bash",
      ["-e", "-c", [
        spec.phases.pre_build.commands[0], '[[ "$OPENSHIP_CHECKOUT_MS" =~ ^[0-9]+$ ]]', spec.phases.build.commands[0],
        'printf "%s" "$OPENSHIP_COMMAND_TIMES" > "$FIXTURE/timings"',
      ].join("\n")],
      { env },
    );
    expect(spec.env["exported-variables"]).toEqual(["OPENSHIP_COMMAND_TIMES", "OPENSHIP_CHECKOUT_MS"]);
    const timings = readFileSync(join(dir, "timings"), "utf8");
    expect(timings).toMatch(/^\d+,\d+,\d+$/);
    expect(Number(timings.split(",")[0])).toBeGreaterThanOrEqual(50);
    expect(output.toString()).toContain("[OpenShip] Running the project build");
    expect(output.toString()).toContain(
      kind === "node"
        ? "[OpenShip] Uploading the Lambda package to S3"
        : "[OpenShip] Packaging and uploading build output to S3",
    );
    expect(existsSync(join(workspace, "openship-source/app/package.json"))).toBe(true);
    if (kind === "static" && method === "git") {
      const broken = unpackBuildInput(workspace, "bucket", "release", {
        ...settings,
        build: "echo 'compiler error' >&2; exit 7",
      });
      const failed = spawnSync("bash", ["-e", "-c", broken.phases.build.commands[0]], {
        env,
        encoding: "utf8",
      });
      expect(failed.status).not.toBe(0);
      expect(failed.stdout).toContain("[OpenShip] compiler error");
      expect(failed.stdout).toContain("[OpenShip] Build command failed with exit code 7");
    }
    if (kind === "static") {
      expect(readFileSync(join(dir, "site/index.html"), "utf8")).toBe("hello");
      expect(readFileSync(join(dir, "site/result.txt"), "utf8")).toBe("built\n");
      expect(existsSync(join(dir, "site/.env"))).toBe(false);
    } else {
      execFileSync("python3", ["-m", "zipfile", "-e", join(dir, "app.zip"), join(dir, "package")]);
      expect(existsSync(join(dir, "package/.env"))).toBe(false);
      expect(
        execFileSync(process.execPath, [join(dir, "package/openship-bootstrap.mjs")], {
          env: { ...process.env, SERVE_ONLY: "lambda", SHARED_PHASE: "shared", AWS_LAMBDA_HTTP_ENDPOINT: "127.0.0.1:0" },
          encoding: "utf8",
        }).trim(),
      ).toBe("served /fixture");
      const cached = unpackBuildInput(workspace, "bucket", "release", { ...settings, pageCache: true });
      execFileSync("bash", ["-ec", cached.phases.build.commands[0]], { env });
      execFileSync("python3", ["-m", "zipfile", "-e", join(dir, "app.zip"), join(dir, "package")]);
      const log = execFileSync(process.execPath, [join(dir, "package/openship-bootstrap.mjs")], {
        env: { ...process.env, SERVE_ONLY: "lambda", SHARED_PHASE: "shared", TEST_EDGE: "1", AWS_LAMBDA_HTTP_ENDPOINT: "127.0.0.1:0" },
        encoding: "utf8",
      })
        .trim()
        .split("\n");
      expect(log.slice(1).map((line) => JSON.parse(line))).toEqual([
        ["public, s-maxage=60, max-age=5, stale-if-error=0", []],
        ["max-age=5, private", ["one=1", "two=2"]],
        ["max-age=5, private", []],
      ]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
