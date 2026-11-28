// How a value's review state is derived. Shared by the API (progress counts) and
// the UI (what needs attention), so both always agree.

export type ReviewDecision = "approved" | "corrected";
export type ReviewOrigin = "human" | "carried_over";

/** Each value is in exactly one bucket; the buckets add up to the total. */
export type ReviewBucket = "pending" | "approved" | "corrected" | "carried_over";

export function reviewBucket(latestReview: { decision: ReviewDecision; origin: ReviewOrigin } | null): ReviewBucket {
  if (latestReview === null) return "pending";
  if (latestReview.origin === "carried_over") return "carried_over";
  return latestReview.decision;
}

export interface ProgressCounts {
  total: number;
  pending: number;
  approved: number;
  corrected: number;
  carriedOver: number;
  /** Counted separately (a gap is also in one of the buckets above). */
  gaps: number;
  /** Gaps still waiting for a reviewer — part of `pending`, so "to review" includes them. */
  pendingGaps: number;
}

export function countProgress(values: { isGap: boolean; bucket: ReviewBucket }[]): ProgressCounts {
  const counts: ProgressCounts = { total: 0, pending: 0, approved: 0, corrected: 0, carriedOver: 0, gaps: 0, pendingGaps: 0 };
  for (const v of values) {
    counts.total++;
    if (v.isGap) counts.gaps++;
    if (v.isGap && v.bucket === "pending") counts.pendingGaps++;
    if (v.bucket === "carried_over") counts.carriedOver++;
    else counts[v.bucket]++;
  }
  return counts;
}

/** The value a reviewer has signed off on: the correction if there is one, else the extraction. */
export function effectiveValue(
  extracted: { normalizedValue: string | null; currency: string | null },
  latestReview: { decision: ReviewDecision; correctedValue: string | null; correctedCurrency: string | null } | null,
): { value: string | null; currency: string | null } {
  if (latestReview?.decision === "corrected") {
    return { value: latestReview.correctedValue, currency: latestReview.correctedCurrency };
  }
  return { value: extracted.normalizedValue, currency: extracted.currency };
}
