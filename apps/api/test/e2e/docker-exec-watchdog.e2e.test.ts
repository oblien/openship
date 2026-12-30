/** Real shell cancellation: BusyBox startup races and PostgreSQL timer adoption. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { beforeAll, expect, it, vi } from "vitest";
import {
  buildInContainerExecCmd,
  DockerRuntime,
} from "../../../../packages/adapters/src/runtime/docker";
import { describeDockerE2E, dockerSocketPath, requireDocker } from "../helpers/docker-e2e";

const execFileAsync = promisify(execFile);
const POSTGRES =
  "postgres:17@sha256:f4c66b820c6f974249089d3d16d86a3698eae11e8746eb6644b2271031e91232";

function docker(args: string[], timeout = 30_000) {
  return execFileAsync("docker", ["--host", `unix://${dockerSocketPath}`, ...args], {
    timeout,
    maxBuffer: 1024 * 1024,
  });
}

describeDockerE2E.each([
  { name: "BusyBox ash", image: "busybox:1.37", postgres: false },
  { name: "Debian dash (PostgreSQL image)", image: POSTGRES, postgres: true },
])("container exec watchdog: $name", ({ image, postgres }) => {
  beforeAll(async () => {
    await requireDocker();
    await docker(["pull", image], 120_000);
  }, 150_000);

  it.each(["standard", "minimal"])(
    "expires a detached service terminal in a %s image and preserves the other session",
    async (variant) => {
      const runtime = await DockerRuntime.create({ dockerSocketPath });
      const container = await runtime.docker.createContainer({
        Image: image,
        Entrypoint: ["/bin/sleep"],
        Cmd: ["60"],
        NetworkDisabled: true,
        Labels: { "openship.test": "service-terminal-expiry" },
        HostConfig: {
          NetworkMode: "none",
          ReadonlyRootfs: variant === "standard",
          CapDrop: ["ALL"],
        },
      });
      try {
        await container.start();
        if (variant === "minimal") {
          // Model a minimal image with only sh and sleep. Dash ignores TMOUT
          // entirely and ash only consults it while waiting at a prompt.
          // Start a profile job to catch assumptions about shell job numbers.
          await docker([
            "exec",
            container.id,
            "/bin/sh",
            "-ec",
            "mkdir /minimal; ln -s /bin/sleep /minimal/sleep; " +
              "echo 'export PATH=/minimal; sleep 1 >/dev/null 2>&1 &' > /etc/profile",
          ]);
        }
        const before = await container.inspect();
        const other = await runtime.openServiceShell(container.id, { hardCapMs: 30_000 });
        // A background shell with SIGINT ignored looks interactive until
        // the first time the user tries to interrupt a foreground task.
        let response = "";
        other.stdout.on("data", (chunk) => {
          response += chunk.toString();
        });
        const isTaskRunning = async () => {
          const { Processes } = await container.top({ ps_args: "-eo pid,args" });
          return Processes.some(([, command]: string[]) => command === "sleep 25");
        };
        other.stdin.write("sleep 25\r");
        await vi.waitFor(async () => expect(await isTaskRunning()).toBe(true), { timeout: 3000 });
        other.stdin.write("\x03");
        await vi.waitFor(async () => expect(await isTaskRunning()).toBe(false), { timeout: 3000 });
        other.stdin.write("printf '%s%s\\n' interrupt -ok\r");
        await vi.waitFor(() => expect(response).toContain("interrupt-ok"), { timeout: 2500 });
        const remaining = (await container.inspect()).ExecIDs;
        expect(remaining).toHaveLength(1);
        const shell = await runtime.openServiceShell(container.id, { hardCapMs: 4_000 });
        let output = "";
        shell.stdout.on("data", (chunk) => {
          output += chunk.toString();
        });
        const work = postgres ? "" : "; sleep 30";
        shell.stdin.write("printf '%s%s\\n' still -interactive" + work + "\r");
        await vi.waitFor(() => expect(output).toContain("still-interactive"), { timeout: 2500 });
        expect((await container.inspect()).ExecIDs).toHaveLength(2);
        shell.close();
        await vi.waitFor(
          async () => expect((await container.inspect()).ExecIDs).toEqual(remaining),
          { interval: 200, timeout: 8500 },
        );
        const after = await container.inspect();
        expect(after.State.Running).toBe(true);
        expect(after.State.StartedAt).toBe(before.State.StartedAt);
        expect(after.RestartCount).toBe(before.RestartCount);
        other.stdin.write("exit\r");
        await vi.waitFor(
          async () => {
            expect((await container.inspect()).ExecIDs ?? []).toHaveLength(0);
            // No foreground job or timer should outlive its terminal.
            expect((await container.top()).Processes).toHaveLength(1);
          },
          { interval: 150, timeout: 4000 },
        );
      } finally {
        await container.remove({ force: true, v: true });
        await runtime.dispose();
      }
    },
  );

  async function withWorkload(run: (container: string) => Promise<void>) {
    const { stdout: created } = await docker([
      "create",
      "--network",
      "none",
      "--memory",
      "512m",
      "--cpus",
      "1",
      "--label",
      "openship.test=exec-watchdog",
      ...(postgres
        ? [
            "--tmpfs",
            "/var/lib/postgresql/data:rw,size=256m",
            "-e",
            "POSTGRES_HOST_AUTH_METHOD=trust",
            image,
          ]
        : ["--entrypoint", "sh", image, "-c", "exec tail -f /dev/null"]),
    ]);
    const container = created.trim();
    try {
      await docker(["start", container]);
      if (postgres) {
        await docker([
          "exec",
          container,
          "sh",
          "-c",
          'i=0; until [ "$(cat /proc/1/comm)" = postgres ] && pg_isready -U postgres >/dev/null 2>&1; do i=$((i+1)); [ "$i" -lt 100 ] || exit 1; sleep 0.1; done',
        ]);
      }

      await run(container);
    } finally {
      // Removing our container also stops an exec if a regression hit the CLI timeout.
      await docker(["rm", "--force", container]);
    }
  }

  if (postgres) {
    it("expires simultaneous terminals without triggering PostgreSQL crash recovery", async () => {
      await withWorkload(async (id) => {
        const runtime = await DockerRuntime.create({ dockerSocketPath });
        try {
          const container = runtime.docker.getContainer(id);
          const commands = [
            ":",
            "sleep 30",
            "sleep 30 | cat",
            "sh -c 'sleep 30; echo done'",
            `sh -c 'trap "" INT; sleep 30; echo done'`,
          ];
          await Promise.all(
            commands.map(async (command) => {
              const shell = await runtime.openServiceShell(id, { hardCapMs: 4000 });
              let output = "";
              shell.stdout.on("data", (chunk) => {
                output += chunk.toString();
              });
              shell.stdin.write("printf '%s%s\\n' term -ready; " + command + "\r");
              await vi.waitFor(() => expect(output).toContain("term-ready"), { timeout: 2500 });
              shell.close();
            }),
          );
          await vi.waitFor(
            async () => {
              expect((await container.inspect()).ExecIDs ?? []).toHaveLength(0);
              const { Processes } = await container.top({ ps_args: "-eo pid,comm" });
              expect(Processes.every(([, name]: string[]) => name === "postgres")).toBe(true);
            },
            { timeout: 11000, interval: 200 },
          );
          // pg_isready alone can succeed again after PostgreSQL has dropped
          // every connection and restarted its workers under the same PID 1.
          await docker(["exec", id, "pg_isready", "-U", "postgres"]);
          const logs = await container.logs({ stdout: true, stderr: true });
          expect(logs.toString()).not.toMatch(
            /reinitializing|terminating any other active server processes/,
          );
        } finally {
          await runtime.dispose();
        }
      });
    }, 45000);
  }

  it("returns promptly, reaps timers and still enforces command deadlines", async () => {
    await withWorkload(async (container) => {
      // A timer must be running before these successful commands return.
      for (let i = 0; i < 3; i++) {
        await docker(["exec", container, ...buildInContainerExecCmd("sleep 0.1", 30_000)], 5_000);
      }

      // Rapid completion hits BusyBox's child-startup/cancellation window. A lost
      // cancellation waits the full 30s watchdog, exceeding this batch's 20s cap.
      // Pass the actual argv, rather than maintaining another copy of the wrapper.
      await docker(
        [
          "exec",
          container,
          "sh",
          "-c",
          'i=0; while [ "$i" -lt 2000 ]; do "$@" || exit; i=$((i+1)); done',
          "openship-watchdog-batch",
          ...buildInContainerExecCmd(":", 30_000),
        ],
        20_000,
      );

      await expect(
        docker(
          [
            "exec",
            container,
            ...buildInContainerExecCmd(
              "printf '%s\\n' 'literal $HOME \"quoted\"'; printf err >&2; exit 7",
              30_000,
            ),
          ],
          5_000,
        ),
      ).rejects.toMatchObject({ code: 7, stdout: 'literal $HOME "quoted"\n', stderr: "err" });

      await expect(
        docker(["exec", container, ...buildInContainerExecCmd("sleep 30", 1_000)], 5_000),
      ).rejects.toMatchObject({ code: 143, stderr: "" });

      const { stdout: processes } = await docker(["top", container, "-eo", "pid,ppid,stat,comm"]);
      expect(processes.split("\n").filter((line) => /\bsleep\s*$/.test(line))).toEqual([]);
      if (postgres) await docker(["exec", container, "pg_isready", "-U", "postgres"]);
    });
  }, 90_000);
});
