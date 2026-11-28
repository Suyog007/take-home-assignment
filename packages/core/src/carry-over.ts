// Decides, per field, whether a review on the base version carries over to the
// new version. Carry over only when ALL hold:
//   1. evidence unchanged: normalized quotes are equal, OR the old quote still
//      appears in the new version's text (robust to the LLM re-quoting an
//      unchanged field differently, and to text shifting around it);
//   2. normalized value (and currency) unchanged — an approval never moves onto
//      a value nobody approved;
//   3. the old value was reviewed.
// Otherwise the value is pending, and the reason is recorded.
import type { FieldResult } from "./extraction.js";
import { normalizeText, type PreparedText } from "./text.js";

export type CarryOverResult =
  | "no_previous"
  | "carried_over"
  | "evidence_changed"
  | "value_changed"
  | "previous_unreviewed"
  | "gap";

/** The same field in the carry-over base (latest extracted version), as stored. */
export interface PreviousValue {
  valueId: string;
  normalizedValue: string | null; // null = gap
  currency: string | null;
  evidence: string | null; // null = gap
  latestReviewId: string | null;
}

export type CarryOverDecision =
  | { result: "carried_over"; previousValueId: string; carriedFromReviewId: string }
  | { result: Exclude<CarryOverResult, "carried_over">; previousValueId: string | null; carriedFromReviewId: null };

export function evidenceUnchanged(previousEvidence: string, currentEvidence: string, current: PreparedText): boolean {
  const previous = normalizeText(previousEvidence);
  return previous === normalizeText(currentEvidence) || current.normalized.includes(previous);
}

export function decideCarryOver(
  previous: PreviousValue | null,
  current: FieldResult,
  currentText: PreparedText,
): CarryOverDecision {
  const pending = (result: Exclude<CarryOverResult, "carried_over">): CarryOverDecision => ({
    result,
    previousValueId: previous?.valueId ?? null,
    carriedFromReviewId: null,
  });

  if (previous === null) return pending("no_previous");
  // A gap has no evidence to compare: always needs a human look (gap → gap included).
  if (current.kind === "gap") return pending("gap");
  if (previous.evidence === null || previous.normalizedValue === null) return pending("evidence_changed");

  if (!evidenceUnchanged(previous.evidence, current.evidence, currentText)) return pending("evidence_changed");
  if (previous.normalizedValue !== current.normalizedValue || previous.currency !== current.currency) {
    return pending("value_changed");
  }
  if (previous.latestReviewId === null) return pending("previous_unreviewed");

  return { result: "carried_over", previousValueId: previous.valueId, carriedFromReviewId: previous.latestReviewId };
}
