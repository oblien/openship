import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import type { SetupComponentProgress, SetupLogEvent } from "@/lib/api/system";
import { AutoSetupFlow } from "./auto-setup-flow";
import { InstallingPanel } from "./installing-panel";
import { setupProgress, SetupProgressRows } from "./setup-progress";

const components: SetupComponentProgress[] = [
  { name: "docker", label: "Docker engine", status: "installed" },
  { name: "edge", label: "Edge router", status: "failed" },
  { name: "mail", label: "Mail server", status: "installing" },
];
const logs: SetupLogEvent[] = [
  { type: "log", timestamp: "2026-12-10", component: "edge", level: "error", message: "Install interrupted" },
];
const shared = { serverHost: "host.example", onDone() {}, onRetry() {} };

describe("server setup progress", () => {
  it("counts failures as finished work while keeping the installed count separate", () => {
    expect(setupProgress([])).toEqual({ total: 0, installed: 0, failedCount: 0, percent: 0 });
    expect(setupProgress(components)).toEqual({ total: 3, installed: 1, failedCount: 1, percent: 67 });
  });

  it("keeps the waiting row when a newer server streams an unfamiliar status", () => {
    const incoming = { ...components[0], status: "queued" as SetupComponentProgress["status"] };
    const render = (component: SetupComponentProgress) => renderToStaticMarkup(
      <I18nProvider><SetupProgressRows components={[component]} /></I18nProvider>,
    );
    expect(render(incoming)).toBe(render({ ...incoming, status: "pending" }));
  });

  it("shows the same status rows with different initial log states", () => {
    const automatic = renderToStaticMarkup(
      <I18nProvider>
        <AutoSetupFlow
          {...shared}
          step="installing"
          components={[]}
          overallReady={false}
          streamComponents={components}
          streamLogs={logs}
          streamDone={false}
          streamFinalStatus={null}
        />
      </I18nProvider>,
    );
    const manual = renderToStaticMarkup(
      <I18nProvider>
        <InstallingPanel {...shared} components={components} logs={logs} isDone={false} finalStatus={null} />
      </I18nProvider>,
    );
    for (const { label } of components) {
      expect(automatic).toContain(label);
      expect(manual).toContain(label);
    }
    expect(automatic).toContain('aria-expanded="false"');
    expect(automatic).not.toContain(logs[0].message);
    expect(manual).toContain('aria-expanded="true"');
    expect(manual).toContain(logs[0].message);
  });
});
