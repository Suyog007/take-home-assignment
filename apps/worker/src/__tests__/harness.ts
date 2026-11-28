// Test-only harness: real Postgres + Redis, fake LLM.
import { readFileSync } from "node:fs";
import path from "node:path";
import { EXTRACTION_QUEUE, type DocumentType } from "@lomi/core";
import { createDb, createDocumentWithFirstVersion, type Db } from "@lomi/db";
import { TEST_DATABASE_URL } from "@lomi/db/testing";
import { createEnqueuer, type ExtractionEnqueuer } from "@lomi/queue";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { pino } from "pino";
import { loadConfig, type WorkerConfig } from "../config.js";
import { createFakeProvider, type FakeMode } from "../llm/fake.js";
import type { LlmProvider } from "../llm/index.js";
import type { ProcessDeps } from "../process.js";

export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://localhost:56379/14";
export const silent = pino({ level: "silent" });

const root = path.resolve(import.meta.dirname, "../../../..");
export const fixturePdf = (name: string): Buffer => readFileSync(path.join(root, "fixtures/documents", name));

/** Fast timings for tests; still valid (lease > LLM timeout, heartbeat ≤ lease/3). */
export function testConfig(overrides: Partial<Record<keyof WorkerConfig, string>> = {}): WorkerConfig {
  return loadConfig({
    DATABASE_URL: TEST_DATABASE_URL,
    REDIS_URL: TEST_REDIS_URL,
    LOG_LEVEL: "silent",
    LLM_PROVIDER: "fake",
    LLM_TIMEOUT_MS: "2000",
    LEASE_MS: "3000",
    HEARTBEAT_MS: "200",
    RECONCILE_INTERVAL_MS: "200",
    BACKOFF_BASE_MS: "0",
    LLM_RETRY_DELAY_MS: "0",
    SHUTDOWN_GRACE_MS: "5000",
    ...overrides,
  });
}

export const fake = (mode: FakeMode = "normal", delayMs = 0): LlmProvider => createFakeProvider({ mode, delayMs });

export async function waitFor<T>(check: () => Promise<T | null | undefined | false>, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

export interface Harness {
  db: Db;
  enqueuer: ExtractionEnqueuer;
  queue: Queue;
  flushRedis(): Promise<unknown>;
  deps(provider?: LlmProvider, overrides?: Partial<Record<keyof WorkerConfig, string>>): ProcessDeps;
  seed(type: DocumentType, file: string | Buffer): Promise<{ documentId: string; versionId: string; extractionId: string }>;
  close(): Promise<void>;
}

export async function createHarness(): Promise<Harness> {
  const db = createDb(TEST_DATABASE_URL);
  const enqueuer = createEnqueuer(TEST_REDIS_URL, { timeoutMs: 1000, log: silent });
  const connection = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: null });
  const queue = new Queue(EXTRACTION_QUEUE, { connection });
  await waitFor(() => Promise.resolve(enqueuer.isReady()), "redis producer");
  return {
    db,
    enqueuer,
    queue,
    flushRedis: () => connection.flushdb(),
    deps: (provider = fake(), overrides = {}) => ({ db, enqueuer, provider, config: testConfig(overrides), log: silent }),
    seed: (type, file) =>
      createDocumentWithFirstVersion(db, {
        type,
        title: typeof file === "string" ? file : "doc",
        fileName: typeof file === "string" ? file : "doc.pdf",
        fileBytes: typeof file === "string" ? fixturePdf(file) : file,
      }),
    async close() {
      await queue.close();
      connection.disconnect();
      await enqueuer.close();
      await db.$disconnect();
    },
  };
}

export const job = (extractionId: string, run = 1, attempt = 1) => ({ extractionId, run, attempt });
export const never: AbortSignal = new AbortController().signal;
