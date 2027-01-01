// Cross-compile once at build time. The Docker daemon can use a different
// architecture from the API process that delivers the helper.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
const source = dirname(script);
const dist = join(source, "dist");
const files = ["main_linux.go", "match.go"];
const architectures = ["amd64", "arm64"];

function fingerprint() {
  const hash = createHash("sha256");
  for (const file of [...files, "build.mjs"]) hash.update(readFileSync(join(source, file)));
  for (const arch of architectures) hash.update(readFileSync(join(dist, arch + ".tar.gz")));
  return hash.digest("hex");
}

function build() {
  // The API Dockerfile supplies the result from its Go build stage.
  const stamp = join(dist, "build.sha256");
  if (
    existsSync(stamp) &&
    architectures.every((arch) => existsSync(join(dist, arch + ".tar.gz"))) &&
    readFileSync(stamp, "utf8") === fingerprint()
  )
    return;
  mkdirSync(dist, { recursive: true });
  const tmp = mkdtempSync(join(dist, "build-"));
  try {
    for (const arch of architectures) {
      const bin = "volume-archive";
      execFileSync(
        "go",
        ["build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w", "-o", join(tmp, bin), ...files],
        {
          cwd: source,
          env: { ...process.env, GOOS: "linux", GOARCH: arch, CGO_ENABLED: "0" },
          stdio: "inherit",
        },
      );
      const name = arch + ".tar.gz";
      // USTAR keeps build-host extended attributes out of the Linux archive.
      execFileSync("tar", ["--format=ustar", "-czf", name, bin], {
        cwd: tmp,
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });
      renameSync(join(tmp, name), join(dist, name));
    }
    writeFileSync(stamp, fingerprint());
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function stageVolumeArchiveAssets(target) {
  build();
  mkdirSync(target, { recursive: true });
  for (const arch of architectures) {
    const name = arch + ".tar.gz";
    copyFileSync(join(dist, name), join(target, name));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === script) build();
