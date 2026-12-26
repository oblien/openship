// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ProjectSettingsProvider, useProjectSettings } from "@/context/ProjectSettingsContext";
import { I18nProvider } from "@/components/i18n-provider";
import { TerminalLogs } from "./TerminalLogs";

vi.mock("@/lib/api", () => ({ projectsApi: { getCommitStatus: async () => ({ data: null }) } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({}), usePathname: () => "/" }));
vi.mock("@/context/PlatformContext", () => ({ usePlatform: () => ({ selfHosted: true }) }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock("@/components/theme-provider", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }));
vi.mock("@/lib/terminal-appearance", () => ({
  readTerminalTheme: () => ({}),
  observeTerminalAppearance: () => () => {},
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    element = document.createElement("pre");
    loadAddon() {}
    open(host: HTMLElement) {
      host.append(this.element);
    }
    write(text: string) {
      this.element.append(text);
    }
    reset() {
      this.element.textContent = "";
    }
    dispose() {}
  },
}));

it("keeps writing new lines, including identical lines, when the history window rolls over", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onLogsChange = vi.fn();
  let append!: (line: string) => void;
  function Panel() {
    append = useProjectSettings().addTerminalLog;
    return (
      <TerminalLogs
        projectId=""
        projectName="Demo"
        streamTarget=""
        historyTarget=""
        onLogsChange={onLogsChange}
      />
    );
  }
  try {
    await act(async () =>
      root.render(
        <I18nProvider>
          <ProjectSettingsProvider id="">
            <Panel />
          </ProjectSettingsProvider>
        </I18nProvider>,
      ),
    );
    const initial = Array.from({ length: 1000 }, (_, i) => "line " + i);
    await act(async () => initial.forEach(append));
    await vi.waitFor(async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 175));
      });
      expect(host.querySelector("pre")?.textContent).toBe(initial.join("\r\n") + "\r\n");
    });
    const output = host.querySelector("pre")!;
    const before = output.textContent!;
    await act(async () => {
      append("heartbeat");
      append("heartbeat");
    });
    expect(onLogsChange.mock.lastCall?.[0]).toEqual([
      ...initial.slice(2),
      "heartbeat",
      "heartbeat",
    ]);
    expect(output.textContent?.slice(before.length)).toBe("heartbeat\r\nheartbeat\r\n");
    await act(async () => {
      window.dispatchEvent(new Event("clearLogs"));
    });
    await act(async () => append("after clear"));
    expect(output.textContent).toBe("after clear\r\n");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
