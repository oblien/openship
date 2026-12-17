import { installDockerodeBuildKitSessionWorkaround } from "./docker-exec-stream";
import http from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import Dockerode from "dockerode";
import { DockerRuntime } from "./docker";
import {
  DOCKER_STOP_DEADLINE_FALLBACK_MS,
  DOCKER_STOP_DEADLINE_MARGIN_MS,
  dockerStopDeadlineMs,
  removeDockerContainer,
} from "./docker-container-removal";

/**
 * SSH and cloud clients set docker-modem's inactivity timeout to 600_000ms.
 * container.stop() stays silent until the process exits, so a longer StopTimeout
 * is destroyed before Docker finishes the grace period. These stand-ins use the
 * same timeout mechanism with millisecond budgets.
 */
const ID = "a".repeat(64);
const MODEM_TIMEOUT_MS = 150;
const LONG_GRACE_S = 700;
const LONG_GRACE_DEADLINE_MS = LONG_GRACE_S * 1_000 + DOCKER_STOP_DEADLINE_MARGIN_MS;

type Call = { method: string; url: string };
type Issued = { path: string; timeoutMs: number };

function inspection(graceSeconds?: number) {
  return {
    Id: ID,
    Name: "/scheduler",
    Config: graceSeconds === undefined ? {} : { StopTimeout: graceSeconds },
    State: { Status: "running", Running: true },
  };
}

async function mockDaemon(options: {
  graceSeconds?: number;
  stopDelayMs: number;
  hangStop?: boolean;
}) {
  const calls: Call[] = [];
  const issued: Issued[] = [];
  let removed = false;
  const server = http.createServer((req, res) => {
    req.on("error", () => {});
    res.on("error", () => {});
    req.resume();
    const url = req.url ?? "";
    const method = req.method ?? "";
    calls.push({ method, url });
    if (method === "GET" && url.includes("/json")) {
      if (removed) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: `No such container: ${ID}` }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(inspection(options.graceSeconds)));
      return;
    }
    if (method === "POST" && url.includes("/stop")) {
      if (options.hangStop) return;
      setTimeout(() => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(204);
        res.end();
      }, options.stopDelayMs).unref?.();
      return;
    }
    if (method === "DELETE") {
      removed = true;
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(500);
    res.end("unexpected");
  });
  server.on("clientError", () => {});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock docker did not bind a port");
  const docker = new Dockerode({
    protocol: "http",
    host: "127.0.0.1",
    port: address.port,
    timeout: MODEM_TIMEOUT_MS,
  });
  const modem = docker.modem as unknown as {
    timeout?: number;
    buildRequest: (this: { timeout?: number }, requestOptions: { path?: string }, ...rest: unknown[]) => unknown;
  };
  const buildRequest = modem.buildRequest;
  modem.buildRequest = function buildRequestSpy(this: { timeout?: number }, requestOptions, ...rest) {
    issued.push({ path: requestOptions.path ?? "", timeoutMs: this.timeout ?? 0 });
    return buildRequest.call(this, requestOptions, ...rest);
  };
  return {
    docker,
    calls,
    issued,
    sharedTimeout: () => modem.timeout,
    async close() {
      server.closeAllConnections?.();
      if (!server.listening) return;
      const closed = once(server, "close");
      server.close();
      await closed;
    },
  };
}

async function runtimeWith(docker: Dockerode) {
  const runtime = await DockerRuntime.create({ dockerSocketPath: "/tmp/openship-test-absent.sock" });
  (runtime as unknown as { _docker: Dockerode })._docker = docker;
  return runtime;
}

function stopCalls(calls: Call[]) {
  return calls.filter((call) => call.method === "POST" && call.url.includes("/stop"));
}

function issuedStop(issued: Issued[]) {
  return issued.filter((entry) => entry.path.includes("/stop"));
}

describe("remote Docker stop deadline", () => {
  const open: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((daemon) => daemon.close()));
  });

  it("keeps the stop timeout scoped when Bun's BuildKit workaround is installed", async () => {
    const daemon = await mockDaemon({ graceSeconds: LONG_GRACE_S, stopDelayMs: 300 });
    open.push(daemon);
    installDockerodeBuildKitSessionWorkaround(daemon.docker);
    const runtime = await runtimeWith(daemon.docker);
    await runtime.stop(ID);
    expect(issuedStop(daemon.issued)).toEqual([
      { path: expect.stringContaining("/stop"), timeoutMs: LONG_GRACE_DEADLINE_MS },
    ]);
    expect(daemon.sharedTimeout()).toBe(MODEM_TIMEOUT_MS);
  });

  it("keeps a singleton stop open for the configured grace when the shared client would time out", async () => {
    const daemon = await mockDaemon({ graceSeconds: LONG_GRACE_S, stopDelayMs: 300 });
    open.push(daemon);
    const runtime = await runtimeWith(daemon.docker);
    await runtime.stop(ID);
    const stop = stopCalls(daemon.calls);
    expect(stop).toHaveLength(1);
    expect(stop[0]!.url).not.toMatch(/[?&]t=/);
    expect(issuedStop(daemon.issued)).toEqual([{ path: expect.stringContaining("/stop"), timeoutMs: LONG_GRACE_DEADLINE_MS }]);
    expect(daemon.sharedTimeout()).toBe(MODEM_TIMEOUT_MS);
    expect(daemon.calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  it("removes a container only after a long graceful stop, without shortening Docker's grace", async () => {
    const daemon = await mockDaemon({ graceSeconds: LONG_GRACE_S, stopDelayMs: 300 });
    open.push(daemon);
    const runtime = await runtimeWith(daemon.docker);
    await runtime.destroy(ID);
    const stop = stopCalls(daemon.calls);
    const removed = daemon.calls.filter((call) => call.method === "DELETE");
    expect(stop).toHaveLength(1);
    expect(stop[0]!.url).not.toMatch(/[?&]t=/);
    expect(issuedStop(daemon.issued)).toEqual([{ path: expect.stringContaining("/stop"), timeoutMs: LONG_GRACE_DEADLINE_MS }]);
    expect(removed).toHaveLength(1);
    expect(daemon.calls.indexOf(stop[0]!)).toBeLessThan(daemon.calls.indexOf(removed[0]!));
    const removeTimeout = daemon.issued.find((entry) => entry.path.includes(`/${ID}`))?.timeoutMs;
    expect(daemon.issued.filter((entry) => !entry.path.includes("/stop")).every((entry) => entry.timeoutMs === MODEM_TIMEOUT_MS)).toBe(true);
    expect(removeTimeout).toBe(MODEM_TIMEOUT_MS);
    expect(daemon.sharedTimeout()).toBe(MODEM_TIMEOUT_MS);
  });

  it("does not remove a still-running container when the bounded stop deadline expires", async () => {
    const daemon = await mockDaemon({ graceSeconds: 1, stopDelayMs: 0, hangStop: true });
    open.push(daemon);
    await expect(removeDockerContainer(daemon.docker, ID, { timeoutMs: 500 })).rejects.toThrow(
      /removal did not finish/,
    );
    expect(daemon.calls.some((call) => call.method === "DELETE")).toBe(false);
    expect(daemon.sharedTimeout()).toBe(MODEM_TIMEOUT_MS);
    const followUp = await daemon.docker.getContainer(ID).inspect();
    expect(followUp.Id).toBe(ID);
    expect(issuedStop(daemon.issued).at(-1)?.timeoutMs).toBe(1_000 + DOCKER_STOP_DEADLINE_MARGIN_MS);
  });

  it("leaves a normal client timeout in place when it already covers the grace", async () => {
    const daemon = await mockDaemon({ stopDelayMs: 30 });
    open.push(daemon);
    (daemon.docker.modem as unknown as { timeout: number }).timeout = 5_000;
    const runtime = await runtimeWith(daemon.docker);
    await runtime.stop(ID);
    expect(issuedStop(daemon.issued)[0]?.timeoutMs).toBe(5_000);
    expect(daemon.sharedTimeout()).toBe(5_000);
    expect(daemon.calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  it("cancels an in-flight removal without deleting the container", async () => {
    const daemon = await mockDaemon({ graceSeconds: LONG_GRACE_S, stopDelayMs: 5_000 });
    open.push(daemon);
    (daemon.docker.modem as unknown as { timeout: number }).timeout = 5_000;
    const controller = new AbortController();
    const operation = removeDockerContainer(daemon.docker, ID, { signal: controller.signal });
    const expected = expect(operation).rejects.toThrow(/cancel/);
    setTimeout(() => controller.abort(new Error("cancelled by owner")), 30).unref?.();
    await expected;
    expect(daemon.calls.some((call) => call.method === "DELETE")).toBe(false);
    expect(daemon.sharedTimeout()).toBe(5_000);
  });
});

describe("dockerStopDeadlineMs", () => {
  it("widens a short client timeout to the configured grace plus margin", () => {
    expect(dockerStopDeadlineMs({ graceSeconds: LONG_GRACE_S, modemTimeoutMs: 600_000 })).toBe(LONG_GRACE_DEADLINE_MS);
  });

  it("keeps a client timeout that already covers the grace", () => {
    expect(dockerStopDeadlineMs({ graceSeconds: 30, modemTimeoutMs: 600_000 })).toBe(600_000);
    expect(dockerStopDeadlineMs({ graceSeconds: 0, modemTimeoutMs: 30_000 })).toBe(30_000);
  });

  it("uses a finite fallback when grace and the client timeout are both unset", () => {
    expect(dockerStopDeadlineMs({})).toBe(DOCKER_STOP_DEADLINE_FALLBACK_MS);
    expect(dockerStopDeadlineMs({ modemTimeoutMs: 0, graceSeconds: 0 })).toBe(DOCKER_STOP_DEADLINE_FALLBACK_MS);
  });

  it("caps the deadline at the timer limit", () => {
    expect(dockerStopDeadlineMs({ graceSeconds: 3_000_000 })).toBe(2_147_483_647);
  });
});
