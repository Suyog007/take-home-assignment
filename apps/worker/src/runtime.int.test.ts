// The real thing: BullMQ consumer + reconciler + shutdown, against real Redis/Postgres.
import { randomUUID } from "node:crypto";
import path from "node:path";
import { seedFixtures } from "@lomi/db";
import { truncateAll } from "@lomi/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHarness, fake, silent, testConfig, waitFor, type Harness } from "./__tests__/harness.js";
import { createProvider } from "./llm/index.js";
import { startWorker, type WorkerRuntime } from "./runtime.js";

let h: Harness;
const running: WorkerRuntime[] = [];
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await Promise.all(running.splice(0).map((r) => r.stop()));
  await truncateAll(h.db);
  await h.flushRedis();
});
afterAll(async () => {
  await Promise.all(running.splice(0).map((r) => r.stop()));
  await h.close();
});

function start(provider = fake(), overrides: Parameters<typeof testConfig>[0] = {}) {
  const runtime = startWorker({ config: testConfig(overrides), db: h.db, provider, log: silent });
  running.push(runtime);
  return runtime;
}

const statuses = async () =>
  (await h.db.extraction.findMany({ select: { status: true }, orderBy: { id: "asc" } })).map((e) => e.status);
const allExtracted = async () => (await statuses()).every((s) => s === "extracted") && (await statuses()).length > 0;
const fixturesDir = path.resolve(import.meta.dirname, "../../../fixtures");

describe("worker runtime", () => {
  it("boot: the seeded documents (Postgres only, nothing in Redis) all get extracted", async () => {
    await seedFixtures(h.db, fixturesDir, silent);
    start();
    await waitFor(allExtracted, "all seeded documents extracted");
    expect(await h.db.extractedValue.count()).toBe(5 + 5 + 6);
  });

  it("FLUSHALL with jobs queued, then a restart: nothing lost, everything completes, no duplicates", async () => {
    await seedFixtures(h.db, fixturesDir, silent);
    const first = start(fake("normal", 10_000)); // will never finish on its own
    await waitFor(async () => (await statuses()).includes("extracting"), "an attempt to start");
    await h.flushRedis(); // FLUSHALL equivalent for our db
    await first.stop(); // restart: grace (5s) < delay → running attempts released

    start(); // fresh worker, normal speed
    await waitFor(allExtracted, "all extracted after flush + restart", 20_000);
    expect(await h.db.extractedValue.count()).toBe(16);
    // The interrupted attempts are visible in history as interrupted, then succeeded on a later attempt.
    expect(await h.db.extraction.count({ where: { attempt: { gt: 1 } } })).toBeGreaterThan(0);
  });

  it("a killed worker (no shutdown at all): its lease expires and another worker finishes the job", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    // What a SIGKILLed worker leaves behind: claimed, lease about to expire, no one heartbeating.
    await h.db.extraction.update({
      where: { id: doc.extractionId },
      data: { status: "extracting", attempt: 1, attemptToken: randomUUID(), leaseExpiresAt: new Date(Date.now() + 300) },
    });
    start();
    await waitFor(allExtracted, "extraction finished by a new worker");
    expect(await h.db.extraction.findUniqueOrThrow({ where: { id: doc.extractionId } })).toMatchObject({ status: "extracted", attempt: 2 });
  });

  it("graceful shutdown: a running attempt that finishes within the grace period completes", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    const worker = start(fake("normal", 800), { SHUTDOWN_GRACE_MS: "5000" });
    await waitFor(async () => (await statuses()).includes("extracting"), "attempt started");
    await worker.stop();
    expect((await h.db.extraction.findUniqueOrThrow({ where: { id: doc.extractionId } })).status).toBe("extracted");
  });

  it("graceful shutdown: an attempt past the grace period is released — queued again, never stuck in extracting", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    const worker = start(fake("normal", 10_000), { SHUTDOWN_GRACE_MS: "300" });
    await waitFor(async () => (await statuses()).includes("extracting"), "attempt started");
    await worker.stop();
    expect(await h.db.extraction.findUniqueOrThrow({ where: { id: doc.extractionId } })).toMatchObject({
      status: "queued", attempt: 1, attemptToken: null, lastError: expect.stringMatching(/worker shut down/),
    });
  });
});

describe("worker start with a configured provider", () => {
  const failWith = (extractionId: string, kind: "llm_not_configured" | "provider_error") =>
    h.db.extraction.update({ where: { id: extractionId }, data: { status: "failed", attempt: 1, lastError: kind, lastErrorKind: kind } });

  it("auto-retries what failed only because the LLM was not configured; other failures stay failed", async () => {
    const notConfigured = await h.seed("invoice", "invoice-001.pdf");
    const otherFailure = await h.seed("lease", "lease-excerpt-001.pdf");
    await failWith(notConfigured.extractionId, "llm_not_configured");
    await failWith(otherFailure.extractionId, "provider_error");

    start();
    await waitFor(async () => (await h.db.extraction.findUniqueOrThrow({ where: { id: notConfigured.extractionId } })).status === "extracted", "auto-retried extraction");
    expect(await h.db.extraction.findUniqueOrThrow({ where: { id: notConfigured.extractionId } })).toMatchObject({ run: 2, attempt: 1 });
    expect(await h.db.extraction.findUniqueOrThrow({ where: { id: otherFailure.extractionId } })).toMatchObject({ status: "failed", run: 1 });
  });

  it("does nothing while the provider is still not configured", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    await failWith(doc.extractionId, "llm_not_configured");
    start(createProvider(testConfig({ LLM_PROVIDER: "fireworks", FIREWORKS_API_KEY: "" })));
    await new Promise((r) => setTimeout(r, 1_000));
    expect(await h.db.extraction.findUniqueOrThrow({ where: { id: doc.extractionId } })).toMatchObject({ status: "failed", run: 1 });
  });
});
