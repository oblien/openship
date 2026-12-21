// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeUploadSlug } from "@/utils/repoSlug";
import { FolderUpload } from "./FolderUpload";

const mock = vi.hoisted(() => ({
  push: vi.fn(),
  pricing: vi.fn(),
  createSession: vi.fn(),
  upload: vi.fn(),
  pack: vi.fn(),
  selfHosted: false,
  loading: false,
  servers: [] as { id: string; name: string }[],
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mock.push }) }));
vi.mock("@/context/PlatformContext", () => ({ usePlatform: () => ({ selfHosted: mock.selfHosted }) }));
vi.mock("@/hooks/useCloudDeployPricing", () => ({ useCloudDeployPricing: () => mock.pricing }));
vi.mock("@/lib/api/folder", () => ({ folderApi: mock }));
vi.mock("@/utils/tarGz", async (original) => ({
  ...(await original<typeof import("@/utils/tarGz")>()),
  buildFolderTarGz: mock.pack,
}));
vi.mock("@/hooks/useServerDestinations", () => ({
  useServerDestinations: () => ({
    data: { servers: mock.servers }, loading: mock.loading, contextKey: "org", resourceKey: "org",
  }),
}));
vi.mock("@/components/servers/add-server-modal", () => ({ useAddServerModal: () => vi.fn() }));
vi.mock("@/components/shared/ServerPicker", () => ({ ServerPicker: () => <div>Server picker</div> }));

let root: Root;
let host: HTMLDivElement;
const session = { sessionId: "test-session" };
const blob = new Blob(["archive"]);

beforeEach(() => {
  vi.clearAllMocks();
  mock.selfHosted = false;
  mock.loading = false;
  mock.servers = [];
  mock.pack.mockResolvedValue(blob);
  mock.createSession.mockResolvedValue(session);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

function button(text: string) {
  return Array.from(host.querySelectorAll("button")).find((node) => node.textContent?.includes(text))!;
}

async function select(...paths: string[]) {
  const input = host.querySelector("input[type=file]")!;
  const files = paths.map((path) => {
    const file = new File([""], path.split("/").at(-1)!);
    return Object.defineProperty(file, "webkitRelativePath", { value: `storefront/${path}` });
  });
  Object.defineProperty(input, "files", { value: files, configurable: true });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
}

describe("FolderUpload", () => {
  it.each([
    { target: "Automatic", serverId: undefined },
    { target: "Existing", serverId: "selected" },
  ])("uploads to $target without sending stack or package manager hints", async ({ serverId }) => {
    mock.loading = true;
    await act(async () => root.render(<FolderUpload />));
    expect(host.querySelector("input[webkitdirectory]")).toBeTruthy();
    expect(host.querySelectorAll("button")).toHaveLength(1);
    await select("pnpm-lock.yaml", "src/index.ts", "node_modules/ignored.js");
    expect(host.textContent).toContain("2 files");
    expect(mock.createSession).not.toHaveBeenCalled();
    expect(button("Upload and scan").disabled).toBe(true);
    mock.loading = false;
    if (serverId) mock.servers = [{ id: serverId, name: "Production" }];
    await act(async () => root.render(<FolderUpload />));
    expect(host.textContent?.includes("Server picker")).toBe(!!serverId);
    expect(host.textContent).not.toContain("Choose a plan");
    await act(async () => button("Upload and scan").click());
    expect(mock.createSession.mock.calls).toEqual([[{ name: "storefront", serverId }]]);
    expect(mock.upload).toHaveBeenCalledWith(session, blob);
    expect(mock.push).toHaveBeenCalledWith(`/deploy/${encodeUploadSlug(session.sessionId)}`);
    expect(mock.pricing).not.toHaveBeenCalled();
  });

  it("allows self-hosted users to retry an ignored folder and clear a selection before uploading", async () => {
    mock.selfHosted = true;
    await act(async () => root.render(<FolderUpload />));
    await select(".git/config");
    expect(host.querySelector('[role="alert"]')).toBeTruthy();
    await select("index.html");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(button("Upload and scan").disabled).toBe(false);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Clear selection"]')!.click());
    expect(host.querySelector("input[webkitdirectory]")).toBeTruthy();
    expect(mock.createSession).not.toHaveBeenCalled();
  });
});
