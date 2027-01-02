import { vi } from "vitest";

export type FixtureVolume = { Labels?: Record<string, string> };

/** Model Docker's idempotent create and persistent ownership labels per daemon. */
export function fakeDockerVolumes(initial: Record<string, FixtureVolume> = {}) {
  const volumes = new Map(Object.entries(initial));
  const createVolume = vi.fn(async (input: { Name: string; Labels: Record<string, string> }) => {
    if (!volumes.has(input.Name)) volumes.set(input.Name, { Labels: input.Labels });
  });
  const getVolume = vi.fn((name: string) => ({
    inspect: async () => {
      const volume = volumes.get(name);
      if (!volume) throw Object.assign(new Error("Not found"), { statusCode: 404 });
      return volume;
    },
  }));
  return { volumes, docker: { getVolume, createVolume } };
}
