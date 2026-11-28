import { randomUUID } from "node:crypto";
import { truncateAll } from "@lomi/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHarness, silent, type Harness } from "./__tests__/harness.js";
import { reconcileOnce } from "./reconciler.js";

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await truncateAll(h.db);
  await h.flushRedis();
});
afterAll(() => h.close());

const reconcile = () => reconcileOnce({ db: h.db, enqueuer: h.enqueuer, log: silent });
const jobIds = async () => (await h.queue.getJobs(["waiting", "delayed", "active"])).map((j) => j.id).sort();

const extracting = (attempt: number, leaseOffsetMs: number) => ({
  status: "extracting" as const,
  attempt,
  attemptToken: randomUUID(),
  leaseExpiresAt: new Date(Date.now() + leaseOffsetMs),
});

describe("reconcileOnce", () => {
  it("re-enqueues a queued extraction whose job is gone (e.g. after FLUSHALL)", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    expect(await jobIds()).toEqual([]); // seeded straight into Postgres; Redis knows nothing
    expect(await reconcile()).toMatchObject({ enqueued: 1 });
    expect(await jobIds()).toEqual([`${doc.extractionId}-r1-a1`]);
  });

  it("is idempotent: repeated passes don't duplicate jobs", async () => {
    await h.seed("invoice", "invoice-001.pdf");
    await reconcile();
    await reconcile();
    expect(await jobIds()).toHaveLength(1);
  });

  it("respects next_attempt_at (backoff) — not enqueued before it's due", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    await h.db.extraction.update({ where: { id: doc.extractionId }, data: { attempt: 1, nextAttemptAt: new Date(Date.now() + 60_000) } });
    expect(await reconcile()).toMatchObject({ enqueued: 0 });
    await h.db.extraction.update({ where: { id: doc.extractionId }, data: { nextAttemptAt: new Date(Date.now() - 1) } });
    expect(await reconcile()).toMatchObject({ enqueued: 1 });
    expect(await jobIds()).toEqual([`${doc.extractionId}-r1-a2`]);
  });

  it("never touches superseded, extracted or failed extractions", async () => {
    for (const status of ["superseded", "extracted", "failed"] as const) {
      const doc = await h.seed("invoice", Buffer.from(`%PDF-1.4 ${status}`));
      await h.db.extraction.update({ where: { id: doc.extractionId }, data: { status, attempt: 1, lastError: "x", nextAttemptAt: new Date(0) } });
    }
    expect(await reconcile()).toEqual({ expiredRequeued: 0, expiredFailed: 0, enqueued: 0, deferred: 0 });
    expect(await jobIds()).toEqual([]);
  });

  it("an expired lease (worker died) goes back to queued with the reason, and the next attempt is enqueued", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    await h.db.extraction.update({ where: { id: doc.extractionId }, data: extracting(1, -1_000) });
    expect(await reconcile()).toMatchObject({ expiredRequeued: 1, enqueued: 1 });
    expect(await h.db.extraction.findUniqueOrThrow({ where: { id: doc.extractionId } })).toMatchObject({
      status: "queued", attempt: 1, attemptToken: null, leaseExpiresAt: null, lastErrorKind: "internal",
      lastError: expect.stringMatching(/lease expired/),
    });
    expect(await jobIds()).toEqual([`${doc.extractionId}-r1-a2`]);
  });

  it("an expired lease on the last attempt fails visibly (retryable by the user)", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    await h.db.extraction.update({ where: { id: doc.extractionId }, data: extracting(3, -1_000) });
    expect(await reconcile()).toMatchObject({ expiredFailed: 1, enqueued: 0 });
    expect(await h.db.extraction.findUniqueOrThrow({ where: { id: doc.extractionId } })).toMatchObject({ status: "failed", finishedAt: expect.any(Date) });
  });

  it("a live lease is left alone", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    const live = extracting(1, 60_000);
    await h.db.extraction.update({ where: { id: doc.extractionId }, data: live });
    expect(await reconcile()).toEqual({ expiredRequeued: 0, expiredFailed: 0, enqueued: 0, deferred: 0 });
    expect(await h.db.extraction.findUniqueOrThrow({ where: { id: doc.extractionId } })).toMatchObject({ status: "extracting", attemptToken: live.attemptToken });
  });

  it("works off Postgres when Redis is unreachable: state is fixed, enqueue deferred to the next pass", async () => {
    const { createEnqueuer } = await import("@lomi/queue");
    const dead = createEnqueuer("redis://127.0.0.1:1", { timeoutMs: 200, log: silent });
    try {
      const doc = await h.seed("invoice", "invoice-001.pdf");
      await h.db.extraction.update({ where: { id: doc.extractionId }, data: extracting(1, -1_000) });
      expect(await reconcileOnce({ db: h.db, enqueuer: dead, log: silent })).toMatchObject({ expiredRequeued: 1, enqueued: 0, deferred: 1 });
      expect((await h.db.extraction.findUniqueOrThrow({ where: { id: doc.extractionId } })).status).toBe("queued");
    } finally {
      await dead.close();
    }
  });
});
