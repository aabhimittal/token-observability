import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Several suites share one PostgreSQL database and TRUNCATE it between
    // tests, so they must not run concurrently with each other. The
    // SQLite-only path uses a private in-memory database per test and stays
    // parallel.
    fileParallelism: !process.env.TEST_PG_URL,
  },
});
