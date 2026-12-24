import { createConfigurationSecrets } from "../configuration-secrets";
import { createEncryption } from "../encryption";
import { describe, expect, it } from "vitest";
import {
  composeWritePatch,
  createServiceRepo,
  normalizeRoutingFields,
  toComposeSpec,
} from "./service.repo";
import type { Database } from "../client";

const testEncryption = createEncryption("repository-test-secret");

describe("Compose dependency condition ownership", () => {
  const stored = { advanced: { dependsOnConditions: { db: "service_healthy" as const } } };
  it("keeps conditions when an older deployment snapshot omits them", () => {
    expect(composeWritePatch({ name: "app", dependsOn: ["db"] }, stored).advanced.dependsOnConditions)
      .toEqual(stored.advanced.dependsOnConditions);
  });
  it("removes an old health condition when the actual file returns to short syntax", () => {
    expect(composeWritePatch({ name: "app", dependsOn: ["db"] }, stored, true).advanced.dependsOnConditions)
      .toBeUndefined();
  });
});

describe("Compose healthcheck ownership", () => {
  const parsed = { name: "db" };
  const advanced = { healthcheck: { test: "pg_isready" } };
  const importedSpec = toComposeSpec({ ...parsed, advanced });

  it("clears a previously imported check only on an authoritative re-sync", () => {
    const stored = { advanced, importedSpec };
    expect(composeWritePatch(parsed, stored, true).advanced.healthcheck).toBeUndefined();
    expect(composeWritePatch(parsed, stored).advanced.healthcheck).toEqual(advanced.healthcheck);
  });

  it("preserves manual checks and edits to an imported check", () => {
    const edited = { healthcheck: { test: "custom" } };
    for (const stored of [{ advanced: edited }, { advanced: edited, importedSpec }]) {
      expect(composeWritePatch(parsed, stored, true).advanced.healthcheck).toEqual(edited.healthcheck);
    }
  });
});

const configuration = createConfigurationSecrets(testEncryption);

/** Record the resulting row, including columns a partial update preserves. */
function recordingServiceDatabase(initial: Record<string, unknown>) {
  let row = initial;
  const writes: Array<Record<string, unknown>> = [];
  const db = {
    transaction: async (run: (tx: Database) => Promise<unknown>) => run(db),
    select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({
      for: async () => [{ deletionInProgress: false, cloudPromotion: null }],
    }) }) }) }),
    query: { service: { findMany: async () => [row] } },
    update: () => ({
      set: (data: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            row = { ...row, ...data };
            writes.push(configuration.openService(row));
            return [row];
          },
        }),
      }),
    }),
  } as unknown as Database;
  return { db, writes };
}

const multiRoute = [
  { port: 3210, domainType: "free" as const, domain: "acme-backend" },
  { port: 3211, domainType: "free" as const, domain: "acme-backend-http" },
];

describe("normalizeRoutingFields", () => {
  it("keeps distinct free and custom hostnames on the same port", () => {
    const endpoints = [
      { port: 4000, domainType: "free" as const, domain: "web" },
      { port: 4000, domainType: "custom" as const, customDomain: "app.example.com" },
      { port: 4000, domainType: "custom" as const, customDomain: "alias.example.com" },
    ];
    expect(normalizeRoutingFields({ publicEndpoints: endpoints })).toMatchObject({
      exposed: true,
      exposedPort: "4000",
      domain: "web",
      customDomain: null,
      publicEndpoints: endpoints,
    });
  });

  it("deduplicates normalized hostnames instead of their target ports", () => {
    expect(
      normalizeRoutingFields({
        publicEndpoints: [
          { port: 4000, domainType: "custom", customDomain: "https://APP.example.com/" },
          { port: 5000, domainType: "custom", customDomain: "app.example.com" },
          { port: 4000, domainType: "custom", customDomain: "alias.example.com" },
        ],
      }).publicEndpoints,
    ).toEqual([
      { port: 4000, domainType: "custom", customDomain: "app.example.com" },
      { port: 4000, domainType: "custom", customDomain: "alias.example.com" },
    ]);
  });

  it("pauses without erasing on an explicit exposed:false, array notwithstanding", () => {
    // `exposed:false` is authoritative over a non-empty array (which used to flip
    // the row back to exposed:true, so it could never be paused) — but the route
    // set survives, because every route reader is already gated on `exposed`.
    // Erasing it is what made an expose toggle delete a multi-route set and orphan
    // its verified domain rows, and what let a drift reconcile wipe a paused row.
    expect(normalizeRoutingFields({ exposed: false, publicEndpoints: multiRoute })).toEqual({
      exposed: false,
      exposedPort: "3210",
      domain: "acme-backend",
      customDomain: null,
      domainType: "free",
      publicEndpoints: multiRoute,
    });
  });

  it("still lets an array-only caller (no `exposed`) expose the set", () => {
    const routing = normalizeRoutingFields({ publicEndpoints: multiRoute });
    expect(routing.exposed).toBe(true);
    expect(routing.exposedPort).toBe("3210");
    expect(routing.publicEndpoints).toEqual(multiRoute);
  });

  it("round-trips a multi-route row unchanged", () => {
    const row = {
      exposed: true,
      exposedPort: "3210",
      domain: "acme-backend",
      customDomain: null,
      domainType: "free",
      publicEndpoints: multiRoute,
    };
    expect(normalizeRoutingFields(row).publicEndpoints).toEqual(multiRoute);
  });
});

/**
 * reconcileFromCompose re-normalizes the row's OWN routing when it auto-applies
 * an upstream compose change to an un-edited row. Omitting `publicEndpoints`
 * there silently dropped every secondary route on the next redeploy — routing is
 * user-owned and must survive a compose-only change.
 */
describe("reconcileFromCompose keeps the route set", () => {
  const existing = {
    id: "svc_1",
    projectId: "proj_1",
    name: "backend",
    kind: "compose",
    image: "convex:1",
    exposed: true,
    exposedPort: "3210",
    domain: "acme-backend",
    customDomain: null,
    domainType: "free",
    publicEndpoints: multiRoute,
    driftSpec: null,
  };
  // Baseline == the stored spec, so the row counts as UN-edited and the upstream
  // change auto-applies (the branch that re-normalizes routing).
  const importedSpec = toComposeSpec(existing);

  it("carries publicEndpoints through the auto-apply write", async () => {
    const { db, writes } = recordingServiceDatabase({ ...existing, importedSpec });

    await createServiceRepo(db, testEncryption).reconcileFromCompose("proj_1", [
      { name: "backend", image: "convex:2" },
    ]);

    expect(writes).toHaveLength(1);
    expect(writes[0].image).toBe("convex:2");
    expect(writes[0].publicEndpoints).toEqual(multiRoute);
    expect(writes[0].exposed).toBe(true);
  });
});

describe("reconcileFromCompose bootstraps dynamic env provenance (#673)", () => {
  it("restores known expressions and preserves ambiguous legacy values as overrides", async () => {
    const { db, writes } = recordingServiceDatabase({
      id: "svc_1",
      projectId: "proj_1",
      name: "api",
      kind: "compose",
      environment: {
        POSTGRES_PASSWORD: "manual-secret",
        DATABASE_URL: "postgresql://user:@db/app",
      },
      advanced: { readiness: { enabled: true } },
      importedSpec: null,
      driftSpec: null,
    });

    await createServiceRepo(db, testEncryption).reconcileFromCompose("proj_1", [
      {
        name: "api",
        environment: {
          POSTGRES_PASSWORD: "",
          DATABASE_URL: "postgresql://user:@db/app",
        },
        environmentTemplates: {
          POSTGRES_PASSWORD: "${POSTGRES_PASSWORD:?set it}",
          DATABASE_URL: "postgresql://user:${POSTGRES_PASSWORD:?set it}@db/app",
        },
        advanced: {
          environmentTemplateKeys: ["POSTGRES_PASSWORD", "DATABASE_URL"],
        },
      },
    ]);

    expect(writes).toHaveLength(1);
    expect(writes[0].environment).toEqual({
      // Different from the scan-time empty preview: preserve the user's value.
      POSTGRES_PASSWORD: "manual-secret",
      // Still equal to the partial preview: migrate it back to the raw template.
      DATABASE_URL: "postgresql://user:${POSTGRES_PASSWORD:?set it}@db/app",
    });
    expect(writes[0].advanced).toEqual({
      readiness: { enabled: true },
      environmentTemplateKeys: ["DATABASE_URL"],
      environmentOverrideKeys: ["POSTGRES_PASSWORD"],
    });
    expect(writes[0].importedSpec).not.toBeNull();
    expect(writes[0].driftSpec).toBeNull();
  });
});

describe("legacy compose provenance baselines", () => {
  const oldBaseline = {
    name: "api",
    image: "example/api:1",
    environment: { PORT: "3000", NODE_ENV: "production" },
    advanced: { healthcheck: { test: ["CMD", "true"] } },
  };
  const parsedNow = {
    ...oldBaseline,
    environment: { PORT: "${PORT:-3000}", NODE_ENV: "${NODE_ENV:-production}" },
    advanced: {
      ...oldBaseline.advanced,
      environmentTemplateKeys: ["PORT", "NODE_ENV"],
      buildArgTemplateKeys: [],
    },
  };

  it("restores unchanged source expressions while preserving live operator edits", async () => {
    const { db, writes } = recordingServiceDatabase({
      id: "svc_1",
      projectId: "proj_1",
      kind: "compose",
      ...oldBaseline,
      environment: { PORT: "20011", NODE_ENV: "production" },
      importedSpec: oldBaseline,
      driftSpec: { image: "stale" },
    });

    const result = await createServiceRepo(db, testEncryption).reconcileFromCompose("proj_1", [parsedNow]);

    expect(result.driftedNames).toEqual([]);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ importedSpec: toComposeSpec(parsedNow), driftSpec: null });
    expect(writes[0].environment).toEqual({ PORT: "20011", NODE_ENV: "${NODE_ENV:-production}" });
    expect(writes[0].advanced).toMatchObject({
      environmentTemplateKeys: ["NODE_ENV"], environmentOverrideKeys: ["PORT"],
    });
  });

  it("does not attach new image provenance to an image the operator already changed", async () => {
    const parsedWithImageTemplate = {
      ...oldBaseline,
      advanced: {
        ...oldBaseline.advanced,
        imageTemplate: {
          expression: "example/api:${VERSION:-1}",
          unresolvedVariables: [],
        },
      },
    };
    const { db, writes } = recordingServiceDatabase({
      id: "svc_1",
      projectId: "proj_1",
      kind: "compose",
      ...oldBaseline,
      image: "registry.example.com/acme/api:manual",
      importedSpec: oldBaseline,
      driftSpec: null,
    });

    await createServiceRepo(db, testEncryption).reconcileFromCompose("proj_1", [parsedWithImageTemplate]);

    expect(writes).toHaveLength(1);
    expect(writes[0].advanced).toEqual(oldBaseline.advanced);
    expect(writes[0]).toMatchObject({
      importedSpec: toComposeSpec(parsedWithImageTemplate),
      driftSpec: null,
    });
  });
});

describe("Compose image provenance (#809)", () => {
  const stored = {
    image: "ghcr.io/acme/api:1.0.0",
    advanced: {
      imageTemplate: {
        expression: "ghcr.io/acme/api:${MY_VERSION}",
        unresolvedVariables: [],
      },
      readiness: { enabled: true },
    },
  };

  it("preserves the source expression when a parser-owned image is replayed", () => {
    const patch = composeWritePatch(
      {
        name: "api",
        image: "ghcr.io/acme/api:2.0.0",
        advanced: {
          imageTemplate: {
            expression: "ghcr.io/acme/api:${MY_VERSION}",
            unresolvedVariables: [],
          },
        },
      },
      stored,
    );

    expect(patch.advanced).toMatchObject({
      readiness: { enabled: true },
      imageTemplate: { expression: "ghcr.io/acme/api:${MY_VERSION}" },
    });
  });

  it("clears stale source provenance when the image is a literal override", () => {
    const patch = composeWritePatch(
      { name: "api", image: "registry.example.com/acme/api:manual" },
      stored,
    );

    expect(patch.image).toBe("registry.example.com/acme/api:manual");
    expect(patch.advanced).toEqual({ readiness: { enabled: true } });
  });

  it("does not graft a newer expression onto an old literal rollback snapshot", () => {
    const patch = composeWritePatch({ name: "api", image: stored.image }, stored);

    expect(patch.image).toBe(stored.image);
    expect(patch.advanced).toEqual({ readiness: { enabled: true } });
  });

  it("records an authoritative import baseline so later literal edits have clear ownership", async () => {
    const row = {
      id: "svc_1",
      projectId: "proj_1",
      name: "api",
      kind: "compose",
      image: stored.image,
      advanced: stored.advanced,
      exposed: false,
      importedSpec: null,
      driftSpec: null,
    };
    const { db, writes } = recordingServiceDatabase(row);
    const parsed = {
      name: "api",
      image: stored.image,
      advanced: stored.advanced,
    };

    await createServiceRepo(db, testEncryption).syncFromCompose("proj_1", [parsed], {
      removeMissing: false,
      composeAuthoritative: true,
    });

    expect(writes[0]).toMatchObject({
      importedSpec: toComposeSpec(parsed),
      driftSpec: null,
    });
  });

  it("repairs an untouched legacy scan without taking ownership of a manual image", async () => {
    const reconcile = async (image: string) => {
      const row = {
        id: "svc_1",
        projectId: "proj_1",
        name: "api",
        kind: "compose",
        image,
        buildArgs: {},
        environment: {},
        advanced: { readiness: { enabled: true } },
        exposed: false,
        importedSpec: null,
        driftSpec: null,
      };
      const { db, writes } = recordingServiceDatabase(row);
      const parsed = {
        name: "api",
        image: "ghcr.io/acme/api:2.0.0",
        advanced: {
          imageTemplate: {
            expression: "ghcr.io/acme/api:${MY_VERSION}",
            unresolvedVariables: [],
            sourceValue: "ghcr.io/acme/api:",
          },
        },
      };

      await createServiceRepo(db, testEncryption).reconcileFromCompose("proj_1", [parsed]);
      return writes[0];
    };

    const untouched = await reconcile("ghcr.io/acme/api:");
    expect(untouched.advanced).toMatchObject({
      readiness: { enabled: true },
      imageTemplate: { expression: "ghcr.io/acme/api:${MY_VERSION}" },
    });

    const manual = await reconcile("registry.example.com/acme/api:pinned");
    expect(manual.advanced).toEqual({
      readiness: { enabled: true },
    });
  });
});

describe("reconcileFromCompose bootstraps legacy build args (#689)", () => {
  it("normalizes an old baseline once even when the compose file has no args", async () => {
    const row = {
      id: "svc_1",
      projectId: "proj_1",
      name: "api",
      kind: "compose",
      image: "example/api:1",
      buildArgs: {},
      environment: {},
      advanced: {},
      driftSpec: null,
    };
    const oldBaseline = toComposeSpec(row) as Record<string, unknown>;
    delete oldBaseline.buildArgs;
    const { db, writes } = recordingServiceDatabase({ ...row, importedSpec: oldBaseline });

    const repo = createServiceRepo(db, testEncryption);
    for (let sync = 0; sync < 2; sync++) {
      await repo.reconcileFromCompose("proj_1", [{ name: "api", image: "example/api:1" }]);
    }

    expect(writes).toHaveLength(1);
    expect((writes[0].importedSpec as Record<string, unknown>).buildArgs).toEqual({});
    expect(writes[0].driftSpec).toBeNull();
  });

  it.each([
    {
      label: "adopts repo args for a pre-column empty row",
      stored: {},
      expected: { APP_PACKAGE: "@myorg/api" },
      expectedTemplateKeys: ["APP_PACKAGE"],
    },
    {
      label: "preserves manually stored args",
      stored: { APP_PACKAGE: "@myorg/manual" },
      expected: { APP_PACKAGE: "@myorg/manual" },
      expectedTemplateKeys: [],
    },
  ])(
    "$label before advancing a null baseline",
    async ({ stored, expected, expectedTemplateKeys }) => {
      const { db, writes } = recordingServiceDatabase({
        id: "svc_1",
        projectId: "proj_1",
        name: "api",
        kind: "compose",
        build: ".",
        dockerfile: "Dockerfile",
        buildArgs: stored,
        environment: {},
        advanced: {},
        importedSpec: null,
        driftSpec: null,
      });

      await createServiceRepo(db, testEncryption).reconcileFromCompose("proj_1", [
        {
          name: "api",
          build: ".",
          dockerfile: "Dockerfile",
          buildArgs: { APP_PACKAGE: "@myorg/api" },
          advanced: { buildArgTemplateKeys: ["APP_PACKAGE"] },
        },
      ]);

      expect(writes).toHaveLength(1);
      expect(writes[0].buildArgs).toEqual(expected);
      expect(writes[0].advanced).toEqual({
        buildArgTemplateKeys: expectedTemplateKeys,
      });
      expect((writes[0].importedSpec as Record<string, unknown>).buildArgs).toEqual({
        APP_PACKAGE: "@myorg/api",
      });
    },
  );
});
