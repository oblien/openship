// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkerPlan } from "@repo/contracts";
import type { DeploymentConfig } from "@/context/deployment/types";
import { pendingWorkerChange, workerChanges, workerInputKey, staleWorkerPreview, invalidateWorkerLink } from "@/context/deployment/worker-changes";
import { credentialsApi } from "@/lib/api/credentials";
import { baseDictionary } from "@/i18n";
import { WorkerLinkPicker } from "./WorkerLinkPicker";
import { WorkerCliPreview } from "./WorkerCliPreview";

const release = { credentialId: "cf", kind: "node" as const };
const config = { projectId: "one", framework: "cloudflare-worker", branch: "main",
  options: { rootDirectory: "." }, cloudflareRelease: release } as DeploymentConfig;

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("ties change approval to the exact proposal, project and source", () => {
  const next = { ...release, wranglerEnv: "east", storage: [{ binding: "CACHE", kind: "KV" as const, target: "a".repeat(32) }] };
  const modified = { ...config, workerActiveId: "deployed", workerBaseline: release, cloudflareRelease: next };
  expect(workerChanges(release, next).map(row => row.name)).toEqual(["Environment", "KV · CACHE"]);
  expect(pendingWorkerChange(modified)?.approved).toBe(false);
  const approved = { ...modified, workerApproval: pendingWorkerChange(modified)!.key };
  expect(pendingWorkerChange(approved)?.approved).toBe(true);
  expect(pendingWorkerChange({ ...approved, workerActiveId: "new" })?.approved).toBe(false);
  expect(pendingWorkerChange({ ...approved, branch: "other" })?.approved).toBe(false);
  expect(pendingWorkerChange({ ...approved, projectId: "other" })?.approved).toBe(false);
  expect(pendingWorkerChange({ ...approved, cloudflareRelease: { ...next, storage: undefined } })?.approved).toBe(false);
});

it("discards preview results from a different Git branch", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const onPreview = vi.fn();
  const task = Promise.withResolvers<{ data: WorkerPlan }>();
  vi.spyOn(credentialsApi, "workerPreview").mockReturnValue(task.promise);
  const render = (branch: string) => root.render(<WorkerCliPreview config={{ ...config, branch }}
    locked={false} onMode={vi.fn()} onPreview={onPreview} />);
  try {
    await act(async () => render("main"));
    await act(async () => host.querySelector("button")!.click());
    await act(async () => render("staging"));
    await act(async () => task.resolve({ data: { file: "cloudflare.config.ts", environments: [] } }));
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
  vi.spyOn(credentialsApi, "cloudflareInventory").mockResolvedValue({ data: { items: [{ name: "web", id: "web" }] } });
  vi.spyOn(credentialsApi, "workerReview").mockResolvedValue({ data: {
    ...link, customDomains: [{ hostname: "app.example.org", enabled: true }], domains: ["app.example.org"], blocked: [], schedules: [], queues: [], workersDev: true, previews: false,
    bindings: [{ name: "CACHE", target, type: "kv_namespace" }],
  } });
  const render = (matched: boolean) => root.render(<WorkerLinkPicker ready locked={false} onChange={onChange}
    release={{ ...release, linkedWorker: { name: "web", version: "", fingerprint: "" },
      storage: matched ? [{ binding: "CACHE", kind: "KV", target }] : undefined }} />);
  const approve = () => Array.from(host.querySelectorAll("button")).find(btn =>
    btn.textContent === baseDictionary.deploy.workerPlan.approveLink)!;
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
  const source = { ...config, projectId: undefined, cloudflareRelease: { ...release, linkedWorker },
    workerPlan: { file: "cloudflare.config.ts", environments: [
      { environment: "", resources: [], invalid: [], conflicts: [], unsupported: [] },
    ] } };
  const previewed = { ...source, workerPreviewKey: workerInputKey(source) };
  expect(staleWorkerPreview(previewed)).toBe(false);
  const edited = { ...previewed, options: { ...previewed.options, installCommand: "npm ci" } };
  expect(staleWorkerPreview(edited)).toBe(true);
  expect(invalidateWorkerLink(previewed, edited).cloudflareRelease?.linkedWorker?.fingerprint).toBe("");
  expect(invalidateWorkerLink(previewed, { ...previewed, cloudflareRelease: {
    ...previewed.cloudflareRelease, storage: [{ binding: "CACHE", kind: "KV", target: "b".repeat(32) }],
  } }).cloudflareRelease?.linkedWorker?.fingerprint).toBe("");
});
