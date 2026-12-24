// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_MASK } from "@repo/core";
import { I18nProvider } from "@/components/i18n-provider";
import EnvironmentVariables from "./EnvironmentVariables";
import type { EnvironmentVariableRow } from "./types";

let host: HTMLDivElement;
let root: Root;
const changed = vi.fn();
const reveal = vi.fn();

function Harness({
  initial,
  collapsible = false,
}: {
  initial: EnvironmentVariableRow[];
  collapsible?: boolean;
}) {
  const [rows, setRows] = useState(initial);
  return (
    <I18nProvider>
      <EnvironmentVariables
        mode="settings"
        isEditingMode
        showPhase
        showSettingsActions={false}
        collapsible={collapsible}
        envVars={rows}
        onReveal={reveal}
        onEnvVarsChange={(next) => {
          changed(next);
          setRows(next);
        }}
      />
    </I18nProvider>
  );
}

const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (node) => node.textContent?.trim() === label,
  )!;
async function selectPhase(label: string) {
  const tab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find(node => node.textContent?.startsWith(label))!;
  await act(async () => tab.click());
}
async function edit(text: string) {
  const field = document.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("shared .env text editor", () => {
  it("rejects a draft when its source rows changed and reloads on reopening", async () => {
    const render = async (value: string) =>
      act(async () =>
        root.render(
          <I18nProvider>
            <EnvironmentVariables mode="settings" isEditingMode showSettingsActions={false}
              envVars={[{ key: "PORT", value, visible: true }]}
              onEnvVarsChange={changed}
            />
          </I18nProvider>,
        ),
      );
    await render("3000");
    await act(async () => button("Edit as text").click());
    await edit("PORT=4000");
    await render("5000");
    await act(async () => button("Apply changes").click());
    expect(changed).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Variables changed");
    await act(async () => button("Cancel").click());
    await act(async () => button("Edit as text").click());
    expect(document.querySelector("textarea")?.value).toBe("PORT=5000\n");
  });

  it("toggles the same card between rows and text and leaves native textarea paste alone", async () => {
    await act(async () => root.render(<Harness collapsible initial={[{ key: "PORT", value: "3000", visible: true }]} />));
    const toggle = button("Edit as text");
    await act(async () => toggle.click());
    const field = host.querySelector("textarea")!;
    expect(field.value).toBe("PORT=3000\n");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector("[data-env-index]")).toBeNull();
    expect(host.textContent).not.toContain("Drop .env file here");
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { getData: () => "A=1\nB=2" } });
    await act(async () => field.dispatchEvent(paste));
    expect(paste.defaultPrevented).toBe(false);
    await act(async () => button("Edit as rows").click());
    expect(host.querySelector("textarea")).toBeNull();
    expect(host.querySelector('input[value="PORT"]')).not.toBeNull();
    expect(host.textContent).toContain("Drop .env file here");
    expect(changed).not.toHaveBeenCalled();
  });

  it("opens a collapsed editor in the selected tab without changing any variable's scope", async () => {
    await act(async () => root.render(<Harness collapsible initial={[
      { key: "SHARED", value: "one", visible: true },
      { key: "RUNTIME", value: "two", visible: true, phase: "runtime" },
    ]} />));
    const panel = () => host.querySelector<HTMLElement>('[role="tabpanel"]')!;
    expect(panel().hidden).toBe(true);
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain("Build & runtime");
    await selectPhase("Runtime only");
    expect(panel().hidden).toBe(false);
    expect(panel().querySelector('input[value="RUNTIME"]')).not.toBeNull();
    expect(panel().querySelector('input[value="SHARED"]')).toBeNull();
    expect(changed).not.toHaveBeenCalled();
  });

  it("keeps the text view across scopes and holds an invalid draft in its original scope", async () => {
    await act(async () => root.render(<Harness initial={[]} />));
    await selectPhase("Build only");
    await act(async () => button("Edit as text").click());
    await edit("BUILD_ID=abc");
    await selectPhase("Runtime only");
    expect(changed).toHaveBeenLastCalledWith([expect.objectContaining({ key: "BUILD_ID", phase: "build" })]);
    expect(host.querySelector("textarea")?.value).toBe("");
    await edit("INVALID");
    await selectPhase("Build only");
    expect(host.querySelector('button[aria-selected="true"]')?.textContent).toContain("Runtime only");
    expect(host.querySelector("textarea")?.value).toBe("INVALID");
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => button("Cancel").click());
    await selectPhase("Build only");
    expect(host.querySelector('input[value="BUILD_ID"]')).not.toBeNull();
  });

  it("appends a dropped .env file to the inline draft and applies it only to the selected scope", async () => {
    await act(async () => root.render(<Harness initial={[]} />));
    await selectPhase("Runtime only");
    await act(async () => button("Edit as text").click());
    await edit("APP_MODE=preview");
    const field = host.querySelector("textarea")!;
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { files: [new File(["LOG_LEVEL=info"], ".env")] } });
    await act(async () => field.dispatchEvent(drop));
    expect(field.value).toBe("APP_MODE=preview\nLOG_LEVEL=info");
    expect(changed).not.toHaveBeenCalled();
    await act(async () => button("Apply changes").click());
    expect(changed).toHaveBeenLastCalledWith([
      expect.objectContaining({ key: "APP_MODE", value: "preview", phase: "runtime" }),
      expect.objectContaining({ key: "LOG_LEVEL", value: "info", phase: "runtime" }),
    ]);
  });

  it("changes the phase of a masked variable without fetching or editing the value", async () => {
    const secret = { key: "TOKEN", value: "", originalKey: "TOKEN", preserveValue: true, isSecret: true, visible: true };
    await act(async () => root.render(<Harness initial={[secret]} />));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Available during · TOKEN"]')!.click());
    await act(async () => button("Runtime only").click());
    expect(changed).toHaveBeenLastCalledWith([{ ...secret, phase: "runtime" }]);
    expect(reveal).not.toHaveBeenCalled();
  });

  it("adds at the top and expands collapsed variables", async () => {
    await act(async () =>
      root.render(
        <Harness collapsible initial={[{ key: "PORT", value: "3000", visible: true }]} />,
      ),
    );
    await act(async () => button("Add Variable").click());
    expect(changed).toHaveBeenLastCalledWith([
      { key: "", value: "", visible: true },
      { key: "PORT", value: "3000", visible: true },
    ]);
    expect(host.querySelector<HTMLInputElement>('[data-env-index="0"] input')?.value).toBe("");
  });

  it("applies text through normal rows without revealing or replacing an unchanged secret", async () => {
    const secret = {
      phase: "runtime" as const,
      key: "TOKEN",
      value: "",
      originalKey: "TOKEN",
      preserveValue: true,
      isSecret: true,
      visible: true,
    };
    await act(async () =>
      root.render(<Harness initial={[secret, { key: "PORT", value: "3000", visible: true }]} />),
    );
    await act(async () => button("Edit as text").click());
    expect(document.querySelector("textarea")?.value).toBe("PORT=3000\n");
    await act(async () => button("Edit as rows").click());
    await selectPhase("Runtime only");
    await act(async () => button("Edit as text").click());
    expect(document.querySelector("textarea")?.value).toBe(`TOKEN=${ENV_MASK}\n`);
    await edit(`TOKEN=${ENV_MASK}\nADDED='literal $VALUE'`);
    expect(changed).not.toHaveBeenCalled();
    await act(async () => button("Apply changes").click());
    expect(reveal).not.toHaveBeenCalled();
    expect(changed.mock.calls[0][0]).toEqual([
      { key: "PORT", value: "3000", visible: true },
      secret,
      { key: "ADDED", value: "literal $VALUE", phase: "runtime", visible: true, preserveValue: false },
    ]);
    expect(document.querySelector("textarea")).toBeNull();
  });

  it("imports a pasted build environment and a dropped runtime file into their selected scopes", async () => {
    await act(async () => root.render(<Harness initial={[]} />));
    await selectPhase("Build only");
    const container = () => host.querySelector<HTMLElement>('[role="tabpanel"]')!;
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { getData: () => "BUILD_ID=123" } });
    await act(async () => container().dispatchEvent(paste));
    expect(changed.mock.lastCall?.[0]).toEqual([{ key: "BUILD_ID", value: "123", visible: true, phase: "build" }]);
    await selectPhase("Runtime only");
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    const files = [new File(["PORT=3000"], ".env"), new File(["LOG_LEVEL=info"], ".env.local")];
    Object.defineProperty(drop, "dataTransfer", { value: { files } });
    await act(async () => container().dispatchEvent(drop));
    expect(changed.mock.lastCall?.[0]).toEqual([
      { key: "BUILD_ID", value: "123", visible: true, phase: "build" },
      { key: "PORT", value: "3000", visible: true, phase: "runtime" },
      { key: "LOG_LEVEL", value: "info", visible: true, phase: "runtime" },
    ]);
    expect(container().querySelector('input[value="BUILD_ID"]')).toBeNull();
    await selectPhase("Build & runtime");
    expect(container().querySelector("[data-env-index]")).toBeNull();
    await selectPhase("Build only");
    expect(container().querySelector('input[value="BUILD_ID"]')).not.toBeNull();
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("keeps a delayed file import in its original scope across a tab switch", async () => {
    await act(async () => root.render(<Harness initial={[]} />));
    await selectPhase("Build only");
    let release!: (content: string) => void;
    const file = new File([], ".env.build");
    Object.defineProperty(file, "text", { value: () => new Promise<string>(done => { release = done; }) });
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [file] });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    await selectPhase("Runtime only");
    await act(async () => button("Edit as text").click());
    await edit("PORT=8080");
    await act(async () => button("Apply changes").click());
    await act(async () => release("COMPILE_FLAG=on"));
    expect(changed.mock.lastCall?.[0]).toEqual([
      expect.objectContaining({ key: "PORT", phase: "runtime", value: "8080" }),
      expect.objectContaining({ key: "COMPILE_FLAG", phase: "build", value: "on" }),
    ]);
    expect(host.querySelector('input[value="COMPILE_FLAG"]')).toBeNull();
  });

  it("explains a key conflict in the text editor without overwriting a saved value in another scope", async () => {
    await act(async () => root.render(<Harness initial={[
      { key: "TOKEN", value: "", visible: false, phase: "runtime", preserveValue: true },
    ]} />));
    await selectPhase("Build only");
    await act(async () => button("Edit as text").click());
    await edit("TOKEN=new");
    await act(async () => button("Apply changes").click());
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("TOKEN already belongs to Runtime only");
    expect(changed).not.toHaveBeenCalled();
    expect(reveal).not.toHaveBeenCalled();
  });

  it("keeps invalid drafts open and Cancel leaves existing rows intact", async () => {
    await act(async () =>
      root.render(<Harness initial={[{ key: "PORT", value: "3000", visible: true }]} />),
    );
    await act(async () => button("Edit as text").click());
    await edit("PORT=4000\nPORT=5000");
    await act(async () => button("Apply changes").click());
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("line 2");
    expect(changed).not.toHaveBeenCalled();
    await act(async () => button("Cancel").click());
    expect(document.querySelector("textarea")).toBeNull();
    expect(host.querySelector<HTMLInputElement>('[data-env-index="0"] input')?.value).toBe("PORT");
  });
});
