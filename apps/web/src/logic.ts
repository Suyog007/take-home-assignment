// What needs a reviewer's attention, and in what order. Pure functions, unit-tested.
import type { DocumentSummaryDto, ExtractionDto, ExtractionStatus, ValueWithHistoryDto } from "@lomi/core";

export const isActive = (status: ExtractionStatus) => status === "queued" || status === "extracting";

// ------------------------------------------------------------------ list

export type ListGroup = "attention" | "progress" | "done";

export function listGroup(doc: DocumentSummaryDto): ListGroup {
  if (doc.status === "failed" || doc.progress.pending > 0) return "attention";
  if (isActive(doc.status)) return "progress";
  return "done";
}

export function groupDocuments(docs: DocumentSummaryDto[]): Record<ListGroup, DocumentSummaryDto[]> {
  const groups: Record<ListGroup, DocumentSummaryDto[]> = { attention: [], progress: [], done: [] };
  const newestFirst = [...docs].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  for (const d of newestFirst) groups[listGroup(d)].push(d);
  // Failed documents can't progress without someone: they go first.
  groups.attention.sort((a, b) => Number(b.status === "failed") - Number(a.status === "failed"));
  return groups;
}

/** "2 to review", "1 to review (1 gap)", "all 5 reviewed". */
export function reviewSummary(p: DocumentSummaryDto["progress"]): string {
  if (p.versionNumber === null) return "";
  if (p.pending === 0) return `all ${p.total} reviewed`;
  return `${p.pending} to review${p.pendingGaps > 0 ? ` (${p.pendingGaps} gap${p.pendingGaps > 1 ? "s" : ""})` : ""}`;
}

// ------------------------------------------------------------------ detail

export type Section = "needsReview" | "gaps" | "carriedOver" | "reviewed";

export function sectionOf(v: ValueWithHistoryDto): Section {
  if (v.bucket === "pending") return v.isGap ? "gaps" : "needsReview";
  if (v.bucket === "carried_over") return "carriedOver";
  return "reviewed";
}

const changed = (v: ValueWithHistoryDto) => v.carryOverResult === "evidence_changed" || v.carryOverResult === "value_changed";

/** Pending first; within "needs review", values that changed since the last version come first. Field order otherwise. */
export function sections(values: ValueWithHistoryDto[]): Record<Section, ValueWithHistoryDto[]> {
  const out: Record<Section, ValueWithHistoryDto[]> = { needsReview: [], gaps: [], carriedOver: [], reviewed: [] };
  values.forEach((v) => out[sectionOf(v)].push(v));
  out.needsReview = out.needsReview
    .map((v, i) => ({ v, i }))
    .sort((a, b) => Number(changed(b.v)) - Number(changed(a.v)) || a.i - b.i)
    .map(({ v }) => v);
  return out;
}

export function isChanged(v: ValueWithHistoryDto): boolean {
  return changed(v);
}

// ------------------------------------------------------------------ extraction status

export type Notice =
  | { tone: "error"; title: string; detail: string; canRetry: boolean }
  | { tone: "warn" | "info"; title: string; detail: string | null; canRetry: false }
  | null;

/** The banner for an extraction. `isCurrent`: only the current version can be retried. */
export function extractionNotice(e: ExtractionDto, isCurrent: boolean): Notice {
  const previous = e.lastError ? `previous attempt: ${e.lastError}` : null;
  switch (e.status) {
    case "failed":
      return { tone: "error", title: `Extraction failed after ${e.attempt} attempt${e.attempt === 1 ? "" : "s"}`, detail: e.lastError ?? "unknown error", canRetry: isCurrent };
    case "extracting":
      if (e.heartbeatLost) {
        return { tone: "warn", title: "Worker heartbeat lost, recovering…", detail: "The worker running this attempt stopped responding. It will be retried automatically as soon as a worker picks it up.", canRetry: false };
      }
      return { tone: "info", title: `Extracting · attempt ${e.attempt} of ${e.maxAttempts}`, detail: previous, canRetry: false };
    case "queued":
      return { tone: e.lastError ? "warn" : "info", title: e.attempt === 0 ? "Queued for extraction" : `Waiting to retry · attempt ${e.attempt + 1} of ${e.maxAttempts} next`, detail: previous, canRetry: false };
    case "superseded":
      return { tone: "info", title: "Superseded by a newer version before it was extracted", detail: null, canRetry: false };
    case "extracted":
      return null;
  }
}
