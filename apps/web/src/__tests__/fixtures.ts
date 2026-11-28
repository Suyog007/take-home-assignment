// Test-only DTO builders.
import type { DocumentSummaryDto, ExtractionDto, ProgressDto, ReviewDto, ValueWithHistoryDto } from "@lomi/core";

export const extraction = (over: Partial<ExtractionDto> = {}): ExtractionDto => ({
  id: "e1", status: "extracted", run: 1, attempt: 1, maxAttempts: 3, nextAttemptAt: "2026-11-28T10:00:00.000Z",
  leaseExpiresAt: null, heartbeatLost: false, lastError: null, lastErrorKind: null, provider: "fireworks",
  model: "deepseek-v4p1-flash", promptVersion: "extract-v1", isFake: false, startedAt: null, finishedAt: null, ...over,
});

export const progress = (over: Partial<ProgressDto> = {}): ProgressDto => ({
  versionNumber: 1, total: 5, pending: 0, approved: 5, corrected: 0, carriedOver: 0, gaps: 0, pendingGaps: 0, ...over,
});

export const doc = (id: string, over: Partial<DocumentSummaryDto> = {}): DocumentSummaryDto => ({
  id, type: "invoice", title: id, createdAt: "2026-11-28T10:00:00.000Z", updatedAt: "2026-11-28T10:00:00.000Z",
  status: "extracted", reviewableVersionNumber: 1, progress: progress(),
  currentVersion: { id: `${id}-v1`, versionNumber: 1, fileName: "f.pdf", fileSize: 1, fileSha256: "x", createdAt: "2026-11-28T10:00:00.000Z", extraction: extraction() },
  ...over,
});

export const review = (over: Partial<ReviewDto> = {}): ReviewDto => ({
  id: "r1", decision: "approved", origin: "human", correctedValue: null, correctedCurrency: null, note: null, reviewer: "ana",
  basedOnReviewId: null, carriedFromReviewId: null, createdAt: "2026-11-28T10:00:00.000Z", ...over,
});

export const value = (fieldName: string, over: Partial<ValueWithHistoryDto> = {}): ValueWithHistoryDto => ({
  id: `val-${fieldName}`, fieldName, fieldType: "string", isGap: false, rawValue: "x", normalizedValue: "x", currency: null,
  evidence: `${fieldName}: x`, evidenceStart: 0, evidenceEnd: 5, gapReason: null, carryOverResult: "no_previous",
  bucket: "pending", latestReview: null, effectiveValue: { value: "x", currency: null }, previous: null, reviews: [], ...over,
});
