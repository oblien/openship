import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join, dirname, delimiter } from "node:path";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { zipSync, strToU8 } from "fflate";

const run = promisify(execFile);

/** Local AWS service boundaries. The adapter supplies and executes the real worker recipe. */
export async function codeBuildWorkerFixture() {
  const root = await mkdtemp(join(tmpdir(), "openship-aws-worker-"));
  const bucket = join(root, "bucket");
  const git = createServer((req, res) => {
    const version = req.url?.slice(1);
    if (!version || !["first", "broken", "second"].includes(version)) {
      res.writeHead(404).end();
      return;
    }
    res.end(
      Buffer.from(
        zipSync({
          "repo/package.json": strToU8(JSON.stringify({ scripts: { start: "node server.cjs" } })),
          "repo/build.cjs": strToU8(
            version === "broken"
              ? "process.exit(17)"
              : `require("fs").writeFileSync("message.txt", ${JSON.stringify(version)} + ":" + process.env.COMPILE)`,
          ),
          "repo/server.cjs": strToU8(`
const http = require('node:http');
const server = http.createServer((req, res) => res.end(require('node:fs').readFileSync('message.txt', 'utf8') + ':' + process.env.SERVE));
server.listen(+process.env.PORT, process.env.HOST, async () => {
  console.log(await (await fetch('http://127.0.0.1:' + server.address().port)).text());
  server.close();
});
`),
        }),
      ),
    );
  });
  git.listen(0, "127.0.0.1");
  await once(git, "listening");
  const address = git.address();
  if (typeof address !== "object" || !address) throw new Error("No fixture port");
  await writeFile(
    join(root, "aws"),
    `#!/usr/bin/env python3
import os, shutil, sys
from pathlib import Path
args = sys.argv[1:]
bucket = Path(os.environ["FIXTURE_BUCKET"])
job = os.environ["CODEBUILD_BUILD_ARN"]
if args[0] == "s3api":
    key = args[args.index("--key") + 1]
    assert key.startswith("source/" + job + "/")
    if args[1] == "get-object":
        shutil.copyfile(bucket / key, args[-1])
    elif args[1] == "delete-object":
        (bucket / key).unlink()
    else:
        raise ValueError(args[1])
elif args[:2] == ["s3", "cp"]:
    src, dst = args[2:4]
    if src.startswith("s3://bucket/"):
        assert src.startswith("s3://bucket/source/" + job + "/")
        shutil.copyfile(bucket / src[len("s3://bucket/"):], dst)
    else:
        assert dst.startswith("s3://bucket/staging/" + job + "/")
        target = bucket / dst[len("s3://bucket/"):]
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, target)
else:
    raise ValueError(args[0])
`,
    { mode: 0o755 },
  );
  return {
    source(version: string) {
      return `http://127.0.0.1:${address.port}/${version}`;
    },
    async put(key: string, body: string | Buffer) {
      await mkdir(dirname(join(bucket, key)), { recursive: true });
      await writeFile(join(bucket, key), body);
    },
    get(key: string) {
      return readFile(join(bucket, key));
    },
    async build(arn: string, definition: string) {
      const work = await mkdtemp(join(root, "build-"));
      const spec = JSON.parse(definition);
      try {
        await run(
          "bash",
          ["-ec", [spec.phases.pre_build.commands[0], spec.phases.build.commands[0]].join("\n")],
          {
            cwd: work,
            env: {
              ...process.env,
              PATH: root + delimiter + process.env.PATH,
              FIXTURE_BUCKET: bucket,
              CODEBUILD_BUILD_ARN: arn,
              CODEBUILD_SRC_DIR: work,
            },
          },
        );
        return "SUCCEEDED";
      } catch (error) {
        if (
          (error as { stdout?: string }).stdout?.includes("Build command failed with exit code 17")
        )
          return "FAILED";
        throw error;
      }
    },
    async serve(key: string, env: Record<string, string>) {
      const work = await mkdtemp(join(root, "lambda-"));
      await run("python3", ["-m", "zipfile", "-e", join(bucket, key), work]);
      const result = await run(process.execPath, ["openship-bootstrap.mjs"], {
        cwd: work,
        env: { ...process.env, ...env, AWS_LAMBDA_HTTP_ENDPOINT: "127.0.0.1:0" },
      });
      return result.stdout.trim();
    },
    async close() {
      git.close();
      await once(git, "close");
      await rm(root, { recursive: true, force: true });
    },
  };
}
