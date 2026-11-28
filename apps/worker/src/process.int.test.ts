import { addDocumentVersion, LLM_CALL_HISTORY_ORDER, retryCurrentExtraction } from "@lomi/db";
import { truncateAll } from "@lomi/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { blankPdf } from "./__tests__/pdfs.js";
import { createHarness, fake, fixturePdf, job, never, waitFor, type Harness } from "./__tests__/harness.js";
import { createProvider, LLM_NOT_CONFIGURED_MESSAGE } from "./llm/index.js";
import { processJob } from "./process.js";
import { testConfig } from "./__tests__/harness.js";

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await truncateAll(h.db);
  await h.flushRedis();
});
afterAll(() => h.close());

const extraction = (id: string) => h.db.extraction.findUniqueOrThrow({ where: { id } });
const valuesOf = (versionId: string) =>
  h.db.extractedValue.findMany({ where: { versionId }, include: { reviews: { orderBy: { createdAt: "desc" } } }, orderBy: { fieldName: "asc" } });
const byField = async (versionId: string) => Object.fromEntries((await valuesOf(versionId)).map((v) => [v.fieldName, v]));

describe("a successful attempt", () => {
  it("parses once, calls the LLM, verifies evidence and commits values + status together", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    expect(await processJob(h.deps(), job(doc.extractionId), never)).toBe("extracted");

    expect(await extraction(doc.extractionId)).toMatchObject({
      status: "extracted", run: 1, attempt: 1, attemptToken: null, leaseExpiresAt: null,
      provider: "fake", model: "fake-extractor-1", promptVersion: "extract-v1",
    });
    const version = await h.db.documentVersion.findUniqueOrThrow({ where: { id: doc.versionId } });
    expect(version).toMatchObject({ parserName: "unpdf", parserVersion: "2.2.2" });
    expect(version.parsedText).toContain("Invoice Number: INV-2025-0847");

    const values = await byField(doc.versionId);
    expect(Object.keys(values)).toHaveLength(5);
    expect(values.total_amount).toMatchObject({ normalizedValue: "5230.29", currency: "USD", evidence: "Total Due: $5,230.29", carryOverResult: "no_previous" });
    expect(version.parsedText?.slice(values.total_amount!.evidenceStart!, values.total_amount!.evidenceEnd!)).toBe("Total Due: $5,230.29");

    const calls = await h.db.llmCall.findMany({ where: { extractionId: doc.extractionId } });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ run: 1, attempt: 1, provider: "fake", isFallback: false, promptVersion: "extract-v1", error: null });
    expect(calls[0]?.rawResponse).toContain("INV-2025-0847");
    expect(JSON.stringify(calls[0]?.request)).toContain("<<<DOCUMENT_TEXT_START>>>");
  });

  it("market report: the missing median income is stored as a gap; a hallucinated one too", async () => {
    const doc = await h.seed("market_report", "market-report-excerpt-001.pdf");
    await processJob(h.deps(fake("hallucinate")), job(doc.extractionId), never);
    const values = await byField(doc.versionId);
    expect(values.median_household_income).toMatchObject({
      gapReason: 'evidence rejected: quoted "Median household income in the submarket was $78,400" not found in text',
      rawValue: null, evidence: null,
    });
    expect(values.vacancy_rate).toMatchObject({ normalizedValue: "4.2" });
  });
});

describe("no duplicate values, however the second run happens", () => {
  it("the same job delivered twice: second is dropped", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    expect(await processJob(h.deps(), job(doc.extractionId), never)).toBe("extracted");
    expect(await processJob(h.deps(), job(doc.extractionId), never)).toBe("skipped");
    expect(await h.db.extractedValue.count()).toBe(5);
    expect(await h.db.llmCall.count()).toBe(1);
  });

  it("the same job on two workers at once: exactly one runs", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    const outcomes = await Promise.all([processJob(h.deps(), job(doc.extractionId), never), processJob(h.deps(), job(doc.extractionId), never)]);
    expect(outcomes.sort()).toEqual(["extracted", "skipped"]);
    expect(await h.db.extractedValue.count()).toBe(5);
  });

  it("stale jobs (old run or attempt), superseded and not-yet-due extractions are dropped", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    expect(await processJob(h.deps(), job(doc.extractionId, 1, 2), never)).toBe("skipped"); // attempt 2 isn't next
    expect(await processJob(h.deps(), job(doc.extractionId, 2, 1), never)).toBe("skipped"); // no run 2
    await h.db.extraction.update({ where: { id: doc.extractionId }, data: { nextAttemptAt: new Date(Date.now() + 60_000) } });
    expect(await processJob(h.deps(), job(doc.extractionId), never)).toBe("skipped"); // backoff not over
    await h.db.extraction.update({ where: { id: doc.extractionId }, data: { status: "superseded", nextAttemptAt: new Date() } });
    expect(await processJob(h.deps(), job(doc.extractionId), never)).toBe("skipped");
    expect(await h.db.extractedValue.count()).toBe(0);
  });

  it("a worker that lost its lease can't commit: nothing it extracted is saved", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    const running = processJob(h.deps(fake("normal", 600)), job(doc.extractionId), never);
    await waitFor(async () => (await extraction(doc.extractionId)).status === "extracting", "claim");
    // Someone else took the attempt over (what reconciler + a new claim do after a lease expiry).
    await h.db.extraction.update({ where: { id: doc.extractionId }, data: { attemptToken: "00000000-0000-4000-8000-000000000000" } });
    expect(await running).toBe("lost_ownership");
    expect(await h.db.extractedValue.count()).toBe(0);
    expect((await extraction(doc.extractionId)).status).toBe("extracting"); // untouched: the new owner's
  });

  it("heartbeats keep a slow-but-alive attempt's lease from expiring", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    const deps = h.deps(fake("normal", 1500), { LEASE_MS: "2500", HEARTBEAT_MS: "200", LLM_TIMEOUT_MS: "2000" });
    const running = processJob(deps, job(doc.extractionId), never);
    await waitFor(async () => (await extraction(doc.extractionId)).status === "extracting", "claim");
    const firstLease = (await extraction(doc.extractionId)).leaseExpiresAt!;
    await new Promise((r) => setTimeout(r, 700));
    expect((await extraction(doc.extractionId)).leaseExpiresAt!.getTime()).toBeGreaterThan(firstLease.getTime());
    expect(await running).toBe("extracted");
  });
});

describe("re-extraction: carry-over in the commit transaction", () => {
  async function reviewedInvoiceV1() {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    await processJob(h.deps(), job(doc.extractionId), never);
    const values = await byField(doc.versionId);
    const reviews: Record<string, string> = {};
    for (const [field, v] of Object.entries(values)) {
      const r =
        field === "vendor_name"
          ? await h.db.review.create({ data: { valueId: v.id, decision: "corrected", correctedValue: "Meridian Office Supplies LLC", note: "use proper case", reviewer: "ana" } })
          : await h.db.review.create({ data: { valueId: v.id, decision: "approved", reviewer: "ana" } });
      reviews[field] = r.id;
    }
    return { doc, values, reviews };
  }

  it("invoice v2 leaves exactly due_date and total_amount for re-review; the rest keep their reviews", async () => {
    const { doc, values: v1, reviews } = await reviewedInvoiceV1();
    const v2 = await addDocumentVersion(h.db, { documentId: doc.documentId, fileName: "invoice-001.v2.pdf", fileBytes: fixturePdf("invoice-001.v2.pdf") });
    if (v2.status !== "created") throw new Error(v2.status);
    expect(await processJob(h.deps(), job(v2.extractionId), never)).toBe("extracted");

    const values = await byField(v2.versionId);
    const pending = Object.entries(values).filter(([, v]) => v.reviews.length === 0).map(([f]) => f).sort();
    expect(pending).toEqual(["due_date", "total_amount"]);
    expect(values.due_date).toMatchObject({ carryOverResult: "evidence_changed", previousValueId: v1.due_date!.id, normalizedValue: "2025-11-13" });
    expect(values.total_amount).toMatchObject({ carryOverResult: "evidence_changed", previousValueId: v1.total_amount!.id, normalizedValue: "6126.45" });

    for (const field of ["invoice_number", "issue_date", "vendor_name"]) {
      expect(values[field]).toMatchObject({ carryOverResult: "carried_over", previousValueId: v1[field]!.id });
      expect(values[field]!.reviews).toHaveLength(1);
      expect(values[field]!.reviews[0]).toMatchObject({ origin: "carried_over", carriedFromReviewId: reviews[field], reviewer: "ana" });
    }
    // A carried correction keeps its corrected value and note.
    expect(values.vendor_name!.reviews[0]).toMatchObject({ decision: "corrected", correctedValue: "Meridian Office Supplies LLC", note: "use proper case" });
    // v1 untouched.
    expect((await valuesOf(doc.versionId)).every((v) => v.reviews.length === 1 && v.reviews[0]!.origin === "human")).toBe(true);
  });

  it("a review made on v1 while v2 is extracting is carried over (not lost)", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    await processJob(h.deps(), job(doc.extractionId), never);
    const v1 = await byField(doc.versionId);
    const v2 = await addDocumentVersion(h.db, { documentId: doc.documentId, fileName: "v2.pdf", fileBytes: fixturePdf("invoice-001.v2.pdf") });
    if (v2.status !== "created") throw new Error(v2.status);

    const running = processJob(h.deps(fake("normal", 400)), job(v2.extractionId), never);
    await waitFor(async () => (await extraction(v2.extractionId)).status === "extracting", "v2 claim");
    const lateReview = await h.db.review.create({ data: { valueId: v1.invoice_number!.id, decision: "approved", reviewer: "ben" } });
    expect(await running).toBe("extracted");

    const values = await byField(v2.versionId);
    expect(values.invoice_number!.reviews[0]).toMatchObject({ origin: "carried_over", carriedFromReviewId: lateReview.id });
  });

  it("v2 with nothing extracted before it compares against nothing (all new)", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf"); // v1 never extracted
    const v2 = await addDocumentVersion(h.db, { documentId: doc.documentId, fileName: "v2.pdf", fileBytes: fixturePdf("invoice-001.v2.pdf") });
    if (v2.status !== "created") throw new Error(v2.status);
    await processJob(h.deps(), job(v2.extractionId), never);
    expect((await valuesOf(v2.versionId)).every((v) => v.carryOverResult === "no_previous")).toBe(true);
  });
});

describe("a failure is a state, not an exception", () => {
  it("provider errors: retried with backoff, then failed with the error stored; every call recorded in order (primary twice per attempt)", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    const deps = h.deps(fake("provider_error"), { BACKOFF_BASE_MS: "50" });

    expect(await processJob(deps, job(doc.extractionId, 1, 1), never)).toBe("will_retry");
    const afterFirst = await extraction(doc.extractionId);
    expect(afterFirst).toMatchObject({
      status: "queued",
      attempt: 1,
      lastErrorKind: "provider_error",
      lastError: "fake provider: 503 Service Unavailable (tried: fake-extractor-1, fake-extractor-1)",
    });
    expect(afterFirst.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() - 10);
    expect(await h.queue.getJob(`${doc.extractionId}-r1-a2`)).toBeDefined(); // delayed retry job

    await new Promise((r) => setTimeout(r, 60));
    expect(await processJob(deps, job(doc.extractionId, 1, 2), never)).toBe("will_retry");
    await new Promise((r) => setTimeout(r, 110));
    expect(await processJob(deps, job(doc.extractionId, 1, 3), never)).toBe("failed");

    expect(await extraction(doc.extractionId)).toMatchObject({ status: "failed", attempt: 3, lastErrorKind: "provider_error", attemptToken: null, finishedAt: expect.any(Date) });
    const calls = await h.db.llmCall.findMany({ where: { extractionId: doc.extractionId }, orderBy: [...LLM_CALL_HISTORY_ORDER] });
    expect(calls.map((c) => [c.run, c.attempt, c.errorKind])).toEqual([
      [1, 1, "provider_error"],
      [1, 1, "provider_error"],
      [1, 2, "provider_error"],
      [1, 2, "provider_error"],
      [1, 3, "provider_error"],
      [1, 3, "provider_error"],
    ]);
  });

  it("an invalid response (not JSON) is retried, with the raw response kept for debugging", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    expect(await processJob(h.deps(fake("invalid_json")), job(doc.extractionId), never)).toBe("will_retry");
    expect(await extraction(doc.extractionId)).toMatchObject({ lastErrorKind: "invalid_response", lastError: "the model's response is not valid JSON" });
    const [call] = await h.db.llmCall.findMany({ where: { extractionId: doc.extractionId } });
    expect(call).toMatchObject({ errorKind: "invalid_response", rawResponse: expect.stringContaining("Sure! Here are the fields") });
  });

  it("a failed attempt records the provider too, so a fake-provider failure is labelled FAKE", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    const deps = h.deps(fake("invalid_json"));
    await h.db.extraction.update({ where: { id: doc.extractionId }, data: { maxAttempts: 1 } });
    expect(await processJob(deps, job(doc.extractionId), never)).toBe("failed");
    expect(await extraction(doc.extractionId)).toMatchObject({ status: "failed", provider: "fake", lastErrorKind: "invalid_response" });
  });

  it("a corrupt PDF fails at once (parse_error, deterministic — no pointless retries, no LLM call)", async () => {
    const doc = await h.seed("invoice", Buffer.from("%PDF-1.7\nnot really a pdf"));
    expect(await processJob(h.deps(), job(doc.extractionId), never)).toBe("failed");
    expect(await extraction(doc.extractionId)).toMatchObject({ status: "failed", attempt: 1, lastErrorKind: "parse_error" });
    expect(await h.db.llmCall.count()).toBe(0);
  });

  it("a PDF with no text fails at once (no_text)", async () => {
    const doc = await h.seed("invoice", blankPdf());
    expect(await processJob(h.deps(), job(doc.extractionId), never)).toBe("failed");
    expect(await extraction(doc.extractionId)).toMatchObject({ status: "failed", lastErrorKind: "no_text", lastError: expect.stringMatching(/no extractable text/) });
  });

  it("no API key: failed with the clear 'LLM not configured' message; Retry works once a provider is configured", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    const unconfigured = createProvider(testConfig({ LLM_PROVIDER: "fireworks", FIREWORKS_API_KEY: "" }));
    expect(await processJob(h.deps(unconfigured), job(doc.extractionId), never)).toBe("failed");
    expect(await extraction(doc.extractionId)).toMatchObject({ status: "failed", attempt: 1, lastErrorKind: "llm_not_configured", lastError: LLM_NOT_CONFIGURED_MESSAGE });
    expect(LLM_NOT_CONFIGURED_MESSAGE).toMatch(/^LLM not configured: set FIREWORKS_API_KEY in \.env/);

    // "Click Retry" after configuring: a new run with fresh attempts.
    const retried = await retryCurrentExtraction(h.db, doc.documentId);
    expect(retried).toMatchObject({ status: "restarted", run: 2 });
    expect(await processJob(h.deps(), job(doc.extractionId, 2, 1), never)).toBe("extracted");
    expect(await extraction(doc.extractionId)).toMatchObject({ status: "extracted", run: 2, attempt: 1, lastError: null });
  });
});
