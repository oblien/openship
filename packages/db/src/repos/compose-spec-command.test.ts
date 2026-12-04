import { describe, expect, it } from "vitest";
import {
  composeSpecDiff,
  composeSpecsEqual,
  composeWritePatch,
  reconcileComposeSpec,
  toComposeSpec,
} from "./service.repo";

/**
 * #332 drift stability: adding structured `commandArgv` must NOT make a legacy
 * row (stored with only the text `command`, argv null) read as drift against its
 * re-parse (same command, argv populated). `toComposeSpec` derives argv from the
 * text command so both canonicalize identically. A genuine argv change still
 * surfaces.
 */
describe("compose command drift stability (#332)", () => {
  it("keeps host mappings in specs and explicitly removes deleted source mappings", () => {
    const stored = { advanced: { extraHosts: { mail: "host-gateway" }, readiness: { enabled: true } } };
    expect(toComposeSpec(stored).advanced?.extraHosts).toEqual({ mail: "host-gateway" });
    const patch = composeWritePatch({ name: "web", advanced: {} }, stored, true);
    expect(patch.advanced?.extraHosts).toBeUndefined();
    expect(patch.advanced?.readiness).toEqual({ enabled: true });
    expect(composeSpecsEqual(toComposeSpec(stored), toComposeSpec({ advanced: { extraHosts: { mail: "127.0.0.1" } } }))).toBe(false);
  });
  it("legacy text command ≡ re-parsed command+argv (no phantom drift)", () => {
    const legacy = toComposeSpec({ command: "serve --host 0.0.0.0" }); // argv null → derived
    const reparsed = toComposeSpec({
      command: "serve --host 0.0.0.0",
      commandArgv: ["serve", "--host", "0.0.0.0"],
    });
    expect(composeSpecsEqual(legacy, reparsed)).toBe(true);
    expect(
      composeSpecDiff(legacy, reparsed).some(
        (c) => c.field === "command" || c.field === "commandArgv",
      ),
    ).toBe(false);
  });

  it("a genuine argv change is still flagged", () => {
    const before = toComposeSpec({
      command: "serve --host 0.0.0.0",
      commandArgv: ["serve", "--host", "0.0.0.0"],
    });
    const after = toComposeSpec({
      command: "serve --host ::",
      commandArgv: ["serve", "--host", "::"],
    });
    expect(composeSpecsEqual(before, after)).toBe(false);
    expect(
      composeSpecDiff(before, after).some(
        (c) => c.field === "command" || c.field === "commandArgv",
      ),
    ).toBe(true);
  });

  it("args-with-spaces: a real representation difference the old join lost is caught", () => {
    // old join stored "a b" (argv null → derived ["a","b"]); a genuine list ["a b"]
    const derivedFromLegacy = toComposeSpec({ command: "a b" });
    const genuineSingleArg = toComposeSpec({ command: "a b", commandArgv: ["a b"] });
    expect(composeSpecsEqual(derivedFromLegacy, genuineSingleArg)).toBe(false);
  });

  it("null command ≡ null command", () => {
    expect(composeSpecsEqual(toComposeSpec({}), toComposeSpec({}))).toBe(true);
  });
});

describe("compose build args drift stability (#689)", () => {
  it("round-trips null/empty values and ignores map key order", () => {
    const first = toComposeSpec({
      buildArgs: { APP_PACKAGE: "@myorg/api", FROM_ENV: null, EMPTY: "" },
    });
    const reordered = toComposeSpec({
      buildArgs: { EMPTY: "", FROM_ENV: null, APP_PACKAGE: "@myorg/api" },
    });
    expect(first.buildArgs).toEqual({
      APP_PACKAGE: "@myorg/api",
      FROM_ENV: null,
      EMPTY: "",
    });
    expect(composeSpecsEqual(first, reordered)).toBe(true);
  });

  it("reports changed and removed service build args", () => {
    const before = toComposeSpec({ buildArgs: { APP_PACKAGE: "@myorg/api", OLD: "1" } });
    const after = toComposeSpec({ buildArgs: { APP_PACKAGE: "@myorg/worker" } });
    expect(composeSpecsEqual(before, after)).toBe(false);
    expect(composeSpecDiff(before, after)).toContainEqual({
      field: "buildArgs",
      from: { APP_PACKAGE: "@myorg/api", OLD: "1" },
      to: { APP_PACKAGE: "@myorg/worker" },
    });
  });

  it("preserves args when an old non-authoritative snapshot omits the field", () => {
    const patch = composeWritePatch(
      { name: "api", image: "example/api:1" },
      { buildArgs: { APP_PACKAGE: "@myorg/api" } },
    );
    expect(patch.buildArgs).toEqual({ APP_PACKAGE: "@myorg/api" });
  });

  it("clears args when a fresh authoritative compose parse removes them", () => {
    const patch = composeWritePatch(
      { name: "api", image: "example/api:1" },
      { buildArgs: { APP_PACKAGE: "@myorg/api" } },
      true,
    );
    expect(patch.buildArgs).toEqual({});
  });

  it("marks normalized/manual args literal instead of inheriting stale template provenance", () => {
    const patch = composeWritePatch(
      { name: "api", buildArgs: { HOME_REF: "$HOME" } },
      { advanced: { buildArgTemplateKeys: ["HOME_REF"] } },
    );
    expect(patch.advanced.buildArgTemplateKeys).toEqual([]);

    const raw = composeWritePatch({
      name: "api",
      buildArgs: { HOME_REF: "$$HOME" },
      advanced: { buildArgTemplateKeys: ["HOME_REF"] },
    });
    expect(raw.advanced.buildArgTemplateKeys).toEqual(["HOME_REF"]);
  });

  it("clears stale provenance without adding metadata for an explicit empty arg map", () => {
    const patch = composeWritePatch(
      { name: "api", buildArgs: {} },
      {
        advanced: {
          readiness: { enabled: true },
          buildArgTemplateKeys: ["OLD_ARG"],
        },
      },
    );

    expect(patch.advanced).toEqual({ readiness: { enabled: true } });
  });

  it("uses an empty parser provenance marker to clear stale args in non-authoritative syncs", () => {
    const patch = composeWritePatch(
      { name: "api", advanced: { buildArgTemplateKeys: [] } },
      {
        buildArgs: { OLD_ARG: "stale" },
        advanced: { buildArgTemplateKeys: ["OLD_ARG"] },
      },
    );

    expect(patch.buildArgs).toEqual({});
    expect(patch.advanced.buildArgTemplateKeys).toEqual([]);
  });
});

/**
 * `composeWritePatch` is the ONE gate every compose-sync writer passes through —
 * the sync endpoint, the migration importer, and (the one that bit) the deploy
 * request's own service list, whose wire shape carried `command` as a string only.
 * Because the stored string is a lossy display join, letting toComposeSpec re-derive
 * argv there meant a client replaying its service list re-split a correct
 * `["sh","-c","a && b"]` into five words on the next deploy.
 */
describe("composeWritePatch keeps argv faithful across a string-only writer (#332)", () => {
  const storedListCommand = {
    command: "sh -c a && b", // the lossy display join of the argv below
    commandArgv: ["sh", "-c", "a && b"],
  };

  it("an unchanged command string leaves the stored argv alone", () => {
    const patch = composeWritePatch({ name: "web", command: "sh -c a && b" }, storedListCommand);
    expect(patch.commandArgv).toEqual(["sh", "-c", "a && b"]);
  });

  it("without that rule the same input would have re-split the join", () => {
    // No stored row (a brand-new service): deriving is correct here.
    const patch = composeWritePatch({ name: "web", command: "sh -c a && b" }, null);
    expect(patch.commandArgv).toEqual(["sh", "-c", "a", "&&", "b"]);
  });

  it("a genuinely changed command re-derives argv", () => {
    const patch = composeWritePatch(
      { name: "web", command: "server start --verbose" },
      { command: "server start", commandArgv: ["server", "start"] },
    );
    expect(patch.commandArgv).toEqual(["server", "start", "--verbose"]);
  });

  it("an explicit argv from the parser wins over both", () => {
    const patch = composeWritePatch(
      { name: "web", command: "sh -c a && b", commandArgv: ["sh", "-c", "a && b"] },
      { command: "server start", commandArgv: ["server", "start"] },
    );
    expect(patch.commandArgv).toEqual(["sh", "-c", "a && b"]);
  });

  it("a dropped command clears argv with it", () => {
    const patch = composeWritePatch({ name: "web" }, storedListCommand);
    expect(patch.command).toBeNull();
    expect(patch.commandArgv).toBeNull();
  });

  it("still backfills a legacy row that has a command but no argv", () => {
    const patch = composeWritePatch(
      { name: "web", command: "server start" },
      { command: "server start", commandArgv: null },
    );
    expect(patch.commandArgv).toEqual(["server", "start"]);
  });
});

describe("composeWritePatch — Dockerfile build target", () => {
  it("clears a removed target on file sync and preserves it for older partial snapshots", () => {
    const stored = { advanced: { buildTarget: "worker" } };
    expect(composeWritePatch({ name: "api", build: "." }, stored, true).advanced?.buildTarget).toBeUndefined();
    expect(composeWritePatch({ name: "api", build: "." }, stored).advanced?.buildTarget).toBe("worker");
    const adopted = reconcileComposeSpec(toComposeSpec({ build: "." }), null, toComposeSpec({ build: ".", ...stored }));
    expect(adopted.advanced?.buildTarget).toBe("worker");
    const old = { advanced: { ...stored.advanced, buildTargetTemplate: { expression: "${STAGE}" }, alias: "api" } };
    const reset = { name: "api", build: ".", advanced: { buildTarget: null } };
    expect(composeWritePatch(reset, old).advanced).toEqual({ alias: "api" });
    expect(composeSpecsEqual(toComposeSpec(reset), toComposeSpec({ build: "." }))).toBe(true);
  });
});

/**
 * #575: `entrypoint` is COMPOSE-OWNED, so removing `entrypoint:` from the file has to
 * hand the image's own ENTRYPOINT back — the same reasoning as `networkMode`/`pidMode`,
 * and the opposite of the merge that protects keys compose cannot express (a readiness
 * gate, generated files, an alias).
 *
 * The trap this pins is that the owned-key sweep tests for `undefined`, not falsiness:
 * `entrypoint: []` IS a value — compose's "clear the image ENTRYPOINT" — so a truthiness
 * test would quietly reinstate the wrapper the operator asked to remove.
 */
describe("composeWritePatch — entrypoint is compose-owned (#575)", () => {
  const storedOverride = { advanced: { entrypoint: ["/old-init.sh"] } };
  /** `composeAuthoritative` = the input IS a fresh read of the file. */
  const fromFile = true;

  it("applies an entrypoint the file declares", () => {
    const patch = composeWritePatch(
      { name: "web", advanced: { entrypoint: ["/new-init.sh", "-v"] } },
      storedOverride,
      fromFile,
    );
    expect(patch.advanced?.entrypoint).toEqual(["/new-init.sh", "-v"]);
  });

  it("KEEPS an empty array — the clear survives the owned-key sweep", () => {
    const patch = composeWritePatch(
      { name: "web", advanced: { entrypoint: [] } },
      storedOverride,
      fromFile,
    );
    expect(patch.advanced?.entrypoint).toEqual([]);
  });

  it("drops the override when the file no longer declares one", () => {
    const patch = composeWritePatch({ name: "web", advanced: {} }, storedOverride, fromFile);
    expect(patch.advanced?.entrypoint).toBeUndefined();
  });

  // The half that must NOT delete: several syncFromCompose callers pass a release's
  // frozen snapshot rather than a fresh parse, and that shape carries no `advanced` at
  // all — so its silence cannot be read as "the operator removed the entrypoint".
  it("leaves it alone when the writer is not speaking for the file", () => {
    const patch = composeWritePatch({ name: "web", advanced: {} }, storedOverride);
    expect(patch.advanced?.entrypoint).toEqual(["/old-init.sh"]);
  });

  it("does not disturb sibling advanced keys compose cannot express", () => {
    const patch = composeWritePatch(
      { name: "web", advanced: { entrypoint: [] } },
      { advanced: { entrypoint: ["/old-init.sh"], readiness: { enabled: true } } },
      fromFile,
    );
    expect(patch.advanced?.entrypoint).toEqual([]);
    expect(patch.advanced?.readiness).toEqual({ enabled: true });
  });
});

/**
 * `gpus` is COMPOSE-OWNED like `entrypoint`: deleting the GPU reservation from the file must release
 * the card. If it were not swept, a service stays pinned to a GPU its compose file no longer asks for,
 * and the operator has no field in the UI to clear it.
 */
describe("composeWritePatch — gpus is compose-owned", () => {
  const stored = { advanced: { gpus: { driver: "nvidia", count: "all" as const } } };
  const fromFile = true;

  it("drops the GPU when the file no longer asks for one", () => {
    const patch = composeWritePatch({ name: "worker", advanced: {} }, stored, fromFile);
    expect(patch.advanced?.gpus).toBeUndefined();
  });

  it("applies the GPU the file declares", () => {
    const patch = composeWritePatch(
      { name: "worker", advanced: { gpus: { driver: "nvidia", count: 2 } } },
      {},
      fromFile,
    );
    expect(patch.advanced?.gpus).toEqual({ driver: "nvidia", count: 2 });
  });

  it("keeps it when the writer is a frozen snapshot that is not speaking for the file", () => {
    const patch = composeWritePatch({ name: "worker", advanced: {} }, stored);
    expect(patch.advanced?.gpus).toEqual({ driver: "nvidia", count: "all" });
  });
});

it("clears legacy GPU runtime only when the Compose source owns the update", () => {
  const stored = { advanced: { runtime: "nvidia" as const, monitoringEnabled: true } };
  expect(composeWritePatch({ name: "app" }, stored, true).advanced).toEqual({
    monitoringEnabled: true,
  });
  expect(composeWritePatch({ name: "app" }, stored).advanced.runtime).toBe("nvidia");
});

describe("compose environment templates (#673)", () => {
  it("persists the raw expression instead of its scan-time partial value", () => {
    const spec = toComposeSpec({
      environment: { DATABASE_URL: "postgresql://user:@db/app" },
      environmentTemplates: {
        DATABASE_URL: "postgresql://user:${POSTGRES_PASSWORD:?set it}@db/app",
      },
      advanced: { environmentTemplateKeys: ["DATABASE_URL"] },
    });

    expect(spec.environment?.DATABASE_URL).toBe(
      "postgresql://user:${POSTGRES_PASSWORD:?set it}@db/app",
    );
    expect(spec.advanced?.environmentTemplateKeys).toEqual(["DATABASE_URL"]);
  });

  it("clears template provenance when an authoritative re-parse removes it", () => {
    const patch = composeWritePatch(
      { name: "api", environment: { DATABASE_URL: "literal" }, advanced: {} },
      { advanced: { environmentTemplateKeys: ["DATABASE_URL"] } },
      true,
    );

    expect(patch.advanced.environmentTemplateKeys).toBeUndefined();
  });

  it("preserves template provenance through a non-authoritative snapshot sync", () => {
    const patch = composeWritePatch(
      { name: "api", environment: { DATABASE_URL: "••••••••" } },
      { advanced: { environmentTemplateKeys: ["DATABASE_URL"] } },
    );

    expect(patch.advanced.environmentTemplateKeys).toEqual(["DATABASE_URL"]);
  });
});


describe("environment provenance across writers (#893)", () => {
  it("persists template metadata even when a parser supplies only the expression map", () => {
    const patch = composeWritePatch({
      name: "api", environment: { MY_VAR: "A" },
      environmentTemplates: { MY_VAR: "${MY_VAR}" },
    });
    expect(patch.environment).toEqual({ MY_VAR: "${MY_VAR}" });
    expect(patch.advanced.environmentTemplateKeys).toEqual(["MY_VAR"]);
  });

  it("clears explicit edits only when a source sync owns the whole configuration", () => {
    const stored = { advanced: { environmentOverrideKeys: ["MY_VAR"], readiness: { enabled: true } } };
    const parsed = { name: "api", environment: { MY_VAR: "literal" } };
    expect(composeWritePatch(parsed, stored).advanced.environmentOverrideKeys).toEqual(["MY_VAR"]);
    expect(composeWritePatch(parsed, stored, true).advanced).toEqual({ readiness: { enabled: true } });
  });
});

/**
 * #1613: a compose `command:` that carried interpolation keeps its authored
 * expression in `advanced.commandTemplate`, so deploy can re-evaluate it
 * against the final env. The template travels with the command: a literal
 * writer means its command literally, and an edited command never inherits
 * the old expression.
 */
describe("compose command templates (#1613)", () => {
  const template = {
    expression: "redis-server --requirepass ${REDIS_PASSWORD}",
    unresolvedVariables: ["REDIS_PASSWORD"],
    sourceValue: "redis-server --requirepass ",
  };
  const storedTemplated = {
    command: "redis-server --requirepass ",
    commandArgv: ["redis-server", "--requirepass"],
    advanced: { commandTemplate: template },
  };

  it("persists a parser-supplied command template through the write patch", () => {
    const patch = composeWritePatch(
      {
        name: "redis",
        command: "redis-server --requirepass ",
        commandArgv: ["redis-server", "--requirepass"],
        advanced: { commandTemplate: template },
      },
      null,
    );
    expect(patch.advanced.commandTemplate).toEqual(template);
  });

  it("a literal command writer clears a stored template", () => {
    const patch = composeWritePatch(
      { name: "redis", command: "redis-server --requirepass s3cret" },
      storedTemplated,
    );
    expect(patch.advanced.commandTemplate).toBeUndefined();
  });

  it("an authoritative re-parse without a command drops the stored template", () => {
    const patch = composeWritePatch(
      { name: "redis", command: "redis-server", advanced: {} },
      storedTemplated,
      true,
    );
    expect(patch.advanced.commandTemplate).toBeUndefined();
  });

  it("a writer with no opinion on the command keeps the stored template", () => {
    const patch = composeWritePatch({ name: "redis" }, storedTemplated);
    expect(patch.advanced.commandTemplate).toEqual(template);
  });
});

describe("reconcileComposeSpec carries the command template (#1613)", () => {
  const template = {
    expression: "redis-server --requirepass ${REDIS_PASSWORD}",
    unresolvedVariables: ["REDIS_PASSWORD"],
    sourceValue: "redis-server --requirepass ",
  };
  const base = {
    command: "redis-server --requirepass ",
    commandArgv: ["redis-server", "--requirepass"],
    advanced: {},
  };

  it("takes the source template when the command was untouched", () => {
    const merged = reconcileComposeSpec(base, base, {
      ...base,
      advanced: { commandTemplate: template },
    });
    expect(merged.advanced?.commandTemplate).toEqual(template);
  });

  it("an edited command keeps the operator value and drops the template", () => {
    const merged = reconcileComposeSpec(
      {
        command: "redis-server --requirepass s3cret",
        commandArgv: ["redis-server", "--requirepass", "s3cret"],
        advanced: {},
      },
      { ...base, advanced: { commandTemplate: template } },
      { ...base, advanced: { commandTemplate: template } },
    );
    expect(merged.command).toBe("redis-server --requirepass s3cret");
    expect(merged.advanced?.commandTemplate).toBeUndefined();
  });

  it("a legacy import adopts the source template when its command is the scan-time value", () => {
    const merged = reconcileComposeSpec(base, null, {
      ...base,
      advanced: { commandTemplate: template },
    });
    expect(merged.advanced?.commandTemplate).toEqual(template);
  });
});
