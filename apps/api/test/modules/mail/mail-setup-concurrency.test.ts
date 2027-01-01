import "./_setup-env";
import type { Context } from "hono";
import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  checkAccess: vi.fn<() => Promise<void>>(async () => {}),
  acquireLock: vi.fn(),
  prepareRelay: vi.fn(),
  installRelay: vi.fn(),
  releaseLock: vi.fn(async () => undefined),
  sshWithExecutor: vi.fn(),
  upsertMailServer: vi.fn(),
  streamSSE: vi.fn(),
  preflight: vi.fn(),
}));

/**
 * Partial mock, not a replacement: the controller reaches `lib/auth` transitively
 * (webmail installs through the app installer, which resolves git credentials), and
 * that module reads `schema` and `getDriver()` at module scope. Spreading the real
 * module keeps the graph loadable without this list having to track every export
 * some future import happens to need - only the two we assert on are replaced.
 */
vi.mock("@repo/db", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  repos: {
    mailServer: {
      upsert: mocks.upsertMailServer,
      markInstalled: vi.fn(),
      setResumeStep: async () => undefined,
    },
  },
  tryAcquireAdvisoryLock: mocks.acquireLock,
}));

vi.mock("../../../src/lib/permission", () => ({
  permission: { assert: mocks.checkAccess },
}));

vi.mock("../../../src/lib/request-context", () => ({
  getRequestContext: () => ({ organizationId: "org-1" }),
}));

vi.mock("../../../src/lib/controller-helpers", async (original) => ({
  ...(await original<typeof import("../../../src/lib/controller-helpers")>()),
  isServerInOrg: vi.fn(async () => true),
}));

vi.mock("../../../src/lib/sse", () => ({
  streamSSE: mocks.streamSSE,
}));

vi.mock("@repo/platform/engine/lib/ssh-manager", () => ({
  sshManager: { withExecutor: mocks.sshWithExecutor },
}));

// This file is about the lease, not the channel. The preflight is covered on its
// own in src/modules/mail/mail-setup-preflight.test.ts.
vi.mock("../../../src/modules/mail/mail-setup-preflight", () => ({
  preflightMailSetup: mocks.preflight,
}));

vi.mock("../../../src/modules/managed-mail/connect-sending", () => ({ prepareSetupRelay: mocks.prepareRelay }));
vi.mock("@repo/platform/engine/modules/mail/admin/platform-mailbox.service", () => ({
  ensureOpenshipPlatformMailbox: async () => ({ email: "platform@example.com", smtpHost: "mail.example.com", smtpPort: 587 }),
}));

import { TOTAL_STEPS } from "@repo/platform/engine/modules/mail/mail.service";
import { makeFreshState } from "@repo/platform/engine/modules/mail/mail-state";
import { cancelSetup, startSetup } from "../../../src/modules/mail/mail.controller";

function setupContext(input: { managedRelay?: unknown; startStep?: number; outboundDelivery?: "relay" | "direct" } = {}) {
  return {
    req: {
      json: vi.fn(async () => ({
        serverId: "server-1",
        domain: "example.com",
        ...input,
      })),
    },
    json: vi.fn((body: unknown, status?: number) => ({ body, status })),
  } as unknown as Context;
}

describe("startSetup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.installRelay.mockReset();
    mocks.acquireLock.mockResolvedValue({ release: mocks.releaseLock });
    mocks.sshWithExecutor.mockRejectedValue(new Error("ssh unavailable"));
    mocks.upsertMailServer.mockResolvedValue({});
    mocks.streamSSE.mockReturnValue({ stream: true });
    mocks.preflight.mockResolvedValue(null);
  });

  test.each([
    [undefined, "ptr_pending"],
    ["relay", "step_start"],
  ] as const)("resumes after forward DNS with outboundDelivery=%s", async (outboundDelivery, expectedEvent) => {
    const state = {
      ...makeFreshState("server-1", "example.com"),
      dnsAcknowledged: true,
      dnsRecords: { a: { type: "A", value: "192.0.2.1" } },
    };
    mocks.sshWithExecutor.mockResolvedValueOnce(state)
      .mockResolvedValue({ stepId: 7, success: false, message: "Stopped at TLS" });
    const writeSSE = vi.fn(async (_frame: { event: string; data: string }) => undefined);
    await startSetup(setupContext({ startStep: 7, outboundDelivery }));
    await mocks.streamSSE.mock.calls[0][1]({ writeSSE });
    const first = writeSSE.mock.calls[0][0];
    expect(first.event).toBe(expectedEvent);
    if (outboundDelivery === "relay")
      expect(JSON.parse(first.data)).toMatchObject({ key: "request_ssl" });
  });

  test.each([
    { senderId: "wrong/domain" }, { senderId: "id", apiUrl: "https://other.test" },
    { senderId: "id", secret: "not-allowed" }, { senderId: "id", serviceId: "" },
  ])("rejects invalid relay selection before touching the server", async managedRelay => {
    expect(await startSetup(setupContext({ outboundDelivery: "relay", managedRelay }))).toMatchObject({ status: 400 });
    expect(mocks.prepareRelay).not.toHaveBeenCalled();
    expect(mocks.sshWithExecutor).not.toHaveBeenCalled();
  });

  test.each(["success", "install failure", "relay failure"])("finishes managed sending from the installer on %s", async result => {
    const managedRelay = { senderId: "verified" };
    const context = setupContext({ startStep: TOTAL_STEPS, outboundDelivery: "relay", managedRelay });
    const state = makeFreshState("server-1", "example.com");
    mocks.sshWithExecutor.mockResolvedValueOnce(state)
      .mockResolvedValue({ stepId: TOTAL_STEPS, success: result !== "install failure", message: "Last step" });
    mocks.prepareRelay.mockResolvedValueOnce(mocks.installRelay);
    if (result === "relay failure") mocks.installRelay.mockRejectedValueOnce(new Error("private-key-material"));
    else mocks.installRelay.mockResolvedValueOnce({ configured: true });
    const writeSSE = vi.fn(async (_frame: { event: string; data: string }) => undefined);
    await startSetup(context);
    expect(mocks.prepareRelay).toHaveBeenCalledWith(context, "server-1", "example.com", managedRelay);
    expect(mocks.installRelay).not.toHaveBeenCalled();
    await mocks.streamSSE.mock.calls[0][1]({ writeSSE });
    expect(JSON.stringify(writeSSE.mock.calls)).not.toContain("private-key-material");
    if (result === "install failure") {
      expect(mocks.installRelay).not.toHaveBeenCalled();
      expect(writeSSE.mock.lastCall?.[0].event).toBe("error");
    } else {
      expect(mocks.installRelay).toHaveBeenCalledOnce();
      expect(writeSSE.mock.lastCall?.[0].event).toBe("complete");
      expect(JSON.parse(writeSSE.mock.lastCall![0].data)).toMatchObject({
        success: true, relayConfigured: result === "success",
      });
    }
  });

  test("claims one setup slot when two preflight checks finish together", async () => {
    let release!: () => void;
    const pending = new Promise<null>(resolve => { release = () => resolve(null); });
    mocks.preflight.mockReturnValue(pending);
    const both = Promise.all([startSetup(setupContext()), startSetup(setupContext())]);
    await vi.waitFor(() => expect(mocks.preflight).toHaveBeenCalledTimes(2));
    release();
    const results = await both;
    expect(mocks.acquireLock).toHaveBeenCalledOnce();
    expect(results).toContainEqual({ body: { error: "Setup already running" }, status: 409 });
    await mocks.streamSSE.mock.calls[0][1]({ writeSSE: vi.fn() });
  });

  test("a pending cancellation cannot switch to a replacement setup", async () => {
    await startSetup(setupContext());
    let release!: () => void;
    mocks.checkAccess.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const cancellation = cancelSetup(setupContext());
    await mocks.streamSSE.mock.calls[0][1]({ writeSSE: vi.fn() });
    await startSetup(setupContext());
    expect(mocks.streamSSE).toHaveBeenCalledTimes(2);
    release();
    await expect(cancellation).resolves.toEqual({ body: { error: "No active setup" }, status: 400 });
    await expect(cancelSetup(setupContext())).resolves.toMatchObject({ body: { ok: true } });
    await mocks.streamSSE.mock.calls[1][1]({ writeSSE: vi.fn() });
  });

  test("releases failed reservations and allows only one concurrent setup", async () => {
    mocks.acquireLock.mockRejectedValueOnce(new Error("database unavailable"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(startSetup(setupContext())).resolves.toEqual({
      body: { error: "Could not reserve mail setup. Please try again." },
      status: 503,
    });
    errorSpy.mockRestore();
    vi.clearAllMocks();
    mocks.installRelay.mockReset();

    let releaseLookup!: () => void;
    const lookupPending = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    mocks.acquireLock.mockImplementation(async () => {
      await lookupPending;
      return { release: mocks.releaseLock };
    });

    const first = startSetup(setupContext());
    await vi.waitFor(() => expect(mocks.acquireLock).toHaveBeenCalledTimes(1));

    const second = startSetup(setupContext());
    await Promise.resolve();
    releaseLookup();

    const responses = await Promise.all([first, second]);

    expect(mocks.streamSSE).toHaveBeenCalledTimes(1);
    expect(responses).toContainEqual({
      body: { error: "Setup already running" },
      status: 409,
    });

    expect(mocks.releaseLock).not.toHaveBeenCalled();
    const setupCallback = mocks.streamSSE.mock.calls[0]?.[1];
    await setupCallback({ writeSSE: vi.fn(async () => undefined) });
    expect(mocks.releaseLock).toHaveBeenCalledTimes(1);
  });

  /**
   * #492: the response body IS the SSE stream, so a failure the operator has to
   * act on can only be reported as a status code from here. It also has to come
   * before the lease — no point holding a cross-replica reservation for an
   * install that cannot run a single command.
   */
  test("refuses to start with the host's reason, taking no lease and no stream", async () => {
    mocks.preflight.mockResolvedValue({
      code: "permission_denied",
      error: "Can't start mail setup: Permission denied (publickey,password).",
    });

    await expect(startSetup(setupContext())).resolves.toEqual({
      body: {
        error: "Can't start mail setup: Permission denied (publickey,password).",
        code: "permission_denied",
      },
      status: 502,
    });

    expect(mocks.acquireLock).not.toHaveBeenCalled();
    expect(mocks.streamSSE).not.toHaveBeenCalled();
  });
});

// The application seams moved with the shared engine.
vi.mock("@repo/platform/engine/lib/authorization", async (importOriginal) => {
  const mocked = await (() => ({
  permission: { assert: mocks.checkAccess },
}))(importOriginal);
  return { ...mocked, authorization: mocked.authorization ?? { authorize: async (ctx, input) => { await mocked.permission.assert(ctx, input); return ctx; } } };
});

vi.mock("@repo/platform/engine/lib/platform-config", () => ({
  isServerInOrg: vi.fn(async () => true),
}));

vi.mock("@repo/platform/engine/lib/resource-access", () => ({
  isServerInOrg: vi.fn(async () => true),
}));
