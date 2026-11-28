import { defineConfig } from "vitest/config";

// Own database and Redis db index, derived from whatever base CI/dev provides,
// so turbo can run every package's integration tests in parallel without them
// touching each other.
const db = new URL(process.env.TEST_DATABASE_URL ?? "postgresql://lomi:lomi@localhost:55432/lomi_test");
db.pathname = "/lomi_worker_test";
process.env.TEST_DATABASE_URL = db.toString();

const redis = new URL(process.env.TEST_REDIS_URL ?? "redis://localhost:56379");
redis.pathname = "/14";
process.env.TEST_REDIS_URL = redis.toString();

export default defineConfig({
  test: {
    include: ["src/**/*.int.test.ts"],
    globalSetup: ["src/__tests__/global-setup.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
