// One-shot entrypoint run by the compose `migrate` service after `prisma migrate deploy`.
import path from "node:path";
import { pino } from "pino";
import { createDb, databaseUrlFromEnv } from "./client.js";
import { seedFixtures } from "./seed.js";

const log = pino({ name: "seed" });
const fixturesDir =
  process.env.FIXTURES_DIR ?? path.resolve(import.meta.dirname, "../../../fixtures");

const db = createDb(databaseUrlFromEnv());
try {
  const outcomes = await seedFixtures(db, fixturesDir, log);
  log.info({ outcomes }, "seed complete");
} catch (err) {
  log.error({ err }, "seed failed");
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
