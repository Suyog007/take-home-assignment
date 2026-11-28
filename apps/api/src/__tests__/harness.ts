// Test-only harness: the real app against a real Postgres + Redis.
import { readFileSync } from "node:fs";
import path from "node:path";
import { EXTRACTION_QUEUE } from "@lomi/core";
import { createDb, type Db } from "@lomi/db";
import { TEST_DATABASE_URL } from "@lomi/db/testing";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { pino } from "pino";
import { buildApp, type App } from "../app.js";
import { createEnqueuer, type ExtractionEnqueuer } from "../queue.js";

export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://localhost:56379/15";
/** Nothing listens here: stands in for "Redis is down". */
export const DEAD_REDIS_URL = "redis://127.0.0.1:1";

const fixtures = path.resolve(import.meta.dirname, "../../../../fixtures/documents");
export const fixturePdf = (name: string): Buffer => readFileSync(path.join(fixtures, name));

/** A different-but-valid PDF (distinct SHA-256): the fixture plus a trailing PDF comment. */
export const variantPdf = (name: string, tag: string): Buffer =>
  Buffer.concat([fixturePdf(name), Buffer.from(`\n% variant ${tag}\n`)]);

export interface Harness {
  app: App;
  db: Db;
  enqueuer: ExtractionEnqueuer;
  close(): Promise<void>;
}

export async function createHarness(opts: { redisUrl?: string; maxUploadBytes?: number } = {}): Promise<Harness> {
  const log = pino({ level: "silent" });
  const db = createDb(TEST_DATABASE_URL);
  const enqueuer = createEnqueuer(opts.redisUrl ?? TEST_REDIS_URL, { timeoutMs: 500, log });
  const app = buildApp({ db, enqueuer, log, maxUploadBytes: opts.maxUploadBytes ?? 10 * 1024 * 1024 });
  await app.ready();
  if (!opts.redisUrl || opts.redisUrl === TEST_REDIS_URL) await waitFor(() => enqueuer.isReady(), "redis producer");
  return {
    app,
    db,
    enqueuer,
    async close() {
      await app.close();
      await enqueuer.close();
      await db.$disconnect();
    },
  };
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Inspect what actually landed in Redis. */
export function inspectQueue() {
  const connection = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: null });
  const queue = new Queue(EXTRACTION_QUEUE, { connection });
  return {
    queue,
    flush: () => connection.flushdb(),
    async close() {
      await queue.close();
      connection.disconnect();
    },
  };
}

export interface MultipartFile {
  name?: string;
  fileName: string;
  bytes: Buffer;
  contentType?: string;
}

/** Hand-built multipart body for app.inject(). */
export function multipart(fields: Record<string, string>, files: MultipartFile[] = []) {
  const boundary = `----lomi${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  for (const f of files) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${f.name ?? "file"}"; filename="${f.fileName}"\r\n` +
          `Content-Type: ${f.contentType ?? "application/pdf"}\r\n\r\n`,
      ),
      f.bytes,
      Buffer.from("\r\n"),
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}

export function uploadDocument(app: App, type: string, bytes: Buffer, fileName = "doc.pdf") {
  return app.inject({ method: "POST", url: "/documents", ...multipart({ type }, [{ fileName, bytes }]) });
}

export function uploadVersion(app: App, documentId: string, bytes: Buffer, fileName = "doc.v2.pdf") {
  return app.inject({ method: "POST", url: `/documents/${documentId}/versions`, ...multipart({}, [{ fileName, bytes }]) });
}
