// Integration-test helpers, shared with api/worker tests via "@lomi/db/testing".
// Tests run against a real, freshly migrated Postgres database — never a mock.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import pg from "pg";
import type { Db } from "../client.js";

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgresql://lomi:lomi@localhost:55432/lomi_test";

const dbPackageRoot = path.resolve(import.meta.dirname, "../..");

/** Drop and recreate the test database, then apply the real migrations. */
export async function recreateTestDatabase(url: string = TEST_DATABASE_URL): Promise<void> {
  const target = new URL(url);
  const dbName = target.pathname.slice(1);
  if (!/^[a-z0-9_]+_test$/.test(dbName)) {
    throw new Error(`refusing to recreate "${dbName}": test database names must end in _test`);
  }

  const admin = new URL(url);
  admin.pathname = "/postgres";
  const client = new pg.Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await client.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await client.end();
  }

  const prismaBin = createRequire(import.meta.url).resolve("prisma/build/index.js");
  execFileSync(process.execPath, [prismaBin, "migrate", "deploy"], {
    cwd: dbPackageRoot,
    env: { ...process.env, DATABASE_URL: url },
    stdio: "pipe",
  });
}

/** Empty every application table (keeps the migration history). */
export async function truncateAll(db: Db): Promise<void> {
  await db.$executeRawUnsafe(
    `TRUNCATE "reviews", "extracted_values", "llm_calls", "extractions", "document_versions", "documents" CASCADE`,
  );
}
