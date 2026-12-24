// CodeBuild workers are isolated. A stable project path lets incremental compilers
// recognize their inputs across workers, even when CODEBUILD_SRC_DIR changes.
export const checkoutPath = 'Path(os.environ.get("OPENSHIP_CHECKOUT_DIR") or (Path(os.environ["CODEBUILD_SRC_DIR"]) / "openship-source"))';

/** Runs in CodeBuild's trusted pre_build phase, before any repository commands. */
export function checkoutScript(bucket: string, release: string) {
  return `import base64, json, os, subprocess, tempfile, time, urllib.error, urllib.request, zipfile
from pathlib import Path

bucket = ${JSON.stringify(bucket)}
prefix = ${JSON.stringify("source/" + release + "/")}
target = ${checkoutPath}
if target.exists() or target.is_symlink():
    raise RuntimeError("The CodeBuild checkout directory must be empty")

with tempfile.TemporaryDirectory(dir=target.parent) as scratch:
    os.chmod(scratch, 0o700)
    receipt = Path(scratch) / "receipt"
    args = ["aws", "s3api", "get-object", "--bucket", bucket, "--key", prefix + "checkout.version", str(receipt)]
    print("Waiting for OpenShip to authorize the source checkout", flush=True)
    for attempt in range(90):
        if subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
            break
        time.sleep(2)
    else:
        raise RuntimeError("Timed out waiting for OpenShip to authorize this source checkout")
    source_file = Path(scratch) / "checkout.json"
    version = ["--bucket", bucket, "--key", prefix + "checkout.json", "--version-id", receipt.read_text()]
    subprocess.run(["aws", "s3api", "get-object", *version, str(source_file)], stdout=subprocess.DEVNULL, check=True)
    source = json.loads(source_file.read_text())
    source_file.unlink()
    subprocess.run(["aws", "s3api", "delete-object", *version], stdout=subprocess.DEVNULL, check=True)

    started = time.monotonic_ns()
    if source["method"] == "archive":
        print("Downloading the authorized commit archive in AWS", flush=True)
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args):
                return None
        archive = Path(scratch) / "repo.zip"
        try:
            with urllib.request.build_opener(NoRedirect).open(source["url"], timeout=120) as response, archive.open("wb") as dest:
                while chunk := response.read(1024 * 1024):
                    if dest.tell() + len(chunk) > 128 * 1024**2:
                        raise RuntimeError("Source archive exceeds 128 MiB")
                    dest.write(chunk)
        except (OSError, ValueError):
            raise RuntimeError("Could not download the authorized commit archive") from None
        unpack = Path(scratch) / "source"
        with zipfile.ZipFile(archive) as z:
            entries = z.infolist()
            if not entries or len(entries) > 100000 or sum(i.file_size for i in entries) > 1024**3:
                raise RuntimeError("Repository archive exceeds the build input limits")
            if any(Path(i.filename).is_absolute() or ".." in Path(i.filename).parts for i in entries):
                raise RuntimeError("Unsafe repository archive path")
            z.extractall(unpack)
            for i in entries:
                if i.external_attr >> 16 & 0o111 and not i.is_dir():
                    (unpack / i.filename).chmod(0o755)
        checkout, = unpack.iterdir()
        checkout.rename(target)
    elif source["method"] == "git":
        print("Checking out the pinned Git commit in AWS", flush=True)
        env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"}
        git = ["git", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "http.followRedirects=false",
               "-c", "credential.helper=", "-c", "core.hooksPath=/dev/null"]
        subprocess.run([*git, "init", "--quiet", str(target)], env=env, check=True)
        fetch_env = dict(env)
        if auth := source.get("auth"):
            basic = base64.b64encode((auth["username"] + ":" + auth["token"]).encode()).decode()
            fetch_env.update(GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="http." + source["url"] + ".extraHeader", GIT_CONFIG_VALUE_0="Authorization: Basic " + basic)
        commit = source["commit"]
        fetch = subprocess.run([*git, "fetch", "--quiet", "--no-tags", "--depth=1", "--", source["url"], commit],
                               cwd=target, env=fetch_env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if fetch.returncode or subprocess.check_output([*git, "rev-parse", "FETCH_HEAD"], cwd=target, env=env).decode().strip() != commit.lower():
            raise RuntimeError("Could not fetch the selected Git commit. Check repository access.")
        subprocess.run([*git, "checkout", "--quiet", "--detach", commit], cwd=target, env=env, check=True)
    else:
        raise RuntimeError("Unsupported build source checkout method")
    if os.environ.get("OPENSHIP_REPORT_CHECKOUT_TIME") == "1":
        os.write(3, str((time.monotonic_ns() - started) // 1_000_000).encode("ascii"))
    original = Path(os.environ["CODEBUILD_SRC_DIR"]) / "openship-source"
    if original != target:
        original.symlink_to(target, target_is_directory=True)
`;
}
