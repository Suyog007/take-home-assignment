import { createDb } from "@lomi/db";
import { pino } from "pino";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createEnqueuer } from "@lomi/queue";

const config = loadConfig();
const log = pino({ name: "api", level: config.LOG_LEVEL });
const db = createDb(config.DATABASE_URL);
const enqueuer = createEnqueuer(config.REDIS_URL, { timeoutMs: config.ENQUEUE_TIMEOUT_MS, log });
const app = buildApp({ db, enqueuer, log, maxUploadBytes: config.MAX_UPLOAD_BYTES });

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, "shutting down");
  await app.close(); // stops accepting, finishes in-flight requests
  await enqueuer.close();
  await db.$disconnect();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ host: config.HOST, port: config.PORT });
