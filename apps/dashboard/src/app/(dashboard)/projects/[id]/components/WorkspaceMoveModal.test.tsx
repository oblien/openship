// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { baseDictionary } from "@/i18n";
import { WorkspaceMoveModal } from "./WorkspaceMoveModal";

const h = vi.hoisted(() => ({
  preview: vi.fn(),
  move: vi.fn(),
  list: vi.fn(),
  setActive: vi.fn(),
  toast: vi.fn(),
  assign: vi.fn(),
}));

vi.mock("@/context/ProjectSettingsContext", () => ({
  useProjectSettings: () => ({ projectData: { id: "proj_1", name: "App" } }),
}));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: h.toast }) }));
vi.mock("@/components/i18n-provider", () => ({
  useI18n: () => ({ t: baseDictionary }),
  interpolate: (value: string, vars: Record<string, string>) =>
    value.replace(/\{(\w+)\}/g, (_, key: string) => vars[key] ?? ""),
}));
vi.mock("@/components/ui/Modal", () => ({
  Modal: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/lib/api", () => ({
  projectsApi: { previewWorkspaceMove: h.preview, moveToWorkspace: h.move },
  getApiErrorMessage: (_: unknown, fallback: string) => fallback,
}));
vi.mock("@/lib/api/client", () => ({
  getActiveOrganizationId: () => "org_source",
  setActiveOrganizationId: vi.fn(),
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { organization: { list: h.list, setActive: h.setActive } },
}));

const c = baseDictionary.projectSettings.advanced.moveWorkspace;
let root: Root;
let container: HTMLDivElement;

const plan = (over: Record<string, unknown> = {}) => ({
  ok: true, groupId: "app_1", name: "App", sourceOrganizationId: "org_source", targetOrganizationId: "org_team",
  environments: [{ id: "proj_1", name: "App", environmentName: "Production" }],
  servers: [], blockers: [], warnings: [], ...over,
});

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const moveButton = () => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(c.move))!;

async function chooseWorkspace(id: string) {
  const select = container.querySelector<HTMLSelectElement>("#workspace-move-target")!;
  await act(async () => {
    select.value = id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
}

beforeEach(async () => {
  vi.clearAllMocks();
  Object.defineProperty(window, "location", { value: { assign: h.assign }, configurable: true });
  h.list.mockResolvedValue({ data: [{ id: "org_source", name: "Mine" }, { id: "org_team", name: "Team" }] });
  h.setActive.mockResolvedValue({});
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<WorkspaceMoveModal isOpen onClose={() => {}} />));
  await flush();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("lists only the other workspaces and keeps the move disabled while blockers remain", async () => {
  const options = [...container.querySelectorAll("#workspace-move-target option")].map((o) => o.textContent);
  expect(options).toEqual([c.choose, "Team"]);

  h.preview.mockResolvedValue(plan({ ok: false, blockers: [{ code: "SERVER_MISSING", message: "Add server web-1" }] }));
  await chooseWorkspace("org_team");

  expect(h.preview).toHaveBeenCalledWith("proj_1", { targetOrganizationId: "org_team" });
  expect(container.textContent).toContain("Add server web-1");
  expect(moveButton().disabled).toBe(true);
});

it("sends the chosen server mapping, moves, and reopens the project in the destination", async () => {
  h.preview.mockResolvedValue(plan({
    ok: false,
    servers: [{ sourceId: "srv_a", name: "web", host: "203.0.113.5", targetId: null, candidates: [
      { id: "srv_b", name: "web", host: "203.0.113.5" }, { id: "srv_c", name: "web-copy", host: "203.0.113.5" },
    ] }],
    blockers: [{ code: "SERVER_MAPPING_REQUIRED", message: "Choose a server" }],
  }));
  await chooseWorkspace("org_team");

  h.preview.mockResolvedValue(plan());
  const serverSelect = container.querySelector<HTMLSelectElement>("#server-srv_a")!;
  await act(async () => {
    serverSelect.value = "srv_c";
    serverSelect.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
  expect(h.preview).toHaveBeenLastCalledWith("proj_1", { targetOrganizationId: "org_team", serverMappings: { srv_a: "srv_c" } });
  expect(moveButton().disabled).toBe(false);

  h.move.mockResolvedValue({ ok: true });
  await act(async () => moveButton().click());
  await flush();
  expect(h.move).toHaveBeenCalledWith("proj_1", { targetOrganizationId: "org_team", serverMappings: { srv_a: "srv_c" } });
  expect(h.setActive).toHaveBeenCalledWith({ organizationId: "org_team" });
  expect(h.assign).toHaveBeenCalledWith("/projects/proj_1");
});
