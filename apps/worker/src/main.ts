import { createDb } from "@lomi/db";
import { pino } from "pino";
import { loadConfig } from "./config.js";
import { createProvider } from "./llm/index.js";
import { startWorker } from "./runtime.js";

const config = loadConfig();
const log = pino({ name: "worker", level: config.LOG_LEVEL });
const db = createDb(config.DATABASE_URL);
const provider = createProvider(config);
if (provider.notConfiguredReason) log.warn({ reason: provider.notConfiguredReason }, "LLM provider not configured; extractions will fail visibly");
if (provider.name === "fake") log.warn({ delayMs: config.FAKE_LLM_DELAY_MS, mode: config.FAKE_LLM_MODE }, "using the FAKE LLM provider");

const runtime = startWorker({ config, db, provider, log });
log.info({ provider: provider.name, concurrency: config.WORKER_CONCURRENCY }, "worker started");

const onSignal = (signal: string) => {
  log.info({ signal }, "signal received");
  void runtime
    .stop()
    .then(() => db.$disconnect())
    .then(() => process.exit(0));
};
process.on("SIGTERM", () => onSignal("SIGTERM"));
process.on("SIGINT", () => onSignal("SIGINT"));
