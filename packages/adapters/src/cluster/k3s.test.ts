import { describe, expect, it, vi } from "vitest";
import { KUBERNETES_REMOVED_CODE } from "@repo/core";
import type { CommandExecutor } from "../types";
import { k3sTools, type K3sHostContext } from "./k3s";
import { createKubernetesApi } from "./kubernetes-api";

const executor = new Proxy({} as CommandExecutor, {
  get: (_target, property) =>
    property === "then"
      ? undefined
      : vi.fn(() => {
          throw new Error(`host contacted through ${String(property)}`);
        }),
});
const ctx = { id: "runtime", generation: 1, plan: {}, host: {} } as unknown as K3sHostContext;

describe("Kubernetes access removal", () => {
  it.each([
    ["resolveVersion", () => k3sTools.resolveVersion()],
    ["prepare", () => k3sTools.prepare(executor, () => {})],
    ["inspect", () => k3sTools.inspect(executor, ctx)],
    ["install", () => k3sTools.install(executor, ctx, "token")],
    ["token", () => k3sTools.token(executor)],
    ["ready", () => k3sTools.ready(executor, ctx)],
    ["nodes", () => k3sTools.nodes(executor, ctx)],
    ["assertEmpty", () => k3sTools.assertEmpty(executor, ctx)],
    ["hasState", () => k3sTools.hasState(executor, ctx)],
    ["remove", () => k3sTools.remove(executor, ctx)],
    ["verifyNetworking", () => k3sTools.verifyNetworking(executor, ctx)],
  ])("refuses K3s %s without contacting a host", async (_name, call) => {
    await expect(call()).rejects.toMatchObject({ code: KUBERNETES_REMOVED_CODE, statusCode: 410 });
  });

  it("cannot construct a Kubernetes API transport", () => {
    const connect = vi.fn();
    expect(() =>
      createKubernetesApi({ host: "10.0.0.1", ca: "ca", cert: "cert", key: "key", connect }),
    ).toThrow(expect.objectContaining({ code: KUBERNETES_REMOVED_CODE }));
    expect(connect).not.toHaveBeenCalled();
  });
});
