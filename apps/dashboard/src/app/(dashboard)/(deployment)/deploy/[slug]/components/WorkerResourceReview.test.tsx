// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { WorkerPlan } from "@repo/contracts";
import type { DeploymentConfig } from "@/context/deployment/types";
import { baseDictionary } from "@/i18n";
import { credentialsApi } from "@/lib/api/credentials";
import {
  DeploymentDestinationPicker,
  deploymentDestinationReady,
  workerDestinationDefaults,
} from "./DeploymentDestinationPicker";
import { WorkerResourceReview } from "./WorkerResourceReview";
import { workerReview } from "./worker-review";

const clean = {
  environment: "staging",
  resources: [],
  invalid: [],
  conflicts: [],
  unsupported: [],
};
const plan: WorkerPlan = {
  file: "wrangler.toml",
  environments: [
    {
      ...clean,
      environment: "",
      resources: [
        { kind: "D1", binding: "DB", name: "orders", action: "create" },
        { kind: "KV", binding: "CACHE", id: "cache-id", action: "reference" },
      ],
    },
    clean,
  ],
};

describe("Worker resource review", () => {
  it("shows only the selected environment and lets the user change it", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const onChange = vi.fn();
    const copy = baseDictionary.deploy.workerPlan;
    try {
      await act(async () =>
        root.render(<WorkerResourceReview plan={plan} locked={false} onChange={onChange} />),
      );
      for (const text of [
        "wrangler.toml",
        "DB",
        "orders",
        "cache-id",
        copy.create,
        copy.reference,
        copy.scope,
        copy.choose,
      ])
        expect(host.textContent).toContain(text);
      await act(async () => host.querySelector("button")!.click());
      const options = document.querySelectorAll<HTMLElement>('[role="option"]');
      await act(async () => options[1].click());
      expect(onChange).toHaveBeenCalledWith("staging");
      await act(async () =>
        root.render(
          <WorkerResourceReview plan={plan} environment="staging" locked onChange={onChange} />,
        ),
      );
      expect(host.querySelector("button")!.disabled).toBe(true);
      expect(host.textContent).toContain(copy.clear);
      expect(host.textContent).not.toContain("orders");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("creates only after explicit approval, then selects an existing namespace", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const api = vi
      .spyOn(credentialsApi, "workerStorage")
      .mockResolvedValueOnce({ data: [{ id: "new-db", name: "orders-staging" }] })
      .mockResolvedValueOnce({ data: [{ id: "cache-id", name: "old-cache" }] });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const onStorageChange = vi.fn();
    const copy = baseDictionary.deploy.workerPlan;
    const render = () =>
      root.render(
        <WorkerResourceReview
          plan={plan}
          locked={false}
          credentialId="cf"
          storage={onStorageChange.mock.calls.at(-1)?.[0]}
          onStorageChange={onStorageChange}
          onChange={vi.fn()}
        />,
      );
    const click = async (label: string, index = 0) =>
      act(async () => {
        [...host.querySelectorAll("li")[index].querySelectorAll("button")]
          .find((el) => el.textContent === label)!
          .click();
      });
    try {
      await act(async () => render());
      await click(copy.newResource);
      expect(host.textContent).toContain(copy.warning);
      expect(api).not.toHaveBeenCalled();
      await click(copy.create + " D1");
      expect(api).toHaveBeenCalledWith("cf", { action: "create", kind: "D1", name: "orders" });
      await act(async () => render());
      expect(host.textContent).toContain("orders-staging");
      await click(copy.existing, 1);
      expect(api).toHaveBeenCalledWith("cf", { action: "list", kind: "KV" });
      await act(async () => {
        host
          .querySelectorAll("li")[1]
          .querySelector<HTMLButtonElement>("button[aria-label]")!
          .click();
      });
      await act(async () => {
        document.querySelector<HTMLElement>('[role="option"]')!.click();
      });
      await act(async () => render());
      expect(host.textContent).toContain(copy.ready);
      const rows = onStorageChange.mock.calls.at(-1)![0];
      expect(rows).toMatchObject([
        { binding: "DB", target: "new-db", sourceName: "orders" },
        { binding: "CACHE", target: "cache-id", sourceId: "cache-id" },
      ]);
      expect(workerReview(plan, "", rows).blocked).toBe(false);
      expect(workerReview(plan, "staging", rows).blocked).toBe(true);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      api.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the R2 creation date with the chosen binding", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const bucket = { id: "public-files", name: "public-files", createdAt: "2026-01-01T00:00:00Z" };
    const api = vi.spyOn(credentialsApi, "workerStorage").mockResolvedValue({ data: [bucket] });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const onStorageChange = vi.fn();
    const scan: WorkerPlan = {
      file: "wrangler.json",
      environments: [
        {
          ...clean,
          environment: "",
          resources: [{ kind: "R2", binding: "FILES", name: bucket.name, action: "reference" }],
        },
      ],
    };
    try {
      await act(async () =>
        root.render(
          <WorkerResourceReview
            plan={scan}
            locked={false}
            credentialId="cf"
            onStorageChange={onStorageChange}
            onChange={vi.fn()}
          />,
        ),
      );
      await act(async () =>
        [...host.querySelectorAll("button")]
          .find((el) => el.textContent === baseDictionary.deploy.workerPlan.existing)!
          .click(),
      );
      await act(async () => host.querySelector<HTMLButtonElement>("button[aria-label]")!.click());
      await act(async () => document.querySelector<HTMLElement>('[role="option"]')!.click());
      const [row] = onStorageChange.mock.calls[0][0];
      expect(row).toMatchObject({ target: bucket.id, createdAt: bucket.createdAt });
      expect(workerReview(scan, "", [row]).blocked).toBe(false);
      expect(workerReview(scan, "", [{ ...row, createdAt: undefined }]).blocked).toBe(true);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      api.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("explains why two declared queues cannot share one target", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const item = { id: "a".repeat(32), name: "shared" };
    const api = vi.spyOn(credentialsApi, "workerStorage").mockResolvedValue({ data: [item] });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const copy = baseDictionary.deploy.workerPlan;
    const events = { queues: { consumers: [{ queue: "jobs" }, { queue: "notifications" }] } };
    const plan: WorkerPlan = {
      file: "wrangler.json",
      environments: [{ ...clean, environment: "", events }],
    };
    const buttons = (text: string) =>
      [...host.querySelectorAll("button")].filter((el) => el.textContent === text);
    try {
      await act(async () =>
        root.render(
          <WorkerResourceReview
            plan={plan}
            locked={false}
            credentialId="cf"
            onEventsChange={vi.fn()}
            onChange={vi.fn()}
          />,
        ),
      );
      for (const [index, button] of buttons(copy.existing).entries()) {
        await act(async () => button.click());
        await act(async () =>
          host.querySelectorAll<HTMLButtonElement>("button[aria-label]")[index].click(),
        );
        await act(async () => document.querySelector<HTMLElement>('[role="option"]')!.click());
      }
      expect(host.querySelector('[role="alert"]')?.textContent).toBe(copy.duplicateQueue);
      expect(buttons(copy.approveEvents)[0].disabled).toBe(true);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      api.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("requires explicit approval after a queue choice and blocks changed schedules", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const item = { id: "a".repeat(32), name: "staging-jobs" };
    const api = vi.spyOn(credentialsApi, "workerStorage").mockResolvedValueOnce({ data: [item] });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const onEventsChange = vi.fn();
    const copy = baseDictionary.deploy.workerPlan;
    const events = {
      triggers: { crons: ["0 * * * *"] },
      queues: { consumers: [{ queue: "jobs" }] },
    };
    const scan: WorkerPlan = {
      file: "wrangler.json",
      environments: [
        {
          ...clean,
          environment: "",
          events,
          resources: [
            { kind: "Consumer", name: "jobs", action: "review" },
            { kind: "Cron", name: "0 * * * *", action: "review" },
          ],
        },
      ],
    };
    const button = (text: string) =>
      [...host.querySelectorAll("button")].find((el) => el.textContent === text)!;
    try {
      await act(async () =>
        root.render(
          <WorkerResourceReview
            plan={scan}
            locked={false}
            credentialId="cf"
            onEventsChange={onEventsChange}
            onChange={vi.fn()}
          />,
        ),
      );
      expect(button(copy.approveEvents).disabled).toBe(true);
      await act(async () => button(copy.existing).click());
      expect(api).toHaveBeenCalledWith("cf", { kind: "Queue", action: "list" });
      await act(async () => {
        host.querySelector<HTMLButtonElement>("button[aria-label]")!.click();
      });
      await act(async () => {
        document.querySelector<HTMLElement>('[role="option"]')!.click();
      });
      expect(onEventsChange).not.toHaveBeenCalled();
      await act(async () => button(copy.approveEvents).click());
      const approval = onEventsChange.mock.calls[0][0];
      expect(approval).toEqual({ config: events, queues: [{ source: "jobs", ...item }] });
      expect(workerReview(scan, "", [], approval).blocked).toBe(false);
      expect(
        workerReview(scan, "", [], { ...approval, config: { ...events, triggers: { crons: [] } } })
          .blocked,
      ).toBe(true);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      api.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("only offers eligible native apps Cloudflare and keeps their chosen account", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    const config = {
      owner: "org",
      repo: "app",
      gitProvider: "github",
      projectType: "app",
      framework: "cloudflare-worker",
      deployTarget: "server",
      options: { hasServer: true },
    } as DeploymentConfig;
    const defaults = workerDestinationDefaults(config, true);
    expect(defaults?.deployTarget).toBe("cloudflare");
    expect(deploymentDestinationReady(config, true, true)).toBe(false);
    const selected = {
      ...config,
      ...defaults,
      cloudflareRelease: { kind: "node" as const, credentialId: "chosen" },
    };
    expect(workerDestinationDefaults(selected, true)).toBeUndefined();
    expect(deploymentDestinationReady(selected, false, true)).toBe(true);
    try {
      for (const [settings, issue, cleared] of [
        [
          { roles: [{ name: "jobs", kind: "worker", command: "bin/jobs" }] },
          "noRoles",
          { roles: [] },
        ],
        [{ releaseCommands: ["echo deploy"] }, "noReleaseCommands", { releaseCommands: [] }],
      ] satisfies [
        Partial<DeploymentConfig>,
        "noRoles" | "noReleaseCommands",
        Partial<DeploymentConfig>,
      ][]) {
        const invalid = { ...selected, ...settings };
        const onChange = vi.fn();
        expect(deploymentDestinationReady(invalid, true, true)).toBe(false);
        await act(async () =>
          root.render(
            <DeploymentDestinationPicker config={invalid} selfHosted onChange={onChange} />,
          ),
        );
        expect(host.textContent).toContain(baseDictionary.deploy.workerPlan[issue]);
        expect(onChange).not.toHaveBeenCalled();
        await act(async () => host.querySelector("button")!.click());
        expect(onChange).toHaveBeenCalledWith(cleared);
        expect(deploymentDestinationReady({ ...invalid, ...cleared }, true, true)).toBe(true);
      }
      for (const [source, selfHosted, issue] of [
        [{ localPath: "/tmp/site" }, true, "requiresGit"],
        [{ uploadSessionId: "upload" }, true, "requiresGit"],
        [{}, false, "requiresSelfHosting"],
        [{ owner: "" }, true, "requiresGit"],
      ] as const) {
        const invalid = { ...selected, ...source };
        expect(workerDestinationDefaults({ ...config, ...source }, selfHosted)).toBeUndefined();
        expect(deploymentDestinationReady(invalid, true, selfHosted)).toBe(false);
        await act(async () =>
          root.render(
            <DeploymentDestinationPicker
              config={invalid}
              selfHosted={selfHosted}
              onChange={vi.fn()}
            />,
          ),
        );
        expect(host.textContent).toContain(baseDictionary.deploy.workerPlan[issue]);
        expect(host.querySelector("a")?.getAttribute("href")).toBe("/library");
        expect(host.querySelector("button")).toBeNull();
      }
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("explains a missing scanned file for locked base mappings and events", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    const storage = [{ kind: "KV" as const, binding: "CACHE", target: "c".repeat(32) }];
    const events = { config: { triggers: { crons: ["*/5 * * * *"] } }, queues: [] };
    try {
      await act(async () =>
        root.render(<WorkerResourceReview locked onChange={vi.fn()} storage={storage} />),
      );
      expect(host.querySelector('[role="alert"]')?.textContent).toBe(
        baseDictionary.deploy.workerPlan.missingConfig,
      );
      expect(host.textContent).toContain("CACHE");
      await act(async () =>
        root.render(<WorkerResourceReview locked onChange={vi.fn()} events={events} />),
      );
      expect(host.querySelector('[role="alert"]')?.textContent).toBe(
        baseDictionary.deploy.workerPlan.missingConfig,
      );
      await act(async () => root.render(<WorkerResourceReview locked onChange={vi.fn()} />));
      expect(host.textContent).toBe("");
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("blocks unresolved resources or missing environments, leaving bare modules deployable", () => {
    const ready = (workerPlan?: WorkerPlan, wranglerEnv?: string) =>
      deploymentDestinationReady(
        {
          owner: "org",
          repo: "app",
          projectType: "app",
          deployTarget: "cloudflare",
          framework: "cloudflare-worker",
          options: { hasServer: true },
          cloudflareRelease: { credentialId: "account", kind: "node", wranglerEnv },
          workerPlan,
        } as DeploymentConfig,
        false,
        true,
      );
    expect(ready()).toBe(true);
    expect(ready(plan)).toBe(false);
    expect(ready(plan, "staging")).toBe(true);
    expect(ready(plan, "gone")).toBe(false);
    expect(ready(undefined, "gone")).toBe(false);
    expect(ready({ ...plan, error: "invalid", environments: [] })).toBe(false);
    for (const key of ["unsupported", "conflicts", "invalid"])
      expect(
        workerReview({ ...plan, environments: [{ ...clean, [key]: ["bad"] }] }, "staging").blocked,
      ).toBe(true);
  });
});
