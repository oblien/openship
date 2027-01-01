import { describe, expect, it } from "vitest";
import {
  actionContainerPlatform,
  actionRunnerArchitectures,
  actionRunnerLabels,
  actionRunnerMismatch,
  actionRunnerRegistration,
  requestsOpenshipRunner,
} from "./action-capabilities";
import type { ActionCapabilities, ActionRunnerConfig } from "./actions";

const host: ActionCapabilities = {
  os: "linux",
  architecture: "x64",
  docker: true,
  git: true,
  node: true,
  distribution: "debian",
  version: "12",
};
const runner: ActionRunnerConfig = {
  mode: "container",
  image: "node:22",
  labels: [],
  cpu: 1,
  memoryMb: 2048,
  maxParallel: 1,
  allowDockerSocket: false,
};
const arm = { labels: ["self-hosted", "linux", "arm64"], requiresDocker: false };

describe("Actions execution architectures", () => {
  it("allocates only explicitly opted-in labels", () => {
    expect(requestsOpenshipRunner(["ubuntu-latest"])).toBe(false);
    expect(requestsOpenshipRunner(["self-hosted", "linux"])).toBe(false);
    expect(requestsOpenshipRunner(["SELF-HOSTED", "Openship", "linux"])).toBe(true);
  });
  it("does not advertise emulation merely because Docker exists or a label claims it", () => {
    expect(actionRunnerMismatch(host, runner, arm)).toContain("arm64");
    expect(actionRunnerMismatch(host, { ...runner, labels: ["arm64"] }, arm)).toContain(
      "capabilities",
    );
    expect(actionRunnerArchitectures(host, runner)).toEqual(["x64"]);
  });
  it("dispatches verified emulated jobs and chooses the matching Docker platform", () => {
    const capabilities = { ...host, dockerPlatforms: ["linux/amd64", "linux/arm64"] as const };
    const verified = { ...capabilities, dockerPlatforms: [...capabilities.dockerPlatforms] };
    expect(actionRunnerMismatch(verified, runner, arm)).toBeNull();
    expect(actionRunnerLabels(verified, runner)).toEqual([
      "self-hosted",
      "openship",
      "linux",
      "x64",
      "arm64",
    ]);
    expect(actionContainerPlatform(verified, runner, arm)).toBe("linux/arm64");
    expect(actionContainerPlatform(verified, runner, { labels: ["linux"] })).toBe("linux/amd64");
  });
  it("uses the Docker daemon CPU rather than the client host CPU", () => {
    const capabilities = {
      ...host,
      os: "macos" as const,
      architecture: "arm64" as const,
      dockerArchitecture: "x64" as const,
    };
    expect(actionRunnerArchitectures(capabilities, runner)).toEqual(["x64"]);
    expect(actionContainerPlatform(capabilities, runner, { labels: [] })).toBe("linux/amd64");
    expect(actionRunnerArchitectures(capabilities, { mode: "native" })).toEqual(["arm64"]);
  });
  it("registers one verified architecture even when the host supports several", () => {
    const config = { ...runner, labels: ["X64", "ARM64", "Builder", "builder"] };
    const verified: ActionCapabilities = {
      ...host,
      dockerPlatforms: ["linux/amd64", "linux/arm64"],
    };
    expect(actionRunnerRegistration(verified, config, arm)).toEqual({
      os: "linux",
      architecture: "arm64",
      containerPlatform: "linux/arm64",
      labels: ["self-hosted", "openship", "linux", "arm64", "builder"],
    });
  });
  it("registers the native Mac platform independently of Docker", () => {
    const mac = {
      ...host,
      os: "macos" as const,
      architecture: "arm64" as const,
      dockerArchitecture: "x64" as const,
    };
    const native = { ...runner, mode: "native" as const };
    expect(actionRunnerRegistration(mac, native, arm)).toEqual({
      os: "macos",
      architecture: "arm64",
      containerPlatform: undefined,
      labels: ["self-hosted", "openship", "macos", "arm64"],
    });
    const requested = { ...arm, labels: ["self-hosted", "openship", "macOS-latest"] };
    expect(actionRunnerMismatch(mac, native, requested)).toBeNull();
    expect(actionRunnerRegistration(mac, native, requested).labels).toContain("macos-latest");
    expect(actionRunnerRegistration(host, runner, requested).labels).not.toContain("macos-latest");
  });
  it("never turns native macOS or Linux jobs into emulated containers", () => {
    const native = { ...runner, mode: "native" as const, image: null };
    const verified = { ...host, dockerPlatforms: ["linux/arm64"] as ["linux/arm64"] };
    expect(actionRunnerMismatch(verified, native, arm)).toContain("arm64");
    expect(actionContainerPlatform(verified, native, { labels: [] })).toBeUndefined();
    expect(
      actionRunnerMismatch(verified, runner, { labels: ["macos-latest"], requiresDocker: false }),
    ).toContain("macos");
  });
  it("rejects contradictory architecture labels rather than selecting one arbitrarily", () => {
    expect(
      actionRunnerMismatch(host, runner, { labels: ["x64", "ARM64"], requiresDocker: false }),
    ).toContain("matrix");
  });
});
