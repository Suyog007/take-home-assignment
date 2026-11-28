import type { DocumentDetailDto, ProgressDto, ReviewAcceptedDto, ReviewRequestDto, UploadAcceptedDto } from "@lomi/core";
import { truncateAll } from "@lomi/db/testing";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHarness, fixturePdf, INVOICE_FIELDS, inspectQueue, markExtracted, uploadDocument, uploadVersion, type Harness } from "./__tests__/harness.js";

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

/** Invoice v1, extracted (due_date is a gap), nothing reviewed. */
async function extractedInvoice() {
  const up = (await uploadDocument(h.app, "invoice", fixturePdf("invoice-001.pdf"))).json<UploadAcceptedDto>();
  const ids = await markExtracted(h.db, up.extractionId, INVOICE_FIELDS);
  return { up, ids: ids as Record<"total_amount" | "invoice_number" | "issue_date" | "due_date" | "vendor_name", string> };
}

const review = (valueId: string, body: Partial<ReviewRequestDto> & Record<string, unknown>) =>
  h.app.inject({ method: "POST", url: `/values/${valueId}/review`, payload: { reviewer: "ana", basedOnReviewId: null, ...body } });

const progressOf = async (documentId: string) => (await h.app.inject({ method: "GET", url: `/documents/${documentId}/progress` })).json<ProgressDto>();
const sumsToTotal = (p: ProgressDto) => p.pending + p.approved + p.corrected + p.carriedOver === p.total;

describe("POST /values/:id/review — approve", () => {
  it("approves a value as-is (201) and returns the updated value and progress", async () => {
    const { up, ids } = await extractedInvoice();
    const res = await review(ids.invoice_number, { decision: "approved", note: "matches the PDF" });

    expect(res.statusCode).toBe(201);
    const body = res.json<ReviewAcceptedDto>();
    expect(body.review).toMatchObject({ decision: "approved", origin: "human", reviewer: "ana", note: "matches the PDF", correctedValue: null, basedOnReviewId: null });
    expect(body.value).toMatchObject({ id: ids.invoice_number, bucket: "approved", effectiveValue: { value: "INV-2025-0847" } });
    expect(body.progress).toMatchObject({ versionNumber: 1, total: 5, approved: 1, pending: 4 });
    expect(await progressOf(up.documentId)).toEqual(body.progress);
  });

  it("approving a gap confirms it is not in the document", async () => {
    const { ids } = await extractedInvoice();
    const res = await review(ids.due_date, { decision: "approved", note: "confirmed, not in the document" });
    expect(res.statusCode).toBe(201);
    expect(res.json<ReviewAcceptedDto>().value).toMatchObject({ isGap: true, bucket: "approved", effectiveValue: { value: null, currency: null } });
    expect(res.json<ReviewAcceptedDto>().progress).toMatchObject({ gaps: 1, pendingGaps: 0, approved: 1 });
  });
});

describe("POST /values/:id/review — correct", () => {
  it("normalizes the correction like an extracted value; the extracted value is untouched (annotation)", async () => {
    const { ids } = await extractedInvoice();
    const res = await review(ids.total_amount, { decision: "corrected", correctedValue: "$5,300", note: "per phone call" });
    expect(res.statusCode).toBe(201);
    const { value, review: r } = res.json<ReviewAcceptedDto>();
    expect(r).toMatchObject({ decision: "corrected", correctedValue: "5300.00", correctedCurrency: "USD", note: "per phone call" });
    expect(value).toMatchObject({ normalizedValue: "5230.29", rawValue: "$5,230.29", bucket: "corrected", effectiveValue: { value: "5300.00", currency: "USD" } });
  });

  it("dates are normalized to ISO; an unparseable correction is a 400 with the reason", async () => {
    const { ids } = await extractedInvoice();
    const ok = await review(ids.issue_date, { decision: "corrected", correctedValue: "September 15, 2025" });
    expect(ok.json<ReviewAcceptedDto>().review.correctedValue).toBe("2025-09-15");

    const bad = await review(ids.total_amount, { decision: "corrected", correctedValue: "about five grand" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: { code: "invalid_correction", message: expect.stringMatching(/no number/) } });
  });

  it("money without a symbol keeps the extracted currency; an explicit conflicting currency is rejected", async () => {
    const { ids } = await extractedInvoice();
    const plain = await review(ids.total_amount, { decision: "corrected", correctedValue: "5300" });
    expect(plain.json<ReviewAcceptedDto>().review).toMatchObject({ correctedValue: "5300.00", correctedCurrency: "USD" });

    const { review: latest } = plain.json<ReviewAcceptedDto>();
    const conflict = await review(ids.total_amount, { decision: "corrected", correctedValue: "$5,300", correctedCurrency: "EUR", basedOnReviewId: latest.id });
    expect(conflict.statusCode).toBe(400);
  });

  it("correctedCurrency on a non-money field is a 400, not silently dropped", async () => {
    const { ids } = await extractedInvoice();
    const res = await review(ids.invoice_number, { decision: "corrected", correctedValue: "INV-2025-0848", correctedCurrency: "USD" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: "invalid_correction", message: expect.stringMatching(/only applies to money fields/) } });
    expect(await h.db.review.count()).toBe(0);
  });

  it("a gap can be corrected by filling in a value", async () => {
    const { ids } = await extractedInvoice();
    const res = await review(ids.due_date, { decision: "corrected", correctedValue: "2025-10-14", note: "from the email" });
    expect(res.json<ReviewAcceptedDto>().value).toMatchObject({ isGap: true, bucket: "corrected", effectiveValue: { value: "2025-10-14" } });
  });
});

describe("validation", () => {
  it.each<[string, Record<string, unknown>]>([
    ["no reviewer", { decision: "approved", reviewer: "" }],
    ["blank reviewer", { decision: "approved", reviewer: "   " }],
    ["unknown decision", { decision: "rejected" }],
    ["a correction without a value", { decision: "corrected" }],
    ["an approval with a corrected value", { decision: "approved", correctedValue: "x" }],
    ["unknown fields", { decision: "approved", extra: true }],
    ["a malformed base review id", { decision: "approved", basedOnReviewId: "nope" }],
  ])("400 for %s", async (_label, body) => {
    const { ids } = await extractedInvoice();
    const res = await review(ids.invoice_number, body);
    expect(res.statusCode).toBe(400);
    expect(await h.db.review.count()).toBe(0);
  });

  it("400 when basedOnReviewId is missing entirely (the client must say what it saw)", async () => {
    const { ids } = await extractedInvoice();
    const res = await h.app.inject({ method: "POST", url: `/values/${ids.invoice_number}/review`, payload: { decision: "approved", reviewer: "ana" } });
    expect(res.statusCode).toBe(400);
  });

  it("404 for an unknown value; 400 for a non-UUID id", async () => {
    expect((await review(randomUUID(), { decision: "approved" })).statusCode).toBe(404);
    expect((await review("not-a-uuid", { decision: "approved" })).statusCode).toBe(400);
  });
});

describe("concurrency: 409 on a stale review", () => {
  it("a review built on an outdated latest review is rejected with the current latest id", async () => {
    const { ids } = await extractedInvoice();
    const first = (await review(ids.total_amount, { decision: "approved", reviewer: "ana" })).json<ReviewAcceptedDto>();

    // Ben loaded the page before Ana approved, so he still thinks there's no review.
    const stale = await review(ids.total_amount, { decision: "corrected", correctedValue: "$1", reviewer: "ben", basedOnReviewId: null });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: "stale_review", details: { latestReviewId: first.review.id } } });

    // After reloading, his correction builds on Ana's approval.
    const fresh = await review(ids.total_amount, { decision: "corrected", correctedValue: "$1", reviewer: "ben", basedOnReviewId: first.review.id });
    expect(fresh.statusCode).toBe(201);
    expect(fresh.json<ReviewAcceptedDto>().review.basedOnReviewId).toBe(first.review.id);
  });

  it("two reviewers at the same moment on the same value: exactly one wins", async () => {
    const { ids } = await extractedInvoice();
    const results = await Promise.all([
      review(ids.vendor_name, { decision: "approved", reviewer: "ana" }),
      review(ids.vendor_name, { decision: "corrected", correctedValue: "Meridian", reviewer: "ben" }),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(await h.db.review.count({ where: { valueId: ids.vendor_name } })).toBe(1);
  });

  it("reviews of different values at the same moment all succeed", async () => {
    const { up, ids } = await extractedInvoice();
    const results = await Promise.all(Object.values(ids).map((id) => review(id, { decision: "approved" })));
    expect(results.every((r) => r.statusCode === 201)).toBe(true);
    const p = await progressOf(up.documentId);
    expect(p).toMatchObject({ total: 5, approved: 5, pending: 0 });
  });
});

describe("only the latest extracted version is reviewable", () => {
  it("while v2 is still extracting, v1 stays reviewable", async () => {
    const { up, ids } = await extractedInvoice();
    await uploadVersion(h.app, up.documentId, fixturePdf("invoice-001.v2.pdf"));
    expect((await review(ids.invoice_number, { decision: "approved" })).statusCode).toBe(201);
  });

  it("once v2 is extracted, v1 is read-only (409), and v2 is reviewable", async () => {
    const { up, ids } = await extractedInvoice();
    const v2 = (await uploadVersion(h.app, up.documentId, fixturePdf("invoice-001.v2.pdf"))).json<UploadAcceptedDto>();
    const v2ids = await markExtracted(
      h.db,
      v2.extractionId,
      [{ field: "total_amount", type: "money", raw: "$6,126.45", norm: "6126.45", currency: "USD", evidence: "Total Due: $6,126.45" }],
      { total_amount: ids.total_amount },
      "Total Due: $6,126.45",
    );

    const old = await review(ids.total_amount, { decision: "approved" });
    expect(old.statusCode).toBe(409);
    expect(old.json()).toMatchObject({ error: { code: "version_not_reviewable", details: { versionNumber: 1, reviewableVersionNumber: 2 } } });

    const current = await review(v2ids.total_amount!, { decision: "approved" });
    expect(current.statusCode).toBe(201);
    expect(current.json<ReviewAcceptedDto>().progress).toMatchObject({ versionNumber: 2, approved: 1 });
  });

  it("values of a version that isn't extracted (e.g. a late-finishing old version) are read-only too", async () => {
    const { up, ids } = await extractedInvoice();
    // v1's extraction is re-marked as something other than extracted: no reviewable version at all.
    await h.db.extraction.update({ where: { id: up.extractionId }, data: { status: "failed", lastError: "x" } });
    const res = await review(ids.invoice_number, { decision: "approved" });
    expect(res.json()).toMatchObject({ error: { code: "version_not_reviewable", details: { reviewableVersionNumber: null } } });
  });
});

describe("progress buckets add up to the total", () => {
  it("through a realistic sequence of approvals, corrections, re-reviews and a gap", async () => {
    const { up, ids } = await extractedInvoice();
    const steps: [string, Partial<ReviewRequestDto>][] = [
      [ids.invoice_number, { decision: "approved" }],
      [ids.due_date, { decision: "approved", note: "not in the document" }],
      [ids.total_amount, { decision: "corrected", correctedValue: "$5,300" }],
    ];
    for (const [id, body] of steps) {
      expect((await review(id, body)).statusCode).toBe(201);
      const p = await progressOf(up.documentId);
      expect(sumsToTotal(p)).toBe(true);
    }
    // Re-review: the correction is replaced by an approval — still one bucket per value.
    const doc = (await h.app.inject({ method: "GET", url: `/documents/${up.documentId}` })).json<DocumentDetailDto>();
    const total = doc.values.find((v) => v.fieldName === "total_amount");
    await review(ids.total_amount, { decision: "approved", basedOnReviewId: total?.latestReview?.id ?? null });

    const p = await progressOf(up.documentId);
    expect(p).toEqual({ versionNumber: 1, total: 5, pending: 2, approved: 3, corrected: 0, carriedOver: 0, gaps: 1, pendingGaps: 0 });
    expect(sumsToTotal(p)).toBe(true);
  });
});
