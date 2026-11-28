// Producer side of the extraction queue, shared by the API (uploads, retry) and
// the worker (backoff re-enqueue, reconciler). Built to fail fast: an upload must
// never wait on Redis. The job row is already `queued` in Postgres before we
// get here, so a failed enqueue only delays the work until the worker's
// reconciler picks it up — it never loses it.
import { EXTRACTION_QUEUE, extractionJobId, type ExtractionJob } from "@lomi/core";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import type { Logger } from "pino";

export type EnqueueResult = { ok: true; jobId: string } | { ok: false; jobId: string; error: string };

export interface ExtractionEnqueuer {
  /** `delayMs`: run no earlier than this (retry backoff). Postgres `next_attempt_at` stays the source of truth. */
  enqueue(job: ExtractionJob, opts?: { delayMs?: number }): Promise<EnqueueResult>;
  isReady(): boolean;
  close(): Promise<void>;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`enqueue timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function createEnqueuer(redisUrl: string, opts: { timeoutMs: number; log: Logger }): ExtractionEnqueuer {
  const connection = new Redis(redisUrl, {
    // Commands issued while disconnected fail immediately instead of buffering.
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 2_000,
    // Keep reconnecting in the background so enqueueing resumes when Redis is back.
    retryStrategy: (times) => Math.min(times * 500, 5_000),
  });

  // The Queue is created only once the connection is first ready: BullMQ's
  // one-time initialization issued against a not-yet-connected client (with the
  // offline queue disabled) fails and stays failed, so every later add would too.
  let queue: Queue | null = null;
  let ready = false;
  connection.on("ready", () => {
    ready = true;
    opts.log.info("redis producer connected");
    if (!queue) {
      queue = new Queue(EXTRACTION_QUEUE, {
        connection,
        skipWaitingForReady: true,
        defaultJobOptions: { attempts: 1, removeOnComplete: true, removeOnFail: true },
      });
      queue.on("error", (err) => opts.log.debug({ err }, "queue error"));
    }
  });
  connection.on("error", (err) => {
    // Log the transition once, not every reconnect attempt.
    if (ready) opts.log.warn({ err }, "redis producer lost connection");
    ready = false;
  });
  connection.on("close", () => {
    ready = false;
  });

  return {
    async enqueue(job, enqueueOpts) {
      const jobId = extractionJobId(job);
      if (!queue || !ready) return { ok: false, jobId, error: "redis not connected" };
      try {
        const delay = Math.max(0, Math.round(enqueueOpts?.delayMs ?? 0));
        await withTimeout(queue.add("extract", job, { jobId, ...(delay > 0 ? { delay } : {}) }), opts.timeoutMs);
        return { ok: true, jobId };
      } catch (err) {
        return { ok: false, jobId, error: err instanceof Error ? err.message : String(err) };
      }
    },
    isReady: () => ready,
    async close() {
      await queue?.close().catch(() => undefined);
      connection.disconnect();
    },
  };
}
