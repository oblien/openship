import { describe, expect, it } from "vitest";
import { readComposeDependsOnConditions } from "./compose-depends-on";

describe("compose depends_on conditions", () => {
  it("keeps only the non-default startup conditions", () => {
    expect(
      readComposeDependsOnConditions({
        db: { condition: "service_healthy", required: true },
        migrate: { condition: "service_completed_successfully" },
        cache: { condition: "service_started" },
        queue: {},
      }).config.dependsOnConditions,
    ).toEqual({ db: "service_healthy", migrate: "service_completed_successfully" });
  });

  it("treats short-form and absent depends_on as unconditional", () => {
    for (const raw of [undefined, null, ["db", "cache"], "db"]) {
      const result = readComposeDependsOnConditions(raw);
      expect(result.config).toEqual({});
      expect(result.issues).toEqual([]);
    }
  });

  it("blocks an unsupported startup condition", () => {
    const result = readComposeDependsOnConditions({ db: { condition: "service_restarted" } });
    expect(result.config).toEqual({});
    expect(result.issues).toEqual([
      {
        field: "depends_on",
        blocking: true,
        reason: "A dependency has an unsupported startup condition.",
      },
    ]);
  });

  it("warns without blocking on unmodeled required/restart", () => {
    const result = readComposeDependsOnConditions({
      db: { condition: "service_healthy", required: false },
      cache: { restart: true },
    });
    expect(result.config.dependsOnConditions).toEqual({ db: "service_healthy" });
    expect(result.issues).toHaveLength(2);
    expect(result.issues.every((issue) => !issue.blocking)).toBe(true);
  });
});
