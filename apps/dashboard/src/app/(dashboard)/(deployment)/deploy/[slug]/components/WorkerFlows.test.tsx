// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkerPlan } from "@repo/contracts";
import type { DeploymentConfig } from "@/context/deployment/types";
import {
  workerBuildEnv,
  workerSecretConflicts,
  pendingWorkerChange,
  workerChanges,
  workerInputKey,
  staleWorkerPreview,
  invalidateWorkerLink,
} from "@/context/deployment/worker-changes";
import { credentialsApi } from "@/lib/api/credentials";
import { baseDictionary } from "@/i18n";
import { WorkerChangeReview } from "./WorkerChangeReview";
import { WorkerLinkPicker } from "./WorkerLinkPicker";
import { WorkerCliPreview } from "./WorkerCliPreview";

const release = { credentialId: "cf", kind: "node" as const };
const config = {
  projectId: "one",
  framework: "cloudflare-worker",
  branch: "main",
  options: { rootDirectory: "." },
  cloudflareRelease: release,
} as DeploymentConfig;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("ties change approval to the exact proposal, project and source", () => {
  const next = {
    ...release,
    wranglerEnv: "east",
    storage: [{ binding: "CACHE", kind: "KV" as const, target: "a".repeat(32) }],
  };
  const modified = {
    ...config,
    workerActiveId: "deployed",
    workerBaseline: release,
    cloudflareRelease: next,
  };
  expect(workerChanges(release, next).map((row) => row.name)).toEqual([
    "Environment",
    "KV · CACHE",
  ]);
  expect(pendingWorkerChange(modified)?.approved).toBe(false);
  const approved = { ...modified, workerApproval: pendingWorkerChange(modified)!.key };
  expect(pendingWorkerChange(approved)?.approved).toBe(true);
  expect(pendingWorkerChange({ ...approved, workerActiveId: "new" })?.approved).toBe(false);
  expect(pendingWorkerChange({ ...approved, branch: "other" })?.approved).toBe(false);
  expect(pendingWorkerChange({ ...approved, projectId: "other" })?.approved).toBe(false);
  expect(
    pendingWorkerChange({ ...approved, cloudflareRelease: { ...next, storage: undefined } })
      ?.approved,
  ).toBe(false);
});

it("discards preview results from a different Git branch", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const onPreview = vi.fn();
  const task = Promise.withResolvers<{ data: WorkerPlan }>();
  vi.spyOn(credentialsApi, "workerPreview").mockReturnValue(task.promise);
  const render = (branch: string) =>
    root.render(
      <WorkerCliPreview
        config={{ ...config, branch }}
        locked={false}
        onMode={vi.fn()}
        onPreview={onPreview}
      />,
    );
  try {
    await act(async () => render("main"));
    await act(async () => host.querySelector("button")!.click());
    await act(async () => render("staging"));
    await act(async () =>
      task.resolve({ data: { file: "cloudflare.config.ts", environments: [] } }),
    );
    expect(onPreview).not.toHaveBeenCalled();
    expect(host.querySelector("button")!.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});

it("blocks replacing a live Worker with mismatched storage until explicitly approved", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const onChange = vi.fn();
  const link = { name: "web", version: "original", fingerprint: "f".repeat(64) };
  const target = "a".repeat(32);
  vi.spyOn(credentialsApi, "cloudflareInventory").mockResolvedValue({
    data: { items: [{ name: "web", id: "web" }] },
  });
  vi.spyOn(credentialsApi, "workerReview").mockResolvedValue({
    data: {
      ...link,
      customDomains: [{ hostname: "app.example.org", enabled: true }],
      domains: ["app.example.org"],
      blocked: [],
      schedules: [],
      queues: [],
      workersDev: true,
      previews: false,
      bindings: [{ name: "CACHE", target, type: "kv_namespace" }],
    },
  });
  const render = (matched: boolean) =>
    root.render(
      <WorkerLinkPicker
        ready
        locked={false}
        onChange={onChange}
        release={{
          ...release,
          linkedWorker: { name: "web", version: "", fingerprint: "" },
          storage: matched ? [{ binding: "CACHE", kind: "KV", target }] : undefined,
        }}
      />,
    );
  const approve = () =>
    Array.from(host.querySelectorAll("button")).find(
      (btn) => btn.textContent === baseDictionary.deploy.workerPlan.approveLink,
    )!;
  try {
    await act(async () => render(false));
    expect(host.textContent).toContain("app.example.org");
    expect(approve().disabled).toBe(true);
    await act(async () => render(true));
    expect(onChange).not.toHaveBeenCalled();
    expect(approve().disabled).toBe(true);
    await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await act(async () => approve().click());
    expect(onChange).toHaveBeenCalledWith(link);
  } finally {
    await act(async () => root.unmount());
  }
});

it("invalidates completed previews and link approvals when their inputs change", () => {
  const linkedWorker = { name: "web", version: "original", fingerprint: "a".repeat(64) };
  const source = {
    ...config,
    projectId: undefined,
    cloudflareRelease: { ...release, linkedWorker },
    workerPlan: {
      file: "cloudflare.config.ts",
      environments: [
        { environment: "", resources: [], invalid: [], conflicts: [], unsupported: [] },
      ],
    },
  };
  const previewed = { ...source, workerPreviewKey: workerInputKey(source) };
  expect(staleWorkerPreview(previewed)).toBe(false);
  const edited = { ...previewed, options: { ...previewed.options, installCommand: "npm ci" } };
  expect(staleWorkerPreview(edited)).toBe(true);
  expect(invalidateWorkerLink(previewed, edited).cloudflareRelease?.linkedWorker?.fingerprint).toBe(
    "",
  );
  expect(
    invalidateWorkerLink(previewed, {
      ...previewed,
      cloudflareRelease: {
        ...previewed.cloudflareRelease,
        storage: [{ binding: "CACHE", kind: "KV", target: "b".repeat(32) }],
      },
    }).cloudflareRelease?.linkedWorker?.fingerprint,
  ).toBe("");
});

it("expires preview and consent without including build values in approval keys", () => {
  const envVars = [
    { key: "CODE", value: "compiler", phase: "build" as const, visible: true },
    { key: "LIVE", value: "runtime", phase: "runtime" as const, visible: false },
    { key: "MASK", value: "", preserveValue: true, visible: false },
    { key: "BOTH", value: "included", visible: true },
    { key: "BAD-KEY", value: "invalid", visible: true },
    { key: "1CODE", value: "invalid", visible: true },
  ];
  const next = invalidateWorkerLink(config, {
    ...config,
    envVars,
    workerApproval: "approved",
    workerPreviewKey: "preview",
  });
  expect(workerBuildEnv(next)).toEqual({ CODE: "compiler", BOTH: "included" });
  expect(workerInputKey(next)).not.toBe(workerInputKey(config));
  expect(workerInputKey(next)).not.toContain("compiler");
  expect(next.workerApproval).toBeUndefined();
  expect(next.workerPreviewKey).toBeUndefined();
});

it("reviews inherited names as a one-time transfer or removal", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const linkedWorker = {
    name: "app",
    version: "v",
    fingerprint: "a".repeat(64),
    secrets: ["MOVE", "KEEP"],
  };
  const cloudflareRelease = { ...release, linkedWorker };
  expect(
    workerSecretConflicts({
      ...config,
      cloudflareRelease,
      workerBaseline: undefined,
      envVars: [{ key: "KEEP", value: "draft", visible: true }],
    }),
  ).toEqual(["KEEP"]);
  const current = {
    ...config,
    cloudflareRelease,
    workerBaseline: cloudflareRelease,
    workerActiveId: "active",
  };
  const update = vi.fn();
  try {
    await act(async () =>
      root.render(<WorkerChangeReview config={current} ready update={update} />),
    );
    const select = host.querySelector("select")!;
    expect(select.value).toBe("keep");
    await act(async () => {
      select.value = "manage";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const proposal = { ...current, ...update.mock.calls[0][0] };
    const pending = pendingWorkerChange(proposal)!;
    expect(pending.change.secretActions).toEqual([{ name: "MOVE", action: "manage" }]);
    expect(pending.change.next.linkedWorker?.secrets).toEqual(["KEEP"]);
    expect(pending.change.previous.linkedWorker?.secrets).toEqual(["MOVE", "KEEP"]);
    const review = async (state: DeploymentConfig) => {
      await act(async () =>
        root.render(<WorkerChangeReview config={state} ready update={update} />),
      );
      return Array.from(host.querySelectorAll("button")).find(
        (button) => button.textContent === baseDictionary.deploy.workerPlan.approveChanges,
      )!.disabled;
    };
    expect(await review(proposal)).toBe(true);
    const row = { key: "MOVE", value: "private", visible: false };
    const shared = { ...proposal, envVars: [row] };
    expect(workerBuildEnv(shared)).toEqual({});
    expect(await review(shared)).toBe(true);
    expect(pendingWorkerChange({ ...shared, workerApproval: pending.key })?.approved).toBe(false);
    const runtime = { ...proposal, envVars: [{ ...row, phase: "runtime" }] };
    expect(await review(runtime)).toBe(false);
    const remove = { ...proposal, workerSecretActions: [{ name: "MOVE", action: "remove" }] };
    expect(await review({ ...remove, envVars: runtime.envVars })).toBe(true);
    expect(
      await review({
        ...remove,
        workerPlan: {
          file: "wrangler.json",
          environments: [
            {
              environment: "",
              resources: [],
              bindings: [{ name: "MOVE", type: "plain_text" }],
              conflicts: [],
              invalid: [],
              unsupported: [],
            },
          ],
        },
      }),
    ).toBe(true);
    expect(await review(remove)).toBe(false);
    expect(
      pendingWorkerChange({
        ...proposal,
        workerApproval: pending.key,
        workerSecretActions: [{ name: "MOVE", action: "remove" }],
      })?.approved,
    ).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});

it("compares variable and asset binding types without reloading the list on selection", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const items = [
    ...["one", "two"].map((name) => ({ name, id: name })),
    { name: "claimed", id: "stable", ownership: "import" as const, managed: true },
  ];
  const list = vi
    .spyOn(credentialsApi, "cloudflareInventory")
    .mockResolvedValue({ data: { items } });
  const bindings = [
    { name: "TEXT", type: "plain_text" as const },
    { name: "DATA", type: "json" as const },
    { name: "PUBLIC", type: "assets" as const },
  ];
  vi.spyOn(credentialsApi, "workerReview").mockImplementation(async (_, { name }) => ({
    data: {
      name,
      version: "v",
      fingerprint: "f".repeat(64),
      customDomains: [],
      domains: [],
      blocked: [],
      schedules: [],
      queues: [],
      workersDev: true,
      previews: false,
      bindings,
    },
  }));
  const render = (name: string, matched: boolean, runtimeNames: string[] = []) =>
    root.render(
      <WorkerLinkPicker
        ready
        locked={false}
        onChange={vi.fn()}
        runtimeNames={runtimeNames}
        bindings={matched ? bindings : []}
        release={{ ...release, linkedWorker: { name, version: "", fingerprint: "" } }}
      />,
    );
  try {
    await act(async () => render("one", false));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("TEXT, DATA, PUBLIC");
    await act(async () => render("two", true));
    expect(list).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    const taken = host.querySelector<HTMLOptionElement>('option[value="claimed"]');
    expect(taken?.disabled).toBe(true);
    expect(taken?.textContent).toContain(baseDictionary.deploy.workerPlan.importOwner);
    await act(async () => render("two", true, ["TEXT"]));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("TEXT");
    list.mockResolvedValueOnce({
      data: { items: [{ id: "two", name: "two", managed: true, ownership: "import" }] },
    });
    const refresh = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === baseDictionary.deploy.workerPlan.refresh,
    )!;
    await act(async () => refresh.click());
    expect(host.querySelector('input[type="checkbox"]')).toBeNull();
    expect(host.textContent).not.toContain(baseDictionary.deploy.workerPlan.approveLink);
    expect(credentialsApi.workerReview).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
  }
});

it("renews a locked link without offering a new target or reusing consent", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const copy = baseDictionary.deploy.workerPlan;
  const saved = { name: "shop", version: "first", fingerprint: "a".repeat(64) };
  const next = { ...saved, version: "second", fingerprint: "b".repeat(64) };
  const inventory = vi.spyOn(credentialsApi, "cloudflareInventory");
  const review = vi.spyOn(credentialsApi, "workerReview").mockResolvedValue({
    data: {
      ...next,
      customDomains: [],
      bindings: [],
      domains: [],
      blocked: [],
      schedules: [],
      queues: [],
      workersDev: true,
      previews: false,
    },
  });
  const onChange = vi.fn();
  const render = (linkedWorker: typeof saved, renewProjectId?: string) =>
    root.render(
      <WorkerLinkPicker
        locked
        ready
        renewProjectId={renewProjectId}
        release={{ ...release, linkedWorker }}
        onChange={onChange}
      />,
    );
  const button = (label: string) =>
    Array.from(host.querySelectorAll("button")).find((row) => row.textContent === label);
  try {
    await act(async () => render(saved));
    expect(button(copy.refresh)).toBeUndefined();
    await act(async () => render(saved, "draft"));
    await act(async () => button(copy.refresh)!.click());
    expect(onChange).toHaveBeenCalledWith({ name: "shop", version: "", fingerprint: "" });
    await act(async () => render(onChange.mock.calls[0][0], "draft"));
    expect(review).toHaveBeenCalledWith("cf", { name: "shop", projectId: "draft" });
    expect(inventory).not.toHaveBeenCalled();
    expect(host.querySelector("select")).toBeNull();
    expect(button(copy.newWorker)).toBeUndefined();
    expect(button(copy.approveLink)!.disabled).toBe(true);
    await act(async () => host.querySelector<HTMLInputElement>("input")!.click());
    await act(async () => button(copy.refresh)!.click());
    expect(button(copy.approveLink)!.disabled).toBe(true);
    await act(async () => host.querySelector<HTMLInputElement>("input")!.click());
    await act(async () => button(copy.approveLink)!.click());
    expect(onChange).toHaveBeenLastCalledWith(next);
  } finally {
    await act(async () => root.unmount());
  }
});
