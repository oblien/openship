// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import { ConnectionCard } from "./ConnectionCard";

const api = vi.hoisted(() => ({
  connection: vi.fn(),
  containers: vi.fn(),
  save: vi.fn(),
  start: vi.fn(),
  toast: vi.fn(),
  clipboard: vi.fn(),
}));
vi.mock("@/lib/api/apps", () => ({ appsApi: { getConnection: api.connection } }));
vi.mock("@/lib/api/services", () => ({ servicesApi: { containers: api.containers } }));
vi.mock("@/lib/api", () => ({ systemApi: { saveTunnel: api.save, startTunnel: api.start } }));
vi.mock("@/context/PlatformContext", () => ({ usePlatform: () => ({ deployMode: "desktop" }) }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: api.toast }) }));
vi.mock("./UseInProjectModal", () => ({ UseInProjectModal: () => null }));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("navigator", { clipboard: { writeText: api.clipboard } });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  api.connection.mockResolvedValue({
    data: {
      outputs: [
        {
          id: "url",
          service: "postgres",
          sourceServiceId: "db-01",
          label: "Database URL",
          secret: true,
          value: "postgresql://app:example-password@postgres:5432/app",
        },
      ],
    },
  });
  api.save.mockResolvedValue({ id: "forward-01" });
  api.start.mockResolvedValue({ localPort: 49100, url: "http://localhost:49100" });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
async function clickForward() {
  await act(async () =>
    root.render(
      <I18nProvider>
        <ConnectionCard projectId="p1" serverId="ssh-01" deployTarget="server" />
      </I18nProvider>,
    ),
  );
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="Forward to localhost"]');
  expect(button).not.toBeNull();
  await act(async () => button!.click());
}

it("forwards a private driver port to its running service and copies only the local address", async () => {
  api.containers.mockResolvedValue({
    containers: [
      { serviceId: "other", ip: "172.21.0.2", status: "running" },
      { serviceId: "db-01", ip: "172.21.0.5", status: "running" },
    ],
  });
  await clickForward();
  expect(api.save).toHaveBeenCalledWith("ssh-01", { remoteHost: "172.21.0.5", remotePort: 5432 });
  expect(api.clipboard).toHaveBeenCalledExactlyOnceWith("localhost:49100");
  expect(JSON.stringify(api.toast.mock.calls)).not.toContain("example-password");
});

it("does not silently forward to the server's own port when the private service is stopped", async () => {
  api.containers.mockResolvedValue({
    containers: [{ serviceId: "db-01", ip: "172.21.0.5", status: "stopped" }],
  });
  await clickForward();
  expect(api.save).not.toHaveBeenCalled();
  expect(api.clipboard).not.toHaveBeenCalled();
  expect(api.toast).toHaveBeenCalledWith(expect.any(String), "error");
});
