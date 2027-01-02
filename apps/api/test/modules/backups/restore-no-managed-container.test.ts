/**
 * #434: "restore hangs forever in `applying`, and cancel is refused."
 *
 * The reported symptom had nothing to do with the function the issue blamed.
 * `runApply` stopped the service unconditionally and always started it back, so
 * a service whose real container is owned by the DEPLOYMENT (single-app
 * projects: `service_deployment` has no row, which is what
 * `liveContainerIdForService` reads) reached `startService` with a null
 * containerId — which throws on docker — after the extract had already run. The
 * row could never reach a terminal state.
 *
 * Three things had to change together, and this file pins all three:
 *
 *   resolve   — the handle falls back to `deployment.containerId`, but only where
 *               the two cannot differ (dial-able ref, exactly one service row).
 *   gate      — stop only what is running, start only what we stopped. A volume
 *               restore mounts the volume into a separate helper, so a stopped or
 *               container-less service is a legitimate target, not an error.
 *   preflight — the genuinely unrunnable shapes fail in PREPARE, in seconds,
 *               naming what is missing. That is the "fast clear failure" the
 *               issue asked for, and it is why fixing the hang alone would have
 *               been a worse bug: a guaranteed failure instead of an infinite wait.
 *
 * The executor is the REAL DockerBackupExecutor over a fake daemon, because
 * `listSources`' two-source-of-truth behaviour (a live container's mounts vs the
 * DB's declared volumes under project-scoped names) is exactly what the
 * preflight reasons about, and the ids the two tiers produce differ. Only
 * `receiveStream` is replaced — with a stand-in that keeps its target resolution
 * and drops only the helper container. The extract itself belongs to the
 * adapters tests and the real-daemon E2E.
 */

import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { matchBackupSource } from "../../../../../packages/adapters/src/backup/common/source-match";
import { DockerBackupExecutor } from "../../../../../packages/adapters/src/backup/executors/docker";
import type {
  ReceiveStreamOpts,
  ServiceHandle,
} from "../../../../../packages/adapters/src/backup/types";

const ARCHIVE = Buffer.from("tar-bytes");

interface Tr {
  status: string;
  patch?: Record<string, unknown>;
}

const h = vi.hoisted(() => ({
  controlPlane: false,
  /** Fake daemon: container id → inspect payload. Absent = 404. */
  containers: new Map<string, { Running: boolean; Mounts: unknown[] }>(),
  /** `service.volumes` on the DB row. */
  volumes: [] as string[],
  /** Every service row the project has — the single-row rule keys off this. */
  serviceIds: ["svc_1"] as string[],
  activeDeploymentId: null as string | null,
  depContainerId: null as string | null,
  liveContainerId: null as string | null,
  /** Force listSources to fail, standing in for an unreachable host. */
  probeError: null as string | null,
  offlineVolumeRestore: true,
  /** The real Docker receiver stages. This double applies immediately unless set. */
  deferVolumeReplace: false,
  destinationWrites: 0,
  cancelBeforeReplace: false,
  /** Force receiveStream to fail with a PLAIN Error, the way a tar failure,
   *  an ENOSPC or the idle watchdog does — after the target was cleared. */
  receiveError: null as string | null,
  receiveOpenError: null as string | null,
  applyReadError: null as string | null,
  applyBody: null as Readable | null,
  applyBytes: null as Buffer | null,
  /** What `redis-cli CONFIG GET appendonly` reports. "yes" means the RDB would
   *  be ignored at startup, so the restore must refuse rather than no-op. */
  appendonly: "no",
  artifacts: [] as unknown[],
  runOrganization: "org_1",
  policyProject: "prj_1",
  policyReads: 0,
  pathPolicy: null as { paths: string[]; clearPath: boolean } | null,
  /** Ordered log of everything that touches the target. */
  calls: [] as string[],
  transitions: [] as Tr[],
  row: null as Record<string, unknown> | null,
  waiters: [] as Array<{ pred: (t: Tr) => boolean; resolve: (t: Tr) => void }>,
}));

vi.mock("@repo/db", () => ({
  withAdvisoryLock: async (_key: string, work: () => Promise<unknown>) => work(),
  repos: {
    backupRun: {
      findById: async () => ({
        id: "bkr_1",
        status: "succeeded",
        destinationId: "dst_1",
        organizationId: h.runOrganization,
        projectId: "prj_1",
        serviceId: "svc_1",
        sourceKind: "service",
        policyId: h.pathPolicy ? "policy" : null,
        manifestKey: null,
        deletedAt: null,
        artifacts: h.artifacts,
      }),
    },
    backupPolicy: {
      findById: async () => {
        h.policyReads++;
        return h.pathPolicy ? { projectId: h.policyProject, payloadConfig: h.pathPolicy } : undefined;
      },
    },
    backupDestination: {
      findById: async () => ({ id: "dst_1", organizationId: "org_1", name: "local" }),
    },
    backupRestore: {
      findActiveByRunId: async () => undefined,
      create: async (row: Record<string, unknown>) => {
        h.row = { ...row };
        return h.row;
      },
      findById: async () => h.row,
      claimApply: async () => {
        if (h.row?.status !== "prepared" || h.row.cancelRequested === true) {
          return "state_changed";
        }
        h.row.status = "applying";
        return "claimed";
      },
      requestCancel: async () => h.row,
      transition: async (_id: string, status: string, patch?: Record<string, unknown>) => {
        const tr: Tr = { status, patch };
        h.transitions.push(tr);
        Object.assign(h.row!, { status }, patch ?? {});
        for (const w of [...h.waiters]) {
          if (w.pred(tr)) {
            h.waiters.splice(h.waiters.indexOf(w), 1);
            w.resolve(tr);
          }
        }
      },
    },
    project: {
      findById: async () => ({
        id: "prj_1",
        organizationId: "org_1",
        name: "shop",
        slug: "shop",
        appTemplateId: h.controlPlane ? "openship" : null,
        activeDeploymentId: h.activeDeploymentId,
      }),
      listEnvVars: async () => [],
      // serviceHandleFor reads env through the SCOPED map (project-level and
      // service-scoped, per environment) rather than every row in the project.
      getEnvMap: async () => ({}),
    },
    service: {
      findById: async () => ({
        id: "svc_1",
        projectId: "prj_1",
        name: "db",
        image: "postgres:16",
        environment: {},
        volumes: h.volumes,
        namespaceVolumes: true,
      }),
      listByProject: async () => h.serviceIds.map((id) => ({ id })),
    },
    deployment: {
      findById: async () => ({ id: "dep_1", projectId: "prj_1", organizationId: "org_1", containerId: h.depContainerId, meta: {} }),
    },
  },
}));

/**
 * The real executor over a fake daemon, minus the helper container.
 *
 * `receiveStream` keeps the part under test — resolving the recorded source id
 * against what `listSources` can see right now — and records the PHYSICAL volume
 * it resolved to, because restoring into the wrong volume is the failure mode
 * that matching exists to prevent.
 */
class TestExecutor extends DockerBackupExecutor {
  get supportsOfflineVolumeRestore() { return h.offlineVolumeRestore; }
  get defersDestinationWrite() { return h.deferVolumeReplace; }
  async listSources(service: ServiceHandle) {
    if (h.probeError) throw new Error(h.probeError);
    return super.listSources(service);
  }

  async receiveStream(
    service: ServiceHandle,
    targetSourceId: string,
    body: Readable,
    opts?: ReceiveStreamOpts,
  ): Promise<{ bytesWritten: number }> {
    opts?.signal?.throwIfAborted();
    const source = matchBackupSource(await this.listSources(service), targetSourceId, opts?.recordedVolume);
    if (!source) {
      throw new Error(`Restore target "${targetSourceId}" not found on service ${service.name}`);
    }
    h.calls.push(`receive:${source.source}`);
    if (h.receiveOpenError) throw new Error(h.receiveOpenError);
    // Drain, so the apply-time hasher sees the whole archive as a real extract
    // would. A stub that ignored the body would silently disable that check.
    for await (const chunk of body) void chunk;
    if (h.cancelBeforeReplace && h.row) h.row.cancelRequested = true;
    // A staging receiver verifies the drained archive before the write below.
    // The default double still models a helper that already cleared its target.
    if (this.defersDestinationWrite) await opts?.beforeReplace?.();
    h.destinationWrites += 1;
    // Thrown AFTER the call is logged, because that is the real ordering: the
    // helper clears the target in its prelude, so by the time an extract fails the
    // volume is already empty.
    if (h.receiveError) throw new Error(h.receiveError);
    return { bytesWritten: ARCHIVE.byteLength };
  }

  /**
   * Records whether the container was RUNNING at the moment a through-container payload
   * was restored, which is the whole question for pg_dump/mysql_dump/mongo_dump/
   * custom_command: their `restore()` is a `docker exec`, and a real daemon answers
   * `409 container stopped/paused` if the orchestrator has stopped it first.
   */
  async pipeIntoCommand(
    service: ServiceHandle,
    _cmd: string[],
    body: Readable,
    _opts?: unknown,
  ): Promise<{ code: number; stderr: string }> {
    const running = h.containers.get(service.containerId ?? "")?.Running ?? false;
    h.calls.push(`exec:${running ? "running" : "STOPPED"}`);
    for await (const chunk of body) void chunk;
    return { code: 0, stderr: "" };
  }

  /**
   * Producers also plain-exec for probes — the redis one asks `CONFIG GET appendonly`
   * before it will write, because an AOF-enabled Redis loads its append-only file at
   * startup and would ignore a restored RDB entirely. Use the real --raw reply shape.
   */
  async execStream(
    _service: ServiceHandle,
    cmd: string[],
    _opts?: unknown,
  ): Promise<{ stdout: Readable; awaitExit: Promise<{ code: number; stderr: string }> }> {
    const joined = cmd.join(" ");
    h.calls.push(`probe:${joined.includes("appendonly") ? "appendonly" : "config"}`);
    if (joined.includes("mv -f")) h.calls.push("replace");
    if (joined.includes("CONFIG SET save '3600 1'")) h.calls.push("restore-save");
    const out = joined.includes("appendonly") ? `appendonly\n${h.appendonly}\n`
      : joined.includes("CONFIG GET save") ? "save\n3600 1\n" : "OK\n";
    return {
      stdout: Readable.from([Buffer.from(out)]),
      awaitExit: Promise.resolve({ code: 0, stderr: "" }),
    };
  }
}

const fakeDaemon = {
  // Existing restores here all use verified legacy volume names.
  getVolume: (name: string) => ({
    inspect: async () => {
      if (!name.startsWith("openship-shop-")) throw Object.assign(new Error("missing"), { statusCode: 404 });
      return { Labels: { "openship.project": "prj_1" } };
    },
  }),
  getContainer: (id: string) => ({
    inspect: async () => {
      const found = h.containers.get(id);
      if (!found) {
        const err = new Error(`no such container ${id}`) as Error & { statusCode: number };
        err.statusCode = 404;
        throw err;
      }
      return { State: { Running: found.Running }, Mounts: found.Mounts };
    },
    stop: async () => {
      h.calls.push("stop");
      const found = h.containers.get(id);
      if (found) found.Running = false;
    },
    start: async () => {
      h.calls.push("start");
      const found = h.containers.get(id);
      if (found) found.Running = true;
    },
  }),
};

vi.mock("@repo/adapters", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@repo/adapters")>();
  return {
    ...actual,
    resolveDestination: () => ({
      head: async () => ({ sizeBytes: ARCHIVE.byteLength, uploadedAt: new Date(0) }),
      get: async () => {
        if (h.row?.status !== "applying") return Readable.from([ARCHIVE]);
        h.applyBody = h.applyReadError
          ? new Readable({ read() { this.destroy(new Error(h.applyReadError!)); } })
          : h.receiveOpenError
            ? new Readable({ read() { this.push(ARCHIVE); } })
            : Readable.from([h.applyBytes ?? ARCHIVE]);
        return h.applyBody;
      },
    }),
    resolveExecutor: () => new TestExecutor({ docker: fakeDaemon, assertBackupAccess: async () => {} } as never),
  };
});

vi.mock("@repo/platform/engine/modules/backups/restore.sse", () => ({
  restoreRunBus: { publish: () => {}, subscribe: () => () => {} },
}));

vi.mock("@repo/platform/engine/lib/deployment-runtime", () => ({
  // The orchestrator releases the runtime it resolved when the run ends; these
  // stubs hold no transport, so the release is a no-op here.
  disposeRuntime: () => {},
  disposePlatform: () => {},
  resolveDeploymentPlatform: async () => ({ platform: { runtime: { name: "docker", supports: (cap: string) => cap === "isolatedExec" } } }),
  resolveTargetPlatform: async () => ({ runtime: { name: "bare" } }),
}));
vi.mock("@repo/platform/engine/lib/encryption", () => ({ decryptEnvMap: (v: unknown) => v }));
vi.mock("@repo/platform/engine/lib/job-runner/index", () => ({
  getJobRunner: async () => ({ enqueueRun: async () => {} }),
}));
vi.mock("@repo/platform/engine/lib/notification-dispatcher", () => ({
  notification: { emit: () => {} },
}));
vi.mock("@repo/platform/engine/modules/backup-destinations/hydrate-server", () => ({
  toAdapterRow: async (row: unknown) => row,
}));
vi.mock("@repo/platform/engine/modules/services/service-container", () => ({
  liveContainerIdForService: async () => h.liveContainerId,
  liveContainerForService: async () => ({ containerId: h.liveContainerId, running: null }),
}));

import { RestoreOrchestrator } from "@repo/platform/engine/modules/backups/restore.orchestrator";

const TOKEN = "t".repeat(32);
const CTX = { organizationId: "org_1", userId: "usr_1" } as never;
const TERMINAL = ["succeeded", "failed", "cancelled", "server_error"];

/** A volume artifact as the volume producer records it. */
const volumeArtifact = (volumeId: string) => ({
  name: `volume-${volumeId}.tar.zst`,
  key: `org_1/bkr_1/volume-${volumeId}.tar.zst`,
  sha256: null,
  sizeBytes: ARCHIVE.byteLength,
  payloadKind: "volume",
  metadata: { volumeId, compression: "zstd" },
});

function waitFor(pred: (t: Tr) => boolean): Promise<Tr> {
  const already = h.transitions.find(pred);
  if (already) return Promise.resolve(already);
  return new Promise((resolve) => {
    h.waiters.push({ pred, resolve });
  });
}

/** Prepare only — for the shapes that are supposed to die here. */
async function prepare(): Promise<Tr> {
  const settled = waitFor((t) => t.status === "prepared" || TERMINAL.includes(t.status));
  await new RestoreOrchestrator().beginPrepare({
    runId: "bkr_1",
    trigger: { source: "manual", userId: "usr_1" } as never,
    confirmationToken: TOKEN,
  });
  return settled;
}

/** Prepare, then apply, and return the terminal transition. */
async function restore(): Promise<Tr> {
  const orch = new RestoreOrchestrator();
  const prepared = waitFor((t) => t.status === "prepared" || TERMINAL.includes(t.status));
  const { restoreId } = await orch.beginPrepare({
    runId: "bkr_1",
    trigger: { source: "manual", userId: "usr_1" } as never,
    confirmationToken: TOKEN,
  });
  const first = await prepared;
  if (first.status !== "prepared") return first;

  const done = waitFor((t) => TERMINAL.includes(t.status));
  await orch.apply(CTX, restoreId, TOKEN);
  return done;
}

const preparedMeta = () =>
  (h.transitions.find((t) => t.status === "prepared")?.patch?.meta ?? {}) as Record<
    string,
    unknown
  >;

beforeEach(() => {
  h.controlPlane = false;
  h.containers.clear();
  h.volumes = [];
  h.serviceIds = ["svc_1"];
  h.activeDeploymentId = null;
  h.depContainerId = null;
  h.liveContainerId = null;
  h.probeError = null;
  h.offlineVolumeRestore = true;
  h.deferVolumeReplace = false;
  h.destinationWrites = 0;
  h.cancelBeforeReplace = false;
  h.receiveError = null;
  h.receiveOpenError = null;
  h.applyReadError = null;
  h.applyBody = null;
  h.applyBytes = null;
  h.appendonly = "no";
  h.artifacts = [];
  h.pathPolicy = null;
  h.runOrganization = "org_1";
  h.policyProject = "prj_1";
  h.policyReads = 0;
  h.calls.length = 0;
  h.transitions.length = 0;
  h.row = null;
  h.waiters.length = 0;
});

describe("the unrunnable shapes fail in prepare, in seconds", () => {
  it("refuses an offline volume restore when stopping the service stops filesystem access", async () => {
    h.offlineVolumeRestore = false;
    h.volumes = ["pgdata:/var/lib/postgresql/data"];
    h.artifacts = [volumeArtifact("openship-shop-pgdata")];
    const last = await prepare();
    expect(last.status).toBe("failed");
    expect(last.patch?.errorMessage).toContain("filesystem connection stops with it");
    expect(h.calls).toEqual([]);
    expect(h.transitions.map(t => t.status)).not.toContain("applying");
  });
  it("names both missing facts when there is no container and no declared volume", async () => {
    // #434's row, exactly: nothing on the host, nothing on the service.
    h.artifacts = [volumeArtifact("openship-shop-pgdata")];

    const last = await prepare();

    expect(last.status).toBe("failed");
    const message = String(last.patch?.errorMessage);
    expect(message).toContain("no running container");
    expect(message).toContain("no volumes recorded");
    // The whole point: it never became the operator's problem to unstick.
    expect(h.transitions.map((t) => t.status)).not.toContain("applying");
    expect(h.calls).toEqual([]);
  });

  it("says the host was unreachable when the host was unreachable", async () => {
    // Same visible outcome (zero sources), a completely different cause — and a
    // different next step for whoever reads it.
    h.volumes = ["pgdata:/var/lib/postgresql/data"];
    h.artifacts = [volumeArtifact("openship-shop-pgdata")];
    h.probeError = "connect ECONNREFUSED /var/run/docker.sock";

    const last = await prepare();

    expect(last.status).toBe("failed");
    const message = String(last.patch?.errorMessage);
    expect(message).toContain("Could not enumerate restore targets");
    expect(message).toContain("ECONNREFUSED");
    expect(message).not.toContain("no volumes recorded");
  });

  it("refuses a saved custom command when restoring the control plane", async () => {
    h.controlPlane = true;
    h.artifacts = [{
      name: "custom.zst", key: "org_1/bkr_1/custom.zst", sha256: null,
      sizeBytes: ARCHIVE.byteLength, payloadKind: "custom_command", metadata: { restoreCommand: "unused" },
    }];
    const last = await prepare();
    expect(last.status).toBe("failed");
    expect(last.patch?.errorMessage).toMatch(/control plane/i);
  });

  it("refuses a dump that has to be piped into a container that isn't there", async () => {
    // Volume restores survive a missing container; a pg_dump replayed INTO the
    // running database process cannot, so it fails before anything is stopped.
    h.volumes = ["pgdata:/var/lib/postgresql/data"];
    h.artifacts = [
      {
        name: "pg_dump.sql.zst",
        key: "org_1/bkr_1/pg_dump.sql.zst",
        sha256: null,
        sizeBytes: ARCHIVE.byteLength,
        payloadKind: "pg_dump",
        metadata: { restoreCommand: "psql" },
      },
    ];

    const last = await prepare();

    expect(last.status).toBe("failed");
    const message = String(last.patch?.errorMessage);
    expect(message).toContain("pg_dump");
    expect(message).toContain("no live container");
    expect(h.calls).toEqual([]);
  });

  it("refuses when the backed-up volume is not one of the visible targets", async () => {
    h.volumes = ["uploads:/app/uploads"];
    h.artifacts = [volumeArtifact("openship-shop-pgdata")];

    const last = await prepare();

    expect(last.status).toBe("failed");
    const message = String(last.patch?.errorMessage);
    expect(message).toContain("openship-shop-pgdata");
    // Naming what IS there is what turns this into an actionable message.
    expect(message).toContain("openship-shop-uploads-0");
  });

  it("refuses an artifact that never recorded which volume it came from", async () => {
    h.volumes = ["pgdata:/var/lib/postgresql/data"];
    h.artifacts = [
      { ...volumeArtifact("openship-shop-pgdata"), metadata: { compression: "zstd" } },
    ];

    const last = await prepare();

    expect(last.status).toBe("failed");
    expect(String(last.patch?.errorMessage)).toContain("records no volume id");
  });
});

describe("a container-less service is a legitimate target", () => {
  function physicalVolume(name: string, target: string) {
    const artifact = volumeArtifact("openship-shop-" + name);
    return {
      ...artifact,
      metadata: { ...artifact.metadata, volumeSource: artifact.metadata.volumeId, volumeType: "volume", volumeTarget: target },
    };
  }

  it("keeps live archives distinct when a physical name matches another volume's fallback id", async () => {
    h.volumes = ["data:/one", "data-0:/two"];
    h.artifacts = [physicalVolume("data", "/one"), physicalVolume("data-0", "/two")];
    expect((await restore()).status).toBe("succeeded");
    expect(h.calls).toEqual(["receive:openship-shop-data", "receive:openship-shop-data-0"]);
  });

  it("refuses a missing numbered volume before restoring any sibling", async () => {
    h.volumes = ["data:/one"];
    h.artifacts = [physicalVolume("data", "/one"), physicalVolume("data-16", "/two")];
    expect((await restore()).status).toBe("failed");
    expect(h.transitions.map(t => t.status)).not.toContain("prepared");
    expect(h.calls).toEqual([]);
  });

  it("rechecks all physical targets before writing if mounts changed after prepare", async () => {
    h.volumes = ["data:/one", "data-16:/two"];
    h.artifacts = [physicalVolume("data", "/one"), physicalVolume("data-16", "/two")];
    expect((await prepare()).status).toBe("prepared");
    h.volumes = ["data:/one"];
    const done = waitFor(t => TERMINAL.includes(t.status));
    await new RestoreOrchestrator().apply(CTX, h.row!.id as string, TOKEN);
    expect((await done).status).toBe("failed");
    expect(h.calls).toEqual([]);
  });

  it("restores into a DB-declared volume without stopping or starting anything", async () => {
    h.volumes = ["pgdata:/var/lib/postgresql/data"];
    // Recorded from the live container at capture time, so it is the PHYSICAL
    // name; the DB fallback ids the same volume positionally as
    // `openship-shop-pgdata-0`. Resolving across that asymmetry is the
    // difference between restoring and refusing — a run captured while the
    // container was up and restored while it is gone is the common case.
    h.artifacts = [volumeArtifact("openship-shop-pgdata")];

    const last = await restore();

    expect(last.status).toBe("succeeded");
    // Nothing was stopped: there was nothing running, and the extract mounts the
    // volume into its own helper anyway.
    expect(h.calls).toEqual(["receive:openship-shop-pgdata"]);
    expect(preparedMeta().targetContainer).toBe("none");
    expect(preparedMeta().targetSources).toBe(1);
  });

  it("leaves a deliberately-stopped container stopped", async () => {
    h.activeDeploymentId = "dep_1";
    h.liveContainerId = "c_stopped";
    h.containers.set("c_stopped", {
      Running: false,
      Mounts: [
        { Type: "volume", Name: "openship-shop-pgdata", Destination: "/var/lib/postgresql/data" },
      ],
    });
    h.artifacts = [volumeArtifact("openship-shop-pgdata")];

    const last = await restore();

    expect(last.status).toBe("succeeded");
    // The old code started it unconditionally: a restore resurrected a service
    // the operator had deliberately taken down.
    expect(h.calls).toEqual(["receive:openship-shop-pgdata"]);
    expect(h.containers.get("c_stopped")!.Running).toBe(false);
  });

  it("stops and restarts a running container, in that order", async () => {
    h.activeDeploymentId = "dep_1";
    h.liveContainerId = "c_live";
    h.containers.set("c_live", {
      Running: true,
      Mounts: [
        { Type: "volume", Name: "openship-shop-pgdata", Destination: "/var/lib/postgresql/data" },
      ],
    });
    h.artifacts = [volumeArtifact("openship-shop-pgdata")];

    const last = await restore();

    expect(last.status).toBe("succeeded");
    expect(h.calls).toEqual(["stop", "receive:openship-shop-pgdata", "start"]);
    expect(h.containers.get("c_live")!.Running).toBe(true);
  });
});

describe("the deployment-managed container fallback", () => {
  it("finds the container a single-app project's deploy owns", async () => {
    // `service_deployment` has no row for it — the shape that used to reach
    // startService(null) and wedge the row in `applying`.
    h.activeDeploymentId = "dep_1";
    h.depContainerId = "c_app";
    h.liveContainerId = null;
    h.serviceIds = ["svc_1"];
    h.containers.set("c_app", {
      Running: true,
      Mounts: [{ Type: "volume", Name: "openship-shop-data", Destination: "/data" }],
    });
    h.artifacts = [volumeArtifact("openship-shop-data")];

    const last = await restore();

    expect(last.status).toBe("succeeded");
    expect(h.calls).toEqual(["stop", "receive:openship-shop-data", "start"]);
    expect(preparedMeta().targetContainer).toBe("live");
  });

  it("does not guess when the project has more than one service row", async () => {
    // On compose, `deployment.containerId` is the PRIMARY service's container —
    // adopting it here would restore one service's backup into another's volume.
    h.activeDeploymentId = "dep_1";
    h.depContainerId = "c_primary";
    h.serviceIds = ["svc_1", "svc_2"];
    h.containers.set("c_primary", {
      Running: true,
      Mounts: [{ Type: "volume", Name: "openship-shop-wrong", Destination: "/data" }],
    });
    h.volumes = ["pgdata:/var/lib/postgresql/data"];
    h.artifacts = [volumeArtifact("openship-shop-pgdata")];

    const last = await restore();

    expect(last.status).toBe("succeeded");
    // Resolved from the DB's declared volumes instead, and c_primary was never
    // touched.
    expect(h.calls).toEqual(["receive:openship-shop-pgdata"]);
    expect(h.containers.get("c_primary")!.Running).toBe(true);
    expect(preparedMeta().targetContainer).toBe("none");
  });

  it("refuses the compose sentinel as a container ref", async () => {
    h.activeDeploymentId = "dep_1";
    h.depContainerId = "compose"; // COMPOSE_SENTINEL — not a dial-able id
    h.volumes = ["pgdata:/var/lib/postgresql/data"];
    h.artifacts = [volumeArtifact("openship-shop-pgdata")];

    const last = await restore();

    expect(last.status).toBe("succeeded");
    expect(h.calls).toEqual(["receive:openship-shop-pgdata"]);
    expect(preparedMeta().targetContainer).toBe("none");
  });

  it("refuses a static release directory as a container ref", async () => {
    h.activeDeploymentId = "dep_1";
    h.depContainerId = "/var/lib/openship/static/shop/rel_1";
    h.volumes = ["pgdata:/var/lib/postgresql/data"];
    h.artifacts = [volumeArtifact("openship-shop-pgdata")];

    const last = await restore();

    expect(last.status).toBe("succeeded");
    expect(preparedMeta().targetContainer).toBe("none");
  });

  it("degrades to the declared volumes when the adopted ref is stale", async () => {
    // A redeploy replaced the container since the deployment row was written.
    // The ref is dial-able but 404s, so listSources falls back to the DB and
    // isRunning reports false — which is why a stale ref is harmless rather than
    // something worth a host round-trip to pre-validate.
    h.activeDeploymentId = "dep_1";
    h.depContainerId = "c_gone";
    h.volumes = ["pgdata:/var/lib/postgresql/data"];
    h.artifacts = [volumeArtifact("openship-shop-pgdata")];

    const last = await restore();

    expect(last.status).toBe("succeeded");
    expect(h.calls).toEqual(["receive:openship-shop-pgdata"]);
  });
});

describe("a payload restored THROUGH the container must not have it stopped first", () => {
  it("leaves a custom_command service running, and never stops it", async () => {
    // The bug the payload-matrix E2E surfaced against a real daemon: apply stopped any
    // running service unconditionally, then the producer exec'd into it — `409 container
    // stopped/paused - … is not running`. `NEEDS_LIVE_CONTAINER` already named these
    // payload kinds but was only consulted in `prepare`, as a "does a container exist"
    // precondition, so every logical-dump restore (postgres, mysql, mongo, redis,
    // custom_command) failed on a service that was running — the normal case. It appeared
    // to work only if the operator had already stopped the service by hand.
    h.containers.set("ctr_app", { Running: true, Mounts: [] });
    h.liveContainerId = "ctr_app";
    h.activeDeploymentId = "dep_1";
    h.artifacts = [
      {
        name: "custom.bin",
        key: "org_1/bkr_1/custom.bin",
        sha256: null,
        sizeBytes: ARCHIVE.byteLength,
        payloadKind: "custom_command",
        metadata: { restoreCommand: "cat > /data/custom.txt" },
      },
    ];

    const terminal = await restore();

    expect(terminal.status, JSON.stringify(terminal.patch)).toBe("succeeded");
    // The load ran against a LIVE container...
    expect(h.calls).toContain("exec:running");
    expect(h.calls).not.toContain("exec:STOPPED");
    // ...and nothing was stopped, so nothing had to be started back.
    expect(h.calls).not.toContain("stop");
    expect(h.calls).not.toContain("start");
    expect(h.containers.get("ctr_app")!.Running).toBe(true);
  });

  it("does NOT restart the service when the extract failed on a cleared volume", async () => {
    // The worst outcome this module can produce, and it was the DEFAULT for every
    // ordinary failure. `clearTarget: true` means the helper empties the volume in
    // its PRELUDE, before tar runs — so once any error escapes `producer.restore`
    // the data is already gone. The catch decided whether to restart from the
    // exception TYPE alone (PartialWriteError / RestoreCancelled), because the
    // `wroteInto` flag was scoped inside the try and invisible to it. A tar failure,
    // an ENOSPC or the idle watchdog all raise a PLAIN Error, so they took the
    // restart branch: the app came back up on an EMPTY volume, which turns a clear
    // failure into a silently corrupt running service.
    h.containers.set("ctr_app", { Running: true, Mounts: [{ Type: "volume", Name: "vol_a" }] });
    h.liveContainerId = "ctr_app";
    h.activeDeploymentId = "dep_1";
    h.receiveError = "tar: unexpected end of file";
    h.artifacts = [
      {
        name: "volume-vol_a.tar.zst",
        key: "org_1/bkr_1/volume-vol_a.tar.zst",
        sha256: null,
        sizeBytes: ARCHIVE.byteLength,
        payloadKind: "volume",
        metadata: { volumeId: "vol_a", compression: "zstd" },
      },
    ];

    const terminal = await restore();

    expect(terminal.status, JSON.stringify(terminal.patch)).toBe("failed");
    expect(h.calls).toContain("stop");
    expect(h.calls).toContain("receive:vol_a");
    // The assertion that matters: NOT started back.
    expect(h.calls).not.toContain("start");
    expect(h.containers.get("ctr_app")!.Running).toBe(false);
    // And the row says why, so an operator does not start it by hand either.
    const meta = (terminal.patch?.meta ?? {}) as Record<string, unknown>;
    expect(meta.partialWrite).toBe(true);
    expect(meta.serviceLeftStopped).toBe(true);
    expect(String(terminal.patch?.errorMessage)).toContain("tar: unexpected end of file");
    expect(String(terminal.patch?.errorMessage)).toContain("partial data");
  });

  it("fails cleanly when the backup download breaks during apply", async () => {
    h.containers.set("ctr_app", { Running: true, Mounts: [{ Type: "volume", Name: "vol_a" }] });
    h.liveContainerId = "ctr_app";
    h.activeDeploymentId = "dep_1";
    h.artifacts = [volumeArtifact("vol_a")];
    h.applyReadError = "backup download connection reset";

    const terminal = await restore();

    expect(terminal.status).toBe("failed");
    expect(terminal.patch?.errorMessage).toContain(h.applyReadError);
    expect(terminal.patch?.meta).toMatchObject({ partialWrite: true, serviceLeftStopped: true });
    expect(h.calls).not.toContain("start");
    expect(h.applyBody?.destroyed).toBe(true);
  }, 2_000);

  it("closes the backup download if the target refuses its input", async () => {
    h.containers.set("ctr_app", { Running: true, Mounts: [{ Type: "volume", Name: "vol_a" }] });
    h.liveContainerId = "ctr_app";
    h.activeDeploymentId = "dep_1";
    h.artifacts = [volumeArtifact("vol_a")];
    h.receiveOpenError = "restore helper unavailable";

    const terminal = await restore();

    expect(terminal.status).toBe("failed");
    expect(terminal.patch?.errorMessage).toContain(h.receiveOpenError);
    expect(h.applyBody?.destroyed).toBe(true);
    expect(h.calls).not.toContain("start");
  });

  function runningRedis(sha256: string | null) {
    h.containers.set("ctr_redis", { Running: true, Mounts: [] });
    h.liveContainerId = "ctr_redis";
    h.activeDeploymentId = "dep_1";
    h.artifacts = [
      {
        name: "redis-dump.rdb",
        key: "org_1/bkr_1/redis-dump.rdb",
        sha256,
        sizeBytes: ARCHIVE.byteLength,
        payloadKind: "redis_rdb",
        metadata: { rdbPath: "/data/dump.rdb", compression: "none" },
      },
    ];
  }

  it.each([
    ["changed", Buffer.alloc(ARCHIVE.length), createHash("sha256").update(ARCHIVE).digest("hex")],
    ["truncated legacy", ARCHIVE.subarray(1), null],
  ] as const)("keeps the previous snapshot and save schedule for a %s download after prepare", async (_, bytes, digest) => {
    runningRedis(digest);
    h.applyBytes = bytes;

    const terminal = await restore();

    expect(terminal.status, JSON.stringify(terminal.patch)).toBe("failed");
    expect(terminal.patch?.errorMessage).toMatch(/checksum|size mismatch/i);
    expect(h.calls).toContain("exec:running");
    expect(h.calls).toContain("restore-save");
    expect(h.calls).not.toContain("replace");
    expect(h.calls).not.toContain("stop");
    expect(terminal.patch?.meta).not.toHaveProperty("partialWrite", true);
    expect(terminal.patch?.meta).not.toHaveProperty("destructive", true);
  });

  it("replaces a verified snapshot and restarts Redis to load it", async () => {
    runningRedis(createHash("sha256").update(ARCHIVE).digest("hex"));
    const terminal = await restore();

    expect(terminal.status, JSON.stringify(terminal.patch)).toBe("succeeded");
    expect(h.calls).toContain("replace");
    // Written against a LIVE container...
    expect(h.calls).toContain("exec:running");
    // ...and then power-cycled, in that order, so startup loads what we wrote.
    const stop = h.calls.indexOf("stop");
    const start = h.calls.indexOf("start");
    expect(stop, JSON.stringify(h.calls)).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(stop);
    expect(h.containers.get("ctr_redis")!.Running).toBe(true);
  });

  it.each(["yes", "unknown"])("refuses an unsafe RDB restore without claiming data was changed (appendonly: %s)", async (appendonly) => {
    // With `appendonly yes` Redis loads its append-only file at startup and never
    // looks at dump.rdb, so even a correct write plus a correct bounce changes
    // nothing. `CONFIG SET appendonly no` does not help either — the container's own
    // config decides at startup. Refusing is the only honest outcome; reporting
    // success here is the failure this whole module exists to remove.
    h.containers.set("ctr_redis", { Running: true, Mounts: [] });
    h.liveContainerId = "ctr_redis";
    h.activeDeploymentId = "dep_1";
    h.appendonly = appendonly;
    h.artifacts = [
      {
        name: "redis-dump.rdb",
        key: "org_1/bkr_1/redis-dump.rdb",
        sha256: null,
        sizeBytes: ARCHIVE.byteLength,
        payloadKind: "redis_rdb",
        metadata: { rdbPath: "/data/dump.rdb", compression: "none" },
      },
    ];

    const terminal = await restore();

    expect(terminal.status).toBe("failed");
    expect(String(terminal.patch?.errorMessage)).toContain("AOF persistence");
    expect(String(terminal.patch?.errorMessage)).not.toContain("partial data");
    expect(terminal.patch?.meta).not.toMatchObject({ partialWrite: true });
    expect(terminal.patch?.meta).not.toMatchObject({ destructive: true });
    // Refused BEFORE writing anything, so nothing was touched.
    expect(h.calls).not.toContain("exec:running");
    expect(h.containers.get("ctr_redis")!.Running).toBe(true);
  });

  it("does NOT bounce a logical dump — those apply through the live server", async () => {
    // The contrast that keeps the new set from becoming a category. pg_restore /
    // mysql / mongorestore apply immediately, so a stop+start would be pure downtime.
    h.containers.set("ctr_app", { Running: true, Mounts: [] });
    h.liveContainerId = "ctr_app";
    h.activeDeploymentId = "dep_1";
    h.artifacts = [
      {
        name: "custom.bin",
        key: "org_1/bkr_1/custom.bin",
        sha256: null,
        sizeBytes: ARCHIVE.byteLength,
        payloadKind: "custom_command",
        metadata: { restoreCommand: "cat > /data/custom.txt" },
      },
    ];

    const terminal = await restore();

    expect(terminal.status, JSON.stringify(terminal.patch)).toBe("succeeded");
    expect(h.calls).not.toContain("stop");
    expect(h.calls).not.toContain("start");
  });

  it("still stops a running service for a VOLUME restore", async () => {
    // The contrast case, and the reason this is a condition rather than a blanket change:
    // a volume restore wants the writer stopped, and it does not need the container at all
    // because the volume is mounted into a separate helper.
    h.containers.set("ctr_app", { Running: true, Mounts: [{ Type: "volume", Name: "vol_a" }] });
    h.liveContainerId = "ctr_app";
    h.activeDeploymentId = "dep_1";
    h.artifacts = [
      {
        name: "volume-vol_a.tar.zst",
        key: "org_1/bkr_1/volume-vol_a.tar.zst",
        sha256: null,
        sizeBytes: ARCHIVE.byteLength,
        payloadKind: "volume",
        metadata: { volumeId: "vol_a", compression: "zstd" },
      },
    ];

    const terminal = await restore();

    expect(terminal.status, JSON.stringify(terminal.patch)).toBe("succeeded");
    expect(h.calls).toContain("stop");
    expect(h.calls).toContain("receive:vol_a");
    // Started back, because WE stopped it.
    expect(h.calls).toContain("start");
    expect(h.containers.get("ctr_app")!.Running).toBe(true);
  });
});

describe("docker volume restore checks the staged archive before replacing it", () => {
  function runningVolume(sha256: string | null) {
    h.deferVolumeReplace = true;
    h.containers.set("ctr_app", { Running: true, Mounts: [{ Type: "volume", Name: "vol_a" }] });
    h.liveContainerId = "ctr_app";
    h.activeDeploymentId = "dep_1";
    h.artifacts = [{
      name: "volume-vol_a.tar.zst",
      key: "org_1/bkr_1/volume-vol_a.tar.zst",
      sha256,
      sizeBytes: ARCHIVE.byteLength,
      payloadKind: "volume",
      metadata: { volumeId: "vol_a", compression: "zstd" },
    }];
  }

  it.each([
    ["same-size replacement", Buffer.alloc(ARCHIVE.length, 1), createHash("sha256").update(ARCHIVE).digest("hex"), /checksum mismatch/i, "sha256"],
    ["shorter legacy archive", ARCHIVE.subarray(0, 3), null, /size mismatch/i, "size-only"],
  ] as const)("keeps the live volume when apply receives a %s", async (_, bytes, digest, message, integrity) => {
    runningVolume(digest);
    h.applyBytes = bytes;

    const terminal = await restore();

    expect(preparedMeta().integrity).toBe(integrity);
    expect(terminal.status, JSON.stringify(terminal.patch)).toBe("failed");
    expect(terminal.patch?.errorMessage).toMatch(message);
    expect(h.destinationWrites).toBe(0);
    expect(h.calls).toContain("receive:vol_a");
    expect(h.calls).toContain("start");
    expect(h.containers.get("ctr_app")!.Running).toBe(true);
    expect(terminal.patch?.meta).not.toMatchObject({ partialWrite: true });
    expect(terminal.patch?.meta).not.toMatchObject({ destructive: true });
  });

  it("replaces the volume after the staged archive matches", async () => {
    runningVolume(createHash("sha256").update(ARCHIVE).digest("hex"));

    const terminal = await restore();

    expect(terminal.status, JSON.stringify(terminal.patch)).toBe("succeeded");
    expect(h.destinationWrites).toBe(1);
    expect(h.calls).toEqual(["stop", "receive:vol_a", "start"]);
    expect(h.containers.get("ctr_app")!.Running).toBe(true);
  });

  it("still reports a partial write when the receiver applies before verification", async () => {
    runningVolume(createHash("sha256").update(ARCHIVE).digest("hex"));
    h.deferVolumeReplace = false;
    h.applyBytes = Buffer.alloc(ARCHIVE.length, 1);

    const terminal = await restore();

    expect(terminal.status).toBe("failed");
    expect(terminal.patch?.errorMessage).toMatch(/corrupt in transit/i);
    expect(h.destinationWrites).toBe(1);
    expect(h.calls).not.toContain("start");
    expect(terminal.patch?.meta).toMatchObject({ partialWrite: true, serviceLeftStopped: true });
  });

  it("cancels after staging without replacing the volume", async () => {
    runningVolume(createHash("sha256").update(ARCHIVE).digest("hex"));
    h.cancelBeforeReplace = true;

    const terminal = await restore();

    expect(terminal.status, JSON.stringify(terminal.patch)).toBe("cancelled");
    expect(h.destinationWrites).toBe(0);
    expect(h.calls).toContain("start");
    expect(h.containers.get("ctr_app")!.Running).toBe(true);
    expect(terminal.patch?.meta).not.toMatchObject({ partialWrite: true });
  });
});

describe("folder replacement scope", () => {
  beforeEach(() => {
    h.liveContainerId = "app";
    h.activeDeploymentId = "dep_1";
    h.containers.set("app", { Running: true, Mounts: [] });
    h.artifacts = ["uploads", "cache"].map(name => ({
      key: name, sizeBytes: ARCHIVE.length, sha256: null, payloadKind: "path",
      metadata: { path: "/app/" + name, compression: "none" },
    }));
    h.pathPolicy = { paths: ["/app//cache/"], clearPath: true };
  });

  it("reads the policy once for verification and replacement during prepare", async () => {
    expect((await prepare()).status).toBe("prepared");
    expect(h.policyReads).toBe(1);
  });

  it("checks the source organization again before claiming a prepared restore", async () => {
    expect((await prepare()).status).toBe("prepared");
    h.runOrganization = "other";
    await expect(new RestoreOrchestrator().apply(CTX, h.row!.id as string, TOKEN)).rejects.toThrow(/not found/i);
    expect(h.row?.status).toBe("prepared");
    expect(h.calls).toEqual([]);
  });

  it("refuses a replacement policy from another project before writing", async () => {
    h.policyProject = "other";
    const result = await restore();
    expect(result.status).toBe("failed");
    expect(h.calls).toEqual([]);
  });

  it("only clears the archived directory named by the replacement policy", async () => {
    const write = vi.spyOn(TestExecutor.prototype, "pipeIntoCommand");
    try {
      expect((await restore()).status).toBe("succeeded");
      const commands = write.mock.calls.map(([, command]) => command.join(" "));
      expect(commands).toHaveLength(2);
      expect(commands[0]).not.toContain("rm -rf");
      expect(commands[1]).toContain("rm -rf");
    } finally {
      write.mockRestore();
    }
  });

  it.each(["merge", "legacy"])("rejects newly destructive apply after %s prepare", async mode => {
    h.pathPolicy!.clearPath = mode === "legacy";
    expect((await prepare()).status).toBe("prepared");
    if (mode === "legacy") delete (h.row!.meta as Record<string, unknown>).replacePaths;
    h.pathPolicy!.clearPath = true;
    const done = waitFor(t => TERMINAL.includes(t.status));
    await new RestoreOrchestrator().apply(CTX, h.row!.id as string, TOKEN);
    expect((await done).status).toBe("failed");
    expect(h.calls).toEqual([]);
  });
});
