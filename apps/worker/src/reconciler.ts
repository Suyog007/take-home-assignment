// The one recovery mechanism, run on worker boot and every RECONCILE_INTERVAL_MS.
// Postgres says what should be happening; this makes Redis agree. It covers a
// restart, a killed worker (lease expires) and a Redis FLUSHALL (jobs gone) the
// same way:
//
//   extracting + lease expired ──► queued (attempts left) / failed (none left)
//   queued + next_attempt_at due ──► enqueue job <id>-r<run>-a<attempt+1>
//                                    (dedupes if the job is still in Redis)
//
// Superseded, extracted and failed extractions are never touched. Safe to run
// on several workers at once: the updates are conditional, enqueues dedupe.
import type { Db } from "@lomi/db";
import type { ExtractionEnqueuer } from "@lomi/queue";
import type { Logger } from "pino";

export interface ReconcileResult {
  expiredRequeued: number;
  expiredFailed: number;
  enqueued: number;
  deferred: number;
}

const LEASE_EXPIRED = "the worker stopped responding during this attempt (lease expired)";

export async function reconcileOnce(deps: { db: Db; enqueuer: ExtractionEnqueuer; log: Logger }, now = new Date()): Promise<ReconcileResult> {
  const { db, enqueuer, log } = deps;

  // Raw SQL: the attempt-vs-max_attempts comparison is column-to-column.
  const requeued = await db.$queryRaw<{ id: string }[]>`
    UPDATE extractions
       SET status = 'queued', attempt_token = NULL, lease_expires_at = NULL, next_attempt_at = ${now},
           last_error = ${LEASE_EXPIRED}, last_error_kind = 'internal', updated_at = ${now}
     WHERE status = 'extracting' AND lease_expires_at < ${now} AND attempt < max_attempts
 RETURNING id`;
  const failed = await db.$queryRaw<{ id: string }[]>`
    UPDATE extractions
       SET status = 'failed', attempt_token = NULL, lease_expires_at = NULL, finished_at = ${now},
           last_error = ${LEASE_EXPIRED}, last_error_kind = 'internal', updated_at = ${now}
     WHERE status = 'extracting' AND lease_expires_at < ${now} AND attempt >= max_attempts
 RETURNING id`;
  for (const { id } of requeued) log.warn({ extractionId: id }, "lease expired; attempt re-queued");
  for (const { id } of failed) log.warn({ extractionId: id }, "lease expired on the last attempt; failed");

  const due = await db.extraction.findMany({
    where: { status: "queued", nextAttemptAt: { lte: now } },
    select: { id: true, run: true, attempt: true },
    orderBy: { nextAttemptAt: "asc" },
    take: 500,
  });
  let enqueued = 0;
  let deferred = 0;
  for (const e of due) {
    const result = await enqueuer.enqueue({ extractionId: e.id, run: e.run, attempt: e.attempt + 1 });
    if (result.ok) enqueued++;
    else deferred++;
  }
  if (deferred > 0) log.warn({ deferred }, "reconciler could not reach Redis; will try again next pass");

  return { expiredRequeued: requeued.length, expiredFailed: failed.length, enqueued, deferred };
}
