import type { RetryAcceptedDto, UploadAcceptedDto } from "@lomi/core";
import { truncateAll } from "@lomi/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHarness, fixturePdf, inspectQueue, uploadDocument, uploadVersion, type Harness } from "./__tests__/harness.js";

let h: Harness;
const redis = inspectQueue();

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await truncateAll(h.db);
  await redis.flush();
});
afterAll(async () => {
  await h.close();
  await redis.close();
});

const fail = (db: Harness["db"], id: string) =>
  db.extraction.update({ where: { id }, data: { status: "failed", attempt: 3, lastError: "fake provider: 503", lastErrorKind: "provider_error", finishedAt: new Date() } });

describe("POST /documents/:id/retry", () => {
  it("a failed extraction restarts as a new run with fresh attempts (202), and is enqueued", async () => {
    const up = (await uploadDocument(h.app, "invoice", fixturePdf("invoice-001.pdf"))).json<UploadAcceptedDto>();
    await fail(h.db, up.extractionId);
    await h.db.llmCall.create({ data: { extractionId: up.extractionId, run: 1, attempt: 3, provider: "fake", model: "m", promptVersion: "p", request: {}, error: "503" } });

    const res = await h.app.inject({ method: "POST", url: `/documents/${up.documentId}/retry` });
    expect(res.statusCode).toBe(202);
    expect(res.json<RetryAcceptedDto>()).toMatchObject({ extractionId: up.extractionId, run: 2, status: "queued", queue: "enqueued" });

    const e = await h.db.extraction.findUniqueOrThrow({ where: { id: up.extractionId } });
    expect(e).toMatchObject({ status: "queued", run: 2, attempt: 0, lastError: null, lastErrorKind: null, finishedAt: null });
    expect(await redis.queue.getJob(`${up.extractionId}-r2-a1`)).toBeDefined();
    // Earlier run's calls stay as history.
    expect(await h.db.llmCall.count({ where: { extractionId: up.extractionId, run: 1 } })).toBe(1);
  });

  it.each(["queued", "extracted"] as const)("409 when the current extraction is %s (an extracted version is never re-extracted)", async (status) => {
    const up = (await uploadDocument(h.app, "invoice", fixturePdf("invoice-001.pdf"))).json<UploadAcceptedDto>();
    if (status === "extracted") await h.db.extraction.update({ where: { id: up.extractionId }, data: { status, attempt: 1 } });
    const res = await h.app.inject({ method: "POST", url: `/documents/${up.documentId}/retry` });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: "not_retryable", details: { extractionStatus: status } } });
  });

  it("retries the current version only: a failed older version is history", async () => {
    const up = (await uploadDocument(h.app, "invoice", fixturePdf("invoice-001.pdf"))).json<UploadAcceptedDto>();
    await fail(h.db, up.extractionId);
    await uploadVersion(h.app, up.documentId, fixturePdf("invoice-001.v2.pdf"));
    const res = await h.app.inject({ method: "POST", url: `/documents/${up.documentId}/retry` });
    expect(res.statusCode).toBe(409); // v2 is queued
    expect(await h.db.extraction.findUnique({ where: { id: up.extractionId }, select: { status: true } })).toEqual({ status: "failed" });
  });

  it("two retries at once: exactly one new run", async () => {
    const up = (await uploadDocument(h.app, "invoice", fixturePdf("invoice-001.pdf"))).json<UploadAcceptedDto>();
    await fail(h.db, up.extractionId);
    const results = await Promise.all([1, 2].map(() => h.app.inject({ method: "POST", url: `/documents/${up.documentId}/retry` })));
    expect(results.map((r) => r.statusCode).sort()).toEqual([202, 409]);
    expect(await h.db.extraction.findUnique({ where: { id: up.extractionId }, select: { run: true } })).toEqual({ run: 2 });
  });

  it("404 for an unknown document", async () => {
    expect((await h.app.inject({ method: "POST", url: "/documents/doc-nope/retry" })).statusCode).toBe(404);
  });
});
