import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Some engine modules load the repository singleton during import.
    env: { BETTER_AUTH_SECRET: crypto.randomUUID() },
  },
});
