import { describe, it, expect, beforeEach, vi } from "vitest";

/**
 * `docker-compose.yml` is regenerated on every `openship up`, so an operator's
 * `docker-compose.override.yml` (extra volumes, env) was silently ignored once the
 * CLI recreated the stack with an explicit `-f docker-compose.yml`. The override must
 * be layered last, and only when it exists.
 */

const h = vi.hoisted(() => ({ existing: new Set<string>() }));

vi.mock("node:fs", async (orig) => {
  const actual = await orig<typeof import("node:fs")>();
  return { ...actual, existsSync: (p: string) => h.existing.has(String(p)) };
});

import { composeFileFlags } from "../../src/lib/compose";
import { COMPOSE_FILE } from "../../src/lib/compose-env";

const OVERRIDE = COMPOSE_FILE.replace(/docker-compose\.yml$/, "docker-compose.override.yml");
const BUILD = COMPOSE_FILE.replace(/docker-compose\.yml$/, "docker-compose.build.yml");

beforeEach(() => {
  h.existing = new Set();
});

describe("composeFileFlags — operator override", () => {
  it("uses only the generated file when no override exists", () => {
    expect(composeFileFlags()).toEqual(["-f", COMPOSE_FILE]);
  });

  it("appends the override after the generated file when present", () => {
    h.existing.add(OVERRIDE);
    expect(composeFileFlags()).toEqual(["-f", COMPOSE_FILE, "-f", OVERRIDE]);
  });

  it("keeps the override last, after the source-build override", () => {
    h.existing.add(OVERRIDE);
    expect(composeFileFlags({ withBuildOverride: true })).toEqual([
      "-f", COMPOSE_FILE, "-f", BUILD, "-f", OVERRIDE,
    ]);
  });
});
