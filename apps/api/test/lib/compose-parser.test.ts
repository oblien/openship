import { describe, expect, it } from "vitest";
import { resolveComposeCommandTemplate, serializeEnvFile } from "@repo/core";
import { toDockerHealthcheck, toStopConfig } from "../../../../packages/adapters/src/runtime/docker";
import {
  blockingComposeFields,
  parseComposeEnvFile,
  parseComposeFile,
  resolveComposeEnvironmentTemplates,
} from "@repo/platform/engine/lib/compose-parser";

describe("parseComposeFile", () => {
  it("keeps the container ports a compose file declares with `expose`", () => {
    const parsed = parseComposeFile(
      "services:\n  web:\n    image: app:test\n    expose:\n      - 3000\n      - \"8080/udp\"\n",
    );
    expect(parsed.services[0]?.expose).toEqual(["3000", "8080/udp"]);
    // `expose` is read now, so it is no longer reported as a dropped key.
    expect(parsed.unsupported).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ field: "expose" })]),
    );
  });
  it("keeps shared memory capacity and reports invalid values as blocking", () => {
    const parsed = parseComposeFile("services:\n  inference:\n    image: vllm:test\n    shm_size: ${SHM}\n", { envFileContent: "SHM=2g\n" });
    expect(parsed.services[0]?.advanced?.shmSize).toBe(2147483648);
    const invalid = parseComposeFile("services:\n  inference:\n    image: vllm:test\n    shm_size: wrong\n");
    expect(invalid.unsupported).toEqual(expect.arrayContaining([expect.objectContaining({ field: "shm_size", blocking: true })]));
  });
  it("preserves host-gateway aliases with one interpolation pass", () => {
    const parsed = parseComposeFile('services:\n  webmail:\n    image: webmail:test\n    extra_hosts:\n      - "mail.example.com=${ADDRESS}"\n', { envFileContent: 'ADDRESS=host-gateway\n' });
    expect(parsed.services[0]?.advanced?.extraHosts).toEqual({ "mail.example.com": "host-gateway" });
    // Honoured on deploy, so it must not also be reported as dropped.
    expect(parsed.unsupported.map((field) => field.field)).not.toContain("extra_hosts");
    expect(() => parseComposeFile('services:\n  app:\n    image: app:test\n    extra_hosts:\n      mail: "invalid"\n')).toThrow(/addresses/);
  });
  it("resolves Docker Compose environment interpolation from .env content", () => {
    const parsed = parseComposeFile(
      `
services:
  app:
    image: node:\${NODE_VERSION:-22}
    environment:
      BETTER_AUTH_SECRET: \${BETTER_AUTH_SECRET:-change-me-in-production}
      DATABASE_URL: postgres://\${POSTGRES_USER:-postgres}:\${POSTGRES_PASSWORD:-postgres}@db:5432/app
      EMPTY_DEFAULT: \${EMPTY_VALUE:-fallback}
      EMPTY_NO_COLON: \${EMPTY_VALUE-fallback}
`,
      {
        envFileContent: `
NODE_VERSION=20
BETTER_AUTH_SECRET=from-env
POSTGRES_USER=openship
POSTGRES_PASSWORD=secret
EMPTY_VALUE=
`,
      },
    );

    expect(parsed.services[0]?.image).toBe("node:20");
    expect(parsed.services[0]?.advanced?.imageTemplate).toEqual({
      expression: "node:${NODE_VERSION:-22}",
      unresolvedVariables: [],
      sourceValue: "node:20",
    });
    expect(parsed.services[0]?.environment).toEqual({
      BETTER_AUTH_SECRET: "from-env",
      DATABASE_URL: "postgres://openship:secret@db:5432/app",
      EMPTY_DEFAULT: "fallback",
      EMPTY_NO_COLON: "",
    });
    expect(parsed.services[0]?.environmentMeta?.BETTER_AUTH_SECRET).toMatchObject({
      source: "env-file",
      variable: "BETTER_AUTH_SECRET",
      resolvedValue: "from-env",
    });
    expect(parsed.services[0]?.environmentMeta?.EMPTY_DEFAULT).toMatchObject({
      source: "default",
      variable: "EMPTY_VALUE",
      defaultValue: "fallback",
      resolvedValue: "fallback",
    });
  });

  it("retains image interpolation provenance and ordinary missing variables", () => {
    const service = parseComposeFile(`
services:
  app:
    image: ghcr.io/acme/app:\${RELEASE_CHANNEL}-\${VERSION}
`).services[0]!;

    expect(service.image).toBe("ghcr.io/acme/app:-");
    expect(service.advanced?.imageTemplate).toEqual({
      expression: "ghcr.io/acme/app:${RELEASE_CHANNEL}-${VERSION}",
      unresolvedVariables: ["RELEASE_CHANNEL", "VERSION"],
      sourceValue: "ghcr.io/acme/app:-",
    });
  });

  it("uses compose defaults when .env does not define the variable", () => {
    const parsed = parseComposeFile(`
services:
  app:
    environment:
      BETTER_AUTH_SECRET: \${BETTER_AUTH_SECRET:-change-me-in-production}
      GOOGLE_GENERATIVE_AI_API_KEY: \${GOOGLE_GENERATIVE_AI_API_KEY}
      GEMINI_MODEL: \${GEMINI_MODEL:-gemini-2.5-flash}
      PLAIN_MISSING: \${PLAIN_MISSING}
`);

    expect(parsed.services[0]?.environment).toEqual({
      BETTER_AUTH_SECRET: "change-me-in-production",
      GOOGLE_GENERATIVE_AI_API_KEY: "",
      GEMINI_MODEL: "gemini-2.5-flash",
      PLAIN_MISSING: "",
    });
    expect(parsed.services[0]?.environmentMeta?.BETTER_AUTH_SECRET).toMatchObject({
      source: "default",
      variable: "BETTER_AUTH_SECRET",
      defaultValue: "change-me-in-production",
      resolvedValue: "change-me-in-production",
    });
    expect(parsed.services[0]?.environmentMeta?.PLAIN_MISSING).toMatchObject({
      source: "missing",
      variable: "PLAIN_MISSING",
      resolvedValue: "",
    });
    expect(parsed.services[0]?.environmentMeta?.GOOGLE_GENERATIVE_AI_API_KEY).toMatchObject({
      source: "missing",
      variable: "GOOGLE_GENERATIVE_AI_API_KEY",
      resolvedValue: "",
    });
    expect(parsed.services[0]?.environmentMeta?.GEMINI_MODEL).toMatchObject({
      source: "default",
      variable: "GEMINI_MODEL",
      defaultValue: "gemini-2.5-flash",
      resolvedValue: "gemini-2.5-flash",
    });
  });

  it("supports array env form and bare keys loaded from .env", () => {
    const parsed = parseComposeFile(
      `
services:
  app:
    environment:
      - BETTER_AUTH_SECRET
      - NODE_ENV=\${NODE_ENV:-production}
`,
      {
        envFileContent: `
BETTER_AUTH_SECRET=from-env
NODE_ENV=development
`,
      },
    );

    expect(parsed.services[0]?.environment).toEqual({
      BETTER_AUTH_SECRET: "from-env",
      NODE_ENV: "development",
    });
    expect(parsed.services[0]?.environmentMeta?.BETTER_AUTH_SECRET).toMatchObject({
      source: "env-file",
      variable: "BETTER_AUTH_SECRET",
      resolvedValue: "from-env",
    });
  });

  it("keeps escaped dollars literal", () => {
    const parsed = parseComposeFile(`
services:
  app:
    command: echo $$BETTER_AUTH_SECRET
    environment:
      LITERAL: $$BETTER_AUTH_SECRET
`);

    expect(parsed.services[0]?.command).toBe("echo $BETTER_AUTH_SECRET");
    expect(parsed.services[0]?.environment.LITERAL).toBe("$BETTER_AUTH_SECRET");
  });

  it("does not re-interpolate a '$' inside a resolved value embedded in a larger string", () => {
    const parsed = parseComposeFile(
      `
services:
  app:
    environment:
      DIRECT: \${DB_PASS}
      EMBEDDED: postgres://user:\${DB_PASS}@db:5432/app
`,
      { envFileContent: `DB_PASS='p$ss'\n` },
    );

    expect(parsed.services[0]?.environment).toEqual({
      DIRECT: "p$ss",
      EMBEDDED: "postgres://user:p$ss@db:5432/app",
    });
  });
});

// ─── parseComposeEnvFile - direct .env content scenarios ─────────────────────

describe("parseComposeEnvFile - quoting, escapes, comments, edge cases", () => {
  it("parses simple KEY=value lines", () => {
    expect(parseComposeEnvFile("FOO=bar\nBAZ=qux\n")).toEqual({ FOO: "bar", BAZ: "qux" });
  });

  it("ignores blank lines and comments", () => {
    expect(
      parseComposeEnvFile(`
# A leading comment
FOO=bar

  # An indented comment
BAZ=qux
`),
    ).toEqual({ FOO: "bar", BAZ: "qux" });
  });

  it("strips trailing inline comments outside quotes", () => {
    expect(parseComposeEnvFile(`URL=https://example.com   # the api`)).toEqual({
      URL: "https://example.com",
    });
  });

  it("preserves '#' inside double-quoted values", () => {
    expect(parseComposeEnvFile(`PWD="p@ss#word"`)).toEqual({ PWD: "p@ss#word" });
  });

  it("preserves '#' inside single-quoted values (no escape processing)", () => {
    expect(parseComposeEnvFile(`PWD='p@ss#word'`)).toEqual({ PWD: "p@ss#word" });
  });

  it("decodes common escape sequences inside double-quoted values", () => {
    expect(parseComposeEnvFile(`MSG="line1\\nline2\\ttab"`)).toEqual({
      MSG: "line1\nline2\ttab",
    });
  });

  it("does NOT process escapes inside single-quoted values", () => {
    expect(parseComposeEnvFile(`MSG='line1\\nline2'`)).toEqual({ MSG: "line1\\nline2" });
  });

  it("treats an escaped backslash as a literal `\\` before the next char", () => {
    expect(parseComposeEnvFile(String.raw`WINPATH="C:\\nginx\\conf"`)).toEqual({
      WINPATH: "C:\\nginx\\conf",
    });
    expect(parseComposeEnvFile(String.raw`X="a\\nb"`)).toEqual({ X: "a\\nb" });
    expect(parseComposeEnvFile(String.raw`Y="a\nb"`)).toEqual({ Y: "a\nb" });
  });

  it("accepts 'export' prefix (POSIX shell convention)", () => {
    expect(parseComposeEnvFile(`export FOO=bar\nexport BAZ="qux qux"`)).toEqual({
      FOO: "bar",
      BAZ: "qux qux",
    });
  });

  it("strips UTF-8 BOM from the start of the file", () => {
    expect(parseComposeEnvFile(`﻿FOO=bar`)).toEqual({ FOO: "bar" });
  });

  it("rejects keys that don't start with a letter or underscore", () => {
    // POSIX env var rules: must start with [A-Za-z_], rest [A-Za-z0-9_].
    expect(parseComposeEnvFile(`9FOO=bar\nFOO-BAR=baz\nfoo bar=baz`)).toEqual({});
  });

  it("accepts keys starting with underscore", () => {
    expect(parseComposeEnvFile(`_PRIVATE=val\n__DOUBLE=val`)).toEqual({
      _PRIVATE: "val",
      __DOUBLE: "val",
    });
  });

  it("treats empty values as empty strings, not missing", () => {
    expect(parseComposeEnvFile(`EMPTY=\nFOO=bar`)).toEqual({ EMPTY: "", FOO: "bar" });
  });

  it("interpolates ${VAR} between entries (second uses the first)", () => {
    expect(parseComposeEnvFile(`BASE=foo\nFULL=\${BASE}-bar`)).toEqual({
      BASE: "foo",
      FULL: "foo-bar",
    });
  });

  it("interpolates $VAR (bare) between entries", () => {
    expect(parseComposeEnvFile(`BASE=foo\nFULL=$BASE-bar`)).toEqual({
      BASE: "foo",
      FULL: "foo-bar",
    });
  });

  it("does NOT interpolate inside single-quoted values (literal)", () => {
    expect(parseComposeEnvFile(`BASE=foo\nA='$BASE-bar'\nB='\${BASE}-bar'`)).toEqual({
      BASE: "foo",
      A: "$BASE-bar",
      B: "${BASE}-bar",
    });
  });

  it("does not re-interpolate a literal '$' carried in by an interpolated entry", () => {
    expect(parseComposeEnvFile(`PW='a$bc'\nURL=x\${PW}y`)).toEqual({
      PW: "a$bc",
      URL: "xa$bcy",
    });
  });

  it("keeps '$$' literal inside single-quoted values (no un-escaping)", () => {
    expect(parseComposeEnvFile(`PWD='p@$$w0rd'`)).toEqual({ PWD: "p@$$w0rd" });
  });

  it("handles CRLF line endings", () => {
    expect(parseComposeEnvFile("FOO=bar\r\nBAZ=qux\r\n")).toEqual({ FOO: "bar", BAZ: "qux" });
  });

  it("ignores lines without '=' (no implicit value-from-env)", () => {
    expect(parseComposeEnvFile(`SOLO_KEY\nFOO=bar`)).toEqual({ FOO: "bar" });
  });

  it("trims whitespace around keys but preserves intentional value content", () => {
    expect(parseComposeEnvFile(`  KEY  =  value with trailing\nNEXT=ok`)).toEqual({
      KEY: "value with trailing",
      NEXT: "ok",
    });
  });

  it("returns empty object for empty or whitespace-only input", () => {
    expect(parseComposeEnvFile("")).toEqual({});
    expect(parseComposeEnvFile("\n\n   \n")).toEqual({});
  });

  it("parses a quoted value that spans multiple lines", () => {
    expect(
      parseComposeEnvFile(
        'JWT_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\nMIIBVgIBADANBgkq\n-----END PRIVATE KEY-----"\nNODE_ENV=production',
      ),
    ).toEqual({
      JWT_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nMIIBVgIBADANBgkq\n-----END PRIVATE KEY-----",
      NODE_ENV: "production",
    });
  });

  it("does not treat a KEY=value line inside a quoted block as its own entry", () => {
    expect(
      parseComposeEnvFile(
        'CERT="-----BEGIN CERTIFICATE-----\nKEY=notreallyakey\n-----END CERTIFICATE-----"',
      ),
    ).toEqual({
      CERT: "-----BEGIN CERTIFICATE-----\nKEY=notreallyakey\n-----END CERTIFICATE-----",
    });
  });

  it("interpolates inside a multi-line double-quoted value but not a single-quoted one", () => {
    expect(parseComposeEnvFile("BASE=foo\nD=\"a\n${BASE}\nb\"\nS='a\n${BASE}\nb'")).toEqual({
      BASE: "foo",
      D: "a\nfoo\nb",
      S: "a\n${BASE}\nb",
    });
  });

  it("falls back to single-line parsing when a quote is never closed", () => {
    expect(parseComposeEnvFile('BLOCK="never closed\nAFTER=ok')).toEqual({
      BLOCK: "never closed",
      AFTER: "ok",
    });
  });

  it("loads downloaded production variables without expanding or truncating secrets", () => {
    const rows = [
      { key: "REF", value: "must-not-be-substituted" },
      { key: "PASSWORD", value: "user's${REF} $REF $$ 'single' \"double\" `backtick`" },
      { key: "PATH_VALUE", value: "  C:\\new\\folder\\" },
      { key: "CERT", value: "first\r\nNEXT=still part of the certificate\nlast\n" },
      { key: "ESCAPES", value: "'literal \\n and real\nnewline'" },
      { key: "__proto__", value: "valid-environment-key" },
      { key: "AFTER", value: "intact" },
    ];
    expect(parseComposeEnvFile(serializeEnvFile(rows))).toEqual(Object.fromEntries(rows.map(({ key, value }) => [key, value])));
  });

  it("interpolates unescaped references while preserving escaped dollars and closing backslashes", () => {
    expect(parseComposeEnvFile(String.raw`REF=expanded
VALUE="\$REF $REF \${REF} \\\$REF"
PATH_VALUE="ends with\\"
AFTER=ok`)).toEqual({
      REF: "expanded", VALUE: "$REF expanded ${REF} \\$REF", PATH_VALUE: "ends with\\", AFTER: "ok",
    });
  });

  it("uses the last assignment's interpolation rule for duplicate keys", () => {
    expect(parseComposeEnvFile("REF=value\nA=$REF\nA='$REF'\nB='$REF'\nB=$REF")).toEqual({
      REF: "value", A: "$REF", B: "value",
    });
  });

  it("realistic project .env - database, secrets, runtime config", () => {
    const result = parseComposeEnvFile(`
# Database
DATABASE_URL=postgres://user:pass@db:5432/app
DATABASE_POOL_SIZE=20

# Auth secrets - change in production
SESSION_SECRET="a-long-random-string-with-special-#chars"
JWT_PRIVATE_KEY='-----BEGIN PRIVATE KEY-----\\nAB...XY=='

# Runtime
NODE_ENV=production
LOG_LEVEL=info
PORT=4000
`);
    expect(result.DATABASE_URL).toBe("postgres://user:pass@db:5432/app");
    expect(result.DATABASE_POOL_SIZE).toBe("20");
    expect(result.SESSION_SECRET).toBe("a-long-random-string-with-special-#chars");
    expect(result.JWT_PRIVATE_KEY).toBe("-----BEGIN PRIVATE KEY-----\\nAB...XY==");
    expect(result.NODE_ENV).toBe("production");
    expect(result.PORT).toBe("4000");
  });
});

// ─── parseComposeFile - service surface area we rely on ──────────────────────

describe("parseComposeFile - service shape extraction", () => {
  it("extracts build context and dockerfile paths", () => {
    const parsed = parseComposeFile(`
services:
  api:
    build:
      context: ./services/api
      dockerfile: Dockerfile.prod
  worker:
    build: ./services/worker
`);
    expect(parsed.services).toHaveLength(2);
    const api = parsed.services.find((s) => s.name === "api");
    const worker = parsed.services.find((s) => s.name === "worker");
    expect(api?.build).toBe("./services/api");
    expect(api?.dockerfile).toBe("Dockerfile.prod");
    expect(worker?.build).toBe("./services/worker");
  });

  it("extracts service-specific build args in map and list form (#689)", () => {
    const parsed = parseComposeFile(
      `
services:
  api:
    build:
      context: ../../
      dockerfile: services/shared/Dockerfile
      args:
        APP_PACKAGE: "@myorg/api"
        FEATURE_FLAG: true
        FROM_ENV:
        FROM_TEMPLATE: "\${FROM_ENV}"
  worker:
    build:
      context: ../../
      dockerfile: services/shared/Dockerfile
      args:
        - APP_PACKAGE=@myorg/worker
        - FROM_ENV
        - EMPTY=
`,
      { env: { FROM_ENV: "resolved" } },
    );

    expect(parsed.services.find((service) => service.name === "api")?.buildArgs).toEqual({
      APP_PACKAGE: "@myorg/api",
      FEATURE_FLAG: "true",
      FROM_ENV: null,
      FROM_TEMPLATE: "${FROM_ENV}",
    });
    expect(parsed.services.find((service) => service.name === "worker")?.buildArgs).toEqual({
      APP_PACKAGE: "@myorg/worker",
      FROM_ENV: null,
      EMPTY: "",
    });
    expect(
      parsed.services.find((service) => service.name === "api")?.advanced?.buildArgTemplateKeys,
    ).toEqual(["FROM_TEMPLATE"]);
    expect(
      parsed.services.find((service) => service.name === "worker")?.advanced?.buildArgTemplateKeys,
    ).toEqual([]);
  });

  it("keeps required build-arg expressions raw and reports their missing variable", () => {
    const parsed = parseComposeFile(`
services:
  api:
    build:
      context: .
      args:
        TOKEN: \${BUILD_TOKEN:?set BUILD_TOKEN}
`);

    expect(parsed.services[0]?.buildArgs).toEqual({
      TOKEN: "${BUILD_TOKEN:?set BUILD_TOKEN}",
    });
    expect(parsed.services[0]?.advanced?.buildArgTemplateKeys).toEqual(["TOKEN"]);
    expect(parsed.missingRequired).toEqual([
      { variable: "BUILD_TOKEN", message: "set BUILD_TOKEN" },
    ]);
  });

  it("tracks escaped dollars so they are expanded exactly once", () => {
    const parsed = parseComposeFile(`
services:
  api:
    build:
      args:
        HOME_REF: "$$HOME"
`);

    expect(parsed.services[0]?.buildArgs).toEqual({ HOME_REF: "$$HOME" });
    expect(parsed.services[0]?.advanced?.buildArgTemplateKeys).toEqual(["HOME_REF"]);
  });

  it("marks an explicitly empty build args block so sync can clear stale stored args", () => {
    const parsed = parseComposeFile(`
services:
  api:
    build:
      context: .
      args: {}
`);

    expect(parsed.services[0]?.buildArgs).toBeUndefined();
    expect(parsed.services[0]?.advanced?.buildArgTemplateKeys).toEqual([]);
  });

  it("marks a build declaration after its entire args key is removed", () => {
    const parsed = parseComposeFile(`
services:
  api:
    build:
      context: .
`);

    expect(parsed.services[0]?.buildArgs).toBeUndefined();
    expect(parsed.services[0]?.advanced?.buildArgTemplateKeys).toEqual([]);
  });

  it("preserves unresolved bare build args as unset so deploy can use its invocation env", () => {
    const [service] = parseComposeFile(`
services:
  api:
    build:
      context: .
      args:
        UNSET_MAP:
        -ignored-object: []
`).services;
    expect(service?.buildArgs).toEqual({ UNSET_MAP: null });
  });

  it("resolves per-service build targets before import", () => {
    const parsed = parseComposeFile(
      'services:\n  api: { build: { context: ., target: "${API_STAGE}" } }\n  web: { build: . }',
      { env: { API_STAGE: "api-prod" } },
    );
    expect(blockingComposeFields(parsed.unsupported)).toEqual([]);
    expect(parsed.services.map((s) => s.advanced?.buildTarget)).toEqual(["api-prod", undefined]);
  });

  it("keeps an unresolved stage pending even when the partial name matches an existing stage", () => {
    const yaml = 'services:\n  app: { build: { target: "web${SUFFIX:?set SUFFIX}" } }';
    const scan = parseComposeFile(yaml);
    expect(blockingComposeFields(scan.unsupported)).toEqual([]);
    expect(scan.missingRequired.map(v => v.variable)).toContain("SUFFIX");
    expect(scan.services[0]?.advanced?.buildTarget).toBeUndefined();
    expect(parseComposeFile(yaml, { envFileContent: "SUFFIX=-prod" }).services[0]?.advanced?.buildTarget).toBe("web-prod");
  });

  it.each(['""', "[]", "42", '"two stages"'])("rejects invalid build target %s", (target) => {
    const parsed = parseComposeFile(`services:\n  app: { build: { target: ${target} } }`);
    expect(blockingComposeFields(parsed.unsupported).map((issue) => issue.field)).toEqual(["build.target"]);
  });

  it("blocks Compose build behavior Openship cannot reproduce", () => {
    const parsed = parseComposeFile(`
services:
  api:
    build:
      context: .
      target: release
      ssh:
        - default=private-material
      secrets:
        - npm_token
`);

    expect(
      blockingComposeFields(parsed.unsupported)
        .map((issue) => issue.field)
        .sort(),
    ).toEqual(["build.secrets", "build.ssh"]);
    expect(JSON.stringify(parsed.unsupported)).not.toContain("private-material");
  });

  it("blocks malformed build args and contexts outside the linked repository", () => {
    const malformed = parseComposeFile(`
services:
  api:
    build:
      context: .
      args:
        - BAD-KEY=never-log-this
`);
    expect(blockingComposeFields(malformed.unsupported)).toEqual([
      expect.objectContaining({ field: "build.args[0]", blocking: true }),
    ]);
    expect(JSON.stringify(malformed.unsupported)).not.toContain("never-log-this");

    for (const context of ["https://github.com/acme/app.git", "/srv/app"]) {
      const parsed = parseComposeFile(`services:\n  api:\n    build: ${context}\n`);
      expect(blockingComposeFields(parsed.unsupported)).toEqual([
        expect.objectContaining({ field: "build.context", blocking: true }),
      ]);
    }
  });

  it("extracts image-only services (no build, just image)", () => {
    const parsed = parseComposeFile(`
services:
  cache:
    image: redis:7-alpine
  db:
    image: postgres:16
    environment:
      POSTGRES_DB: app
`);
    const cache = parsed.services.find((s) => s.name === "cache");
    const db = parsed.services.find((s) => s.name === "db");
    expect(cache?.image).toBe("redis:7-alpine");
    expect(cache?.build).toBeUndefined();
    expect(db?.image).toBe("postgres:16");
    expect(db?.environment).toEqual({ POSTGRES_DB: "app" });
  });

  it("extracts ports in short syntax (HOST:CONTAINER)", () => {
    const parsed = parseComposeFile(`
services:
  web:
    image: nginx
    ports:
      - "80:80"
      - "443:443"
`);
    expect(parsed.services[0]?.ports).toEqual(["80:80", "443:443"]);
  });

  it("folds long-form `host_ip` into the leading `<ip>:` (loopback publish stays private)", () => {
    const parsed = parseComposeFile(`
services:
  db:
    image: postgres
    ports:
      - target: 5432
        host_ip: 127.0.0.1
        published: 5432
      - target: 80
        host_ip: 127.0.0.1
        published: 8080
        protocol: tcp
`);
    // Dropping host_ip would collapse these to "5432:5432" / "8080:80", which
    // bind 0.0.0.0 — publishing to the whole internet a service the config
    // pinned to loopback. The ip must survive as the leading short-form segment
    // that the docker runtime honors ("127.0.0.1:8080:80").
    expect(parsed.services[0]?.ports).toEqual(["127.0.0.1:5432:5432", "127.0.0.1:8080:80"]);
  });

  it("keeps host_ip when published is omitted, and omits it when absent", () => {
    const parsed = parseComposeFile(`
services:
  x:
    image: nginx
    ports:
      - target: 80
        host_ip: 127.0.0.1
      - target: 443
        published: 8443
      - target: 53
        host_ip: 0.0.0.0
        published: 53
        protocol: udp
`);
    // host_ip with no published → ip-scoped random host port ("127.0.0.1::80");
    // published with no host_ip → unchanged; protocol suffix still applies.
    expect(parsed.services[0]?.ports).toEqual(["127.0.0.1::80", "8443:443", "0.0.0.0:53:53/udp"]);
  });

  it("extracts depends_on as array", () => {
    const parsed = parseComposeFile(`
services:
  api:
    image: myorg/api
    depends_on:
      - db
      - cache
`);
    expect(parsed.services[0]?.dependsOn).toEqual(["db", "cache"]);
    expect(parsed.services[0]?.advanced?.dependsOnConditions).toBeUndefined();
  });

  it("preserves long-form startup conditions without turning build order into startup order", () => {
    const parsed = parseComposeFile(`services:
  api:
    image: api:test
    depends_on:
      db: { condition: service_healthy }
      migrate: { condition: service_completed_successfully }
      cache: { condition: service_started }
`);
    expect(parsed.services[0]?.dependsOn).toEqual(["db", "migrate", "cache"]);
    expect(parsed.services[0]?.advanced?.dependsOnConditions).toEqual({
      db: "service_healthy", migrate: "service_completed_successfully",
    });
    expect(parsed.unsupported).toEqual([]);
  });

  it("resolves a set variable in a short-form depends_on list", () => {
    const parsed = parseComposeFile(
      `
services:
  api:
    image: api:test
    depends_on: ["\${DB_NAME}"]
`,
      { env: { DB_NAME: "postgres" } },
    );
    expect(parsed.services[0]?.dependsOn).toEqual(["postgres"]);
  });

  it("uses the default when a short-form depends_on variable is unset or empty", () => {
    const yaml = `
services:
  api:
    image: api:test
    depends_on: ["\${DB_NAME:-db}"]
`;
    expect(parseComposeFile(yaml).services[0]?.dependsOn).toEqual(["db"]);
    expect(parseComposeFile(yaml, { env: { DB_NAME: "" } }).services[0]?.dependsOn).toEqual(["db"]);
  });

  it("lets an env file fill a short-form depends_on name and lets caller env override it", () => {
    const yaml = `
services:
  api:
    image: api:test
    depends_on: ["\${DB_NAME:-db}"]
`;
    expect(parseComposeFile(yaml, { envFileContent: "DB_NAME=from-file\n" }).services[0]?.dependsOn).toEqual([
      "from-file",
    ]);
    expect(
      parseComposeFile(yaml, {
        envFileContent: "DB_NAME=from-file\n",
        env: { DB_NAME: "from-caller" },
      }).services[0]?.dependsOn,
    ).toEqual(["from-caller"]);
  });

  it("leaves a literal short-form depends_on entry unchanged", () => {
    const parsed = parseComposeFile(
      `
services:
  api:
    image: api:test
    depends_on: ["redis", "\${DB_NAME:-db}"]
`,
      { env: { DB_NAME: "postgres", redis: "not-used" } },
    );
    expect(parsed.services[0]?.dependsOn).toEqual(["redis", "postgres"]);
  });

  it("treats $$ in a short-form depends_on entry as a literal dollar", () => {
    const parsed = parseComposeFile(
      `
services:
  api:
    image: api:test
    depends_on: ["$$db", "$\${DB_NAME}"]
`,
      { env: { DB_NAME: "postgres", db: "nope" } },
    );
    expect(parsed.services[0]?.dependsOn).toEqual(["$db", "${DB_NAME}"]);
  });

  it("interpolates each short-form depends_on entry only once", () => {
    const parsed = parseComposeFile(
      `
services:
  api:
    image: api:test
    depends_on: ["\${DB_NAME}"]
`,
      { env: { DB_NAME: "p$ss", ss: "gone" } },
    );
    expect(parsed.services[0]?.dependsOn).toEqual(["p$ss"]);
  });

  it("does not interpolate long-form depends_on keys or conditions", () => {
    const parsed = parseComposeFile(
      `
services:
  api:
    image: api:test
    depends_on:
      "\${DB_NAME:-db}":
        condition: service_healthy
      cache:
        condition: "\${COND:-service_started}"
`,
      { env: { DB_NAME: "postgres", COND: "service_healthy" } },
    );
    expect(parsed.services[0]?.dependsOn).toEqual(["${DB_NAME:-db}", "cache"]);
    expect(parsed.services[0]?.advanced?.dependsOnConditions).toEqual({
      "${DB_NAME:-db}": "service_healthy",
    });
    expect(parsed.unsupported).toEqual([
      expect.objectContaining({ service: "api", field: "depends_on", blocking: true }),
    ]);
  });

  it("extracts restart policy", () => {
    const parsed = parseComposeFile(`
services:
  api:
    image: myorg/api
    restart: unless-stopped
`);
    expect(parsed.services[0]?.restart).toBe("unless-stopped");
  });

  it("extracts a string command as display text AND structured argv (#332)", () => {
    const parsed = parseComposeFile(`
services:
  worker:
    image: node:22
    command: node worker.js --concurrency 4
`);
    expect(parsed.services[0]?.command).toBe("node worker.js --concurrency 4");
    // #332: string is shell-word-split to argv (no implicit sh -c).
    expect(parsed.services[0]?.commandArgv).toEqual(["node", "worker.js", "--concurrency", "4"]);
  });

  it("keeps a LIST command as argv verbatim — not flattened (#332)", () => {
    const parsed = parseComposeFile(`
services:
  app:
    image: ghcr.io/acme/app:1
    command: ["serve", "--host", "0.0.0.0"]
`);
    // display join for the text column…
    expect(parsed.services[0]?.command).toBe("serve --host 0.0.0.0");
    // …but the structured argv is verbatim, which is what the runtime uses.
    expect(parsed.services[0]?.commandArgv).toEqual(["serve", "--host", "0.0.0.0"]);
  });

  it("preserves an explicit shell command as argv (#332)", () => {
    const parsed = parseComposeFile(`
services:
  app:
    image: node:22
    command: sh -c "node server.js && tail -f /dev/null"
`);
    expect(parsed.services[0]?.commandArgv).toEqual([
      "sh",
      "-c",
      "node server.js && tail -f /dev/null",
    ]);
  });

  it("no command → no commandArgv (image CMD preserved) (#332)", () => {
    const parsed = parseComposeFile(`
services:
  app:
    image: node:22
`);
    expect(parsed.services[0]?.command).toBeUndefined();
    expect(parsed.services[0]?.commandArgv == null).toBe(true);
  });

  it("interpolates ${VAR} BEFORE splitting a string command into argv (#332)", () => {
    const parsed = parseComposeFile(
      `
services:
  app:
    image: node:22
    command: node app.js --token \${API_TOKEN} --port \${PORT:-3000}
`,
      { envFileContent: "API_TOKEN=abc123\n" },
    );
    // interpolation resolves first, THEN shell-split → argv (no sh -c).
    expect(parsed.services[0]?.commandArgv).toEqual([
      "node",
      "app.js",
      "--token",
      "abc123",
      "--port",
      "3000",
    ]);
  });

  it("keeps a command template when a variable is missing so deploy can re-resolve it (#1613)", () => {
    const parsed = parseComposeFile(`
services:
  redis:
    image: redis:7
    command: redis-server --requirepass \${REDIS_PASSWORD}
`);
    // The bug: the stored command resolved to empty and the expression was
    // lost, so adding REDIS_PASSWORD later could never fix the crash-loop.
    expect(parsed.services[0]?.command).toBe("redis-server --requirepass ");
    expect(parsed.services[0]?.commandArgv).toEqual(["redis-server", "--requirepass"]);
    expect(parsed.services[0]?.advanced?.commandTemplate).toEqual({
      expression: "redis-server --requirepass ${REDIS_PASSWORD}",
      unresolvedVariables: ["REDIS_PASSWORD"],
      sourceValue: "redis-server --requirepass ",
    });
  });

  it("keeps a list command template with one expression per argv element (#1613)", () => {
    const parsed = parseComposeFile(`
services:
  redis:
    image: redis:7
    command: ["redis-server", "--requirepass", "\${REDIS_PASSWORD}"]
`);
    expect(parsed.services[0]?.command).toBe("redis-server --requirepass ");
    expect(parsed.services[0]?.commandArgv).toEqual(["redis-server", "--requirepass", ""]);
    expect(parsed.services[0]?.advanced?.commandTemplate).toEqual({
      expression: ["redis-server", "--requirepass", "${REDIS_PASSWORD}"],
      unresolvedVariables: ["REDIS_PASSWORD"],
      // sourceValue is the display string (what the row stores in `command`),
      // so the drift merge can compare it directly.
      sourceValue: "redis-server --requirepass ",
    });
  });

  it("keeps a command template even when every variable resolves (#1613)", () => {
    const parsed = parseComposeFile(
      `
services:
  redis:
    image: redis:7
    command: redis-server --requirepass \${REDIS_PASSWORD}
`,
      { envFileContent: "REDIS_PASSWORD=s3cret\n" },
    );
    expect(parsed.services[0]?.command).toBe("redis-server --requirepass s3cret");
    expect(parsed.services[0]?.advanced?.commandTemplate).toEqual({
      expression: "redis-server --requirepass ${REDIS_PASSWORD}",
      unresolvedVariables: [],
      sourceValue: "redis-server --requirepass s3cret",
      sourceEnvironment: { REDIS_PASSWORD: "s3cret" },
    });
  });

  it("keeps only referenced file defaults and overlays the final command environment", () => {
    const parsed = parseComposeFile(JSON.stringify({ services: { worker: { image: "busybox",
      command: ["echo", "${FIRST:?required}", "${CHOICE:-${SECOND}}", "$${UNRELATED}", "$FIRST$$suffix"],
    } } }), { envFileContent: "FIRST=file-only\nSECOND=fallback\nCHOICE=original\nUNRELATED=never-copy\n" });
    const template = parsed.services[0]!.advanced!.commandTemplate!;
    expect(template.sourceEnvironment).toEqual({ FIRST: "file-only", SECOND: "fallback", CHOICE: "original" });
    expect(resolveComposeCommandTemplate(template, { CHOICE: "" }).commandArgv)
      .toEqual(["echo", "file-only", "fallback", "${UNRELATED}", "file-only$suffix"]);
    expect(resolveComposeCommandTemplate(template, { FIRST: "operator value", CHOICE: "new" }).commandArgv)
      .toEqual(["echo", "operator value", "new", "${UNRELATED}", "operator value$suffix"]);
    expect(() => resolveComposeCommandTemplate(template, { FIRST: "" })).toThrow("Missing required Compose command variables: FIRST");
  });

  it("no command template when the command has no interpolation (#1613)", () => {
    const parsed = parseComposeFile(`
services:
  worker:
    image: node:22
    command: node worker.js --concurrency 4
`);
    expect(parsed.services[0]?.command).toBe("node worker.js --concurrency 4");
    expect(parsed.services[0]?.advanced?.commandTemplate).toBeUndefined();
  });

  it("resolveComposeCommandTemplate re-evaluates a stored template against new env (#1613)", () => {
    expect(
      resolveComposeCommandTemplate(
        { expression: "redis-server --requirepass ${REDIS_PASSWORD}" },
        { REDIS_PASSWORD: "s3cret" },
      ),
    ).toEqual({
      command: "redis-server --requirepass s3cret",
      commandArgv: ["redis-server", "--requirepass", "s3cret"],
    });
    // List form interpolates each element in place, so quoting survives.
    expect(
      resolveComposeCommandTemplate(
        { expression: ["redis-server", "--requirepass", "${REDIS_PASSWORD}"] },
        { REDIS_PASSWORD: "s3cret" },
      ),
    ).toEqual({
      command: "redis-server --requirepass s3cret",
      commandArgv: ["redis-server", "--requirepass", "s3cret"],
    });
    // A variable still unresolved resolves to empty, as at import time.
    expect(
      resolveComposeCommandTemplate(
        { expression: "redis-server --requirepass ${REDIS_PASSWORD}" },
        {},
      ),
    ).toEqual({
      command: "redis-server --requirepass ",
      commandArgv: ["redis-server", "--requirepass"],
    });
  });

  it("empty list command → [] (clears image CMD) (#332)", () => {
    const parsed = parseComposeFile(`
services:
  app:
    image: redis:7
    command: []
`);
    expect(parsed.services[0]?.commandArgv).toEqual([]);
  });

  it("empty string command → [] (clears image CMD) (#332)", () => {
    const parsed = parseComposeFile(`
services:
  app:
    image: redis:7
    command: ""
`);
    expect(parsed.services[0]?.commandArgv).toEqual([]);
  });

  it("a list arg with spaces is preserved as ONE argv element (#332)", () => {
    const parsed = parseComposeFile(`
services:
  app:
    image: node:22
    command: ["node", "-e", "console.log('a b')"]
`);
    expect(parsed.services[0]?.commandArgv).toEqual(["node", "-e", "console.log('a b')"]);
  });

  it("extracts volumes list", () => {
    const parsed = parseComposeFile(`
services:
  db:
    image: postgres:16
    volumes:
      - pgdata:/var/lib/postgresql/data
      - ./init.sql:/docker-entrypoint-initdb.d/init.sql:ro
`);
    expect(parsed.services[0]?.volumes).toEqual([
      "pgdata:/var/lib/postgresql/data",
      "./init.sql:/docker-entrypoint-initdb.d/init.sql:ro",
    ]);
  });

  it("folds long-form `read_only: true` into a :ro bind (read-only intent survives)", () => {
    const parsed = parseComposeFile(`
services:
  app:
    image: nginx
    volumes:
      - type: bind
        source: /host/config
        target: /etc/nginx/conf.d
        read_only: true
      - type: volume
        source: cache
        target: /var/cache
`);
    // read_only must produce the ":ro" suffix downstream honors — dropping it
    // would create a writable mount despite the config declaring read-only.
    expect(parsed.services[0]?.volumes).toEqual([
      "/host/config:/etc/nginx/conf.d:ro",
      "cache:/var/cache",
    ]);
  });

  it("folds long-form `bind.selinux` and `volume.nocopy` into their mode suffix", () => {
    const parsed = parseComposeFile(`
services:
  app:
    image: nginx
    volumes:
      - type: bind
        source: /host/data
        target: /data
        bind:
          selinux: Z
      - type: volume
        source: cache
        target: /cache
        volume:
          nocopy: true
`);
    // Dropping these would collapse both to their bare "source:target" — the
    // shared mode parser downstream already recognizes z/Z/nocopy, same as
    // :ro; the long form just never emitted them.
    expect(parsed.services[0]?.volumes).toEqual(["/host/data:/data:Z", "cache:/cache:nocopy"]);
  });

  it("keeps bind.selinux and volume.nocopy when the same mount is read-only", () => {
    const parsed = parseComposeFile(`
services:
  app:
    image: nginx
    volumes:
      - type: bind
        source: /host/data
        target: /data
        read_only: true
        bind:
          selinux: z
      - type: volume
        source: cache
        target: /cache
        read_only: true
        volume:
          nocopy: true
volumes:
  cache:
`);
    expect(parsed.services[0]?.volumes).toEqual([
      "/host/data:/data:ro,z",
      "cache:/cache:ro,nocopy",
    ]);
  });

  it("throws on invalid YAML (callers wrap in try/catch)", () => {
    // An unusable FILE is the only thing parseComposeFile throws for — a missing
    // variable value is reported, not thrown (#472). prepare.service.ts turns this
    // one into "Could not parse the Docker Compose file: …".
    expect(() => parseComposeFile(`this: is: not: valid: yaml`)).toThrow();
  });

  it("returns an empty services array when 'services' key is missing", () => {
    const parsed = parseComposeFile(`version: "3.9"\nnetworks:\n  default:\n`);
    expect(parsed.services).toEqual([]);
  });

  it("resolves `<<` merge keys so an anchored environment block reaches the service", () => {
    const parsed = parseComposeFile(`
x-environment: &shared
  DB_HOST: postgres
  RAILS_ENV: production
  SETTINGS__APP_COMPONENT: base

services:
  web:
    image: app:latest
    environment:
      <<: *shared
      SETTINGS__APP_COMPONENT: web
`);
    // The yaml package parses as YAML 1.2, where `<<` is an ordinary key unless
    // merge support is enabled. Left off, every anchored var is dropped and the
    // unresolved anchor lands as a literal "<<" var stringified to
    // "[object Object]" - which deploy.service.ts then spreads into the
    // container environment. An explicit key still wins over the merged one.
    expect(parsed.services[0]?.environment).toEqual({
      DB_HOST: "postgres",
      RAILS_ENV: "production",
      SETTINGS__APP_COMPONENT: "web",
    });
  });

  it("keeps every digit of unquoted integers beyond Number.MAX_SAFE_INTEGER", () => {
    // Discord/Slack-style snowflake IDs are usually written without quotes.
    // Compose passes them through exactly; a JS number rounds the last digits.
    const parsed = parseComposeFile(`
services:
  bot:
    build:
      context: .
      args:
        GUILD_ID: 1234567890123456789
    mem_limit: 1073741824
    ports:
      - 3000
    environment:
      GUILD_ID: 1234567890123456789
      NEGATIVE: -1234567890123456789
      MAX_UINT64: 18446744073709551615
      PORT: 3000
      RATIO: 1.10
  worker:
    image: worker
    environment:
      - GUILD_ID=1234567890123456789
`);

    const [bot, worker] = parsed.services;
    expect(bot!.environment).toEqual({
      GUILD_ID: "1234567890123456789",
      NEGATIVE: "-1234567890123456789",
      MAX_UINT64: "18446744073709551615",
      PORT: "3000",
      RATIO: "1.1",
    });
    expect(bot!.buildArgs).toEqual({ GUILD_ID: "1234567890123456789" });
    expect(worker!.environment).toEqual({ GUILD_ID: "1234567890123456789" });
    // Ordinary integers still reach the fields that read them as numbers.
    expect(bot!.ports).toEqual(["3000"]);
    expect(bot!.advanced?.resources).toEqual({ memoryMb: 1024 });
  });
});

describe("parseComposeFile - mandatory variable operators (:? and ?)", () => {
  // #472: these are a hard stop for `docker compose up`, but this parser only
  // ever INSPECTS a file — during an import scan the user hasn't supplied any
  // values yet. Throwing took the whole repo load down ("Failed to Load
  // Repository: Could not parse the Docker Compose file: set POSTGRES_PASSWORD
  // in .env") with no way to continue, so an unsatisfied mandatory variable is
  // now REPORTED: "" like any other unset variable, flagged `required` per key,
  // and listed in `missingRequired` for the caller to prompt for.
  const compose = (expr: string) => `
services:
  app:
    image: node:\${${expr}}
`;

  it(":? reports instead of throwing when the variable is unset", () => {
    const parsed = parseComposeFile(compose("NODE_VERSION:?NODE_VERSION is required"));
    expect(parsed.services[0]?.image).toBe("node:");
    expect(parsed.services[0]?.advanced?.imageTemplate).toEqual({
      expression: "node:${NODE_VERSION:?NODE_VERSION is required}",
      unresolvedVariables: ["NODE_VERSION"],
      sourceValue: "node:",
    });
    expect(parsed.missingRequired).toEqual([
      { variable: "NODE_VERSION", message: "NODE_VERSION is required" },
    ]);
  });

  it(":? reports when the variable is set but empty", () => {
    const parsed = parseComposeFile(compose("NODE_VERSION:?NODE_VERSION is required"), {
      envFileContent: "NODE_VERSION=\n",
    });
    expect(parsed.missingRequired.map((m) => m.variable)).toEqual(["NODE_VERSION"]);
  });

  it(":? passes the value through when non-empty, reporting nothing", () => {
    const parsed = parseComposeFile(compose("NODE_VERSION:?NODE_VERSION is required"), {
      envFileContent: "NODE_VERSION=22\n",
    });
    expect(parsed.services[0]?.image).toBe("node:22");
    expect(parsed.missingRequired).toEqual([]);
  });

  it("? reports only when the variable is unset", () => {
    expect(
      parseComposeFile(compose("NODE_VERSION?NODE_VERSION is required")).missingRequired,
    ).toEqual([{ variable: "NODE_VERSION", message: "NODE_VERSION is required" }]);
  });

  it("? accepts an explicitly empty value (set-but-empty is not missing)", () => {
    const parsed = parseComposeFile(compose("NODE_VERSION?NODE_VERSION is required"), {
      envFileContent: "NODE_VERSION=\n",
    });
    expect(parsed.services[0]?.image).toBe("node:");
    expect(parsed.missingRequired).toEqual([]);
  });

  it("keeps the author's message verbatim, punctuation and all", () => {
    expect(
      parseComposeFile(compose("DB_URL:?DB_URL must be set (see README)")).missingRequired,
    ).toEqual([{ variable: "DB_URL", message: "DB_URL must be set (see README)" }]);
  });

  it("flags the env row as required + missing so the wizard can prompt for it", () => {
    const parsed = parseComposeFile(`
services:
  db:
    image: postgres:16-alpine
    environment:
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env}
`);
    expect(parsed.services[0]?.environment.POSTGRES_PASSWORD).toBe("");
    expect(parsed.services[0]?.environmentMeta?.POSTGRES_PASSWORD).toMatchObject({
      source: "missing",
      variable: "POSTGRES_PASSWORD",
      required: true,
    });
    expect(parsed.missingRequired).toEqual([
      { variable: "POSTGRES_PASSWORD", message: "set POSTGRES_PASSWORD in .env" },
    ]);
  });

  it("reports each required variable once, however many services demand it", () => {
    const parsed = parseComposeFile(`
services:
  db:
    image: postgres:16-alpine
    environment:
      POSTGRES_PASSWORD: \${DB_PASSWORD:?needed}
  api:
    image: api:latest
    environment:
      DATABASE_PASSWORD: \${DB_PASSWORD:?needed}
      API_KEY: \${API_KEY:?also needed}
`);
    expect(parsed.missingRequired.map((m) => m.variable)).toEqual(["DB_PASSWORD", "API_KEY"]);
  });

  it("satisfies a required variable from the caller-supplied env (#383)", () => {
    const parsed = parseComposeFile(compose("NODE_VERSION:?required"), {
      env: { NODE_VERSION: "24" },
    });
    expect(parsed.services[0]?.image).toBe("node:24");
    expect(parsed.missingRequired).toEqual([]);
  });
});

describe("parseComposeFile - nested interpolation expressions", () => {
  const env = (expr: string) => `
services:
  app:
    environment:
      VAL: '${expr}'
`;
  const value = (expr: string, envFileContent = "") =>
    parseComposeFile(env(expr), { envFileContent }).services[0]?.environment.VAL;

  it("uses the variable when it is set, without leaking the nested closing brace", () => {
    expect(value("${SET:-${OTHER}}", "SET=sv\nOTHER=ov\n")).toBe("sv");
  });

  it("resolves a nested default instead of emitting it literally", () => {
    expect(value("${MISSING:-${OTHER}}", "OTHER=ov\n")).toBe("ov");
    expect(value("${EMPTY:-${OTHER}}", "EMPTY=\nOTHER=ov\n")).toBe("ov");
    expect(value("${MISSING-${OTHER}}", "OTHER=ov\n")).toBe("ov");
    expect(value("${EMPTY-${OTHER}}", "EMPTY=\nOTHER=ov\n")).toBe("");
  });

  it("resolves a nested alternate for the :+ and + operators", () => {
    expect(value("${SET:+${OTHER}}", "SET=sv\nOTHER=ov\n")).toBe("ov");
    expect(value("${MISSING:+${OTHER}}", "OTHER=ov\n")).toBe("");
  });

  it("resolves defaults nested more than one level deep", () => {
    expect(value("${A:-${B:-${C}}}", "C=cv\n")).toBe("cv");
    expect(value("${A:-${B:-${C}}}", "B=bv\nC=cv\n")).toBe("bv");
    expect(value("${A:-${B:-fallback}}")).toBe("fallback");
  });

  it("resolves nested expressions embedded in a larger string", () => {
    expect(value("pre-${MISSING:-${OTHER}}-post", "OTHER=ov\n")).toBe("pre-ov-post");
    expect(value("${A:-${X}}/${B:-${Y}}", "X=xv\nY=yv\n")).toBe("xv/yv");
    expect(value("${MISSING:-${OTHER}/sub}", "OTHER=ov\n")).toBe("ov/sub");
  });

  it("treats a bare '{' in a default as a literal, not a nesting level", () => {
    expect(value("${A:-{literal}}")).toBe("{literal}");
    expect(value("${A:-x}y}")).toBe("xy}");
    expect(value("${A:-}}")).toBe("}");
  });

  it("reports a :? message verbatim, WITHOUT interpolating it", () => {
    // The message rides out to the client in a scan response, which is masked
    // precisely so env values can't. Interpolating `${B}` here would smuggle one
    // through the one field nobody thinks of as value-bearing.
    const parsed = parseComposeFile(env("${A:?need ${B}}"), { envFileContent: "B=bv\n" });
    expect(parsed.missingRequired).toEqual([{ variable: "A", message: "need ${B}" }]);
  });

  it("reports the outer variable in environmentMeta for a nested default", () => {
    const parsed = parseComposeFile(env("${MISSING:-${OTHER}}"), { envFileContent: "OTHER=ov\n" });
    expect(parsed.services[0]?.environmentMeta?.VAL).toMatchObject({
      source: "default",
      variable: "MISSING",
      defaultValue: "ov",
      resolvedValue: "ov",
    });
  });
});

// #333: an uploaded compose file's own limits were parsed nowhere and silently
// dropped — a service asking for 4 GB got whatever the project was set to.
describe("parseComposeFile — service resource limits", () => {
  const svc = (body: string) => `services:\n  api:\n    image: nginx\n${body}`;

  it("parses the short form (mem_limit + cpus)", () => {
    const parsed = parseComposeFile(svc("    mem_limit: 4g\n    cpus: 2.5\n"));
    expect(parsed.services[0]?.advanced?.resources).toEqual({ cpuCores: 2.5, memoryMb: 4096 });
  });

  it("parses the swarm form (deploy.resources.limits)", () => {
    const parsed = parseComposeFile(
      svc(
        "    deploy:\n      resources:\n        limits:\n          memory: 3072M\n          cpus: '1.5'\n",
      ),
    );
    expect(parsed.services[0]?.advanced?.resources).toEqual({ cpuCores: 1.5, memoryMb: 3072 });
  });

  it("lets the more specific deploy block win over the short form", () => {
    const parsed = parseComposeFile(
      svc(
        "    mem_limit: 512m\n    deploy:\n      resources:\n        limits:\n          memory: 8g\n",
      ),
    );
    expect(parsed.services[0]?.advanced?.resources?.memoryMb).toBe(8192);
  });

  it("accepts every byte-suffix spelling compose allows", () => {
    const mem = (v: string) =>
      parseComposeFile(svc(`    mem_limit: ${v}\n`)).services[0]?.advanced?.resources?.memoryMb;
    expect(mem("512m")).toBe(512);
    expect(mem("512mb")).toBe(512);
    expect(mem("2g")).toBe(2048);
    expect(mem("2GB")).toBe(2048);
    expect(mem("1048576k")).toBe(1024);
    expect(mem("1073741824")).toBe(1024); // bare number = bytes
  });

  // compose-go reads the IEC spellings (KiB/MiB/GiB) as the same powers of 1024.
  // They used to fall through as unparseable, dropping a declared cap silently.
  it("accepts the KiB/MiB/GiB spellings compose allows", () => {
    const mem = (v: string) =>
      parseComposeFile(svc(`    mem_limit: ${v}\n`)).services[0]?.advanced?.resources?.memoryMb;
    expect(mem("512MiB")).toBe(512);
    expect(mem("1GiB")).toBe(1024);
    expect(mem("2gib")).toBe(2048);
    expect(mem("1048576KiB")).toBe(1024);
    expect(mem("1073741824b")).toBe(1024); // a lone `b` is still bytes
    expect(mem("512ib")).toBeUndefined();
    const deploy = parseComposeFile(
      svc("    deploy:\n      resources:\n        limits:\n          memory: 3GiB\n"),
    );
    expect(deploy.services[0]?.advanced?.resources?.memoryMb).toBe(3072);
  });

  it("interpolates a limit from the env file", () => {
    const parsed = parseComposeFile(svc("    mem_limit: ${API_MEM}\n"), {
      envFileContent: "API_MEM=6g\n",
    });
    expect(parsed.services[0]?.advanced?.resources?.memoryMb).toBe(6144);
  });

  it("omits resources entirely when the service declares none", () => {
    const parsed = parseComposeFile(svc("    ports:\n      - '80:80'\n"));
    expect(parsed.services[0]?.advanced?.resources).toBeUndefined();
  });

  // A malformed limit must not silently become a tiny cap — that's the failure
  // mode this whole change exists to remove.
  it("drops an unparseable limit rather than guessing a small one", () => {
    const parsed = parseComposeFile(svc("    mem_limit: lots\n    cpus: many\n"));
    expect(parsed.services[0]?.advanced?.resources).toBeUndefined();
  });

  // A sub-1-MB numeric limit (often `mem_limit: 512` written meaning 512m) floors
  // to 0 MB, and memoryMb:0 reads downstream as "no limit" — so it must be DROPPED
  // like the equivalent string form already is, never kept as an accidental
  // unlimited. The number and string byte paths must agree.
  it("drops a numeric byte limit under 1 MB instead of reading it as unlimited", () => {
    const mem = (v: string) =>
      parseComposeFile(svc(`    mem_limit: ${v}\n`)).services[0]?.advanced?.resources?.memoryMb;
    expect(mem("512")).toBeUndefined(); // 512 bytes → <1 MB
    expect(mem("1048575")).toBeUndefined(); // one byte under 1 MB
    expect(mem("1048576")).toBe(1); // exactly 1 MB still parses
  });

  it.each(["512", "1048575", ".inf", "-.inf", ".nan"])(
    "rejects an unusable memory value in both Compose forms: %s", (value) => {
      for (const body of [
        `    mem_limit: ${value}\n    cpus: 0.5\n`,
        `    deploy:\n      resources:\n        limits:\n          memory: ${value}\n          cpus: 0.5\n`,
      ]) {
        expect(parseComposeFile(svc(body)).services[0]?.advanced?.resources).toEqual({ cpuCores: 0.5 });
      }
    },
  );

  it("keeps a healthcheck and resources side by side in one advanced blob", () => {
    const parsed = parseComposeFile(
      svc("    mem_limit: 1g\n    healthcheck:\n      test: 'curl -f localhost'\n"),
    );
    expect(parsed.services[0]?.advanced?.resources?.memoryMb).toBe(1024);
    expect(parsed.services[0]?.advanced?.healthcheck?.test).toBe("curl -f localhost");
  });
});

describe("parseComposeFile — shared namespaces (network_mode / pid)", () => {
  const svc = (body: string) => `services:\n  app:\n    image: nginx\n${body}`;

  it("stores the sharing forms on advanced, keyed the way the runtime reads them", () => {
    const parsed = parseComposeFile(
      svc("    network_mode: service:gluetun\n    pid: service:gluetun\n"),
    );
    expect(parsed.services[0]?.advanced?.networkMode).toBe("service:gluetun");
    expect(parsed.services[0]?.advanced?.pidMode).toBe("service:gluetun");
    expect(parsed.unsupported).toEqual([]);
  });

  it.each(["network_mode", "pid"])("reports direct container references in %s as blocking", (field) => {
    const parsed = parseComposeFile(svc(`    ${field}: container:openship-edge\n`));
    expect(parsed.unsupported).toEqual([expect.objectContaining({ field, blocking: true })]);
    expect(parsed.services[0]?.advanced?.[field === "pid" ? "pidMode" : "networkMode"]).toBeUndefined();
  });

  it("stores network_mode: none", () => {
    const parsed = parseComposeFile(svc("    network_mode: none\n"));
    expect(parsed.services[0]?.advanced?.networkMode).toBe("none");
  });

  it("reports `host` as BLOCKING and stores nothing", () => {
    // The refusal this feature is built around: importing it anyway deploys a
    // container that bypasses the edge and can reach Openship's own loopback API.
    // Blocking (not a warning) because there is nothing the wizard could collect
    // to fix it — the compose file has to change.
    const parsed = parseComposeFile(svc("    network_mode: host\n"));
    expect(parsed.services[0]?.advanced?.networkMode).toBeUndefined();
    expect(blockingComposeFields(parsed.unsupported)).toHaveLength(1);
    expect(parsed.unsupported[0]).toMatchObject({
      service: "app",
      field: "network_mode",
      blocking: true,
    });
  });

  it("reports an unsupported value as blocking rather than dropping it", () => {
    const parsed = parseComposeFile(svc("    network_mode: my-custom-net\n"));
    expect(parsed.services[0]?.advanced?.networkMode).toBeUndefined();
    expect(blockingComposeFields(parsed.unsupported)).toHaveLength(1);
  });

  it("says nothing about the compose default network", () => {
    const parsed = parseComposeFile(svc("    network_mode: bridge\n"));
    expect(parsed.services[0]?.advanced?.networkMode).toBeUndefined();
    expect(parsed.unsupported).toEqual([]);
  });

  it("interpolates the value before validating it", () => {
    const parsed = parseComposeFile(svc("    network_mode: service:${VPN_SVC}\n"), {
      envFileContent: "VPN_SVC=gluetun\n",
    });
    expect(parsed.services[0]?.advanced?.networkMode).toBe("service:gluetun");
  });

  it("leaves advanced absent when neither key is declared", () => {
    const parsed = parseComposeFile(svc("    ports:\n      - '80:80'\n"));
    expect(parsed.services[0]?.advanced).toBeUndefined();
  });
});

// #388: stop_signal / stop_grace_period were parsed only to warn "not modeled"
// and then dropped, so a service that needs longer than Docker's 10s to flush on
// shutdown got SIGKILLed mid-write. They now flow through advanced to the
// container's StopSignal / StopTimeout.
describe("parseComposeFile — shutdown behavior (stop_signal / stop_grace_period)", () => {
  const svc = (body: string) => `services:\n  app:\n    image: nginx\n${body}`;

  it("stores stop_signal and stop_grace_period on advanced without warning", () => {
    const parsed = parseComposeFile(svc("    stop_signal: SIGINT\n    stop_grace_period: 1m30s\n"));
    expect(parsed.services[0]?.advanced?.stopSignal).toBe("SIGINT");
    expect(parsed.services[0]?.advanced?.stopGracePeriod).toBe("1m30s");
    // The whole point of the fix: these keys are honored, not reported dropped.
    expect(parsed.unsupported.map((u) => u.field)).not.toContain("stop_signal");
    expect(parsed.unsupported.map((u) => u.field)).not.toContain("stop_grace_period");
  });

  it("accepts a bare-number grace period (compose treats it as seconds)", () => {
    const parsed = parseComposeFile(svc("    stop_grace_period: 30\n"));
    expect(parsed.services[0]?.advanced?.stopGracePeriod).toBe("30");
  });

  // The runtime treats an unreadable duration as unset, so Docker's 10s default
  // replaces the grace period the author meant. The warning is how they find out.
  it("warns, without blocking, when stop_grace_period is not a whole duration", () => {
    const parsed = parseComposeFile(svc("    stop_grace_period: 1m30\n"));
    const warning = parsed.unsupported.find((u) => u.field === "stop_grace_period");
    expect(warning?.reason).toContain("is not a duration");
    expect(warning?.blocking).toBeFalsy();
    expect(parsed.services).toHaveLength(1);
  });

  it("warns about a healthcheck timing that is not a whole duration", () => {
    const parsed = parseComposeFile(
      svc(
        '    healthcheck:\n      test: ["CMD", "true"]\n      interval: 1m30\n      timeout: 5s\n',
      ),
    );
    const fields = parsed.unsupported.map((u) => u.field);
    expect(fields).toContain("healthcheck.interval");
    expect(fields).not.toContain("healthcheck.timeout");
  });

  it("does not warn about a bare-number grace period", () => {
    const parsed = parseComposeFile(svc("    stop_grace_period: 30\n"));
    expect(parsed.unsupported.map((u) => u.field)).not.toContain("stop_grace_period");
  });

  it("preserves valid Compose timings through parsing and Docker configuration", () => {
    for (const [value, ns, seconds] of [
      ["+90s", 90_000_000_000, 90],
      [".5s", 500_000_000, 1],
      ["1.s", 1_000_000_000, 1],
      ["1d", 86_400_000_000_000, 86400],
      ["1w", 604_800_000_000_000, 604800],
      ["1μs", 1000, 1],
    ] as const) {
      const parsed = parseComposeFile(
        svc(
          `    stop_grace_period: "${value}"\n    healthcheck:\n      test: ["CMD", "true"]\n      interval: "${value}"\n`,
        ),
      );
      const advanced = parsed.services[0]?.advanced;
      expect(parsed.unsupported, value).toEqual([]);
      expect(toStopConfig(advanced), value).toEqual({ StopTimeout: seconds });
      expect(toDockerHealthcheck(advanced?.healthcheck), value).toEqual({
        Test: ["CMD", "true"],
        Interval: ns,
      });
    }
  });

  it("interpolates stop_signal from the env file", () => {
    const parsed = parseComposeFile(svc("    stop_signal: ${SIG}\n"), {
      envFileContent: "SIG=SIGQUIT\n",
    });
    expect(parsed.services[0]?.advanced?.stopSignal).toBe("SIGQUIT");
  });

  it("omits both when neither is declared", () => {
    const parsed = parseComposeFile(svc("    ports:\n      - '80:80'\n"));
    expect(parsed.services[0]?.advanced?.stopSignal).toBeUndefined();
    expect(parsed.services[0]?.advanced?.stopGracePeriod).toBeUndefined();
  });
});

/**
 * #575. `entrypoint:` used to be parsed, sometimes warned about, and then dropped —
 * the image's own ENTRYPOINT always ran. The clearing form was worse than dropped:
 * `requestsSomething` reads `[]` / `""` as "asks for nothing", so it produced no
 * warning either, and that form is precisely the one people pair with `command:` to
 * run a binary directly in an image whose ENTRYPOINT is a wrapper.
 *
 * `[]` vs absent is therefore the distinction every case here exists to hold.
 */
describe("parseComposeFile — entrypoint (#575)", () => {
  const svc = (body: string) => `services:\n  app:\n    image: nginx\n${body}`;

  it("shell-splits a string form into argv, with no implicit sh -c", () => {
    const parsed = parseComposeFile(svc("    entrypoint: /custom-init.sh --verbose\n"));
    expect(parsed.services[0]?.advanced?.entrypoint).toEqual(["/custom-init.sh", "--verbose"]);
    // Honored now, so it must not also be reported as dropped.
    expect(parsed.unsupported.map((u) => u.field)).not.toContain("entrypoint");
  });

  it("takes a list form as argv verbatim", () => {
    const parsed = parseComposeFile(
      svc("    entrypoint:\n      - /bin/tini\n      - '--'\n      - /app/start\n"),
    );
    expect(parsed.services[0]?.advanced?.entrypoint).toEqual(["/bin/tini", "--", "/app/start"]);
  });

  // THE bug. An empty list is a request to CLEAR, and it used to vanish in silence.
  it("stores an empty list as the CLEAR, and does not silently skip it", () => {
    const parsed = parseComposeFile(
      svc("    entrypoint: []\n    command:\n      - /app/bin/thing\n      - --flag\n"),
    );
    expect(parsed.services[0]?.advanced?.entrypoint).toEqual([]);
    expect(parsed.unsupported.map((u) => u.field)).not.toContain("entrypoint");
    // The pairing that makes it useful: command still overrides CMD as argv (#332).
    expect(parsed.services[0]?.commandArgv).toEqual(["/app/bin/thing", "--flag"]);
  });

  it("treats an empty STRING as the clear too", () => {
    const parsed = parseComposeFile(svc('    entrypoint: ""\n'));
    expect(parsed.services[0]?.advanced?.entrypoint).toEqual([]);
  });

  // The other side of the distinction: absent must stay absent, or every service
  // would start claiming it wants the image entrypoint cleared.
  it("omits the key entirely when no entrypoint is declared", () => {
    const parsed = parseComposeFile(svc("    ports:\n      - '80:80'\n"));
    expect(parsed.services[0]?.advanced?.entrypoint).toBeUndefined();
  });

  it("interpolates from the env file", () => {
    const parsed = parseComposeFile(svc("    entrypoint: ${INIT} --once\n"), {
      envFileContent: "INIT=/opt/init.sh\n",
    });
    expect(parsed.services[0]?.advanced?.entrypoint).toEqual(["/opt/init.sh", "--once"]);
  });

  it("quotes hold, so an argument with spaces stays one word", () => {
    const parsed = parseComposeFile(svc('    entrypoint: /bin/sh -c "sleep 1 && exec app"\n'));
    expect(parsed.services[0]?.advanced?.entrypoint).toEqual([
      "/bin/sh",
      "-c",
      "sleep 1 && exec app",
    ]);
  });
});

describe("parseComposeFile — dropped-key reporting", () => {
  const svc = (body: string) => `services:\n  app:\n    image: nginx\n${body}`;

  it("names each host-level key it can't honor, as a warning", () => {
    const parsed = parseComposeFile(
      svc(
        "    privileged: true\n    cap_add:\n      - NET_ADMIN\n    sysctls:\n      net.ipv4.ip_forward: '1'\n",
      ),
    );
    expect(parsed.unsupported.map((u) => u.field).sort()).toEqual([
      "cap_add",
      "privileged",
      "sysctls",
    ]);
    // Warnings, not refusals: the service still runs, just without the extra.
    expect(blockingComposeFields(parsed.unsupported)).toEqual([]);
  });

  it("ignores an empty declaration — nothing was actually requested", () => {
    const parsed = parseComposeFile(svc("    cap_add: []\n    sysctls: {}\n"));
    expect(parsed.unsupported).toEqual([]);
  });

  it("blocks a long-form tmpfs mount, which would otherwise become persistent disk", () => {
    // Binds has no tmpfs syntax, so a sourceless mount reaches Docker as a bare
    // path — an ANONYMOUS VOLUME. A RAM-backed, ephemeral, size-capped mount would
    // silently become disk-backed and unbounded.
    const parsed = parseComposeFile(
      svc("    volumes:\n      - type: tmpfs\n        target: /run/cache\n"),
    );
    const blocking = blockingComposeFields(parsed.unsupported);
    expect(blocking).toHaveLength(1);
    expect(blocking[0]?.field).toBe("volumes[].type=tmpfs");
  });

  it("blocks volume.subpath, which would otherwise mount the WHOLE volume", () => {
    const parsed = parseComposeFile(
      svc(
        "    volumes:\n      - type: volume\n        source: data\n        target: /d\n        volume:\n          subpath: only/this\n",
      ),
    );
    expect(blockingComposeFields(parsed.unsupported).map((u) => u.field)).toEqual([
      "volumes[].volume.subpath",
    ]);
  });

  it("warns on bind.propagation without blocking", () => {
    const parsed = parseComposeFile(
      svc(
        "    volumes:\n      - type: bind\n        source: /h\n        target: /c\n        bind:\n          propagation: rslave\n",
      ),
    );
    expect(parsed.unsupported.map((u) => u.field)).toEqual(["volumes[].bind.propagation"]);
    expect(blockingComposeFields(parsed.unsupported)).toEqual([]);
  });

  it("reports only the unmodeled part of `deploy`, since resources.limits IS honored", () => {
    const honored = parseComposeFile(
      svc("    deploy:\n      resources:\n        limits:\n          memory: 1g\n"),
    );
    expect(honored.unsupported).toEqual([]);
    expect(honored.services[0]?.advanced?.resources?.memoryMb).toBe(1024);

    const partly = parseComposeFile(
      svc(
        "    deploy:\n      replicas: 3\n      resources:\n        limits:\n          memory: 1g\n",
      ),
    );
    expect(partly.unsupported.map((u) => u.field)).toEqual(["deploy"]);
    expect(partly.services[0]?.advanced?.resources?.memoryMb).toBe(1024);
  });

  it("says custom networks are flattened, and names them", () => {
    const parsed = parseComposeFile(svc("    networks:\n      - backend\n"));
    expect(parsed.unsupported[0]?.field).toBe("networks");
    expect(parsed.unsupported[0]?.reason).toContain("backend");
  });

  it("reports nothing for a plain service", () => {
    const parsed = parseComposeFile(
      svc("    ports:\n      - '80:80'\n    volumes:\n      - ./c:/etc/c:ro\n"),
    );
    expect(parsed.unsupported).toEqual([]);
  });
});

describe("parseComposeFile — a key set to its own default is not a loss", () => {
  const svc = (body: string) => `services:\n  app:\n    image: nginx\n${body}`;

  it("says nothing when the file explicitly asks for the default behaviour", () => {
    // `privileged: false` requests exactly what the container already gets. Listing
    // it teaches the operator to skim a list that mixes real losses with non-losses.
    const parsed = parseComposeFile(
      svc("    privileged: false\n    init: false\n    pids_limit: 0\n    read_only: false\n"),
    );
    expect(parsed.unsupported).toEqual([]);
  });

  it("still reports the same keys when they ask for something", () => {
    const parsed = parseComposeFile(svc("    privileged: true\n    pids_limit: 100\n"));
    expect(parsed.unsupported.map((u) => u.field).sort()).toEqual(["pids_limit", "privileged"]);
  });
});

describe("parseComposeFile — deploy-time environment templates (#673)", () => {
  it("keeps the raw embedded expression beside its scan-time preview", () => {
    const service = parseComposeFile(`
services:
  api:
    image: example/api
    environment:
      DATABASE_URL: postgresql://user:\${POSTGRES_PASSWORD:?set it}@db:5432/app
      LITERAL: fixed
`).services[0]!;

    expect(service.environment.DATABASE_URL).toBe("postgresql://user:@db:5432/app");
    expect(service.environmentTemplates).toEqual({
      DATABASE_URL: "postgresql://user:${POSTGRES_PASSWORD:?set it}@db:5432/app",
    });
    expect(service.advanced?.environmentTemplateKeys).toEqual(["DATABASE_URL"]);
    expect(service.environmentMeta?.DATABASE_URL).toMatchObject({
      source: "interpolated",
      required: true,
      unresolvedVariables: ["POSTGRES_PASSWORD"],
    });
  });

  it("marks list/object passthrough forms and preserves escaped dollars", () => {
    const parsed = parseComposeFile(`
services:
  api:
    image: example/api
    environment:
      - TOKEN
      - PRICE=$$5
  worker:
    image: example/worker
    environment:
      TOKEN:
`);

    expect(parsed.services[0]?.environmentTemplates).toEqual({
      TOKEN: "$TOKEN",
      PRICE: "$$5",
    });
    expect(parsed.services[1]?.environmentTemplates).toEqual({ TOKEN: "$TOKEN" });
  });

  it("writes an empty provenance marker when every value is literal", () => {
    const service = parseComposeFile(`
services:
  api:
    image: example/api
    environment:
      EMPTY: ""
`).services[0]!;

    expect(service.environmentTemplates).toBeUndefined();
    expect(service.advanced?.environmentTemplateKeys).toEqual([]);
  });

  it("keeps Compose default, alternate, nested, and escaped-dollar semantics", () => {
    const resolved = resolveComposeEnvironmentTemplates(
      { EMPTY: "", SET: "value" },
      {
        DEFAULT: "${MISSING:-fallback}",
        EMPTY_IS_SET: "${EMPTY-default}",
        ALTERNATE: "${SET:+enabled}",
        NESTED: "${OUTER:-${INNER:-nested-fallback}}",
        ESCAPED: "$$TOKEN",
      },
    );

    expect(resolved.env).toMatchObject({
      DEFAULT: "fallback",
      EMPTY_IS_SET: "",
      ALTERNATE: "enabled",
      NESTED: "nested-fallback",
      ESCAPED: "$TOKEN",
    });
    expect(resolved.missingRequired).toEqual([]);
  });

  it("reads a self-reference from the lower layer without fixed-point growth", () => {
    const resolved = resolveComposeEnvironmentTemplates(
      { PATH: "/usr/bin" },
      { PATH: "${PATH}:/app/bin" },
    );

    expect(resolved.env.PATH).toBe("/usr/bin:/app/bin");
  });
});

/**
 * GPU. Docker has no "GPU" field: the container only sees a card if the CREATE carried a device
 * request, and OpenShip used to drop every spelling of it (`devices`/`runtime` were reported as not
 * modeled, `deploy.resources.reservations` was never read). So a GPU service deployed fine, ran, and
 * silently fell back to CPU.
 */
describe("parseComposeFile — GPU", () => {
  const svc = (body: string) => `services:\n  app:\n    image: nvidia/cuda\n${body}`;
  const gpuOf = (body: string) => {
    const value = parseComposeFile(svc(body)).services[0]?.advanced?.gpus;
    return Array.isArray(value) ? value[0] : value;
  };

  it("reads deploy.resources.reservations.devices (the Compose Specification form)", () => {
    expect(
      gpuOf(
        "    deploy:\n      resources:\n        reservations:\n          devices:\n" +
          "            - driver: nvidia\n              count: 1\n              capabilities: [gpu]\n",
      ),
    ).toEqual({ driver: "nvidia", count: 1, capabilities: ["gpu"] });
  });

  it("treats a missing count and `count: all` as every GPU (Compose's own default)", () => {
    const body = (count: string) =>
      "    deploy:\n      resources:\n        reservations:\n          devices:\n" +
      `            - capabilities: [gpu]\n${count}`;
    expect(gpuOf(body(""))?.count).toBe("all");
    expect(gpuOf(body("              count: all\n"))?.count).toBe("all");
    expect(gpuOf(body("              count: -1\n"))?.count).toBe("all");
  });

  it("keeps device_ids instead of a count", () => {
    expect(
      gpuOf(
        "    deploy:\n      resources:\n        reservations:\n          devices:\n" +
          "            - driver: nvidia\n              device_ids: ['0', 'GPU-abc']\n              capabilities: [gpu]\n",
      ),
    ).toEqual({ driver: "nvidia", deviceIds: ["0", "GPU-abc"], capabilities: ["gpu"] });
  });

  it("reads the short `gpus: all` form", () => {
    expect(gpuOf("    gpus: all\n")).toEqual({
      driver: "nvidia",
      count: "all",
      capabilities: ["gpu"],
    });
  });

  it("keeps `runtime: nvidia` distinct from an all-GPU device request", () => {
    const parsed = parseComposeFile(svc("    runtime: nvidia\n"));
    expect(parsed.services[0]?.advanced).toMatchObject({ runtime: "nvidia" });
    expect(parsed.services[0]?.advanced?.gpus).toBeUndefined();
    expect(parsed.unsupported.map((u) => u.field)).not.toContain("runtime");
  });

  it("still reports a non-nvidia runtime (it is not a GPU and is still ignored)", () => {
    const parsed = parseComposeFile(svc("    runtime: runsc\n"));
    expect(parsed.services[0]?.advanced?.gpus).toBeUndefined();
    expect(parsed.unsupported.map((u) => u.field)).toContain("runtime");
  });

  it("ignores reservations.devices entries that are not GPUs", () => {
    expect(
      gpuOf(
        "    deploy:\n      resources:\n        reservations:\n          devices:\n" +
          "            - driver: tpu\n              capabilities: [tpu]\n",
      ),
    ).toBeUndefined();
  });

  it("memory/CPU reservations alone are not a GPU and are not an error", () => {
    const parsed = parseComposeFile(
      svc(
        "    deploy:\n      resources:\n        reservations:\n          memory: 512M\n          cpus: '0.5'\n",
      ),
    );
    expect(parsed.services[0]?.advanced?.gpus).toBeUndefined();
  });

  it("keeps the limits next to a GPU reservation", () => {
    const parsed = parseComposeFile(
      svc(
        "    deploy:\n      resources:\n        limits:\n          memory: 2G\n" +
          "        reservations:\n          devices:\n            - capabilities: [gpu]\n",
      ),
    );
    const adv = parsed.services[0]?.advanced;
    expect(adv?.resources?.memoryMb).toBe(2048);
    expect(adv?.gpus).toMatchObject({ count: "all" });
  });

  it("a service with no GPU key has no `gpus` at all (absent, not empty)", () => {
    expect(gpuOf("")).toBeUndefined();
  });
});

describe("Compose GPU selectors are never broadened or silently discarded", () => {
  const parse = (body: string) =>
    parseComposeFile(`services:\n  app:\n    image: nvidia/cuda\n${body}`);

  it.each(["wrong", "0.5", "-2", "65"])(
    "blocks invalid count %s instead of allocating all devices",
    (count) => {
      const parsed = parse(`    gpus:\n      - driver: nvidia\n        count: ${count}\n`);
      expect(parsed.unsupported).toContainEqual(
        expect.objectContaining({ field: "gpus", blocking: true }),
      );
      expect(parsed.services[0]?.advanced?.gpus).toBeUndefined();
    },
  );

  it("preserves explicit zero and every valid device group from both Compose spellings", () => {
    const parsed = parse(
      "    deploy:\n      resources:\n        reservations:\n          devices:\n            - driver: nvidia\n              count: 0\n              capabilities: [gpu]\n    gpus:\n      - driver: nvidia\n        device_ids: ['0']\n        options: {mode: passthrough}\n      - driver: nvidia\n        device_ids: ['1']\n",
    );
    expect(parsed.unsupported).toEqual([]);
    expect(parsed.services[0]?.advanced?.gpus).toEqual([
      { driver: "nvidia", count: 0, capabilities: ["gpu"] },
      {
        driver: "nvidia",
        deviceIds: ["0"],
        capabilities: ["gpu"],
        options: { mode: "passthrough" },
      },
      { driver: "nvidia", deviceIds: ["1"], capabilities: ["gpu"] },
    ]);
  });

  it("preserves legacy device selection from a runtime environment without inventing DeviceRequests", () => {
    const parsed = parse(
      "    runtime: nvidia\n    environment:\n      NVIDIA_VISIBLE_DEVICES: '0'\n",
    );
    expect(parsed.services[0]?.advanced?.runtime).toBe("nvidia");
    expect(parsed.services[0]?.advanced?.gpus).toBeUndefined();
    expect(parsed.services[0]?.environment.NVIDIA_VISIBLE_DEVICES).toBe("0");
  });

  it.each([
    "    gpus:\n      - driver: amd\n        count: 1\n",
    "    gpus:\n      - device_ids: ['0']\n        count: 1\n",
    "    gpus:\n      - device_ids: []\n",
    "    gpus:\n      - countt: 1\n",
    "    gpus: wrong\n",
    "    deploy:\n      resources:\n        reservations:\n          devices:\n            - driver: nvidia\n              count: 1\n",
  ])("blocks GPU requests whose semantics cannot be honored", (body) => {
    expect(parse(body).unsupported).toContainEqual(expect.objectContaining({ blocking: true }));
  });

  it("interpolates device selectors without turning missing mandatory values into all", () => {
    const body = "    gpus:\n      - device_ids: ['${GPU_ID:?choose a GPU}']\n";
    const missing = parse(body);
    expect(missing.missingRequired).toMatchObject([{ variable: "GPU_ID" }]);
    expect(missing.unsupported).toContainEqual(expect.objectContaining({ blocking: true }));
    const configured = parseComposeFile(`services:\n  app:\n    image: nvidia/cuda\n${body}`, {
      env: { GPU_ID: "GPU-specific" },
    });
    expect(configured.unsupported).toEqual([]);
    expect(configured.services[0]?.advanced?.gpus).toMatchObject({ deviceIds: ["GPU-specific"] });
  });
});

/**
 * #1854. `env_file:` used to be dropped in silence: the parser never read
 * `svc.env_file` and `UNSUPPORTED_SERVICE_KEYS` had no entry for it, so a
 * service's whole environment could vanish with nothing reported (#533).
 * The import now reads each declared file (contents arrive via `envFileContents`,
 * keyed by the path resolved against `composeDirectory`), merges it BELOW
 * `environment:` — Compose's own precedence — and reports what it cannot read.
 */
describe("parseComposeFile — service env_file (#1854)", () => {
  const svc = (body: string) => `services:\n  app:\n    image: nginx\n${body}`;

  it("merges env_file variables into the service environment, below `environment:`", () => {
    const parsed = parseComposeFile(
      svc("    env_file: config/app.env\n    environment:\n      PORT: '3000'\n"),
      {
        envFileContents: {
          "config/app.env": "DATABASE_URL=postgres://db/app\nSECRET_KEY_BASE=abc\nPORT=9999\n",
        },
      },
    );

    expect(parsed.services[0]?.environment).toEqual({
      DATABASE_URL: "postgres://db/app",
      SECRET_KEY_BASE: "abc",
      PORT: "3000",
    });
    // Read, so it must not also be reported as dropped.
    expect(parsed.unsupported).toEqual([]);
  });

  it("resolves env_file paths against the compose file's directory", () => {
    const parsed = parseComposeFile(svc("    env_file: .env\n"), {
      composeDirectory: "deploy",
      envFileContents: { "deploy/.env": "PORT=9090\n" },
    });

    expect(parsed.services[0]?.environment).toEqual({ PORT: "9090" });
    expect(parsed.unsupported).toEqual([]);
  });

  it("lets a later env_file override an earlier one, like Compose", () => {
    const parsed = parseComposeFile(
      svc("    env_file:\n      - base.env\n      - override.env\n"),
      {
        envFileContents: {
          "base.env": "A=1\nB=base\n",
          "override.env": "B=override\n",
        },
      },
    );

    expect(parsed.services[0]?.environment).toEqual({ A: "1", B: "override" });
  });

  it("skips a missing file silently only when the entry opts out with required: false", () => {
    const parsed = parseComposeFile(
      svc(
        "    env_file:\n      - path: ./api.env\n        required: false\n      - path: ./missing.env\n",
      ),
      { envFileContents: {} },
    );

    // api.env is absent-but-optional (Compose ignores it); missing.env is a
    // required file we could not read — reported, not dropped (#533).
    expect(parsed.services[0]?.environment).toEqual({});
    expect(parsed.unsupported).toEqual([
      expect.objectContaining({ service: "app", field: "env_file" }),
    ]);
    expect(blockingComposeFields(parsed.unsupported)).toEqual([]);
  });

  it("warns, without blocking, when a declared env_file cannot be read", () => {
    const parsed = parseComposeFile(svc("    env_file: ./config/app.env\n"), {
      envFileContents: {},
    });

    expect(parsed.services[0]?.environment).toEqual({});
    const warning = parsed.unsupported.find((u) => u.field === "env_file");
    expect(warning?.service).toBe("app");
    expect(warning?.reason).toContain("config/app.env");
    expect(blockingComposeFields(parsed.unsupported)).toEqual([]);
  });

  it("reports env_file when the caller supplies no file contents at all", () => {
    // migrate.service / docker-inspect parse without a reader: the key must
    // still not be invisible (#533), even though nothing could be loaded.
    const parsed = parseComposeFile(svc("    env_file: .env\n"));

    expect(parsed.services[0]?.environment).toEqual({});
    expect(parsed.unsupported.map((u) => u.field)).toContain("env_file");
  });

  it("warns on an env_file path that cannot live inside the repository", () => {
    const absolute = parseComposeFile(svc("    env_file: /etc/app.env\n"), {
      envFileContents: {},
    });
    expect(absolute.unsupported.map((u) => u.field)).toContain("env_file");

    const escaping = parseComposeFile(svc("    env_file: ../../outside.env\n"), {
      composeDirectory: "deploy",
      envFileContents: {},
    });
    expect(escaping.unsupported.map((u) => u.field)).toContain("env_file");
  });

  it("interpolates the env_file path before resolving it", () => {
    const parsed = parseComposeFile(svc("    env_file: ${ENV_DIR}/app.env\n"), {
      envFileContent: "ENV_DIR=config\n",
      envFileContents: { "config/app.env": "A=1\n" },
    });

    expect(parsed.services[0]?.environment).toEqual({ A: "1" });
    expect(parsed.unsupported).toEqual([]);
  });

  it("resolves later env files against earlier values and project interpolation inputs", () => {
    const parsed = parseComposeFile(
      svc("    env_file: [base.env, app.env]\n    environment:\n      MODE: production\n"),
      {
        env: { DOMAIN: "example.test" },
        envFileContents: {
          "base.env": "HOST=${DOMAIN}\nMODE=dev\n",
          "app.env": "URL=https://${HOST}/\nCOPY=${URL}\n",
        },
      },
    );
    expect(parsed.services[0]?.environment).toEqual({
      HOST: "example.test",
      MODE: "production",
      URL: "https://example.test/",
      COPY: "https://example.test/",
    });
    expect(parsed.services[0]?.environmentMeta?.MODE).toBeUndefined();
  });

  it("keeps env_file values literal — they are never Compose templates", () => {
    const parsed = parseComposeFile(svc("    env_file: app.env\n"), {
      envFileContents: { "app.env": "PRICE=$$5\nTOKEN=pa$word\n" },
    });

    expect(parsed.services[0]?.environment).toEqual({ PRICE: "$5", TOKEN: "pa" });
    // The values still contain no template provenance: env_file lines are
    // dotenv, not Compose expressions, so nothing here may be re-interpolated.
    expect(parsed.services[0]?.environmentTemplates).toBeUndefined();
    expect(parsed.services[0]?.advanced?.environmentTemplateKeys).toEqual([]);
  });

  it("parses long-form entries and honors format: raw without dotenv unquoting", () => {
    const parsed = parseComposeFile(
      svc(
        "    env_file:\n      - path: ./raw.env\n        format: raw\n      - path: ./quoted.env\n",
      ),
      {
        envFileContents: {
          "raw.env": 'A="quoted"\n',
          "quoted.env": "B='single'\n",
        },
      },
    );

    // dotenv strips the quotes; raw keeps the line's value verbatim.
    expect(parsed.services[0]?.environment).toEqual({ A: '"quoted"', B: "single" });
  });
});
