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
async function renderCard() {
  await act(async () =>
    root.render(
      <I18nProvider>
        <ConnectionCard projectId="p1" serverId="ssh-01" deployTarget="server" />
      </I18nProvider>,
    ),
  );
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="Forward to localhost"]');
  expect(button).not.toBeNull();
  return button!;
}

async function clickForward() {
  const button = await renderCard();
  await act(async () => button.click());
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

it("keeps keyboard focus and prevents repeated activation until the private target is resolved", async () => {
  let resolve!: (value: {
    containers: { serviceId: string; ip: string; status: string }[];
  }) => void;
  api.containers.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const button = await renderCard();
  button.focus();
  await act(async () => {
    button.click();
    button.click();
    button.click();
  });
  expect(document.activeElement).toBe(button);
  expect(button.disabled).toBe(false);
  expect(button.getAttribute("aria-disabled")).toBe("true");
  expect(api.containers).toHaveBeenCalledTimes(1);
  await act(async () =>
    resolve({
      containers: [{ serviceId: "db-01", ip: "172.21.0.5", status: "running" }],
    }),
  );
  expect(api.save).toHaveBeenCalledTimes(1);
  expect(api.start).toHaveBeenCalledTimes(1);
  expect(api.clipboard).toHaveBeenCalledTimes(1);
  expect(button.hasAttribute("aria-disabled")).toBe(false);
  expect(document.activeElement).toBe(button);
});

it("reports a clipboard failure without claiming the already-open tunnel failed and allows retry", async () => {
  api.containers.mockResolvedValue({
    containers: [{ serviceId: "db-01", ip: "172.21.0.5", status: "running" }],
  });
  api.clipboard
    .mockRejectedValueOnce(new Error("Clipboard permission denied"))
    .mockResolvedValueOnce(undefined);
  const button = await renderCard();
  await act(async () => button.click());
  expect(api.start).toHaveBeenCalledWith("ssh-01", "forward-01");
  expect(api.toast).toHaveBeenCalledWith("Couldn't copy to the clipboard", "error");
  expect(api.toast.mock.calls.some(([, type]) => type === "success")).toBe(false);
  expect(api.toast).not.toHaveBeenCalledWith("Could not open the tunnel to localhost.", "error");
  await act(async () => button.click());
  expect(api.clipboard).toHaveBeenNthCalledWith(2, "localhost:49100");
  expect(api.toast).toHaveBeenLastCalledWith(
    expect.stringContaining("Copied localhost:49100"),
    "success",
  );
});
