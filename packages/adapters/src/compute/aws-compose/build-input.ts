import { strToU8, zipSync } from "fflate";
import { checkoutPath, checkoutScript } from "../aws-release/checkout-script";

export interface ImageRecipe {
  name: string;
  tag: string;
  context: string;
  dockerfile: string;
  args: Record<string, string>;
}

// The controller supplies a fixed wrapper, never a repository buildspec. Keep
// checkout credentials, Docker credentials, and build arguments outside the
// checked-out tree. Build every image before logging in or pushing any image.
const dockerBuildScript = `import atexit, json, os, subprocess, tempfile, time
from pathlib import Path

root = ${checkoutPath}.resolve(strict=True)
config = Path(__file__).with_name("images.json")
recipe = json.loads(config.read_text())
config.unlink()
config.with_name("builder.zip").unlink(missing_ok=True)
repository = recipe["repository"]
registry = repository.split("/", 1)[0]
times = {}
def report():
    values = ["", str(times.get("build", "")), str(times.get("push", ""))]
    os.write(3, ",".join(values).encode("ascii"))
if os.environ.get("OPENSHIP_REPORT_COMMAND_TIMES") == "1":
    atexit.register(report)

def docker(phase, service, argv, mask=()):
    started = time.monotonic_ns()
    try:
        # Never include command arguments in a failure traceback.
        with subprocess.Popen(["docker", *argv], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              text=True, errors="replace") as command:
            for line in command.stdout:
                for value in mask:
                    line = line.replace(value, "***")
                print("[" + service + "] " + line, end="", flush=True)
            if command.wait():
                raise SystemExit("Docker " + phase + " failed for " + service)
    finally:
        times[phase] = times.get(phase, 0) + (time.monotonic_ns() - started) // 1_000_000

with tempfile.TemporaryDirectory() as auth:
    os.environ.update(DOCKER_CONFIG=auth, DOCKER_BUILDKIT="1")
    for service in recipe["services"]:
        name = service["name"]
        print("Building Docker image for " + name, flush=True)
        context = (root / service["context"]).resolve(strict=True)
        context.relative_to(root)
        dockerfile = (context / service["dockerfile"]).resolve(strict=True)
        dockerfile.relative_to(context)
        if not context.is_dir() or not dockerfile.is_file():
            raise SystemExit("Expected a Docker context and Dockerfile for " + name)
        args = ["build", "--progress=plain", "--platform=linux/amd64", "--file", str(dockerfile),
                "--tag", repository + ":" + service["tag"]]
        for key, value in service["args"].items():
            args.extend(["--build-arg", key + "=" + value])
        mask = sorted({s for value in service["args"].values() for s in value.splitlines() if s}, key=len, reverse=True)
        docker("build", name, [*args, str(context)], mask)
    password = subprocess.check_output(["aws", "ecr", "get-login-password", "--region", os.environ["AWS_DEFAULT_REGION"]])
    subprocess.run(["docker", "login", "--username", "AWS", "--password-stdin", registry],
                   input=password, check=True, stdout=subprocess.DEVNULL)
    del password
    for service in recipe["services"]:
        print("Pushing " + service["name"] + " to private ECR", flush=True)
        docker("push", service["name"], ["push", repository + ":" + service["tag"]])
`;

export function imageBuildInput(
  bucket: string,
  workspace: string,
  repository: string,
  services: ImageRecipe[],
) {
  return Buffer.from(
    zipSync(
      {
        "checkout.py": strToU8(checkoutScript(bucket, workspace)),
        "build.py": strToU8(dockerBuildScript),
        "images.json": strToU8(JSON.stringify({ repository, services })),
      },
      { mtime: new Date(1980, 0, 1) },
    ),
  );
}
