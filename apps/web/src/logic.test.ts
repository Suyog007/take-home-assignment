import { describe, expect, it } from "vitest";
import { doc, extraction, progress, value } from "./__tests__/fixtures.js";
import { extractionNotice, groupDocuments, reviewSummary, sections } from "./logic.js";

describe("document list grouping", () => {
  it("failed or anything left to review → needs attention; queued/extracting → in progress; else done", () => {
    const groups = groupDocuments([
      doc("done"),
      doc("to-review", { progress: progress({ pending: 2, approved: 3 }) }),
      doc("failed", { status: "failed", progress: progress({ versionNumber: null, total: 0, approved: 0 }) }),
      doc("extracting", { status: "extracting", progress: progress({ versionNumber: null, total: 0, approved: 0 }) }),
    ]);
    expect(groups.attention.map((d) => d.id).sort()).toEqual(["failed", "to-review"]);
    expect(groups.progress.map((d) => d.id)).toEqual(["extracting"]);
    expect(groups.done.map((d) => d.id)).toEqual(["done"]);
  });

  it("failed documents come first under needs attention, then the rest newest first", () => {
    const at = (iso: string) => ({ updatedAt: `2026-11-28T${iso}:00.000Z` });
    const empty = progress({ versionNumber: null, total: 0, approved: 0 });
    const groups = groupDocuments([
      doc("review-new", { ...at("12:00"), progress: progress({ pending: 1, approved: 4 }) }),
      doc("failed-old", { ...at("09:00"), status: "failed", progress: empty }),
      doc("review-old", { ...at("10:00"), progress: progress({ pending: 2, approved: 3 }) }),
      doc("failed-new", { ...at("11:00"), status: "failed", progress: empty }),
    ]);
    expect(groups.attention.map((d) => d.id)).toEqual(["failed-new", "failed-old", "review-new", "review-old"]);
  });

  it("a pending gap means the document is not done", () => {
    const report = doc("report", { progress: progress({ total: 6, pending: 1, approved: 5, gaps: 1, pendingGaps: 1 }) });
    expect(groupDocuments([report]).attention).toHaveLength(1);
  });

  it("v2 extracting while v1 still has work to review → needs attention", () => {
    const d = doc("x", { status: "extracting", progress: progress({ pending: 2, approved: 3 }) });
    expect(groupDocuments([d]).attention).toHaveLength(1);
  });
});

describe("reviewSummary", () => {
  it("counts pending gaps in 'to review' and names them", () => {
    expect(reviewSummary(progress({ total: 6, pending: 1, approved: 5, gaps: 1, pendingGaps: 1 }))).toBe("1 to review (1 gap)");
    expect(reviewSummary(progress({ pending: 3, approved: 2, gaps: 2, pendingGaps: 2 }))).toBe("3 to review (2 gaps)");
    expect(reviewSummary(progress({ pending: 2, approved: 3 }))).toBe("2 to review");
    expect(reviewSummary(progress({ gaps: 1, pendingGaps: 0 }))).toBe("all 5 reviewed");
    expect(reviewSummary(progress({ versionNumber: null, total: 0 }))).toBe("");
  });
});

describe("detail sections", () => {
  it("pending first, changed-since-last-version first within them; gaps separate; settled ones after", () => {
    const s = sections([
      value("invoice_number", { bucket: "carried_over" }),
      value("issue_date", { bucket: "pending", carryOverResult: "no_previous" }),
      value("due_date", { bucket: "pending", carryOverResult: "evidence_changed" }),
      value("median_household_income", { bucket: "pending", isGap: true }),
      value("vendor_name", { bucket: "approved" }),
      value("total_amount", { bucket: "pending", carryOverResult: "value_changed" }),
    ]);
    expect(s.needsReview.map((v) => v.fieldName)).toEqual(["due_date", "total_amount", "issue_date"]);
    expect(s.gaps.map((v) => v.fieldName)).toEqual(["median_household_income"]);
    expect(s.carriedOver.map((v) => v.fieldName)).toEqual(["invoice_number"]);
    expect(s.reviewed.map((v) => v.fieldName)).toEqual(["vendor_name"]);
  });
});

describe("extraction notices", () => {
  it("failed: the error, retry only on the current version", () => {
    expect(extractionNotice(extraction({ status: "failed", attempt: 3, lastError: "HTTP 503" }), true)).toMatchObject({ tone: "error", detail: "HTTP 503", canRetry: true });
    expect(extractionNotice(extraction({ status: "failed", lastError: "x" }), false)).toMatchObject({ canRetry: false });
  });

  it("an old error during a retry is shown as the previous attempt", () => {
    expect(extractionNotice(extraction({ status: "extracting", attempt: 2, lastError: "timed out" }), true)).toMatchObject({
      title: "Extracting · attempt 2 of 3",
      detail: "previous attempt: timed out",
    });
    expect(extractionNotice(extraction({ status: "queued", attempt: 1, lastError: "HTTP 503" }), true)).toMatchObject({
      tone: "warn",
      title: "Waiting to retry · attempt 2 of 3 next",
      detail: "previous attempt: HTTP 503",
    });
  });

  it("an expired lease says the heartbeat was lost (not a plain spinner)", () => {
    expect(extractionNotice(extraction({ status: "extracting", heartbeatLost: true }), true)).toMatchObject({
      tone: "warn",
      title: "Worker heartbeat lost, recovering…",
      detail: expect.stringMatching(/as soon as a worker picks it up/), // not a promise of "seconds" — no worker may be running
    });
  });

  it("extracted: nothing to say", () => {
    expect(extractionNotice(extraction(), true)).toBeNull();
  });
});
