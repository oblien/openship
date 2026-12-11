// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CloudflareZonePicker } from "./CloudflareZonePicker";

const h = vi.hoisted(() => ({ list: vi.fn(), zones: vi.fn() }));
vi.mock("@/lib/api/credentials", () => ({
  credentialsApi: {
    list: h.list,
    providers: async () => ({ data: [{ id: "cloudflare", label: "Cloudflare" }] }),
  },
}));
vi.mock("@/lib/api/dns", () => ({ dnsApi: { listCredentialZones: h.zones } }));
vi.mock("@/lib/auth-client", () => ({
  authClient: { organization: { getActiveMemberRole: async () => ({ data: { role: "admin" } }) } },
}));
vi.mock("@/components/credentials/CredentialForm", () => ({
  CredentialForm: ({ onSaved }: { onSaved: (value: unknown) => void }) => (
    <button
      onClick={() => onSaved({ id: "returned-id", name: "Production", provider: "cloudflare" })}
    >
      Finish authorization
    </button>
  ),
}));

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("uses the returned connection and preserves an entered hostname under the most specific zone", async () => {
  h.list.mockResolvedValue({ data: [] });
  h.zones.mockResolvedValue({
    data: [
      { id: "parent", name: "example.com" },
      { id: "child", name: "team.example.com" },
    ],
  });
  const choose = vi.fn();
  await act(async () =>
    root.render(
      <CloudflareZonePicker
        hostname=" App.Team.Example.Com. "
        onChoose={choose}
        onClose={vi.fn()}
      />,
    ),
  );
  await act(async () =>
    [...host.querySelectorAll("button")]
      .find((button) => button.textContent === "Finish authorization")!
      .click(),
  );
  expect(h.zones).toHaveBeenCalledExactlyOnceWith("returned-id");
  expect(host.querySelector("input")?.value).toBe("app");
  expect(host.querySelector("output")?.textContent).toBe("app.team.example.com");
  expect(choose).not.toHaveBeenCalled();
  await act(async () =>
    [...host.querySelectorAll("button")]
      .find((button) => button.textContent === "Use hostname")!
      .click(),
  );
  expect(choose).toHaveBeenCalledExactlyOnceWith("app.team.example.com");
});

it("waits for a choice when the workspace has several connections", async () => {
  h.list.mockResolvedValue({
    data: [
      { id: "work", name: "Work", provider: "cloudflare", status: "active" },
      { id: "personal", name: "Personal", provider: "cloudflare", status: "active" },
    ],
  });
  h.zones.mockResolvedValue({ data: [{ id: "zone", name: "personal.example" }] });
  await act(async () =>
    root.render(<CloudflareZonePicker hostname="" onChoose={vi.fn()} onClose={vi.fn()} />),
  );
  expect(h.zones).not.toHaveBeenCalled();
  await act(async () =>
    host.querySelector<HTMLButtonElement>('button[aria-label="Connection"]')!.click(),
  );
  await act(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((option) => option.textContent === "Personal")!
      .click(),
  );
  expect(h.zones).toHaveBeenCalledExactlyOnceWith("personal");
  expect(host.textContent).toContain("personal.example");
});

it("keeps the zones available after selecting the current connection again", async () => {
  h.list.mockResolvedValue({
    data: [{ id: "work", name: "Work", provider: "cloudflare", status: "active" }],
  });
  h.zones.mockResolvedValue({ data: [{ id: "zone", name: "example.com" }] });
  const close = vi.fn();
  await act(async () =>
    root.render(<CloudflareZonePicker hostname="app" onChoose={vi.fn()} onClose={close} />),
  );
  expect(host.querySelector('[role="dialog"]')).toBe(document.activeElement);
  await act(async () =>
    host.querySelector<HTMLButtonElement>('button[aria-label="Connection"]')!.click(),
  );
  await act(async () => document.querySelector<HTMLElement>('[role="option"]')!.click());
  expect(host.querySelector("output")?.textContent).toBe("app.example.com");
  expect(h.zones).toHaveBeenCalledOnce();
  await act(async () =>
    host
      .querySelector('[role="dialog"]')!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  expect(close).toHaveBeenCalledOnce();
});
