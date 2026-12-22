// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, setActiveOrganizationId, setApiResourceScope } from "@/lib/api/client";
import { encodeUploadSlug } from "@/utils/repoSlug";
import { FolderUpload } from "./FolderUpload";

const mock = vi.hoisted(() => ({
  push: vi.fn(),
  pricing: vi.fn(),
  createSession: vi.fn(),
  upload: vi.fn(),
  site: vi.fn(),
  publish: vi.fn(),
  unpublish: vi.fn(),
  pack: vi.fn(),
  resourceKey: "org",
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
    data: { servers: mock.servers }, loading: mock.loading, contextKey: mock.resourceKey, resourceKey: mock.resourceKey,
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
  mock.resourceKey = "org";
  setApiResourceScope(mock.resourceKey);
  mock.selfHosted = false;
  mock.site.mockResolvedValue({ available: false, site: null });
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
  setApiResourceScope("");
  setActiveOrganizationId(null);
  host.remove();
});

function button(text: string) {
  return Array.from(host.querySelectorAll("button")).find((node) => node.textContent?.includes(text))!;
}

async function select(...paths: string[]) {
  const input = host.querySelector("input[type=file]")!;
  const files = paths.map((path) => {
    const file = new File(["contents"], path.split("/").at(-1)!);
    return Object.defineProperty(file, "webkitRelativePath", { value: `storefront/${path}` });
  });
  Object.defineProperty(input, "files", { value: files, configurable: true });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
}

describe("FolderUpload", () => {
  it("publishes, confirms replacement and removes a site without checkout or a build", async () => {
    mock.site.mockResolvedValue({ available: true, site: null });
    const site = { revision: "v1", published: true, hostname: "site-preview.opsh.io" };
    mock.publish.mockResolvedValueOnce(site).mockResolvedValueOnce({ ...site, revision: "v2" });
    await act(async () => root.render(<FolderUpload />));
    expect(host.textContent).toContain("No card required");
    await select("index.html", "assets/main.js");
    expect(host.textContent).not.toContain("Server picker");
    expect(button("Deployment wizard")).toBeTruthy();
    await act(async () => button("Publish for free").click());
    expect(mock.upload).toHaveBeenCalledWith(session, blob);
    expect(mock.publish).toHaveBeenCalledWith(session.sessionId, undefined);
    expect(host.querySelector("a")?.href).toBe("https://site-preview.opsh.io/");
    mock.servers = [{ id: "free", name: "Production" }];
    await select("index.html");
    expect(host.textContent).not.toContain("Server picker");
    await act(async () => button("Replace site").click());
    expect(mock.publish).toHaveBeenCalledTimes(1);
    await act(async () => button("Replace site").click());
    expect(mock.publish).toHaveBeenLastCalledWith(session.sessionId, "v1");
    await act(async () => button("Remove site").click());
    expect(mock.unpublish).not.toHaveBeenCalled();
    await act(async () => button("Remove site").click());
    expect(mock.unpublish).toHaveBeenCalledWith("v2");
    expect(host.querySelector("a")).toBeNull();
    expect(mock.push).not.toHaveBeenCalled();
    expect(mock.pricing).not.toHaveBeenCalled();
  });

  it("shows the removal failure, refreshes the revision and requires a fresh confirmation", async () => {
    const site = { revision: "v1", published: true, hostname: "site-preview.opsh.io" };
    mock.site.mockResolvedValueOnce({ available: true, site })
      .mockResolvedValue({ available: true, site: { ...site, revision: "v2" } });
    mock.unpublish.mockRejectedValueOnce(new ApiError(409, "Conflict", { error: "This site changed." }));
    await act(async () => root.render(<FolderUpload />));
    await act(async () => button("Remove site").click());
    await act(async () => button("Remove site").click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("This site changed.");
    expect(host.querySelector("a")?.textContent).toContain(site.hostname);
    await act(async () => button("Remove site").click());
    expect(mock.unpublish).toHaveBeenCalledTimes(1);
    await act(async () => button("Remove site").click());
    expect(mock.unpublish).toHaveBeenLastCalledWith("v2");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("clears the previous organization's site and files when the active header changes before the session", async () => {
    setActiveOrganizationId("first");
    mock.site.mockResolvedValueOnce({
      available: true, site: { revision: "r1", published: true, hostname: "first.opsh.io" },
    }).mockResolvedValue({ available: true, site: null });
    await act(async () => root.render(<FolderUpload />));
    await select("index.html");
    expect(host.textContent).toContain("first.opsh.io");
    await act(async () => setActiveOrganizationId("second"));
    expect(host.textContent).not.toContain("first.opsh.io");
    expect(host.querySelector("input[webkitdirectory]")).toBeTruthy();
    expect(mock.site).toHaveBeenCalledTimes(2);
  });

  it("discards the selected folder if the account changes while packing", async () => {
    let finishPacking!: (archive: Blob) => void;
    const packing = new Promise<Blob>(resolve => { finishPacking = resolve; });
    mock.site.mockResolvedValue({ available: true, site: null });
    mock.pack.mockReturnValueOnce(packing);
    await act(async () => root.render(<FolderUpload />));
    await select("index.html");
    await act(async () => button("Publish for free").click());
    expect(mock.pack).toHaveBeenCalledTimes(1);
    mock.resourceKey = "other-account";
    setApiResourceScope(mock.resourceKey);
    await act(async () => root.render(<FolderUpload />));
    await act(async () => finishPacking(blob));
    expect(mock.createSession).not.toHaveBeenCalled();
    expect(mock.upload).not.toHaveBeenCalled();
    expect(mock.publish).not.toHaveBeenCalled();
    expect(host.querySelector("input[webkitdirectory]")).toBeTruthy();
  });

  it("keeps source projects on the regular scan path even when hosting is available", async () => {
    mock.site.mockResolvedValue({ available: true, site: null });
    await act(async () => root.render(<FolderUpload />));
    await select("index.html", "package.json", "src/main.js");
    expect(button("Publish for free")).toBeUndefined();
    await act(async () => button("Upload and scan").click());
    expect(mock.publish).not.toHaveBeenCalled();
    expect(mock.push).toHaveBeenCalledWith(`/deploy/${encodeUploadSlug(session.sessionId)}`);
  });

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
