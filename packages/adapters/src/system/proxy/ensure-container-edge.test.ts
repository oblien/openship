import { describe, expect, it, vi } from "vitest";

import {
  buildEdgeRunCommand,
  ensureContainerEdge,
  resolveEdgeContainerMounts,
  resolveEdgeImage,
} from "./ensure-container-edge";
import { EDGE_CONTAINER_MOUNTS } from "../../infra/openresty-lua";
import { setManagedImagesFromSource } from "../managed-image";
import { JOURNAL_PATH } from "./takeover-journal";
import type { CommandExecutor } from "../../types";
import type { InstallerConfig } from "../types";

const replacement = vi.hoisted(() => vi.fn());
vi.mock("./replace-edge-container", () => ({ replaceEdgeContainer: replacement }));

const IMAGE = "ghcr.io/oblien/openship-edge:1.2.3";

/**
 * A pre-accepted takeover — the non-interactive equivalent of the operator
 * pressing "Stop it & take over". `stopTargets: []` on purpose: an empty list
 * falls back to `stopTargetsForStatus(status)`, so these tests exercise the stop
 * the PROBE derived (the openresty unit) rather than one the test handed in.
 */
const TAKEOVER: InstallerConfig = { edgePolicy: { mode: "takeover", stopTargets: [] } };

interface BoxOpts {
  listeners?: string;
  desktop?: boolean;
  busyCustomPort?: boolean;
  /** An edge container already present. */
  edgeContainer?: string;
  /** Image ref that container was created from. */
  edgeContainerImage?: string;
  /** Its `.State.Status`. `restarting` is docker's word for a crash loop. */
  edgeStatus?: string;
  /** `docker logs` for our edge container. */
  crashLog?: string;
  /** What the vhost sanitize pass reports back. */
  sanitizeOutput?: string;
  /**
   * A DEPRECATED BARE HOST OpenResty owns 80/443 — a proxy to MIGRATE FROM, which
   * is the only thing it is now: the edge is a container, so a host OpenResty is
   * foreign exactly like a distro nginx or a Caddy.
   */
  hostOpenResty?: boolean;
  /** Something ELSE keeps :80 bound after the owner is stopped. */
  portStaysBound?: boolean;
  dockerMissing?: boolean;
  pullFails?: boolean;
  runFails?: boolean;
  configInvalid?: boolean;
  /** Container starts and validates, but nothing ever binds :80. */
  notListening?: boolean;
  /**
   * The target image ref is ALREADY in the executor's local store — the delivered
   * dev tag (`deliverManagedImage` built it on the control plane and shipped it here).
   * Flips the pull gate: present ⇒ no pull, absent (prod) ⇒ pull.
   */
  imagePresent?: boolean;
  /** Physical path returned by the batched mount-resolve exec, keyed by logical host path. */
  canonicalMounts?: Record<string, string>;
  /** Bind sources reported by Docker for an existing edge, keyed by container path. */
  mountedSources?: Record<string, string>;
  identityLabels?: Record<string, string> | null;
  identityReadFails?: boolean;
  replacementPending?: boolean;
}

/** procfs socket table rows: state 0A = LISTEN, hex 0050 = 80, 01BB = 443. */
const PROC_LISTENING = [
  "  0: 00000000:0050 00000000:0000 0A 00000000:00000000 0 0 1 1 0",
  "  1: 00000000:01BB 00000000:0000 0A 00000000:00000000 0 0 1 2 0",
].join("\n");

/**
 * Records every command so a test can assert on ORDER, not just occurrence.
 *
 * The box is a STATE MACHINE, not a lookup table, because every property under
 * test is about ordering: who holds :80 changes as the host unit is stopped and
 * the container is started, and both `probeEdge` and `waitForPortFree` read the
 * same socket table. A fixture that answered statically would either look like a
 * foreign proxy forever (nothing can ever be taken over) or like a free box
 * forever (the takeover is never proven).
 *
 * Three pieces of state:
 *   - `edgeState`  — our container's `.State.Status` (`docker run` → running,
 *     `docker rm -f` / `docker stop` → gone). This is the ONLY signal that tells
 *     a crash loop from a healthy edge.
 *   - `unitUp`     — the host openresty.service (`disable --now` → down,
 *     `enable --now` / `start` → back up, i.e. a rollback).
 *   - `files`      — a real filesystem for the takeover journal, so
 *     write → read → rollback → clear round-trips instead of silently no-opping.
 */
function box(opts: BoxOpts = {}) {
  const commands: string[] = [];
  replacement.mockReset().mockImplementation(async (_executor, args) => {
    commands.push("replace-edge");
    commands.push(buildEdgeRunCommand(args.container, args.image, args.mounts, args.predecessor.labels, "create"));
    return { swapped: !opts.runFails, down: Boolean(opts.runFails) };
  });
  const files = new Map<string, string>();
  let edgeState = opts.edgeStatus ?? (opts.edgeContainer ? "running" : "");
  let unitUp = Boolean(opts.hostOpenResty);
  // The local image ID the target ref resolves to — non-empty iff the image is
  // already on the box (a delivered dev tag). `imageExistsLocally` reads this: empty
  // (prod) ⇒ pull, present (dev, shipped by deliverManagedImage) ⇒ skip the pull.
  const localImageId = opts.imagePresent ? "sha-present" : "";

  /** Is anything holding the edge ports right now? */
  const served = () =>
    (edgeState === "running" && !opts.notListening) || unitUp || Boolean(opts.portStaysBound);

  const answer = async (cmd: string): Promise<string> => {
    commands.push(cmd);
    if (cmd.includes("_openship-listeners.txt")) return opts.listeners ? `bind ${opts.listeners}` : "";
    if (cmd.startsWith("uname -s && docker info")) return opts.desktop ? "Linux\nDocker Desktop" : "Linux\nDebian";
    if (cmd.includes("openship-bind/http.inc") && opts.notListening) throw new Error("missing socket");
    if (opts.busyCustomPort && cmd.includes("sport = :8080"))
      return 'LISTEN 0 511 *:8080 *:* users:(("nginx",pid=555,fd=6))';
    if (cmd.includes("{{json .Swarm}}")) return '{"LocalNodeState":"inactive"}';
    if (opts.replacementPending && cmd.includes("--filter name='openship-edge-update-'")) return "openship-edge-update-fixture-next";

    if (cmd.startsWith("docker ps --filter name=openship-edge")) {
      return opts.edgeContainer?.includes("openship-edge") ? opts.edgeContainer : "";
    }
    if (cmd.startsWith("docker ps --format") && opts.edgeContainer) {
      return `${opts.edgeContainer}\t${opts.edgeContainerImage ?? IMAGE}`;
    }
    if (cmd.startsWith("docker ps")) return "";
    if (cmd.startsWith("docker version")) return opts.dockerMissing ? "" : "27.0.0";
    if (cmd.includes("{{json .Config.Labels}}")) {
      if (opts.identityReadFails) throw new Error("Docker permission denied");
      if (!edgeState) throw new Error("No such container: openship-edge");
      return `${"a".repeat(64)}\t${JSON.stringify(opts.identityLabels ?? {})}`;
    }
    if (cmd.includes("{{.State.Status}}")) return edgeState;
    // `containerState` asks for run state AND image in one inspect, TAB-separated —
    // answering with a bare image ref parses as `running:"<ref>", image:undefined`,
    // which reads as "no image" and silently skips the update branch.
    if (cmd.includes("{{.State.Running}}")) {
      return opts.edgeContainerImage ? `true\t${opts.edgeContainerImage}` : "";
    }
    // `imageExistsLocally` — `docker image inspect -f '{{.Id}}' <ref>`. Non-empty
    // means the ref is on the box. Must precede the generic inspect catch.
    if (cmd.includes("{{.Id}}")) return localImageId;
    if (cmd.includes("range .HostConfig.Binds")) {
      return EDGE_CONTAINER_MOUNTS.map((mount) => {
        const source = opts.mountedSources?.[mount.container] ??
          opts.canonicalMounts?.[mount.host] ??
          mount.host;
        return `${source}:${mount.container}:z`;
      }).join("\n");
    }
    if (cmd.startsWith("docker inspect")) return "";
    // The batched mount resolve — one exec answers all four `pwd -P`s (#774).
    if (cmd.includes("pwd -P")) {
      return EDGE_CONTAINER_MOUNTS.map(
        (mount) => `__OPENSHIP_MOUNT__\n${opts.canonicalMounts?.[mount.host] ?? mount.host}\n`,
      ).join("");
    }
    if (cmd.startsWith("docker logs")) return opts.crashLog ?? "";
    if (cmd.startsWith("docker rm -f") || cmd.startsWith("docker stop")) {
      edgeState = "";
      return "";
    }

    // The vhost sanitize pass (one shell loop over sites-enabled).
    if (cmd.includes("dropped-catchall")) return opts.sanitizeOutput ?? "";

    if (cmd.includes("openresty -t")) {
      if (opts.configInvalid) throw new Error("nginx: [emerg] invalid config");
      return "syntax is ok";
    }
    if (cmd.includes("openresty -v")) return "openresty/1.27.1.1";

    if (cmd.includes("is-enabled")) return "enabled";
    if (cmd.includes("disable --now")) {
      unitUp = false;
      return "";
    }
    if (cmd.includes("systemctl enable --now") || cmd.startsWith("systemctl start ")) {
      unitUp = true;
      return "";
    }

    // What `probeEdge` sees: the bare host OpenResty, resolved all the way to its
    // systemd unit. Without the cgroup→unit hop the stop target degrades to a raw
    // `kill`, which the master just respawns past.
    if (opts.hostOpenResty && unitUp) {
      if (/sport = :80\b/.test(cmd)) {
        return 'LISTEN 0 511 *:80 *:* users:(("nginx",pid=555,fd=6))';
      }
      if (/sport = :443\b/.test(cmd)) {
        return 'LISTEN 0 511 *:443 *:* users:(("nginx",pid=555,fd=8))';
      }
      if (cmd.includes("-p 555 -o args=")) {
        return "nginx: master process /usr/local/openresty/nginx/sbin/nginx";
      }
      if (cmd.includes("/proc/555/cgroup")) return "0::/system.slice/openresty.service";
      if (cmd.startsWith("systemctl show")) return "OpenResty";
    }

    // `portIsServed` (the rollback's proof) — matched BEFORE the raw socket table,
    // because its command contains both `ss -ltn` and a /proc/net/tcp grep.
    if (cmd.includes("ss -ltn")) return served() ? "yes" : "";
    if (cmd.includes("/proc/net/tcp")) return served() ? PROC_LISTENING : "";

    if (cmd.startsWith("cat ")) {
      const path = cmd.slice(4).split(/\s/)[0];
      if (files.has(path)) return files.get(path) as string;
    }
    if (cmd.startsWith("rm -f ")) {
      files.delete(cmd.slice(6).split(/\s/)[0]);
      return "";
    }
    return "";
  };

  const executor = {
    exec: vi.fn(answer),
    streamExec: vi.fn(async (cmd: string) => {
      commands.push(cmd);
      if (cmd.startsWith("docker pull")) return { code: opts.pullFails ? 1 : 0, output: "" };
      if (cmd.startsWith("docker run")) {
        if (opts.runFails) return { code: 1, output: "" };
        edgeState = "running";
        return { code: 0, output: "" };
      }
      return { code: 0, output: "" };
    }),
    // Every existence check (mount dirs, journal) is true so the takeover path is
    // unaffected — the retired build path was the only conditional probe.
    exists: vi.fn(async () => true),
    readFile: vi.fn(async () => ""),
    // Journal writes go through the executor, not a shell — recorded in `commands`
    // too so a test can assert the journal existed BEFORE the stop it undoes.
    writeFile: vi.fn(async (path: string, content: string) => {
      commands.push(`writeFile ${path}`);
      files.set(path, content);
    }),
    mkdir: vi.fn(async () => {}),
    rm: vi.fn(async () => {}),
  } as unknown as CommandExecutor;

  return { executor, commands, files, onLog: vi.fn() };
}

const idx = (commands: string[], needle: string) => commands.findIndex((c) => c.includes(needle));
const said = (onLog: { mock: { calls: unknown[][] } }) =>
  onLog.mock.calls.map(([l]) => (l as { message?: string })?.message ?? "").join("\n");

/** The stop freeEdgeTargets issues for the host unit — shell-quoted by `sq`. */
const STOP_UNIT = "disable --now 'openresty.service'";
/** The rollback's restore of that same unit. */
const RESTORE_UNIT = "enable --now 'openresty.service'";

describe("resolveEdgeImage", () => {
  it("prefers the caller's pinned ref over env", () => {
    expect(resolveEdgeImage(IMAGE)).toBe(IMAGE);
  });

  it("falls back to registry + version", () => {
    const prev = { ...process.env };
    process.env.OPENSHIP_IMAGE_REGISTRY = "docker.io/oblien";
    process.env.OPENSHIP_VERSION = "9.9.9";
    delete process.env.OPENSHIP_EDGE_IMAGE;
    expect(resolveEdgeImage()).toBe("docker.io/oblien/openship-edge:9.9.9");
    process.env = prev;
  });
});

describe("buildEdgeRunCommand", () => {
  it("runs host-networked with the four state mounts", () => {
    const cmd = buildEdgeRunCommand("openship-edge", IMAGE);
    // Host networking is what lets it own :80/:443 and reach apps on loopback.
    expect(cmd).toContain("--network host");
    expect(cmd).toContain("--restart unless-stopped");
    expect(cmd).toContain("--log-driver json-file");
    expect(cmd).toContain("--log-opt max-size=20m");
    expect(cmd).toContain("--log-opt max-file=3");
    expect(cmd).toContain("'/var/lib/openship/edge/sites-enabled:/usr/local/openresty/nginx/conf/sites-enabled:z'");
    expect(cmd).toContain("'/etc/letsencrypt:/etc/letsencrypt:z'");
    expect(cmd).toContain("'/var/lib/openship/edge/acme:/var/www/acme:z'");
    expect(cmd).toContain("'/opt/openship/static:/opt/openship/static:z'");
  });

  it("uses target-resolved sources without changing container paths (#692)", () => {
    const cmd = buildEdgeRunCommand("openship-edge", IMAGE, [
      {
        host: "/private/var/lib/openship/edge/sites-enabled",
        container: "/usr/local/openresty/nginx/conf/sites-enabled",
      },
      { host: "/private/etc/letsencrypt", container: "/etc/letsencrypt" },
    ]);

    expect(cmd).toContain(
      "'/private/var/lib/openship/edge/sites-enabled:/usr/local/openresty/nginx/conf/sites-enabled:z'",
    );
    expect(cmd).toContain("'/private/etc/letsencrypt:/etc/letsencrypt:z'");
  });
});

describe("resolveEdgeContainerMounts", () => {
  /** Output of the batched resolve script: one marker line, then that mount's segment. */
  const batchOutput = (segments: string[]) =>
    segments.map((s) => `__OPENSHIP_MOUNT__\n${s}\n`).join("");

  const canonical = [
    "/private/var/lib/openship/edge/sites-enabled",
    "/private/etc/letsencrypt",
    "/private/var/lib/openship/edge/acme",
    "/opt/openship/static",
  ];

  it("canonicalizes on the executor's host, not in the API process (#692)", async () => {
    const exec = vi.fn(async (command: string) => {
      if (!command.includes("pwd -P")) throw new Error(`unexpected command: ${command}`);
      return batchOutput(canonical);
    });

    await expect(resolveEdgeContainerMounts({ exec })).resolves.toEqual([
      {
        host: "/private/var/lib/openship/edge/sites-enabled",
        container: "/usr/local/openresty/nginx/conf/sites-enabled",
      },
      { host: "/private/etc/letsencrypt", container: "/etc/letsencrypt" },
      { host: "/private/var/lib/openship/edge/acme", container: "/var/www/acme" },
      { host: "/opt/openship/static", container: "/opt/openship/static" },
    ]);
  });

  // 4 concurrent execs are 4 concurrent channels on ONE multiplexed SSH
  // connection, and sshd hardened to `MaxSessions 3` rejects the fourth —
  // failing edge recovery on any CIS-baseline host.
  it("resolves every mount through a single exec (#774)", async () => {
    const exec = vi.fn(async (_command: string) => batchOutput(canonical));

    await resolveEdgeContainerMounts({ exec });

    expect(exec).toHaveBeenCalledTimes(1);
    const command = exec.mock.calls[0][0];
    for (const mount of EDGE_CONTAINER_MOUNTS) {
      expect(command).toContain(`(cd '${mount.host}' && pwd -P) 2>&1`);
    }
  });

  it("names the failing mount and carries the shell's own words", async () => {
    const exec = vi.fn(async () =>
      batchOutput([
        canonical[0],
        canonical[1],
        "sh: 1: cd: can't cd to /var/lib/openship/edge/acme",
        canonical[3],
      ]),
    );

    await expect(resolveEdgeContainerMounts({ exec })).rejects.toThrow(
      /source \/var\/lib\/openship\/edge\/acme .*can't cd/,
    );
  });

  it("reports a transport failure without inventing a per-mount cause", async () => {
    const exec = vi.fn(async () => {
      throw new Error("(SSH) Channel open failure: open failed");
    });

    await expect(resolveEdgeContainerMounts({ exec })).rejects.toThrow(
      /bind-mount sources on the target host: .*Channel open failure/,
    );
  });

  it("rejects a garbled batch instead of mismapping paths to mounts", async () => {
    const exec = vi.fn(async () => batchOutput(canonical.slice(0, 2)));

    await expect(resolveEdgeContainerMounts({ exec })).rejects.toThrow(/expected 4 paths/);
  });
});

describe("custom Docker edge bindings", () => {
  const listeners = "127.0.0.1:8080 127.0.0.1:8443";

  it("leaves the public proxy running and verifies both configured sockets", async () => {
    const { executor, commands, onLog } = box({ hostOpenResty: true, listeners });
    const result = await ensureContainerEdge(executor, { onLog, image: IMAGE, config: TAKEOVER, verifyTimeoutMs: 0 });
    expect(result.converted).toBe(false);
    expect(commands.join("\n")).not.toMatch(/disable --now|sport = :(80|443)\b/);
    expect(commands.find(c => c.startsWith("docker run"))).toContain(`openship-bind '${listeners}'`);
    expect(commands.some(c => c.includes("0100007F:1F90") && c.includes("0100007F:20FB"))).toBe(true);
  });

  it("refuses takeover on a busy custom port even with an existing consent policy", async () => {
    const { executor, commands, onLog } = box({ listeners, busyCustomPort: true });
    await expect(ensureContainerEdge(executor, { onLog, image: IMAGE, config: TAKEOVER })).rejects.toThrow("8080");
    expect(commands.join("\n")).not.toMatch(/docker run|docker rm|disable --now/);
  });

  it("fails before touching a VM-backed Docker host", async () => {
    const { executor, commands, onLog } = box({ listeners, desktop: true });
    await expect(ensureContainerEdge(executor, { onLog, image: IMAGE })).rejects.toThrow("native Linux");
    expect(commands.join("\n")).not.toMatch(/docker run|docker rm|docker pull/);
  });

  it("blocks a repair after a lost host setting before removing the old container", async () => {
    const { executor, commands, onLog } = box({
      edgeContainer: "openship-edge", edgeStatus: "restarting",
      identityLabels: { "io.openship.edge.listeners": listeners },
    });
    await expect(ensureContainerEdge(executor, { onLog, image: IMAGE })).rejects.toThrow("listener settings changed");
    expect(commands.join("\n")).not.toMatch(/docker run|docker rm/);
  });

  it("cannot mistake a working public proxy for the configured edge", async () => {
    const { executor, onLog } = box({ listeners, hostOpenResty: true, notListening: true });
    await expect(ensureContainerEdge(executor, { onLog, image: IMAGE, verifyTimeoutMs: 0 })).rejects.toThrow("8443");
  });
});

describe("ensureContainerEdge", () => {
  it.each([undefined, "restarting"])("does not repair over an unfinished detached replacement (state=%s)", async (edgeStatus) => {
    const { executor, commands, onLog } = box({
      replacementPending: true,
      edgeContainer: edgeStatus ? "openship-edge" : undefined,
      edgeStatus,
    });
    await expect(ensureContainerEdge(executor, { onLog, image: IMAGE })).rejects.toThrow("edge replacement is in progress");
    expect(commands.some(c => c.startsWith("docker rm") || c.startsWith("docker run"))).toBe(false);
  });
  it("is a no-op when our edge is already running the pinned image", async () => {
    const { executor, commands, onLog } = box({
      edgeContainer: "openship-edge",
      edgeContainerImage: IMAGE,
    });
    const result = await ensureContainerEdge(executor, { onLog, image: IMAGE });

    expect(result).toEqual({ container: "openship-edge", image: IMAGE, converted: false });
    expect(commands.some((c) => c.startsWith("docker pull"))).toBe(false);
  });

  it("recreates a healthy-looking edge whose macOS bind sources are stale (#692)", async () => {
    const canonicalMounts = {
      "/var/lib/openship/edge/sites-enabled": "/private/var/lib/openship/edge/sites-enabled",
      "/etc/letsencrypt": "/private/etc/letsencrypt",
      "/var/lib/openship/edge/acme": "/private/var/lib/openship/edge/acme",
      "/opt/openship/static": "/opt/openship/static",
    };
    const mountedSources = Object.fromEntries(
      EDGE_CONTAINER_MOUNTS.map((mount) => [mount.container, mount.host]),
    );
    const { executor, commands, onLog } = box({
      edgeContainer: "openship-edge",
      edgeContainerImage: IMAGE,
      canonicalMounts,
      mountedSources,
      imagePresent: true,
    });

    const result = await ensureContainerEdge(executor, { onLog, image: IMAGE });

    expect(result.container).toBe("openship-edge");
    const run = commands.find((command) => command.startsWith("docker create"));
    expect(run).toContain(
      "'/private/var/lib/openship/edge/sites-enabled:/usr/local/openresty/nginx/conf/sites-enabled:z'",
    );
    expect(run).toContain("'/private/etc/letsencrypt:/etc/letsencrypt:z'");
  });

  // Docker calls a crash loop "running": `.State.Running == true`, and it shows up in
  // plain `docker ps`, so `resolveOurEdgeContainer` finds it and this branch used to
  // return success. That is the whole "Fix edge" bug — the ONE code path that could
  // have resolved the crash loop (the consent gate, which stops whatever else holds
  // :80) was skipped because the flapper counted as "already installed", so every
  // press logged `edge installed successfully` and left "Edge down" on screen.
  it("REGRESSION: recreates a CRASH-LOOPING edge instead of reporting it installed", async () => {
    const { executor, commands, onLog } = box({
      edgeContainer: "openship-edge",
      edgeContainerImage: IMAGE,
      edgeStatus: "restarting",
      crashLog:
        "2026/08/04 12:00:00 [emerg] 1#1: bind() to 0.0.0.0:80 failed (98: Address already in use)",
      hostOpenResty: true,
    });

    const result = await ensureContainerEdge(executor, {
      onLog,
      image: IMAGE,
      config: TAKEOVER,
      verifyTimeoutMs: 50,
    });

    // It didn't return early, it MIGRATED: the host OpenResty that was holding :80
    // is what the crash loop was about, and it got stopped.
    expect(result.converted).toBe(true);
    expect(commands.some((c) => c.includes(STOP_UNIT))).toBe(true);
    expect(commands.some((c) => c.startsWith("docker run -d"))).toBe(true);
    // And it said the actionable thing, not "container is restarting".
    expect(said(onLog)).toMatch(/isn't serving.*Address already in use/);
  });

  it("updates a running edge that's on an older image", async () => {
    // The edge's Lua + nginx.conf are baked in, so an edge stuck on an old tag serves
    // rules a newer API believes it rewrote. Upgrading the API upgrades the edge.
    const { executor, commands, onLog } = box({
      edgeContainer: "openship-edge",
      edgeContainerImage: "ghcr.io/oblien/openship-edge:1.0.0",
    });
    const result = await ensureContainerEdge(executor, { onLog, image: IMAGE, verifyTimeoutMs: 50 });

    expect(result.updated).toBe(true);
    // Pull before the old one is removed, same rule as the migration path.
    expect(idx(commands, "docker pull")).toBeLessThan(idx(commands, "replace-edge"));
    expect(replacement).toHaveBeenCalledOnce();
    expect(commands.some((c) => c.startsWith("docker rm -f"))).toBe(false);
  });

  it("does not race a server-owned replacement with client-side rollback after connection loss", async () => {
    const { executor, commands, onLog } = box({ edgeContainer: "openship-edge", edgeContainerImage: "edge:old", imagePresent: true });
    replacement.mockRejectedValueOnce(new Error("SSH channel closed"));
    await expect(ensureContainerEdge(executor, { onLog, image: IMAGE })).rejects.toThrow("SSH channel closed");
    expect(replacement).toHaveBeenCalledOnce();
    expect(commands.some(c => c.startsWith("docker rm") || c.startsWith("docker run"))).toBe(false);
  });

  it.each([false, true])("preserves service identity through image update and rollback (failure=%s)", async (runFails) => {
    const identityLabels = {
      "openship.project": "proj-native", "openship.deployment": "dep-current", "openship.service": "edge",
      "com.docker.compose.project": "imported-stack", "com.docker.compose.service": "edge",
      "com.docker.compose.container-number": "1",
      "com.docker.compose.config-hash": "stale-build-hash",
      "org.opencontainers.image.revision": "old-image-revision",
    };
    const { executor, commands, onLog } = box({
      edgeContainer: "openship-edge", edgeContainerImage: "edge:old", identityLabels, runFails,
    });
    await ensureContainerEdge(executor, { onLog, image: IMAGE, verifyTimeoutMs: 50 });
    const runs = commands.filter(command => command.startsWith("docker create"));
    expect(runs).toHaveLength(1);
    for (const run of runs) {
      expect(run).toContain("--label 'openship.project=proj-native'");
      expect(run).toContain("--label 'openship.deployment=dep-current'");
      expect(run).toContain("--label 'openship.service=edge'");
      expect(run).toContain("--label 'com.docker.compose.project=imported-stack'");
      expect(run).toContain("--label 'com.docker.compose.service=edge'");
      expect(run).not.toContain("config-hash");
      expect(run).not.toContain("image.revision");
    }
    expect(replacement.mock.calls[0]?.[1].predecessor.id).toBe("a".repeat(64));
    expect(idx(commands, "{{json .Config.Labels}}")).toBeLessThan(idx(commands, "replace-edge"));
  });

  it.each(["running", "restarting"])("keeps the existing %s edge when its identity cannot be read", async (edgeStatus) => {
    const { executor, commands, onLog } = box({
      edgeContainer: "openship-edge", edgeContainerImage: "edge:old", identityReadFails: true, edgeStatus,
    });
    await expect(ensureContainerEdge(executor, { onLog, image: IMAGE })).rejects.toThrow("permission denied");
    expect(commands.some(command => command.startsWith("docker rm") || command.startsWith("docker run"))).toBe(false);
  });

  it.each(["restarting", "stale mounts"])("keeps a renamed edge's identity when recreating for %s", async (cause) => {
    const { executor, commands, onLog } = box({
      edgeContainer: "renamed-edge", edgeContainerImage: IMAGE,
      edgeStatus: cause === "restarting" ? "restarting" : "running",
      mountedSources: cause === "stale mounts" ? { [EDGE_CONTAINER_MOUNTS[0]!.container]: "/stale/source" } : undefined,
      identityLabels: { "openship.project": "project-one", "openship.service": "edge" },
    });
    await ensureContainerEdge(executor, { onLog, image: IMAGE, verifyTimeoutMs: 50 });
    const inspect = commands.find(command => command.includes("{{json .Config.Labels}}"));
    expect(inspect).toContain("'renamed-edge'");
    const run = commands.find(command => command.startsWith(cause === "stale mounts" ? "docker create" : "docker run -d"));
    expect(run).toContain("--label 'openship.project=project-one'");
    expect(run).toContain("--label 'openship.service=edge'");
  });

  // The mounted vhost dir is HOST state that outlives every container. Our own
  // former bare edge declares `listen 80 default_server`, and the image's nginx.conf
  // declares one too — so a stale conf left there kills the container with
  // `[emerg] a duplicate default server` on EVERY later start, by anyone.
  it("sanitizes the mounted vhost dir on EVERY start, not just after a migration", async () => {
    // No migration at all (nothing owns the ports): the dir can still hold a conf
    // from an older version, so a plain install must clean it too.
    const { executor, commands, onLog } = box({ sanitizeOutput: "" });
    await ensureContainerEdge(executor, { onLog, image: IMAGE, verifyTimeoutMs: 50 });
    expect(idx(commands, "dropped-catchall")).toBeGreaterThanOrEqual(0);
    expect(idx(commands, "dropped-catchall")).toBeLessThan(idx(commands, "docker run"));
  });

  it("sanitizes the dir it inherited from the old proxy, and says what it changed", async () => {
    const { executor, commands, onLog } = box({
      hostOpenResty: true,
      sanitizeOutput: "dropped-catchall /var/lib/openship/edge/sites-enabled/default.conf",
    });

    await ensureContainerEdge(executor, {
      onLog,
      image: IMAGE,
      config: TAKEOVER,
      verifyTimeoutMs: 50,
    });

    // After the old proxy is stopped, before `docker run` — a sanitize that lands
    // after the start is a sanitize that never prevented the crash.
    expect(idx(commands, STOP_UNIT)).toBeLessThan(idx(commands, "dropped-catchall"));
    expect(idx(commands, "dropped-catchall")).toBeLessThan(idx(commands, "docker run"));
    expect(said(onLog)).toMatch(/Dropped catch-all vhost .*default\.conf/);
  });

  it("leaves the running edge alone when the new image can't be pulled", async () => {
    const { executor, commands, onLog } = box({
      edgeContainer: "openship-edge",
      edgeContainerImage: "ghcr.io/oblien/openship-edge:1.0.0",
      pullFails: true,
    });
    const result = await ensureContainerEdge(executor, { onLog, image: IMAGE });

    expect(result.updated).toBe(false);
    expect(commands.some((c) => c.startsWith("docker rm -f"))).toBe(false);
  });

  it("reports the server-owned replacement recovery outcome", async () => {
    const { executor, commands, onLog } = box({
      edgeContainer: "openship-edge",
      edgeContainerImage: "ghcr.io/oblien/openship-edge:1.0.0",
      runFails: true,
    });
    const result = await ensureContainerEdge(executor, { onLog, image: IMAGE, verifyTimeoutMs: 50 });

    expect(result.updated).toBe(false);
    expect(replacement).toHaveBeenCalledOnce();
    // Neither image came up, so the box has NO edge — and that has to be reported,
    // not just logged, or the worst outcome this function has is invisible.
    expect(result.edgeDown).toBe(true);
  });

  it("installs onto a box with no edge at all", async () => {
    const { executor, commands, onLog } = box();
    const result = await ensureContainerEdge(executor, { onLog, image: IMAGE, verifyTimeoutMs: 50 });

    expect(result.converted).toBe(false);
    expect(commands.some((c) => c === `docker pull '${IMAGE}'`)).toBe(true);
    expect(commands.some((c) => c.startsWith("docker run -d"))).toBe(true);
    // Nothing owned the ports: never stop a service, and never journal a rollback.
    expect(commands.some((c) => c.includes("systemctl disable --now"))).toBe(false);
    expect(commands.some((c) => c.startsWith("writeFile"))).toBe(false);
  });

  // A bare host OpenResty is DEPRECATED — including one an older Openship
  // apt-installed. It goes through the ordinary foreign-proxy gate (prompt, site
  // import, journaled stop) like a distro nginx, and there is deliberately no second
  // "decommission the legacy edge" path: a second path is exactly how the first one
  // got skipped.
  it("migrates a deprecated bare host OpenResty, and pulls BEFORE stopping it", async () => {
    const { executor, commands, onLog } = box({ hostOpenResty: true });
    const result = await ensureContainerEdge(executor, {
      onLog,
      image: IMAGE,
      config: TAKEOVER,
      verifyTimeoutMs: 50,
    });

    expect(result.converted).toBe(true);
    // The ordering is the safety property: a registry failure must not be able to
    // leave a live box with its proxy stopped and no container to replace it.
    expect(idx(commands, "docker pull")).toBeGreaterThanOrEqual(0);
    expect(idx(commands, "docker pull")).toBeLessThan(idx(commands, STOP_UNIT));
    // How to put it back is recorded BEFORE it goes down, not after.
    expect(idx(commands, `writeFile ${JOURNAL_PATH}`)).toBeLessThan(idx(commands, STOP_UNIT));
  });

  // The journal is what boot recovery replays. Left behind after a SUCCESSFUL
  // migration, the next reboot dutifully restarts the proxy we just migrated off and
  // it races our edge for :80.
  it("clears the takeover journal once the edge is proven serving", async () => {
    const { executor, files, onLog } = box({ hostOpenResty: true });
    await ensureContainerEdge(executor, {
      onLog,
      image: IMAGE,
      config: TAKEOVER,
      verifyTimeoutMs: 50,
    });

    expect(files.has(JOURNAL_PATH)).toBe(false);
  });

  it("aborts on a failed pull with the old proxy untouched", async () => {
    const { executor, commands, onLog } = box({ hostOpenResty: true, pullFails: true });

    await expect(
      ensureContainerEdge(executor, { onLog, image: IMAGE, config: TAKEOVER }),
    ).rejects.toThrow(/Could not pull the edge image/);
    expect(commands.some((c) => c.includes("systemctl disable --now"))).toBe(false);
    expect(commands.some((c) => c.startsWith("docker run -d"))).toBe(false);
  });

  it("rolls back to the host OpenResty when the container won't start", async () => {
    // This is the failure the auto-migrate-on-deploy path has to survive: the box was
    // serving before we touched it, so it must be serving after we fail.
    const { executor, commands, onLog } = box({ hostOpenResty: true, runFails: true });

    await expect(
      ensureContainerEdge(executor, { onLog, image: IMAGE, config: TAKEOVER }),
    ).rejects.toThrow(/Edge container setup failed/);
    expect(commands.some((c) => c.startsWith("docker rm -f"))).toBe(true);
    expect(commands.some((c) => c.includes(RESTORE_UNIT))).toBe(true);
  });

  it("rolls back when the container starts but its config is invalid", async () => {
    const { executor, commands, onLog } = box({ hostOpenResty: true, configInvalid: true });

    await expect(
      ensureContainerEdge(executor, { onLog, image: IMAGE, config: TAKEOVER }),
    ).rejects.toThrow(/Edge container setup failed/);
    expect(commands.some((c) => c.includes(RESTORE_UNIT))).toBe(true);
  });

  it("rolls back when the container is up but nothing is listening on :80", async () => {
    // `docker run` exiting 0 proves only that the daemon accepted it — a container
    // that starts and immediately dies would otherwise read as a success.
    const { executor, commands, onLog } = box({ hostOpenResty: true, notListening: true });

    await expect(
      ensureContainerEdge(executor, {
        onLog,
        image: IMAGE,
        config: TAKEOVER,
        verifyTimeoutMs: 50,
      }),
    ).rejects.toThrow(/nothing is listening on :80/);
    expect(commands.some((c) => c.includes(RESTORE_UNIT))).toBe(true);
  });

  it("does not pretend to restore a proxy on a box that was already free", async () => {
    const { executor, commands, onLog } = box({ runFails: true });

    await expect(ensureContainerEdge(executor, { onLog, image: IMAGE })).rejects.toThrow();
    expect(commands.some((c) => c.includes("systemctl enable --now"))).toBe(false);
  });

  // No pre-accepted policy and no prompt callback → the gate must REFUSE, not guess.
  // The pull already happened (deliberately: it's the step that must fail while the
  // box is still untouched), but nothing may be stopped or started.
  it("refuses — without touching the proxy — when no consent is available", async () => {
    const { executor, commands, onLog } = box({ hostOpenResty: true });

    await expect(ensureContainerEdge(executor, { onLog, image: IMAGE })).rejects.toThrow(
      /Accept a migrate or takeover to continue/,
    );
    expect(commands.some((c) => c.includes("systemctl disable --now"))).toBe(false);
    expect(commands.some((c) => c.startsWith("docker run -d"))).toBe(false);
    expect(commands.some((c) => c.startsWith("writeFile"))).toBe(false);
  });

  // "I stopped its owner" and ":80 is bindable" are different facts, and only the
  // second one lets our edge start. Installing on the first would start a container
  // that loses the race and crash-loops on `bind() … (98: Address already in use)`
  // while `docker run` exits 0 — i.e. a reported-successful migration of a box that
  // is now serving nothing.
  it("refuses to install — and restores the proxy — when the ports never come free", async () => {
    vi.useFakeTimers();
    try {
      const { executor, commands, onLog } = box({ hostOpenResty: true, portStaysBound: true });
      // The socket-drain wait is a real 15s budget, so drive it with fake timers
      // rather than shrinking the production timeout to suit the test.
      const settled = ensureContainerEdge(executor, {
        onLog,
        image: IMAGE,
        config: TAKEOVER,
      }).then(
        () => null,
        (e: unknown) => e,
      );
      await vi.advanceTimersByTimeAsync(60_000);
      const err = (await settled) as { code?: string; message?: string } | null;

      expect(err?.code).toBe("EDGE_PORTS_STILL_BOUND");
      expect(err?.message).toMatch(/port 80 is still in use/);
      expect(commands.some((c) => c.startsWith("docker run -d"))).toBe(false);
      expect(commands.some((c) => c.includes(RESTORE_UNIT))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses with an actionable message when Docker is missing", async () => {
    const { executor, onLog } = box({ dockerMissing: true });
    await expect(ensureContainerEdge(executor, { onLog, image: IMAGE })).rejects.toThrow(
      /Docker isn't available/,
    );
  });
});

// Create-path image acquisition: pull only when the image ISN'T already on the box.
// In dev, `deliverManagedImage` builds the content-derived `…-dev.<hash>` tag on the
// control plane and ships it here first, so bring-up finds it present and skips the
// pull (the tag is unpublished — a pull would 404). In prod the tag is absent, so it
// pulls `:APP_VERSION` exactly as the pull-path tests above assert.
describe("ensureContainerEdge — image acquisition gate", () => {
  it("pulls on create when the image isn't already on the box (prod)", async () => {
    const { executor, commands, onLog } = box({ imagePresent: false });
    await ensureContainerEdge(executor, { onLog, image: IMAGE, verifyTimeoutMs: 50 });

    expect(commands.some((c) => c === `docker pull '${IMAGE}'`)).toBe(true);
    expect(commands.some((c) => c.startsWith("docker run -d"))).toBe(true);
  });

  it("does NOT pull on create when the image is already present (delivered dev tag)", async () => {
    const { executor, commands, onLog } = box({ imagePresent: true });
    const result = await ensureContainerEdge(executor, { onLog, image: IMAGE, verifyTimeoutMs: 50 });

    expect(result.converted).toBe(false);
    expect(commands.some((c) => c.startsWith("docker pull"))).toBe(false);
    expect(commands.some((c) => c.startsWith("docker run -d"))).toBe(true);
  });

  // From-source (dev) backstop: the tag is unpublished, so an absent image means the
  // control-plane build/ship didn't complete. Pulling can only 404 and blame the
  // registry, so bring-up throws a clear "build didn't complete" error and never pulls.
  it("throws instead of pulling an absent image when managed images are from source", async () => {
    setManagedImagesFromSource("edge", true);
    try {
      const { executor, commands, onLog } = box({ imagePresent: false });
      await expect(
        ensureContainerEdge(executor, { onLog, image: IMAGE, verifyTimeoutMs: 50 }),
      ).rejects.toThrow(/from-source edge image .* isn't on this server/);
      expect(commands.some((c) => c.startsWith("docker pull"))).toBe(false);
    } finally {
      setManagedImagesFromSource("edge", false);
    }
  });

  it("swaps a serving edge onto a new tag with no pull when that tag is already present", async () => {
    // The delivered dev tag differs from the running container's tag (the source hash
    // moved), so it's stale — but it's already on the box, so the swap runs no pull.
    const { executor, commands, onLog } = box({
      edgeContainer: "openship-edge",
      edgeContainerImage: "ghcr.io/oblien/openship-edge:1.0.0",
      imagePresent: true,
    });
    const result = await ensureContainerEdge(executor, { onLog, image: IMAGE, verifyTimeoutMs: 50 });

    expect(result.updated).toBe(true);
    expect(commands.some((c) => c.startsWith("docker pull"))).toBe(false);
    expect(replacement).toHaveBeenCalledOnce();
  });
});
