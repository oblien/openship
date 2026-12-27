import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const EMAIL_DIR = join(import.meta.dirname, "../../../../apps/email");
const SCRIPT = join(EMAIL_DIR, "docker/prepare-dovecot-sieve.sh");
const SAMPLE_SIEVE = join(EMAIL_DIR, "engine/samples/dovecot/dovecot.sieve");
const ENTRYPOINT = readFileSync(join(EMAIL_DIR, "docker/entrypoint.sh"), "utf8");
const DOCKERFILE = readFileSync(join(EMAIL_DIR, "Dockerfile"), "utf8");
const DOVECOT_CONF = readFileSync(join(EMAIL_DIR, "engine/samples/dovecot/dovecot.conf"), "utf8");

const temporaryRoots: string[] = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "openship-dovecot-sieve-"));
  temporaryRoots.push(root);
  const seed = join(root, "seed", "dovecot.sieve");
  const vmail = join(root, "vmail");
  const sieveDir = join(vmail, "sieve");
  mkdirSync(join(root, "seed"), { recursive: true });
  mkdirSync(vmail, { recursive: true });
  return { root, seed, vmail, sieveDir };
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("global Dovecot spam-to-Junk Sieve seeding", () => {
  it("seeds dovecot.sieve onto an empty /var/vmail bind mount with vmail-readable modes", () => {
    const { seed, sieveDir } = fixture();
    const expected = readFileSync(SAMPLE_SIEVE, "utf8");
    writeFileSync(seed, expected);
    // Match iRedMail's dovecot.sh (chmod 0500) on the baked seed file.
    chmodSync(seed, 0o500);

    execFileSync("bash", [SCRIPT, seed, sieveDir]);

    const target = join(sieveDir, "dovecot.sieve");
    const content = readFileSync(target, "utf8");
    expect(content).toBe(expected);
    expect(content).toContain('header :is "X-Spam-Flag" "YES"');
    expect(content).toContain('fileinto "Junk"');
    expect(statSync(sieveDir).mode & 0o777).toBe(0o700);
    expect(statSync(target).mode & 0o777).toBe(0o600);
  });

  it("self-heals existing installations whose /var/vmail already contains mailboxes", () => {
    const { seed, vmail, sieveDir } = fixture();
    const expected = readFileSync(SAMPLE_SIEVE, "utf8");
    writeFileSync(seed, expected);

    const existingMaildir = join(
      vmail,
      "vmail1",
      "example.test",
      "a",
      "l",
      "i",
      "alice",
      "Maildir",
    );
    mkdirSync(existingMaildir, { recursive: true });
    writeFileSync(join(existingMaildir, "sentinel"), "keep-me\n");

    execFileSync("bash", [SCRIPT, seed, sieveDir]);

    expect(readFileSync(join(sieveDir, "dovecot.sieve"), "utf8")).toBe(expected);
    expect(readFileSync(join(existingMaildir, "sentinel"), "utf8")).toBe("keep-me\n");
  });

  it("preserves operator customizations, empty opt-out files, and symlinks", () => {
    const { root, seed, sieveDir } = fixture();
    writeFileSync(seed, readFileSync(SAMPLE_SIEVE, "utf8"));
    mkdirSync(sieveDir, { recursive: true });

    const target = join(sieveDir, "dovecot.sieve");
    const customRule =
      'require ["fileinto"];\nif header :is "X-Spam-Flag" "YES" { fileinto "SpamBox"; }\n';
    writeFileSync(target, customRule);

    execFileSync("bash", [SCRIPT, seed, sieveDir]);
    expect(readFileSync(target, "utf8")).toBe(customRule);

    // An intentionally empty file disables global spam filing and must stay empty.
    writeFileSync(target, "");
    execFileSync("bash", [SCRIPT, seed, sieveDir]);
    expect(readFileSync(target, "utf8")).toBe("");

    // A symlink (even if broken) must never be clobbered.
    rmSync(target);
    const linkTarget = join(root, "custom-outside.sieve");
    symlinkSync(linkTarget, target);
    execFileSync("bash", [SCRIPT, seed, sieveDir]);
    expect(lstatSync(target).isSymbolicLink()).toBe(true);
  });

  it("fails closed when the baked seed file is missing or empty", () => {
    const { seed, sieveDir } = fixture();

    const missing = spawnSync("bash", [SCRIPT, seed, sieveDir], { encoding: "utf8" });
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("missing or empty");

    writeFileSync(seed, "");
    const empty = spawnSync("bash", [SCRIPT, seed, sieveDir], { encoding: "utf8" });
    expect(empty.status).not.toBe(0);
    expect(empty.stderr).toContain("missing or empty");
  });

  it("wires the baked seed in the Dockerfile and runs non-fatally before supervisord", () => {
    // Dovecot expects sieve_before at /var/vmail/sieve/dovecot.sieve (PH_GLOBAL_SIEVE_FILE).
    expect(DOVECOT_CONF).toMatch(/^\s*sieve_before\s*=\s*PH_GLOBAL_SIEVE_FILE\s*$/m);

    // Dockerfile must preserve /var/vmail/sieve outside the mount and fail the build if missing.
    expect(DOCKERFILE).toContain("/opt/openship-mail/seed/sieve");
    expect(DOCKERFILE).toMatch(/\/var\/vmail\/sieve\s+\/opt\/openship-mail\/seed\/sieve/);
    expect(DOCKERFILE).toContain("/opt/openship-mail/seed/sieve/dovecot.sieve");
    expect(DOCKERFILE).toMatch(/FATAL: global Dovecot sieve filter missing/);
    expect(DOCKERFILE).toContain("/opt/openship-mail/prepare-dovecot-sieve.sh");

    // Entrypoint must invoke prepare-dovecot-sieve.sh non-fatally before handing off to supervisord.
    const prepare = ENTRYPOINT.indexOf("prepare-dovecot-sieve.sh");
    const supervisor = ENTRYPOINT.indexOf('exec "$@"');
    expect(prepare).toBeGreaterThan(-1);
    expect(supervisor).toBeGreaterThan(prepare);
    expect(ENTRYPOINT).toMatch(/prepare-dovecot-sieve\.sh[ \t]*\\\r?\n[ \t]*\|\|/);
  });
});
