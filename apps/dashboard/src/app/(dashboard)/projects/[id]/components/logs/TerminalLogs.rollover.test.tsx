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
    options = {};
    loadAddon() {}
    open(host: HTMLElement) {
      host.append(this.element);
    }
    write(text: string) {
      if (text === "\x1bc") this.reset();
      else this.element.append(text);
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

it("writes an entire live batch larger than the retained history and replays only retained lines", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onLogsChange = vi.fn();
  let append!: (line: string) => void;
  function Panel({ visible }: { visible: boolean }) {
    append = useProjectSettings().addTerminalLog;
    return visible ? (
      <TerminalLogs
        projectId=""
        projectName="Demo"
        streamTarget=""
        historyTarget=""
        onLogsChange={onLogsChange}
      />
    ) : null;
  }
  const render = async (visible: boolean) => {
    await act(async () =>
      root.render(
        <I18nProvider>
          <ProjectSettingsProvider id="">
            <Panel visible={visible} />
          </ProjectSettingsProvider>
        </I18nProvider>,
      ),
    );
  };
  const text = () => host.querySelector("pre")?.textContent;
  const output = (lines: string[]) => lines.join("\r\n") + "\r\n";
  const batch = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => prefix + i);
  const waitForReplay = async (lines: string[]) => {
    await vi.waitFor(async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 175));
      });
      expect(text()).toBe(output(lines));
    });
  };
  try {
    await render(true);
    const initial = batch("initial-", 100);
    await act(async () => initial.forEach(append));
    await waitForReplay(initial);

    const first = batch("first-", 1250);
    await act(async () => first.forEach(append));
    expect(text()?.slice(output(initial).length)).toBe(output(first));
    expect(onLogsChange.mock.lastCall?.[0]).toEqual(first.slice(-1000));

    const second = batch("second-", 1250);
    await act(async () => second.forEach(append));
    expect(text()).toBe(output([...initial, ...first, ...second]));
    expect(onLogsChange.mock.lastCall?.[0]).toEqual(second.slice(-1000));

    await render(true);
    expect(text()).toBe(output([...initial, ...first, ...second]));
    await render(false);
    const hidden = batch("hidden-", 1250);
    await act(async () => hidden.forEach(append));
    await render(true);
    await waitForReplay(hidden.slice(-1000));
    await act(async () => {
      append("discarded before clear");
      window.dispatchEvent(new Event("clearLogs"));
      append("retained after clear");
    });
    expect(text()).toBe(output(["retained after clear"]));
    expect(onLogsChange.mock.lastCall?.[0]).toEqual(["retained after clear"]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
