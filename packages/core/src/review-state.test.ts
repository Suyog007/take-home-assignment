import { describe, expect, it } from "vitest";
import { countProgress, effectiveValue, reviewBucket } from "./review-state.js";

describe("reviewBucket", () => {
  it("maps the latest review to exactly one bucket", () => {
    expect(reviewBucket(null)).toBe("pending");
    expect(reviewBucket({ decision: "approved", origin: "human" })).toBe("approved");
    expect(reviewBucket({ decision: "corrected", origin: "human" })).toBe("corrected");
    expect(reviewBucket({ decision: "approved", origin: "carried_over" })).toBe("carried_over");
    expect(reviewBucket({ decision: "corrected", origin: "carried_over" })).toBe("carried_over");
  });
});

describe("countProgress", () => {
  it("buckets add up to the total; gaps are counted separately", () => {
    const counts = countProgress([
      { isGap: false, bucket: "pending" },
      { isGap: true, bucket: "approved" }, // confirmed "not in the document"
      { isGap: false, bucket: "corrected" },
      { isGap: false, bucket: "carried_over" },
      { isGap: true, bucket: "pending" },
    ]);
    expect(counts).toEqual({ total: 5, pending: 2, approved: 1, corrected: 1, carriedOver: 1, gaps: 2, pendingGaps: 1 });
    expect(counts.pending + counts.approved + counts.corrected + counts.carriedOver).toBe(counts.total);
  });
});

describe("effectiveValue", () => {
  const extracted = { normalizedValue: "5230.29", currency: "USD" };
  it("is the correction when corrected, else the extraction", () => {
    expect(effectiveValue(extracted, null)).toEqual({ value: "5230.29", currency: "USD" });
    expect(effectiveValue(extracted, { decision: "approved", correctedValue: null, correctedCurrency: null })).toEqual({ value: "5230.29", currency: "USD" });
    expect(effectiveValue(extracted, { decision: "corrected", correctedValue: "5300.00", correctedCurrency: "USD" })).toEqual({ value: "5300.00", currency: "USD" });
  });
  it("an approved gap has no value", () => {
    expect(effectiveValue({ normalizedValue: null, currency: null }, { decision: "approved", correctedValue: null, correctedCurrency: null })).toEqual({ value: null, currency: null });
  });
});
