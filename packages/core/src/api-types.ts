// HTTP response shapes (types only). The API builds them; the UI consumes them.
import type { CarryOverResult } from "./carry-over.js";
import type { DocumentType, FieldType } from "./fields.js";
import type { ProgressCounts, ReviewBucket, ReviewDecision, ReviewOrigin } from "./review-state.js";

export type ExtractionStatus = "queued" | "extracting" | "extracted" | "failed" | "superseded";

export interface ApiError {
  error: { code: string; message: string; details?: unknown };
}

export interface ReviewDto {
  id: string;
  decision: ReviewDecision;
  origin: ReviewOrigin;
  correctedValue: string | null;
  correctedCurrency: string | null;
  note: string | null;
  reviewer: string;
  basedOnReviewId: string | null;
  carriedFromReviewId: string | null;
  createdAt: string;
}

export interface PreviousValueDto {
  valueId: string;
  versionNumber: number;
  isGap: boolean;
  rawValue: string | null;
  normalizedValue: string | null;
  currency: string | null;
  evidence: string | null;
  gapReason: string | null;
  latestReview: ReviewDto | null;
}

export interface ValueDto {
  id: string;
  fieldName: string;
  fieldType: FieldType;
  isGap: boolean;
  rawValue: string | null;
  normalizedValue: string | null;
  currency: string | null;
  evidence: string | null;
  evidenceStart: number | null;
  evidenceEnd: number | null;
  gapReason: string | null;
  carryOverResult: CarryOverResult | null;
  bucket: ReviewBucket;
  latestReview: ReviewDto | null;
  effectiveValue: { value: string | null; currency: string | null };
  previous: PreviousValueDto | null;
}

export interface ValueWithHistoryDto extends ValueDto {
  /** Newest first. */
  reviews: ReviewDto[];
}

export interface ExtractionDto {
  id: string;
  status: ExtractionStatus;
  run: number;
  attempt: number;
  maxAttempts: number;
  nextAttemptAt: string;
  /** While extracting: when the running attempt's lease runs out unless the worker heartbeats. */
  leaseExpiresAt: string | null;
  /** Extracting with an expired lease (by the server's clock): the worker died; the reconciler will recover it. */
  heartbeatLost: boolean;
  lastError: string | null;
  lastErrorKind: string | null;
  provider: string | null;
  model: string | null;
  promptVersion: string | null;
  isFake: boolean;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface VersionSummaryDto {
  id: string;
  versionNumber: number;
  fileName: string;
  fileSize: number;
  fileSha256: string;
  createdAt: string;
  extraction: ExtractionDto;
}

export interface ProgressDto extends ProgressCounts {
  /** The version the counts are for: the latest extracted (reviewable) version, or null if none yet. */
  versionNumber: number | null;
}

export interface DocumentSummaryDto {
  id: string;
  type: DocumentType;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** Status of the current (latest uploaded) version's extraction. */
  status: ExtractionStatus;
  currentVersion: VersionSummaryDto;
  /** Latest extracted version — the one under review. Older versions are read-only. */
  reviewableVersionNumber: number | null;
  progress: ProgressDto;
}

export interface DocumentDetailDto extends DocumentSummaryDto {
  /** Values of the current version; empty until it is extracted. */
  values: ValueDto[];
}

export interface VersionDetailDto extends VersionSummaryDto {
  documentId: string;
  documentType: DocumentType;
  reviewable: boolean;
  parsedText: string | null;
  parserName: string | null;
  parserVersion: string | null;
  values: ValueWithHistoryDto[];
}

export interface UploadAcceptedDto {
  documentId: string;
  versionId: string;
  versionNumber: number;
  extractionId: string;
  status: "queued";
  /** "deferred": Redis was unavailable; the reconciler will enqueue it. Nothing is lost either way. */
  queue: "enqueued" | "deferred";
  supersededExtractions: number;
}

export interface RetryAcceptedDto {
  documentId: string;
  versionNumber: number;
  extractionId: string;
  /** The new run; attempts restart at 1. */
  run: number;
  status: "queued";
  queue: "enqueued" | "deferred";
}

/** Body of POST /values/:id/review. */
export interface ReviewRequestDto {
  decision: ReviewDecision;
  reviewer: string;
  note?: string | null;
  /** Required when decision = "corrected"; normalized like extracted values (e.g. "$5,300" → "5300.00"). */
  correctedValue?: string | null;
  correctedCurrency?: string | null;
  /** The latest review id you saw on this value (null if none). A stale id → 409. */
  basedOnReviewId: string | null;
}

export interface ReviewAcceptedDto {
  review: ReviewDto;
  value: ValueDto;
  progress: ProgressDto;
}
