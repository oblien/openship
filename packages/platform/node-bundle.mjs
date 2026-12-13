import { createRequire } from "node:module";

// Bun's Node target picks jsonc-parser's UMD entry. Its factory receives
// require as a parameter, so relative imports survive outside the bundle.
// Use the static ESM entry for the standalone SDK, CLI and desktop servers.
const require = createRequire(import.meta.url);
export const jsoncParserPlugin = {
  name: "bundle-jsonc-parser",
  setup(build) {
    build.onResolve({ filter: /^jsonc-parser$/ }, () => ({
      path: require.resolve("jsonc-parser/lib/esm/main.js"),
    }));
  },
};
