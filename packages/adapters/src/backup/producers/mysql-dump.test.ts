import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { MysqlDumpProducer, mysqlCredentials } from "./mysql-dump";
import type { BackupExecutor, ExecExitInfo, ServiceHandle } from "../types";

function serviceWith(env: Record<string, string>): ServiceHandle {
  return {
    id: "svc-1",
    projectId: "proj-1",
    name: "db",
    image: "mysql:8.0",
    env,
    volumes: [],
    containerId: "c1",
    projectSlug: "app",
    namespaceVolumes: true,
  };
}

/** Records the argv of the latest execStream/pipeIntoCommand call. */
function captureExecutor(
  exit: ExecExitInfo = { code: 0, stderr: "" },
): { executor: BackupExecutor; lastCmd: () => string[] } {
  let captured: string[] = [];
  const executor = {
    runtimeName: "docker",
    async execStream(_service: ServiceHandle, cmd: string[]) {
      captured = cmd;
      return { stdout: Readable.from([]), awaitExit: Promise.resolve(exit) };
    },
    async pipeIntoCommand(_service: ServiceHandle, cmd: string[]) {
      captured = cmd;
      return exit;
    },
  } as unknown as BackupExecutor;
  return { executor, lastCmd: () => captured };
}

describe("mysqlCredentials", () => {
  it("pairs root with MYSQL_ROOT_PASSWORD when a non-root MYSQL_USER is also set", () => {
    const creds = mysqlCredentials({
      MYSQL_ROOT_PASSWORD: "rootpw",
      MYSQL_DATABASE: "wordpress",
      MYSQL_USER: "wordpress",
      MYSQL_PASSWORD: "wppw",
    });
    expect(creds).toEqual({ user: "root", password: "rootpw" });
  });

  it("uses root with MYSQL_ROOT_PASSWORD when no MYSQL_USER is set", () => {
    expect(mysqlCredentials({ MYSQL_ROOT_PASSWORD: "rootpw" })).toEqual({
      user: "root",
      password: "rootpw",
    });
  });

  it("pairs MYSQL_USER with MYSQL_PASSWORD when no root password is present", () => {
    expect(mysqlCredentials({ MYSQL_USER: "app", MYSQL_PASSWORD: "apppw" })).toEqual({
      user: "app",
      password: "apppw",
    });
  });

  it("falls back to root with an empty password when nothing is set", () => {
    expect(mysqlCredentials({})).toEqual({ user: "root", password: "" });
  });
});

describe("MysqlDumpProducer command construction", () => {
  const env = {
    MYSQL_ROOT_PASSWORD: "rootpw",
    MYSQL_DATABASE: "wordpress",
    MYSQL_USER: "wordpress",
    MYSQL_PASSWORD: "wppw",
  };

  it("authenticates the dump as root using the root password", async () => {
    const { executor, lastCmd } = captureExecutor();
    // Drain the async generator so produce() issues the exec call.
    for await (const _artifact of MysqlDumpProducer.produce(serviceWith(env), executor, {})) {
      // no-op
    }
    const script = lastCmd()[2] ?? "";
    expect(script).toContain("MYSQL_PWD='rootpw'");
    expect(script).toContain("-u 'root'");
    expect(script).not.toContain("-u 'wordpress'");
  });

  it("restores as root using the root password", async () => {
    const { executor, lastCmd } = captureExecutor();
    await MysqlDumpProducer.restore(
      serviceWith(env),
      executor,
      {
        metadata: {},
        open: async () => Readable.from([]),
      } as never,
      {},
    );
    const script = lastCmd()[2] ?? "";
    expect(script).toContain("MYSQL_PWD='rootpw'");
    expect(script).toContain("-u 'root'");
    expect(script).not.toContain("-u 'wordpress'");
  });
});

describe("MySQL and MariaDB command selection", () => {
  it.each([
    ["mariadb:11.4.13", "mariadb-dump", "mariadb", "native", "app"],
    ["mariadb:10", "mysqldump", "mysql", "native", "app"],
    ["mysql:8", "mysqldump", "mysql", "legacy", "other"],
  ])(
    "runs the available clients for %s with the correct database and account",
    async (image, dump, load, password, database) => {
      const dir = mkdtempSync(join(tmpdir(), "mysql-tools-"));
      try {
        for (const tool of [dump, load]) {
          writeFileSync(join(dir, tool), '#!/bin/sh\necho "${0##*/} $MYSQL_PWD $*"\n', {
            mode: 0o755,
          });
        }
        const svc = {
          ...serviceWith({
            MARIADB_ROOT_PASSWORD: "native",
            MARIADB_DATABASE: "app",
            MARIADB_USER: "application",
            MYSQL_ROOT_PASSWORD: "legacy",
            MYSQL_DATABASE: "other",
          }),
          image,
        };
        const { executor, lastCmd } = captureExecutor();
        const run = () => {
          const result = spawnSync("/bin/sh", lastCmd().slice(1), {
            env: { PATH: dir },
            encoding: "utf8",
          });
          expect(result.status, result.stderr).toBe(0);
          return result.stdout.trim();
        };
        for await (const artifact of MysqlDumpProducer.produce(svc, executor, {})) {
          expect(artifact.metadata.mysqlDatabase).toBe(database);
          expect(run()).toBe(
            `${dump} ${password} --events --single-transaction --routines --triggers -u root --databases ${database}`,
          );
        }
        await MysqlDumpProducer.restore(
          svc,
          executor,
          {
            metadata: { compression: "none" },
            open: async () => Readable.from([]),
          } as never,
          {},
        );
        expect(run()).toBe(`${load} ${password} -u root`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("never replays a failed import with the other client", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mysql-tools-"));
    try {
      const svc = { ...serviceWith({ MARIADB_ROOT_PASSWORD: "native" }), image: "mariadb:11" };
      const { executor, lastCmd } = captureExecutor();
      await MysqlDumpProducer.restore(
        svc,
        executor,
        {
          metadata: { compression: "none" },
          open: async () => Readable.from([]),
        } as never,
        {},
      );
      const run = () =>
        spawnSync("/bin/sh", lastCmd().slice(1), { env: { PATH: dir }, encoding: "utf8" });
      expect(run().status).toBe(127);
      writeFileSync(join(dir, "mariadb"), "#!/bin/sh\nexit 9\n", { mode: 0o755 });
      writeFileSync(join(dir, "mysql"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      expect(run().status).toBe(9);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    [
      "mysql:8",
      "mysqldump",
      "shop",
      { MYSQL_ROOT_PASSWORD: "rootpw", MYSQL_DATABASE: "shop" },
      "--databases shop",
    ],
    ["mysql:8", "mysqldump", "(all)", { MYSQL_ROOT_PASSWORD: "rootpw" }, "--all-databases"],
    [
      "mariadb:11",
      "mariadb-dump",
      "app",
      { MARIADB_ROOT_PASSWORD: "native", MARIADB_DATABASE: "app" },
      "--databases app",
    ],
    ["mariadb:11", "mariadb-dump", "(all)", { MARIADB_ROOT_PASSWORD: "native" }, "--all-databases"],
  ])(
    "requests events for %s via %s on %s and reports a client failure",
    async (image, tool, recorded, env, scope) => {
      const dir = mkdtempSync(join(tmpdir(), "mysql-events-"));
      try {
        writeFileSync(
          join(dir, tool),
          '#!/bin/sh\necho "${0##*/} $MYSQL_PWD $*"\n',
          { mode: 0o755 },
        );
        const svc = { ...serviceWith(env), image };
        const { executor, lastCmd } = captureExecutor();
        const run = () =>
          spawnSync("/bin/sh", lastCmd().slice(1), { env: { PATH: dir }, encoding: "utf8" });
        for await (const artifact of MysqlDumpProducer.produce(svc, executor, {})) {
          expect(artifact.metadata.mysqlDatabase).toBe(recorded);
          const listed = run();
          expect(listed.status, listed.stderr).toBe(0);
          const password =
            "MARIADB_ROOT_PASSWORD" in env ? env.MARIADB_ROOT_PASSWORD : env.MYSQL_ROOT_PASSWORD;
          expect(listed.stdout.trim()).toBe(
            `${tool} ${password} --events --single-transaction --routines --triggers -u root ${scope}`,
          );
        }
        writeFileSync(join(dir, tool), "#!/bin/sh\nexit 7\n", { mode: 0o755 });
        const failed = run();
        expect(failed.status).toBe(7);

        const denied = captureExecutor({ code: 7, stderr: "Access denied; EVENT privilege" });
        const scopeInScript = recorded === "(all)" ? "--all-databases" : `--databases '${recorded}'`;
        await expect(async () => {
          for await (const _artifact of MysqlDumpProducer.produce(svc, denied.executor, {})) {
            const script = denied.lastCmd()[2] ?? "";
            expect(script).toContain("--events --single-transaction --routines --triggers");
            expect(script).toContain(scopeInScript);
          }
        }).rejects.toThrow("MySQL/MariaDB dump exited 7: Access denied; EVENT privilege");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("pairs a MariaDB application user with its own password when root is absent", async () => {
    const svc = {
      ...serviceWith({ MARIADB_USER: "writer", MARIADB_PASSWORD: "pw", MARIADB_DATABASE: "app" }),
      image: "mariadb:11",
    };
    const { executor, lastCmd } = captureExecutor();
    for await (const artifact of MysqlDumpProducer.produce(svc, executor, {})) {
      expect(artifact.metadata).toMatchObject({ mysqlUser: "writer", mysqlDatabase: "app" });
      expect(lastCmd()[2]).toContain("MYSQL_PWD='pw'");
    }
  });
});
