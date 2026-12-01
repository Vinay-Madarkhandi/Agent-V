import { defineConfig } from "vitest/config";

// Node-only test project for the Supervisor package. Run from the repo root:
//   npx vitest run --config supervisor/vitest.config.ts
// Integration scenarios that need a real Agent Server run only with SUPERVISOR_IT=1.
export default defineConfig({
  test: {
    root: new URL(".", import.meta.url).pathname,
    include: ["test/**/*.test.ts"],
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 120_000,
    globalSetup: ["test/support/global-setup.ts"],
    pool: "forks",
    fileParallelism: false,
  },
});
