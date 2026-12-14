import { afterEach, expect, test, vi } from "vitest";
import { cancelCloudflareBuild, createWorker } from "./worker";

const docker = vi.hoisted(() => {
  const container = { start: vi.fn(), remove: vi.fn(), inspect: vi.fn() };
  return {
    container,
    create: vi.fn(async (_config: { Labels: Record<string, string> }) => container),
    get: vi.fn((_id: string) => container),
  };
});

vi.mock("../../../runtime/docker-transport", () => ({
  resolveDockerTransport: () => ({ establish: async () => ({}) }),
}));
vi.mock("dockerode", () => ({
  default: class {
    ping = async () => {};
    getImage = () => ({ inspect: async () => ({ Id: "sha256:" + "f".repeat(64) }) });
    createContainer = docker.create;
    getContainer = docker.get;
  },
}));
afterEach(() => vi.clearAllMocks());

test("builds without host mounts and cancels only the labelled container by inspected ID", async () => {
  await createWorker("project", "deployment", new AbortController().signal, vi.fn());
  const config = docker.create.mock.calls[0]![0];
  expect(config).toMatchObject({
    User: "node",
    HostConfig: { AutoRemove: true, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"] },
  });
  expect(config).not.toHaveProperty("Env");
  expect(config).not.toHaveProperty("HostConfig.Binds");
  docker.container.inspect.mockResolvedValue({
    Id: "matched-container",
    Config: { Labels: config.Labels },
  });
  await expect(cancelCloudflareBuild("project", "other")).rejects.toThrow("another deployment");
  expect(docker.container.remove).not.toHaveBeenCalled();
  await cancelCloudflareBuild("project", "deployment");
  expect(docker.get).toHaveBeenLastCalledWith("matched-container");
  expect(docker.container.remove).toHaveBeenCalledWith({ force: true, v: true });
});

test("failed startup cleans up, and repeated cancellation tolerates missing containers only", async () => {
  docker.container.start.mockRejectedValueOnce(new Error("start failed"));
  await expect(
    createWorker("project", "deployment", new AbortController().signal, vi.fn()),
  ).rejects.toThrow("start failed");
  expect(docker.container.remove).toHaveBeenCalledOnce();
  docker.container.inspect.mockRejectedValueOnce({ statusCode: 404 });
  await cancelCloudflareBuild("project", "deployment");
  docker.container.inspect.mockRejectedValueOnce({ statusCode: 403 });
  await expect(cancelCloudflareBuild("project", "deployment")).rejects.toMatchObject({
    statusCode: 403,
  });
  expect(docker.container.remove).toHaveBeenCalledOnce();
});
