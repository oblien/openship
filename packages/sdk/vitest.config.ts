import { configDefaults, defineConfig } from "vitest/config";

// Repeated PGlite worker shutdown can abort Node 24 on V8 13.6.
// Apply the workaround at process startup, only in the native test fork.
// Remove when https://github.com/nodejs/node/issues/66366 is fixed on 24.x.
const affected = process.versions.node.startsWith("24.") && process.versions.v8.startsWith("13.6.");
const nativeSuite = "test/native-runtime.test.ts";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "sdk", exclude: [...configDefaults.exclude, nativeSuite] } },
      {
        test: {
          name: "native",
          include: [nativeSuite],
          pool: "forks",
          execArgv: affected ? ["--no-wasm-code-gc"] : undefined,
        },
      },
    ],
  },
});
