// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_RETAIN_COUNT } from "@repo/core";
import { I18nProvider } from "@/components/i18n-provider";
import { ToastProvider } from "@/components/toast";
import { BackupTab } from "./backup-tab";

vi.mock("../../_lib/mail-section", () => ({ useMailRailOwnsTabs: () => false }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const policyPath = "/mail/admin/mail-test/backup-policy";
const runPath = "/backup-policies/existing-policy/run";
const existing = {
  id: "existing-policy",
  destinationId: "original",
  cronExpression: "0 3 * * *",
  retainCount: 20,
  retainDays: 90,
  payloadConfig: { mail: { messageData: false, keys: false } },
};
const existingInput = {
  destinationId: "original",
  cronExpression: "0 3 * * *",
  retainCount: 20,
  retainDays: 90,
  messageData: false,
  keys: false,
};
let container: HTMLDivElement;
let root: Root;
let policy: typeof existing | null | undefined;
let failed: "policy" | "destinations" | "runs" | "save" | null;
let writes: Array<{ path: string; body: unknown }>;
let reads: string[];
let policyGate: Promise<void> | undefined;
let destinations: Array<{ id: string; name: string }>;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  policy = existing;
  failed = null;
  reads = [];
  policyGate = undefined;
  destinations = [
    { id: "other", name: "Unrelated" },
    { id: "original", name: "Original" },
  ];
  writes = [];
  const reply = (value: unknown, status = 200) => Response.json(value, { status });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if ((init.method ?? "GET") === "GET") {
        reads.push(path);
        if (path.endsWith("/backup-policy")) {
          const result =
            failed === "policy" ? reply({ message: "Policy unavailable" }, 503) : reply({ policy });
          if (policyGate) await policyGate;
          return result;
        }
        if (path.endsWith("/backup-destinations")) {
          return failed === "destinations"
            ? reply({ message: "Destinations unavailable" }, 503)
            : reply({ data: destinations });
        }
        if (path.endsWith("/backup-runs")) {
          return failed === "runs"
            ? reply({ message: "History unavailable" }, 503)
            : reply({ runs: [] });
        }
      } else if (init.method === "POST") {
        const body = init.body ? JSON.parse(String(init.body)) : null;
        writes.push({ path, body });
        if (path.endsWith(policyPath)) {
          if (failed === "save") return reply({ message: "Unable to save" }, 503);
          const { messageData, keys, ...fields } = body;
          policy = { id: existing.id, ...fields, payloadConfig: { mail: { messageData, keys } } };
          return reply({ policy });
        }
        if (path.endsWith(runPath)) return reply({ data: { runId: "mock-run" } });
      }
      throw new Error("Unexpected fixture request: " + path);
    }),
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function mount(serverId = "mail-test") {
  await act(async () => {
    root.render(
      <I18nProvider>
        <ToastProvider>
          <BackupTab serverId={serverId} domain="example.test" />
        </ToastProvider>
      </I18nProvider>,
    );
  });
}

function button(label: string) {
  return [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
}

async function click(label: string) {
  const target = button(label);
  expect(target, label).toBeDefined();
  await act(async () => target!.click());
}

describe("Mail backup settings", () => {
  it.each(["policy", "destinations"] as const)(
    "blocks both writes until a failed %s read is retried",
    async (error) => {
      failed = error;
      await mount();
      expect(reads.some((path) => path.endsWith(policyPath))).toBe(true);
      // Exercise any exposed actions too: a regression must never silently post defaults.
      for (const label of ["Save settings", "Back up now"]) {
        if (button(label)) await click(label);
      }
      expect(writes).toEqual([]);
      expect(container.querySelector("[role='alert']")).not.toBeNull();
      expect(button("Save settings")).toBeUndefined();
      expect(button("Back up now")).toBeUndefined();

      failed = null;
      await click("Retry");
      expect(reads.filter((path) => path.endsWith(policyPath))).toHaveLength(2);
      expect(writes).toEqual([]);
      await click("Save settings");
      expect(writes).toEqual([{ path: expect.stringContaining(policyPath), body: existingInput }]);
    },
  );

  it("does not treat a successful response missing the policy field as no policy", async () => {
    policy = undefined;
    await mount();
    expect(container.querySelector("[role='alert']")?.textContent).toContain(
      "Couldn't load backups",
    );
    expect(button("Save settings")).toBeUndefined();
    expect(button("Back up now")).toBeUndefined();
    expect(button("Retry")).toBeDefined();
    expect(writes).toEqual([]);
  });

  it("uses defaults only after an explicit no-policy response", async () => {
    policy = null;
    await mount();
    expect(writes).toEqual([]);
    await click("Save settings");
    expect(writes).toEqual([
      {
        path: expect.stringContaining(policyPath),
        body: {
          destinationId: "other",
          cronExpression: null,
          retainCount: DEFAULT_RETAIN_COUNT,
          retainDays: null,
          messageData: true,
          keys: true,
        },
      },
    ]);
  });

  it("saves the loaded settings then starts exactly one run, even if optional history is unavailable", async () => {
    failed = "runs";
    await mount();
    expect(writes).toEqual([]);
    await click("Back up now");
    expect(writes).toEqual([
      { path: expect.stringContaining(policyPath), body: existingInput },
      { path: expect.stringContaining(runPath), body: null },
    ]);
  });

  it("does not reuse a successful policy after switching servers, even when an old read finishes late", async () => {
    await mount();
    expect(button("Save settings")?.disabled).toBe(false);
    let release!: () => void;
    policyGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await mount("slow-server");
    expect(button("Back up now")).toBeUndefined();

    failed = "policy";
    policyGate = undefined;
    await mount("new-server");
    expect(container.querySelector("[role='alert']")).not.toBeNull();
    await act(async () => release());
    expect(button("Save settings")).toBeUndefined();
    expect(button("Back up now")).toBeUndefined();

    failed = null;
    policy = null;
    await click("Retry");
    expect(button("Save settings")?.disabled).toBe(false);
    expect(container.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe(
      String(DEFAULT_RETAIN_COUNT),
    );
    expect(writes).toEqual([]);
  });

  it("requires an explicit selection if the stored destination is no longer available", async () => {
    destinations = [{ id: "other", name: "Unrelated" }];
    await mount();
    for (const label of ["Save settings", "Back up now"]) {
      expect(button(label)?.disabled).toBe(true);
      await click(label);
    }
    expect(writes).toEqual([]);
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-haspopup="listbox"]')!.click(),
    );
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((node) =>
      node.textContent?.includes("Unrelated"),
    );
    await act(async () => option!.click());
    await click("Save settings");
    expect(writes).toEqual([
      {
        path: expect.stringContaining(policyPath),
        body: { ...existingInput, destinationId: "other" },
      },
    ]);
  });

  it("does not start a run if saving fails", async () => {
    failed = "save";
    await mount();
    await click("Back up now");
    expect(writes).toEqual([{ path: expect.stringContaining(policyPath), body: existingInput }]);
  });
});
