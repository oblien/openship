import { createHash } from "node:crypto";
import type { AwsReleaseRequest } from "./index";

export function buildCachePrefix(
  request: Pick<AwsReleaseRequest, "projectId" | "instructions" | "cacheSource" | "buildEnv">,
) {
  if (!request.cacheSource || request.instructions.buildCache === false) return;
  const { pageCache, buildCache, ...build } = request.instructions;
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "v1",
        request.projectId,
        request.cacheSource,
        build,
        Object.entries(request.buildEnv).sort(),
      ]),
    )
    .digest("hex");
  // The private staging lifecycle already expires inactive caches on existing projects.
  return "staging/build-cache/" + digest;
}

// Only package downloads and incremental compiler inputs cross builds. Neither installed
// dependencies nor Next's runtime data/ISR caches are restored into a release.
export const buildCacheScript = String.raw`
import errno, hashlib, shutil, stat, zlib
cache_errors = (OSError, ValueError, KeyError, EOFError, RuntimeError, zipfile.BadZipFile, zlib.error, subprocess.SubprocessError)

def build_cache(root, checkout, bucket, prefix, recipe, scratch, write_prefix):
    try:
        return prepare_cache(root, checkout, bucket, prefix, recipe, scratch, write_prefix)
    except cache_errors:
        print("Build cache unavailable; continuing the build", flush=True)

def prepare_cache(root, checkout, bucket, prefix, recipe, scratch, write_prefix):
    signature = hashlib.sha256()
    signature.update(subprocess.check_output(["node", "-p", "process.version + '/' + process.arch"]))

    locked = False
    npm_configured = False
    for directory in (root, *root.parents):
        npm_configured |= (directory / ".npmrc").is_file()
        for name in ("package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"):
            lock = directory / name
            if lock.is_file() and lock.resolve().is_relative_to(checkout.resolve()):
                signature.update(str(lock.relative_to(checkout)).encode() + b"\0" + hashlib.sha256(lock.read_bytes()).digest())
                locked = True
        if directory == checkout: break
    if not locked: return None
    filename = signature.hexdigest() + ".zip"
    archive = Path(scratch) / "compiler-cache.zip"
    # Keep npm's dedicated cache outside the checkout and leave user-configured caches alone.
    dirs = {}
    if not npm_configured and not any(k.lower() == "npm_config_cache" for k in env):
        env["npm_config_cache"] = str(Path(scratch).resolve() / "npm")
        dirs["npm"] = Path(env["npm_config_cache"]) / "_cacache"
    if recipe.get("kind") == "nextjs" or cfg.get("stack") == "nextjs":
        # A generic Node project may have retained an output override while Next uses .next.
        directories = dict.fromkeys([recipe.get("directory", ".next"), ".next"])
        for i, output_dir in enumerate(directories):
            for compiler in ("webpack", "swc", "turbopack"):
                dirs[str(i) + "-" + compiler] = root / output_dir / "cache" / compiler
    limit = 256 * 1024**2
    def aws(operation, *options):
        key = (write_prefix if operation == "put-object" else prefix) + "/" + filename
        return subprocess.run(["aws","s3api",operation,"--bucket",bucket,"--key",key,*options],
                              capture_output=True, timeout=45)
    try:
        get = aws("get-object", "--range", "bytes=0-285212671", str(archive))
        if get.returncode == 0:
            # Validate the whole snapshot in scratch before making it visible to the compiler.
            restored = Path(scratch) / "restored"
            with zipfile.ZipFile(archive) as z:
                infos = z.infolist()
                if len(infos) > 50000 or sum(i.file_size for i in infos) > limit:
                    raise ValueError("cache too large")
                for i in infos:
                    path = Path(i.filename)
                    if path.is_absolute() or ".." in path.parts or len(path.parts) < 2 or path.parts[0] not in dirs:
                        raise ValueError("invalid cache member")
                z.extractall(restored)
            for name, dest in dirs.items():
                if (restored/name).is_dir() and dest.resolve() == dest and not dest.exists():
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    source = restored/name
                    try:
                        source.rename(dest)
                    except OSError as err:
                        if err.errno != errno.EXDEV:
                            raise
                        # Scratch and checkout may use different mounts. Keep
                        # partial copies out of the compiler's cache directory.
                        with tempfile.TemporaryDirectory(dir=dest.parent) as stage:
                            copy = Path(stage) / "cache"
                            shutil.copytree(source, copy)
                            copy.rename(dest)
            print("Restored build cache", flush=True)
        else:
            print("Starting with a cold build cache", flush=True)
    except cache_errors:
        print("Build cache unavailable; continuing the build", flush=True)
    def save():
        try:
            pending, size = [], 0
            # Prefer a complete compiler cache. Large caches can be skipped without
            # spending build minutes compressing a snapshot that cannot be saved.
            for name, folder in sorted(dirs.items(), key=lambda item: item[0] == "npm"):
                if folder.resolve() != folder or not folder.is_dir(): continue
                group, group_size = [], 0
                for base, children, files in os.walk(folder, followlinks=False):
                    for filename in files:
                        p = Path(base) / filename
                        info = p.lstat()
                        if not stat.S_ISREG(info.st_mode): continue
                        group_size += info.st_size
                        group.append((p, name + "/" + str(p.relative_to(folder))))
                        if size + group_size > limit or len(pending) + len(group) > 50000: break
                    if size + group_size > limit or len(pending) + len(group) > 50000: break
                else:
                    size += group_size
                    pending.extend(group)
                    continue
                print("Skipped an oversized build cache directory", flush=True)
            if not pending: return
            with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as z:
                for path, member in pending: z.write(path, member)
            saved = aws("put-object", "--body", str(archive), "--if-none-match", "*")
            if saved.returncode == 0:
                print("Saved build cache", flush=True)
            elif b"PreconditionFailed" in saved.stderr or b"ConditionalRequestConflict" in saved.stderr:
                print("A cache snapshot is already staged for this job", flush=True)
            else:
                print("Build completed without saving a cache", flush=True)
        except cache_errors:
            print("Build completed without saving a cache", flush=True)
    return save
`;
