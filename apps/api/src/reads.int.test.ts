import type { DocumentDetailDto, DocumentSummaryDto, ProgressDto, UploadAcceptedDto, VersionDetailDto, VersionSummaryDto } from "@lomi/core";
import { truncateAll } from "@lomi/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHarness, fixturePdf, INVOICE_FIELDS, inspectQueue, markExtracted, uploadDocument, uploadVersion, V1_TEXT, type Harness } from "./__tests__/harness.js";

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

async function seedReviewedInvoice() {
  const up = (await uploadDocument(h.app, "invoice", fixturePdf("invoice-001.pdf"), "invoice-001.pdf")).json<UploadAcceptedDto>();
  const ids = await markExtracted(h.db, up.extractionId, INVOICE_FIELDS);
  const approve = (valueId: string, extra = {}) => h.db.review.create({ data: { valueId, decision: "approved", reviewer: "ana", ...extra } });
  const firstTotal = await approve(ids.total_amount!);
  const correction = await h.db.review.create({
    data: { valueId: ids.total_amount!, decision: "corrected", correctedValue: "5300.00", correctedCurrency: "USD", note: "per call", reviewer: "ben", basedOnReviewId: firstTotal.id, createdAt: new Date(Date.now() + 1_000) },
  });
  await approve(ids.due_date!, { note: "confirmed, not in the document" });
  await approve(ids.vendor_name!);
  return { up, ids, correction };
}

describe("GET /documents", () => {
  it("lists documents with status, current version and progress — never file bytes or text", async () => {
    await seedReviewedInvoice();
    await uploadDocument(h.app, "lease", fixturePdf("lease-excerpt-001.pdf"));

    const res = await h.app.inject({ method: "GET", url: "/documents" });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toMatch(/fileBytes|parsedText|JVBERi/); // JVBERi = base64 "%PDF"

    const docs = res.json<DocumentSummaryDto[]>();
    const invoice = docs.find((d) => d.type === "invoice");
    const lease = docs.find((d) => d.type === "lease");
    expect(invoice).toMatchObject({ status: "extracted", currentVersion: { versionNumber: 1 }, reviewableVersionNumber: 1 });
    expect(invoice?.progress).toEqual({ versionNumber: 1, total: 5, pending: 2, approved: 2, corrected: 1, carriedOver: 0, gaps: 1, pendingGaps: 0 });
    expect(lease).toMatchObject({ status: "queued", reviewableVersionNumber: null, progress: { versionNumber: null, total: 0 } });
  });
});

describe("GET /documents/:id", () => {
  it("404 for an unknown id", async () => {
    const res = await h.app.inject({ method: "GET", url: "/documents/doc-nope" });
    expect(res.statusCode).toBe(404);
  });

  it("a pending gap counts as something to review", async () => {
    const up = (await uploadDocument(h.app, "invoice", fixturePdf("invoice-001.pdf"))).json<UploadAcceptedDto>();
    await markExtracted(h.db, up.extractionId, INVOICE_FIELDS); // due_date is a gap, nothing reviewed
    const doc = (await h.app.inject({ method: "GET", url: `/documents/${up.documentId}` })).json<DocumentDetailDto>();
    expect(doc.progress).toMatchObject({ total: 5, pending: 5, gaps: 1, pendingGaps: 1 });
  });

  it("an extracting attempt with an expired lease reports heartbeatLost", async () => {
    const up = (await uploadDocument(h.app, "lease", fixturePdf("lease-excerpt-001.pdf"))).json<UploadAcceptedDto>();
    const lease = (ms: number) =>
      h.db.extraction.update({
        where: { id: up.extractionId },
        data: { status: "extracting", attempt: 1, attemptToken: "00000000-0000-4000-8000-000000000001", leaseExpiresAt: new Date(Date.now() + ms) },
      });
    const extraction = async () => (await h.app.inject({ method: "GET", url: `/documents/${up.documentId}` })).json<DocumentDetailDto>().currentVersion.extraction;
    await lease(60_000);
    expect(await extraction()).toMatchObject({ status: "extracting", heartbeatLost: false, leaseExpiresAt: expect.any(String) });
    await lease(-1_000);
    expect(await extraction()).toMatchObject({ heartbeatLost: true });
  });

  it("while queued: status and current version, no values yet", async () => {
    const up = (await uploadDocument(h.app, "lease", fixturePdf("lease-excerpt-001.pdf"))).json<UploadAcceptedDto>();
    const doc = (await h.app.inject({ method: "GET", url: `/documents/${up.documentId}` })).json<DocumentDetailDto>();
    expect(doc).toMatchObject({ status: "queued", currentVersion: { versionNumber: 1, extraction: { status: "queued", run: 1, attempt: 0 } }, values: [] });
  });

  it("once extracted: values in field order with evidence, latest review, bucket and effective value", async () => {
    const { up, correction } = await seedReviewedInvoice();
    const doc = (await h.app.inject({ method: "GET", url: `/documents/${up.documentId}` })).json<DocumentDetailDto>();

    expect(doc.values.map((v) => v.fieldName)).toEqual(["invoice_number", "issue_date", "due_date", "vendor_name", "total_amount"]);
    const byField = Object.fromEntries(doc.values.map((v) => [v.fieldName, v]));
    expect(byField.total_amount).toMatchObject({
      isGap: false,
      rawValue: "$5,230.29",
      normalizedValue: "5230.29",
      evidence: "Total Due: $5,230.29",
      bucket: "corrected",
      latestReview: { id: correction.id, decision: "corrected", correctedValue: "5300.00", reviewer: "ben" },
      effectiveValue: { value: "5300.00", currency: "USD" },
    });
    expect(byField.due_date).toMatchObject({ isGap: true, gapReason: "not found in document: no due date", bucket: "approved", effectiveValue: { value: null } });
    expect(byField.invoice_number).toMatchObject({ bucket: "pending", latestReview: null });
    expect(doc.currentVersion.extraction).toMatchObject({ provider: "fake", isFake: true, model: "fake-1" });
  });
});

describe("GET /documents/:id/progress", () => {
  it("counts the reviewable version; buckets add up to the total; gaps counted separately", async () => {
    const { up } = await seedReviewedInvoice();
    const progress = (await h.app.inject({ method: "GET", url: `/documents/${up.documentId}/progress` })).json<ProgressDto>();
    expect(progress).toEqual({ versionNumber: 1, total: 5, pending: 2, approved: 2, corrected: 1, carriedOver: 0, gaps: 1, pendingGaps: 0 });
    expect(progress.pending + progress.approved + progress.corrected + progress.carriedOver).toBe(progress.total);
  });

  it("is zero, for no version, before anything is extracted", async () => {
    const up = (await uploadDocument(h.app, "lease", fixturePdf("lease-excerpt-001.pdf"))).json<UploadAcceptedDto>();
    const progress = (await h.app.inject({ method: "GET", url: `/documents/${up.documentId}/progress` })).json<ProgressDto>();
    expect(progress).toEqual({ versionNumber: null, total: 0, pending: 0, approved: 0, corrected: 0, carriedOver: 0, gaps: 0, pendingGaps: 0 });
  });
});

describe("versions stay queryable", () => {
  it("while v2 extracts, v1 stays the reviewable version (progress and detail point at it)", async () => {
    const { up } = await seedReviewedInvoice();
    await uploadVersion(h.app, up.documentId, fixturePdf("invoice-001.v2.pdf"));

    const doc = (await h.app.inject({ method: "GET", url: `/documents/${up.documentId}` })).json<DocumentDetailDto>();
    expect(doc).toMatchObject({ status: "queued", currentVersion: { versionNumber: 2 }, reviewableVersionNumber: 1, values: [] });
    expect(doc.progress).toMatchObject({ versionNumber: 1, total: 5 });

    const versions = (await h.app.inject({ method: "GET", url: `/documents/${up.documentId}/versions` })).json<VersionSummaryDto[]>();
    expect(versions.map((v) => [v.versionNumber, v.extraction.status])).toEqual([
      [1, "extracted"],
      [2, "queued"],
    ]);
  });

  it("after v2 is extracted, v1 and its reviews remain readable, and v2 shows the previous value and review", async () => {
    const { up, ids, correction } = await seedReviewedInvoice();
    const v2 = (await uploadVersion(h.app, up.documentId, fixturePdf("invoice-001.v2.pdf"))).json<UploadAcceptedDto>();
    await markExtracted(
      h.db,
      v2.extractionId,
      [{ field: "total_amount", type: "money", raw: "$6,126.45", norm: "6126.45", currency: "USD", evidence: "Total Due: $6,126.45" }],
      { total_amount: ids.total_amount! },
      "Total Due: $6,126.45",
    );

    const v1 = (await h.app.inject({ method: "GET", url: `/documents/${up.documentId}/versions/1` })).json<VersionDetailDto>();
    expect(v1).toMatchObject({ versionNumber: 1, reviewable: false, parsedText: V1_TEXT, parserName: "unpdf" });
    const v1Total = v1.values.find((v) => v.fieldName === "total_amount");
    expect(v1Total?.reviews.map((r) => r.decision)).toEqual(["corrected", "approved"]); // newest first

    const v2Detail = (await h.app.inject({ method: "GET", url: `/documents/${up.documentId}/versions/2` })).json<VersionDetailDto>();
    expect(v2Detail.reviewable).toBe(true);
    expect(v2Detail.values[0]).toMatchObject({
      fieldName: "total_amount",
      bucket: "pending",
      carryOverResult: "evidence_changed",
      previous: { versionNumber: 1, normalizedValue: "5230.29", evidence: "Total Due: $5,230.29", latestReview: { id: correction.id, decision: "corrected" } },
    });
  });

  it("404 for a version that doesn't exist; 400 for a malformed version number", async () => {
    const { up } = await seedReviewedInvoice();
    expect((await h.app.inject({ method: "GET", url: `/documents/${up.documentId}/versions/9` })).statusCode).toBe(404);
    expect((await h.app.inject({ method: "GET", url: `/documents/${up.documentId}/versions/abc` })).statusCode).toBe(400);
    expect((await h.app.inject({ method: "GET", url: `/documents/doc-nope/versions` })).statusCode).toBe(404);
  });
});

describe("GET /health", () => {
  it("reports database ok and Redis connectivity", async () => {
    const res = await h.app.inject({ method: "GET", url: "/health" });
    expect(res.json()).toEqual({ ok: true, redis: "connected" });
  });
});
