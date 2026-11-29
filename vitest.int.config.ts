import { defineConfig } from "vitest/config";
import path from "node:path";

// Integration tests: real Postgres at DATABASE_URL, migrated once, truncated before each file.
export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "."),
    },
  },
  test: {
    environment: "node",
    include: ["tests/int/**/*.test.ts"],
    globalSetup: ["tests/int/global-setup.ts"],
    setupFiles: ["tests/int/truncate.ts"],
    fileParallelism: false,
  },
});
