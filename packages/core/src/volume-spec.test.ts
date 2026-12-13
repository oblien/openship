import { describe, expect, it } from "vitest";
import { formatVolumeMount, parseVolumeMount, parseVolumeSpec } from "./volume-spec";

describe("editing service mounts without losing their storage or options", () => {
  it.each([
    ["cache:/cache:ro,nocopy", "cache", "/cache", ["ro", "nocopy"], "named"],
    ["/srv/data:/data:rw,cached,z", "/srv/data", "/data", ["rw", "cached", "z"], "bind"],
    ["data:/app/data:rw,cached", "data", "/app/data", ["rw", "cached"], "named"],
    ["../files:/files:ro,z", "../files", "/files", ["ro", "z"], "bind"],
    ["~/config:/config:ro", "~/config", "/config", ["ro"], "bind"],
    ["/cache", "", "/cache", [], "anonymous"],
    ["/cache:ro", "", "/cache", ["ro"], "anonymous"],
  ] as const)("retains the meaning of %s", (spec, source, target, options, kind) => {
    expect(parseVolumeMount(spec)).toEqual({ source, target, options: [...options] });
    expect(parseVolumeSpec(spec)).toEqual({
      raw: spec,
      source,
      target,
      kind,
      readOnly: (options as readonly string[]).includes("ro"),
    });
    expect(formatVolumeMount(parseVolumeMount(spec))).toBe(spec);
  });

  it("does not partially strip an unknown mode list", () => {
    const spec = "cache:/cache:ro,unknown";
    const mount = parseVolumeMount(spec);
    expect(mount.options).toEqual([]);
    expect(formatVolumeMount(mount)).toBe(spec);
  });

  it("changes only the requested path and preserves every existing option", () => {
    const original = parseVolumeMount("data:/app/data:rw,cached,Z");
    expect(formatVolumeMount({ ...original, target: " /app/files " })).toBe(
      "data:/app/files:rw,cached,Z",
    );
    expect(formatVolumeMount({ ...original, source: " /srv/files " })).toBe(
      "/srv/files:/app/data:rw,cached,Z",
    );
  });
});
