import { safeReleasePath } from "@repo/core";
import { nodeOutputOptions } from "../../../runtime/node-output";
import { NODE_HTTP_ARTIFACT_SCRIPT } from "../../../runtime/node-http-artifact";
import { pageCacheBootstrap } from "./page-cache";
import { buildCacheScript } from "./build-cache";
import { checkoutPath, checkoutScript } from "./checkout-script";
import { outputPrefix } from "./build-output";
import { jobCacheOutput } from "./job-cache";
import { zipSync, strToU8 } from "fflate";

import type { ManagedBuildInstructions as AwsBuildInstructions } from "../../managed-release";
export type { ManagedBuildInstructions as AwsBuildInstructions } from "../../managed-release";

// Keep operator commands and paths as data. Repository code runs only in CodeBuild.
export function releaseBuildInput(
  bucket: string,
  release: string,
  config: AwsBuildInstructions,
  cache: boolean,
  workspace: string,
) {
  for (const path of [config.root, config.output, config.entrypoint ?? ""]) {
    if (!safeReleasePath(path)) throw new Error("Use project-relative AWS build paths.");
  }
  const recipe =
    config.kind === "node"
      ? nodeOutputOptions(
          {
            stack: config.stack ?? "",
            outputDirectory: config.output === "." ? undefined : config.output,
            rootDirectory: config.root,
          },
          ".",
        )
      : undefined;
  const nextRecipe =
    config.kind === "node" && (!recipe || recipe.kind === "nextjs")
      ? nodeOutputOptions({ stack: "nextjs", rootDirectory: config.root }, ".")
      : undefined;
  const settings = Buffer.from(JSON.stringify({ ...config, recipe, nextRecipe })).toString(
    "base64",
  );
  const script = `import atexit, base64, json, os, subprocess, tempfile, time, zipfile
from urllib.parse import quote
from pathlib import Path
cfg = json.loads(base64.b64decode("${settings}"))
env = dict(os.environ)
command_ms = {}
def report_command_times():
    values = [str(command_ms.get(phase, "")) for phase in ("install", "build", "upload")]
    os.write(3, ",".join(values).encode("ascii"))
if os.environ.get("OPENSHIP_REPORT_COMMAND_TIMES") == "1":
    atexit.register(report_command_times)
${cache ? buildCacheScript : ""}
with tempfile.TemporaryDirectory() as scratch:
    checkout = ${checkoutPath}
    root = (checkout / cfg["root"]).resolve()
    root.relative_to(checkout.resolve())
    os.chdir(root)
    variables = Path(scratch) / "environment.json"
    subprocess.run(["aws","s3","cp","s3://${bucket}/source/${workspace}/env.json",str(variables),"--only-show-errors"], check=True)
    env.update(json.loads(variables.read_text()))
    variables.unlink()
    recipe = cfg.get("recipe") or {}
    built_framework = cfg.get("stack")
    # A saved generic Node destination can still build a Next.js application.
    # Use the checked-out app's direct dependency, then verify its build manifest.
    next_recipe = cfg.get("nextRecipe")
    if next_recipe and not recipe and Path("package.json").is_file():
        pkg = json.loads(Path("package.json").read_text())
        if any("next" in (pkg.get(key) or {}) for key in ("dependencies", "devDependencies")):
            built_framework = "nextjs"
            recipe = dict(next_recipe)
            if cfg["output"] != ".":
                recipe["directory"] = cfg["output"]
    if recipe.get("kind") == "nextjs":
        env["NEXT_PRIVATE_STANDALONE"] = "1"
    ${cache ? `save_cache = build_cache(root, checkout.resolve(), "${bucket}", "source/${workspace}/cache", recipe, scratch, "${jobCacheOutput(workspace)}")` : "save_cache = None"}
    for phase in ["install", "build"]:
        if cfg[phase].strip():
            print("Installing dependencies" if phase == "install" else "Running the project build", flush=True)
            if phase == "build":
                env["PATH"] = os.pathsep.join([str(root/"node_modules/.bin"), str(checkout/"node_modules/.bin"), env["PATH"]])
            started = time.monotonic_ns()
            try:
                run = subprocess.run(["bash","-e","-o","pipefail","-c",cfg[phase]], env=env)
            finally:
                command_ms[phase] = (time.monotonic_ns() - started) // 1_000_000
            if run.returncode:
                raise SystemExit(f"{phase.capitalize()} command failed with exit code {run.returncode}")
    print("Preparing the Lambda package" if cfg["kind"] == "node" else "Packaging and uploading build output to S3", flush=True)
    output = (root / cfg["output"]).resolve()
    if cfg["kind"] == "node":
        if recipe.get("kind") == "nextjs" and not (Path(recipe["directory"])/"required-server-files.json").is_file():
            if (Path(next_recipe["directory"])/"required-server-files.json").is_file():
                recipe = next_recipe
            elif not cfg.get("recipe"):
                recipe = None
        cfg["recipe"] = recipe or None
        prepared = subprocess.run(
            ["node", "--input-type=commonjs", "-e", ${config.kind === "node" ? JSON.stringify(NODE_HTTP_ARTIFACT_SCRIPT) : '""'}, json.dumps(cfg)], stdout=subprocess.PIPE, text=True)
        if prepared.returncode:
            raise SystemExit(prepared.returncode)
        artifact = json.loads(prepared.stdout)
        output = Path(artifact["bundleDir"]).resolve()
        entry = artifact["entrypoint"]
        print("Prepared HTTP server: " + entry, flush=True)
    output.relative_to(root)
    if not output.is_dir():
        raise RuntimeError("Build output directory is missing")
    def upload(args):
        started = time.monotonic_ns()
        try:
            subprocess.run(args, check=True)
        finally:
            command_ms["upload"] = command_ms.get("upload", 0) + (time.monotonic_ns() - started) // 1_000_000
    def private(name):
        return name.startswith(".env") or name in (".git", ".npmrc", ".netrc", ".gitconfig")
    compiler_cache = None
    if recipe and recipe.get("kind") == "nextjs":
        compiler_cache = (root / recipe["directory"] / "cache").resolve()
    def files(folder, ancestors=()):
        lineage = (*ancestors, folder.resolve())
        for p in sorted(folder.iterdir()):
            name = p.name
            if private(name) or (cfg["kind"] == "static" and (p.is_symlink() or name == "node_modules" or (name.startswith(".") and name != ".well-known"))):
                continue
            real = p.resolve()
            if compiler_cache and real.is_relative_to(compiler_cache):
                continue
            if not real.is_relative_to(output):
                raise RuntimeError("Dependency link leaves the packaged directory: " + str(p.relative_to(output)))
            if any(private(part) for part in real.relative_to(output).parts):
                continue
            if p.is_dir():
                if real in lineage:
                    raise RuntimeError("Cyclic package link: " + str(p.relative_to(output)))
                yield from files(p, lineage)
            elif p.is_file():
                yield p, p.relative_to(output).as_posix()
    if cfg["kind"] == "node":
        archive = Path(scratch) / "app.zip"
        total = 0
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as z:
            for path, key in files(output):
                if key == "openship-bootstrap.mjs":
                    raise RuntimeError("openship-bootstrap.mjs is reserved for the Lambda bootstrap")
                total += path.stat().st_size
                if total + ${Buffer.byteLength(config.pageCache ? pageCacheBootstrap(release) : "") + 1024} > 512 * 1024**2:
                    raise RuntimeError("The uncompressed Lambda Web Function package exceeds 512 MiB")
                z.write(path, key)
            if entry not in z.NameToInfo:
                raise RuntimeError("The startup file is excluded from the server package")
            next_dir = (Path(entry).parent / recipe["directory"]).as_posix() if recipe and recipe.get("kind") == "nextjs" else None
            z.writestr("openship-bootstrap.mjs",
                'const [host,port]=process.env.AWS_LAMBDA_HTTP_ENDPOINT.split(":");\\n'
                'process.env.NODE_ENV ??= "production";\\n'
                'Object.assign(process.env,{HOST:host,HOSTNAME:host,PORT:port});\\n'
                + ${config.pageCache ? `'const openshipNextOutput = ' + json.dumps(next_dir) + ';\\n' + ${JSON.stringify(pageCacheBootstrap(release))}` : '""'} +
                'await import(' + json.dumps("./"+quote(entry)) + ');\\n')
        if artifact.get("assets"):
            assets = Path(artifact["assets"]["directory"]).resolve()
            assets.relative_to(root)
            if assets.is_dir():
                print("Uploading immutable browser assets for CloudFront", flush=True)
                upload(["aws","s3","cp",str(assets),"s3://${bucket}/staging/${workspace}/browser/","--recursive","--no-follow-symlinks","--cache-control","public,max-age=31536000,immutable","--only-show-errors"])
                descriptor = Path(scratch)/"delivery.json"
                descriptor.write_text(json.dumps({"base": artifact["assets"]["base"], "framework": built_framework}))
                upload(["aws","s3","cp",str(descriptor),"s3://${bucket}/staging/${workspace}/delivery.json","--only-show-errors"])
        print("Uploading the Lambda package to S3", flush=True)
        upload(["aws","s3","cp",str(archive),"s3://${bucket}/staging/${workspace}/app.zip","--only-show-errors"])
    else:
        if not (output/"index.html").is_file():
            raise RuntimeError("Static output must contain index.html")
        public = Path(scratch)/"public"
        public.mkdir()
        import shutil
        for path, key in files(output):
            dest = public / key
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, dest)
        upload(["aws","s3","cp",str(public),"s3://${bucket}/staging/${workspace}/","--recursive","--only-show-errors"])
    if save_cache: save_cache()
`;
  // Keep the project definition small. CodeBuild unpacks these trusted scripts
  // separately from the repository that checkout.py fetches in PRE_BUILD.
  const archive = Buffer.from(zipSync({
    "checkout.py": strToU8(checkoutScript(bucket, workspace)),
    "build.py": strToU8(script),
  }, { mtime: new Date(1980, 0, 1) }));
  return { key: `source/${workspace}/builder.zip`, archive };
}

export function releaseBuildSpec(bucket: string, kind: AwsBuildInstructions["kind"]) {
  return JSON.stringify({
    version: "0.2",
    env: { shell: "bash", "exported-variables": ["OPENSHIP_COMMAND_TIMES", "OPENSHIP_CHECKOUT_MS"] },
    phases: {
      ...(kind !== "compose" && { install: { "runtime-versions": { nodejs: kind === "node" ? "24" : "22" } } }),
      pre_build: { commands: [[
          'export CODEBUILD_SRC_DIR="${CODEBUILD_SRC_DIR:-$PWD}"',
          `echo '${outputPrefix}Loading the build configuration in CodeBuild'`,
          `for attempt in {1..90}; do
  if aws s3api get-object --bucket '${bucket}' --key "source/$CODEBUILD_BUILD_ARN/builder.zip" "$CODEBUILD_SRC_DIR/builder.zip" >/dev/null 2>&1; then break; fi
  if [ "$attempt" -eq 90 ]; then echo '${outputPrefix}Could not read the build configuration from the job’s S3 workspace.'; exit 1; fi
  sleep 2
done`,
          'python3 -m zipfile -e "$CODEBUILD_SRC_DIR/builder.zip" "$CODEBUILD_SRC_DIR" || exit 1',
        "exec 4>&1",
        `OPENSHIP_CHECKOUT_MS=$(OPENSHIP_REPORT_CHECKOUT_TIME=1 python3 -u "$CODEBUILD_SRC_DIR/checkout.py" 3>&1 > >(sed -u 's/^/${outputPrefix}/' >&4) 2>&1) || exit $?`,
        "export OPENSHIP_CHECKOUT_MS",
      ].join("\n")] },
      // FD 3 carries only the wrapper's numeric timings. App stdout/stderr still
      // stream to CloudWatch, and subprocess.run closes FD 3 in app commands.
      build: { commands: [[
        "exec 4>&1",
        "result=0",
        `OPENSHIP_COMMAND_TIMES=$(OPENSHIP_REPORT_COMMAND_TIMES=1 python3 -u "$CODEBUILD_SRC_DIR/build.py" 3>&1 > >(sed -u 's/^/${outputPrefix}/' >&4) 2>&1) || result=$?`,
        "export OPENSHIP_COMMAND_TIMES",
        '(exit "$result")',
      ].join("\n")] },
    },
  });
}
