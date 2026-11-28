// The hallucination defence: a quote is kept only if, after the same
// presentation-only normalization on both sides, it is an exact substring of
// the text of the version being extracted. No fuzzy matching.
import { normalizeText, occurrences, toSourceRange, type PreparedText } from "./text.js";

/** Shorter quotes ("4.2%", "$") match almost anywhere and prove nothing. */
export const MIN_EVIDENCE_LENGTH = 6;

export type EvidenceCheck =
  | {
      ok: true;
      /** The passage exactly as it appears in the stored text (original line breaks kept). */
      quote: string;
      /** [start, end) in the stored (source) text — for highlighting. */
      start: number;
      end: number;
      /** How many times the passage appears; the first one is used. */
      occurrences: number;
    }
  | { ok: false; reason: string };

/** Quotes go into gap reasons so the reviewer sees what the model tried; keep them readable. */
const MAX_QUOTED_IN_REASON = 200;
function quoted(text: string): string {
  return text.length > MAX_QUOTED_IN_REASON ? `"${text.slice(0, MAX_QUOTED_IN_REASON)}\u2026"` : `"${text}"`;
}

export function verifyEvidence(text: PreparedText, evidence: string, rawValue: string): EvidenceCheck {
  const quote = normalizeText(evidence);
  if (quote.length === 0) return { ok: false, reason: "quoted evidence is empty" };
  if (quote.length < MIN_EVIDENCE_LENGTH) {
    return {
      ok: false,
      reason: `quoted ${quoted(quote)} is too short to verify (${quote.length} chars, minimum ${MIN_EVIDENCE_LENGTH})`,
    };
  }

  const value = normalizeText(rawValue);
  if (value.length === 0) return { ok: false, reason: "value is empty" };
  if (!quote.includes(value)) {
    return { ok: false, reason: `value ${quoted(value)} not found in quoted ${quoted(quote)}` };
  }

  const found = occurrences(text.normalized, quote);
  const first = found[0];
  if (first === undefined) {
    return { ok: false, reason: `quoted ${quoted(quote)} not found in text` };
  }

  const range = toSourceRange(text, first, first + quote.length);
  return {
    ok: true,
    quote: text.source.slice(range.start, range.end),
    start: range.start,
    end: range.end,
    occurrences: found.length,
  };
}
