// Wires the BullMQ consumer, the reconciler and graceful shutdown together.
import { EXTRACTION_QUEUE, extractionJobSchema } from "@lomi/core";
import { retryNotConfiguredExtractions, type Db } from "@lomi/db";
import { createEnqueuer, type ExtractionEnqueuer } from "@lomi/queue";
import { Worker } from "bullmq";
import { Redis } from "ioredis";
import type { Logger } from "pino";
import type { WorkerConfig } from "./config.js";
import type { LlmProvider } from "./llm/index.js";
import { processJob } from "./process.js";
import { reconcileOnce } from "./reconciler.js";

export interface WorkerRuntime {
  enqueuer: ExtractionEnqueuer;
  reconcileNow(): Promise<void>;
  /** Graceful: stop taking jobs, let running attempts finish for up to SHUTDOWN_GRACE_MS, then release them. */
  stop(): Promise<void>;
}

export function startWorker(deps: { config: WorkerConfig; db: Db; provider: LlmProvider; log: Logger }): WorkerRuntime {
  const { config, db, provider, log } = deps;
  const enqueuer = createEnqueuer(config.REDIS_URL, { timeoutMs: config.ENQUEUE_TIMEOUT_MS, log });
  const shutdown = new AbortController();

  // Workers block on Redis; BullMQ requires maxRetriesPerRequest: null for them.
  const consumerConnection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null, retryStrategy: (n) => Math.min(n * 500, 5_000) });
  consumerConnection.on("error", (err) => log.debug({ err }, "redis consumer connection error"));

  const worker = new Worker(
    EXTRACTION_QUEUE,
    async (job) => {
      const parsed = extractionJobSchema.safeParse(job.data);
      if (!parsed.success) {
        log.error({ jobId: job.id, data: job.data as unknown }, "malformed job payload; dropped");
        return "malformed";
      }
      return processJob({ db, provider, enqueuer, config, log }, parsed.data, shutdown.signal);
    },
    { connection: consumerConnection, concurrency: config.WORKER_CONCURRENCY },
  );
  worker.on("error", (err) => log.warn({ err }, "worker error"));

  let reconciling: Promise<void> | null = null;
  const reconcileNow = () => {
    reconciling ??= reconcileOnce({ db, enqueuer, log })
      .then((r) => {
        if (r.expiredRequeued || r.expiredFailed || r.enqueued || r.deferred) log.info(r, "reconciled");
      })
      .catch((err: unknown) => log.error({ err }, "reconcile failed"))
      .finally(() => {
        reconciling = null;
      });
    return reconciling;
  };
  // A provider that is configured now can run what failed only for lack of one.
  // Other failures keep waiting for a manual Retry.
  const autoRetryNotConfigured = async () => {
    if (provider.notConfiguredReason) return;
    try {
      for (const r of await retryNotConfiguredExtractions(db)) {
        log.info(
          { extractionId: r.extractionId, documentId: r.documentId, versionNumber: r.versionNumber, run: r.run },
          "LLM provider is configured now; auto-retrying an extraction that failed only because it was not configured",
        );
      }
    } catch (err) {
      log.error({ err }, "auto-retry of not-configured extractions failed");
    }
  };

  // On boot: auto-retry, then (after the producer has had a moment to connect) the first reconcile pass enqueues.
  const boot = setTimeout(() => {
    void autoRetryNotConfigured().then(reconcileNow);
  }, 500);
  const interval = setInterval(() => void reconcileNow(), config.RECONCILE_INTERVAL_MS);

  let stopping: Promise<void> | null = null;
  const stop = () => {
    stopping ??= (async () => {
      log.info({ graceMs: config.SHUTDOWN_GRACE_MS }, "shutting down: no new jobs, waiting for running attempts");
      clearTimeout(boot);
      clearInterval(interval);
      const closed = worker.close(); // stops fetching, resolves when active jobs finish
      const grace = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), config.SHUTDOWN_GRACE_MS).unref());
      if ((await Promise.race([closed.then(() => "done" as const), grace])) === "timeout") {
        log.warn("grace period over; releasing running attempts");
        shutdown.abort(new Error("shutdown"));
        await closed;
      }
      await reconciling;
      await enqueuer.close();
      consumerConnection.disconnect();
      log.info("worker stopped");
    })();
    return stopping;
  };

  return { enqueuer, reconcileNow, stop };
}
