import { describe, expect, it, vi } from "vitest";
import type Docker from "dockerode";
import { collectComponentImages, recordComponentImage } from "./component-image-retention";

const markers = "openship-retention.invalid/edge";
const version = "ghcr.io/oblien/openship-edge:1.0.0";
const receipt = markers + ":used-1.0.0";
const id = "sha256:" + "1".repeat(64);

function fixture() {
  const info = { Id: id, RepoTags: [version, receipt], RepoDigests: [markers + "@" + id] };
  const images = new Map([
    [receipt, info], [version, info],
    [markers + ":current", { ...info, Id: "current" }], [markers + ":previous", { ...info, Id: "previous" }],
  ]);
  const removed: string[] = [];
  const listContainers = vi.fn().mockResolvedValue([]);
  const docker = {
    listContainers,
    listImages: async () => [{ Id: id, RepoTags: [receipt] }],
    getImage: (name: string) => ({
      inspect: async () => {
        const image = images.get(name);
        if (!image) throw Object.assign(new Error("No such image"), { statusCode: 404 });
        return image;
      },
      remove: async (opts: object) => {
        expect(opts).toEqual({ force: false, noprune: true });
        removed.push(name);
      },
    }),
  } as unknown as Docker;
  const referenced = vi.fn().mockResolvedValue(false);
  return { docker, images, info, removed, referenced, listContainers };
}

describe("managed component image retention", () => {
  it("retires only an observed release tag and its receipt", async () => {
    const f = fixture();
    expect(await collectComponentImages(f.docker, f.referenced)).toBe(1);
    expect(f.removed).toEqual([version, receipt]);
    expect(f.listContainers).toHaveBeenCalledWith({ all: true, filters: { ancestor: [id] } });
  });

  it.each(["previous", "current", "missing previous", "foreign tag", "foreign digest", "stopped container", "recorded release", "retagged"])(
    "protects %s", async (reason) => {
      const f = fixture();
      if (reason === "previous" || reason === "current") f.images.set(markers + ":" + reason, f.info);
      if (reason === "missing previous") f.images.delete(markers + ":previous");
      if (reason === "foreign tag") f.info.RepoTags.push("my-edge:backup");
      if (reason === "foreign digest") f.info.RepoDigests.push("other.example/edge@" + id);
      if (reason === "stopped container") f.listContainers.mockResolvedValue([{}]);
      if (reason === "recorded release") f.referenced.mockResolvedValue(true);
      if (reason === "retagged") f.images.set(version, { ...f.info, Id: "different" });
      expect(await collectComponentImages(f.docker, f.referenced)).toBe(0);
      expect(f.removed).toEqual([]);
    },
  );

  it.each([
    "false none ghcr.io/oblien/openship-edge:1.0.1", "true unhealthy ghcr.io/oblien/openship-edge:1.0.1",
    "true healthy ghcr.io/other/openship-edge:1.0.1", "true healthy ghcr.io/oblien/openship-edge:latest",
  ])("does not claim an unverified activation: %s", async state => {
    const exec = vi.fn().mockResolvedValue(state + " " + id);
    await recordComponentImage({ exec }, "edge", "test-edge");
    expect(exec).toHaveBeenCalledTimes(1);
  });
});
