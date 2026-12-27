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
  scan: vi.fn(),
  staticUpload: vi.fn(),
  prepareStatic: vi.fn(),
  openStatic: vi.fn(),
  uploadStatic: vi.fn(),
  deployStatic: vi.fn(),
  pack: vi.fn(),
  resourceKey: "org",
  selfHosted: false,
  loading: false,
  servers: [] as { id: string; name: string; managed?: { id: string; state: string } }[],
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
const archive = { size: blob.size, sha256: "a".repeat(64) };

beforeEach(() => {
  vi.clearAllMocks();
  mock.resourceKey = "org";
  setApiResourceScope(mock.resourceKey);
  mock.selfHosted = false;
  mock.staticUpload.mockResolvedValue({ available: false, project: null });
  mock.loading = false;
  mock.servers = [];
  mock.pack.mockResolvedValue(blob);
  mock.prepareStatic.mockResolvedValue({ zip: blob, archive });
  mock.createSession.mockResolvedValue(session);
  mock.openStatic.mockResolvedValue(session);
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

async function pickFile(name: string) {
  const input = host.querySelector<HTMLInputElement>("input[accept]")!;
  const file = new File(["contents"], name);
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  return file;
}

describe("FolderUpload", () => {
  it("stages an HTML page on Cloud and refuses a ZIP before requesting credentials", async () => {
    await act(async () => root.render(<FolderUpload />));
    await pickFile("web.zip");
    expect(button("Upload and scan")).toBeUndefined();
    const file = await pickFile("web.html");
    expect(mock.createSession).not.toHaveBeenCalled();
    await act(async () => button("Upload and scan").click());
    expect(mock.pack).toHaveBeenCalledWith([{ file, path: "index.html" }]);
    expect(mock.upload).toHaveBeenCalledWith(session, blob);
  });

  it("inspects a self-hosted ZIP, selects an entry and reuses a single upload", async () => {
    mock.selfHosted = true;
    mock.createSession.mockResolvedValueOnce({ ...session, upload: { headers: { "content-type": "application/zip" } } });
    mock.scan.mockResolvedValueOnce({ ...session, artifactEntries: ["web.dll", "api.dll"] })
      .mockResolvedValueOnce({ ...session, artifact: { entry: "api.dll", runtime: "10.0" } });
    await act(async () => root.render(<FolderUpload />));
    const zip = await pickFile("web.zip");
    expect(mock.createSession).not.toHaveBeenCalled();
    await act(async () => button("Inspect ZIP").click());
    expect(mock.createSession).toHaveBeenCalledWith(expect.objectContaining({ name: "web", artifact: true }));
    expect(mock.upload).toHaveBeenCalledWith(expect.objectContaining(session), zip);
    expect(mock.push).not.toHaveBeenCalled();
    expect(button("Upload and scan").disabled).toBe(true);
    await act(async () => host.querySelectorAll<HTMLInputElement>("input[type=radio]")[1]!.click());
    await act(async () => button("Upload and scan").click());
    expect(mock.scan).toHaveBeenLastCalledWith(session.sessionId, { entry: "api.dll" });
    expect(mock.upload).toHaveBeenCalledTimes(1);
    expect(mock.push).toHaveBeenCalledWith(`/deploy/${encodeUploadSlug(session.sessionId)}`);
  });

  it("publishes the complete site even when hosting availability resolves after selection", async () => {
    let ready!: (status: { available: boolean; project: null }) => void;
    mock.staticUpload.mockReturnValueOnce(new Promise(resolve => { ready = resolve; }));
    mock.deployStatic.mockResolvedValueOnce({ projectId: "proj", hostname: "sample.opsh.io", activeDeploymentId: "v1", serverId: "free" });
    await act(async () => root.render(<FolderUpload />));
    const files = ["index.html", "data/chart.js", "assets/vendor/theme.css", "dist/main.js", "build/base.css"];
    await select(...files);
    expect(button("Publish for free")).toBeUndefined();
    await act(async () => ready({ available: true, project: null }));
    const summary = host.querySelector("summary")!;
    expect(summary.textContent).toBe("5 files");
    await act(async () => summary.click());
    expect(Array.from(host.querySelectorAll("details li"), item => item.textContent)).toEqual(files);
    expect(mock.pack).not.toHaveBeenCalled();
    await act(async () => button("Publish for free").click());
    expect(mock.openStatic).toHaveBeenCalledWith(expect.objectContaining({
      archive,
      files: files.map(path => ({ path, size: 8 })),
    }), null);
    expect(mock.pack).not.toHaveBeenCalled();
    expect(mock.uploadStatic).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("keeps the source archive unchanged when selfHosted is %s", async selfHosted => {
    mock.selfHosted = selfHosted;
    mock.staticUpload.mockResolvedValue({ available: true, project: null });
    await act(async () => root.render(<FolderUpload />));
    await select("index.html", "assets/app.js", "data/chart.js", "assets/vendor/theme.css");
    if (selfHosted) {
      expect(mock.staticUpload).not.toHaveBeenCalled();
      expect(button("Publish for free")).toBeUndefined();
    }
    await act(async () => button(selfHosted ? "Upload and scan" : "Deployment wizard").click());
    expect(mock.pack).toHaveBeenCalledWith([
      expect.objectContaining({ path: "index.html" }), expect.objectContaining({ path: "assets/app.js" }),
    ]);
    expect(mock.prepareStatic).not.toHaveBeenCalled();
    expect(mock.deployStatic).not.toHaveBeenCalled();
    expect(mock.push).toHaveBeenCalledWith(`/deploy/${encodeUploadSlug(session.sessionId)}`);
  });

  it.each(["data/backup.db", "assets/vendor/private.json", "secrets.txt", "dist/.env"])(
    "names the file preventing publication and keeps upload and scan available for %s", async path => {
      mock.staticUpload.mockResolvedValue({ available: true, project: null });
      await act(async () => root.render(<FolderUpload />));
      await select("index.html", path);
      expect(host.textContent).toContain(path);
      expect(button("Publish for free")).toBeUndefined();
      expect(button("Upload and scan")).toBeTruthy();
      expect(mock.createSession).not.toHaveBeenCalled();
    },
  );

  it("publishes, confirms replacement and opens the project without checkout or a build", async () => {
    mock.staticUpload.mockResolvedValue({ available: true, project: null });
    const site = { projectId: "proj_1", serverId: "free", activeDeploymentId: "v1", hostname: "site-preview.opsh.io" };
    mock.deployStatic.mockResolvedValueOnce(site).mockResolvedValueOnce({ ...site, activeDeploymentId: "v2" });
    await act(async () => root.render(<FolderUpload />));
    expect(host.textContent).toContain("No card required");
    await select("index.html", "assets/main.js");
    expect(host.textContent).not.toContain("Server picker");
    expect(button("Deployment wizard")).toBeTruthy();
    await act(async () => button("Publish for free").click());
    expect(mock.uploadStatic).toHaveBeenCalledWith(session, blob);
    expect(mock.createSession).not.toHaveBeenCalled();
    expect(mock.pack).not.toHaveBeenCalled();
    expect(mock.deployStatic).toHaveBeenCalledWith(session.sessionId);
    expect(host.querySelector("a")?.href).toBe("https://site-preview.opsh.io/");
    mock.servers = [
      { id: "other", name: "Another Space", managed: { id: "a", state: "ready" } },
      { id: "free", name: "Production", managed: { id: "b", state: "needs_plan" } },
    ];
    await select("index.html");
    expect(host.textContent).not.toContain("Server picker");
    await act(async () => button("Replace site").click());
    expect(mock.deployStatic).toHaveBeenCalledTimes(1);
    await act(async () => button("Replace site").click());
    expect(mock.deployStatic).toHaveBeenLastCalledWith(session.sessionId);
    expect(mock.openStatic).toHaveBeenLastCalledWith(expect.objectContaining({ serverId: "free" }), site);
    await act(async () => button("Open project").click());
    expect(mock.push).toHaveBeenCalledWith("/projects/proj_1");
    expect(mock.pricing).not.toHaveBeenCalled();
  });

  it.each([undefined, "space"])("ignores SSH servers when placing a new free upload (Cloud Space %s)", async (serverId) => {
    mock.staticUpload.mockResolvedValue({ available: true, project: null });
    mock.servers = [{ id: "vps", name: "My VPS" }];
    if (serverId) mock.servers.push({ id: serverId, name: "Production", managed: { id: "a", state: "needs_plan" } });
    await act(async () => root.render(<FolderUpload />));
    await select("index.html");
    expect(host.textContent).not.toContain("Server picker");
    await act(async () => button("Publish for free").click());
    expect(mock.openStatic).toHaveBeenCalledWith(expect.objectContaining({ name: "storefront", serverId }), null);
    expect(mock.deployStatic).toHaveBeenCalledWith(session.sessionId);
  });

  it("refreshes a stale project and requires another confirmation", async () => {
    const project = { projectId: "proj_1", serverId: "free", activeDeploymentId: "v1", hostname: "site-preview.opsh.io" };
    mock.staticUpload.mockResolvedValueOnce({ available: true, project })
      .mockResolvedValue({ available: true, project: { ...project, activeDeploymentId: "v2" } });
    mock.deployStatic.mockRejectedValueOnce(new ApiError(409, "Conflict", { error: "This project changed." }));
    await act(async () => root.render(<FolderUpload />));
    await select("index.html");
    await act(async () => button("Replace site").click());
    await act(async () => button("Replace site").click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("This project changed.");
    await act(async () => button("Replace site").click());
    expect(mock.deployStatic).toHaveBeenCalledTimes(1);
    await act(async () => button("Replace site").click());
    expect(mock.openStatic).toHaveBeenLastCalledWith(expect.objectContaining({ serverId: "free" }), { ...project, activeDeploymentId: "v2" });
  });

  it("clears the previous organization's site and files when the active header changes before the session", async () => {
    setActiveOrganizationId("first");
    mock.staticUpload.mockResolvedValueOnce({
      available: true, project: { projectId: "proj_first", serverId: "free", activeDeploymentId: "r1", hostname: "first.opsh.io" },
    }).mockResolvedValue({ available: true, project: null });
    await act(async () => root.render(<FolderUpload />));
    await select("index.html");
    expect(host.textContent).toContain("first.opsh.io");
    await act(async () => setActiveOrganizationId("second"));
    expect(host.textContent).not.toContain("first.opsh.io");
    expect(host.querySelector("input[webkitdirectory]")).toBeTruthy();
    expect(mock.staticUpload).toHaveBeenCalledTimes(2);
  });

  it("does not request a permit for another account after packing the site", async () => {
    mock.staticUpload.mockResolvedValue({ available: true, project: null });
    mock.prepareStatic.mockImplementationOnce(async () => {
      setApiResourceScope("another-account");
      return { zip: blob, archive };
    });
    await act(async () => root.render(<FolderUpload />));
    await select("index.html");
    await act(async () => button("Publish for free").click());
    expect(mock.openStatic).not.toHaveBeenCalled();
    expect(mock.uploadStatic).not.toHaveBeenCalled();
    expect(mock.deployStatic).not.toHaveBeenCalled();
  });

  it("discards the selected folder if the account changes while authorizing the upload", async () => {
    let finishTicket!: (ticket: typeof session) => void;
    const packing = new Promise<typeof session>(resolve => { finishTicket = resolve; });
    mock.staticUpload.mockResolvedValue({ available: true, project: null });
    mock.openStatic.mockReturnValueOnce(packing);
    await act(async () => root.render(<FolderUpload />));
    await select("index.html");
    await act(async () => button("Publish for free").click());
    expect(mock.openStatic).toHaveBeenCalledTimes(1);
    mock.resourceKey = "other-account";
    setApiResourceScope(mock.resourceKey);
    await act(async () => root.render(<FolderUpload />));
    await act(async () => finishTicket(session));
    expect(mock.createSession).not.toHaveBeenCalled();
    expect(mock.uploadStatic).not.toHaveBeenCalled();
    expect(mock.deployStatic).not.toHaveBeenCalled();
    expect(host.querySelector("input[webkitdirectory]")).toBeTruthy();
  });

  it("keeps source projects on the regular scan path even when hosting is available", async () => {
    mock.staticUpload.mockResolvedValue({ available: true, project: null });
    await act(async () => root.render(<FolderUpload />));
    await select("index.html", "package.json", "src/main.js");
    expect(button("Publish for free")).toBeUndefined();
    await act(async () => button("Upload and scan").click());
    expect(mock.deployStatic).not.toHaveBeenCalled();
    expect(mock.push).toHaveBeenCalledWith(`/deploy/${encodeUploadSlug(session.sessionId)}`);
  });

  it.each([
    { target: "Automatic", serverId: undefined },
    { target: "Existing", serverId: "selected" },
  ])("uploads to $target without sending stack or package manager hints", async ({ serverId }) => {
    mock.loading = true;
    await act(async () => root.render(<FolderUpload />));
    expect(host.querySelector("input[webkitdirectory]")).toBeTruthy();
    expect(button("Choose HTML")).toBeDefined();
    expect(button("HTML or ZIP")).toBeUndefined();
    await select("pnpm-lock.yaml", "src/index.ts", "node_modules/ignored.js");
    expect(host.textContent).toContain("2 files");
    expect(mock.createSession).not.toHaveBeenCalled();
    expect(button("Upload and scan").disabled).toBe(true);
    mock.loading = false;
    if (serverId) mock.servers = [{ id: serverId, name: "Production", managed: { id: "a", state: "ready" } }];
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
