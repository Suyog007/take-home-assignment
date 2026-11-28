// Read side: Postgres rows → response DTOs. Every query uses an explicit
// `select` so PDF bytes and parsed text are only loaded where they're returned.
import {
  countProgress,
  effectiveValue,
  fieldsFor,
  reviewBucket,
  type DocumentDetailDto,
  type DocumentSummaryDto,
  type ExtractionDto,
  type ProgressDto,
  type ReviewDto,
  type ValueDto,
  type ValueWithHistoryDto,
  type VersionDetailDto,
  type VersionSummaryDto,
} from "@lomi/core";
import type { Db, Prisma } from "@lomi/db";

const reviewSelect = {
  id: true,
  decision: true,
  origin: true,
  correctedValue: true,
  correctedCurrency: true,
  note: true,
  reviewer: true,
  basedOnReviewId: true,
  carriedFromReviewId: true,
  createdAt: true,
} satisfies Prisma.ReviewSelect;

// Newest first; id only breaks exact timestamp ties (reviews of one value are
// serialized by the document row lock, so ties don't happen in practice).
const newestFirst = [{ createdAt: "desc" }, { id: "desc" }] as const satisfies Prisma.ReviewOrderByWithRelationInput[];

const extractionSelect = {
  id: true,
  status: true,
  run: true,
  attempt: true,
  maxAttempts: true,
  nextAttemptAt: true,
  leaseExpiresAt: true,
  lastError: true,
  lastErrorKind: true,
  provider: true,
  model: true,
  promptVersion: true,
  startedAt: true,
  finishedAt: true,
} satisfies Prisma.ExtractionSelect;

const versionSummarySelect = {
  id: true,
  versionNumber: true,
  fileName: true,
  fileSize: true,
  fileSha256: true,
  createdAt: true,
  extraction: { select: extractionSelect },
} satisfies Prisma.DocumentVersionSelect;

const valueSelect = {
  id: true,
  fieldName: true,
  fieldType: true,
  rawValue: true,
  normalizedValue: true,
  currency: true,
  evidence: true,
  evidenceStart: true,
  evidenceEnd: true,
  gapReason: true,
  carryOverResult: true,
  reviews: { select: reviewSelect, orderBy: [...newestFirst] },
  previousValue: {
    select: {
      id: true,
      rawValue: true,
      normalizedValue: true,
      currency: true,
      evidence: true,
      gapReason: true,
      version: { select: { versionNumber: true } },
      reviews: { select: reviewSelect, orderBy: [...newestFirst], take: 1 },
    },
  },
} satisfies Prisma.ExtractedValueSelect;

type ReviewRow = Prisma.ReviewGetPayload<{ select: typeof reviewSelect }>;
type ExtractionRow = Prisma.ExtractionGetPayload<{ select: typeof extractionSelect }>;
type VersionSummaryRow = Prisma.DocumentVersionGetPayload<{ select: typeof versionSummarySelect }>;
type ValueRow = Prisma.ExtractedValueGetPayload<{ select: typeof valueSelect }>;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

function toReview(r: ReviewRow): ReviewDto {
  return { ...r, createdAt: r.createdAt.toISOString() };
}

function toExtraction(e: ExtractionRow): ExtractionDto {
  return {
    ...e,
    nextAttemptAt: e.nextAttemptAt.toISOString(),
    leaseExpiresAt: iso(e.leaseExpiresAt),
    heartbeatLost: e.status === "extracting" && e.leaseExpiresAt !== null && e.leaseExpiresAt.getTime() < Date.now(),
    startedAt: iso(e.startedAt),
    finishedAt: iso(e.finishedAt),
    isFake: e.provider === "fake",
  };
}

function toVersionSummary(v: VersionSummaryRow): VersionSummaryDto {
  if (!v.extraction) throw new Error(`version ${v.id} has no extraction`);
  return { ...v, createdAt: v.createdAt.toISOString(), extraction: toExtraction(v.extraction) };
}

function toValue(v: ValueRow): ValueWithHistoryDto {
  const reviews = v.reviews.map(toReview);
  const latest = v.reviews[0] ?? null;
  const prev = v.previousValue;
  const prevLatest = prev?.reviews[0] ?? null;
  return {
    id: v.id,
    fieldName: v.fieldName,
    fieldType: v.fieldType,
    isGap: v.gapReason !== null,
    rawValue: v.rawValue,
    normalizedValue: v.normalizedValue,
    currency: v.currency,
    evidence: v.evidence,
    evidenceStart: v.evidenceStart,
    evidenceEnd: v.evidenceEnd,
    gapReason: v.gapReason,
    carryOverResult: v.carryOverResult,
    bucket: reviewBucket(latest),
    latestReview: latest ? toReview(latest) : null,
    effectiveValue: effectiveValue(v, latest),
    previous: prev
      ? {
          valueId: prev.id,
          versionNumber: prev.version.versionNumber,
          isGap: prev.gapReason !== null,
          rawValue: prev.rawValue,
          normalizedValue: prev.normalizedValue,
          currency: prev.currency,
          evidence: prev.evidence,
          gapReason: prev.gapReason,
          latestReview: prevLatest ? toReview(prevLatest) : null,
        }
      : null,
    reviews,
  };
}

function withoutHistory({ reviews: _reviews, ...value }: ValueWithHistoryDto): ValueDto {
  return value;
}

/** Values in the order of the document type's field definitions. */
function inFieldOrder<T extends { fieldName: string }>(type: Parameters<typeof fieldsFor>[0], values: T[]): T[] {
  const order = new Map(fieldsFor(type).map((f, i) => [f.field, i]));
  return [...values].sort((a, b) => (order.get(a.fieldName) ?? 99) - (order.get(b.fieldName) ?? 99));
}

function progressOf(versionNumber: number | null, values: ValueDto[]): ProgressDto {
  return { versionNumber, ...countProgress(values) };
}

const documentSelect = {
  id: true,
  type: true,
  title: true,
  createdAt: true,
  updatedAt: true,
  versions: { select: versionSummarySelect, orderBy: { versionNumber: "desc" } },
} satisfies Prisma.DocumentSelect;

type DocumentRow = Prisma.DocumentGetPayload<{ select: typeof documentSelect }>;

/** Current = highest version number. Reviewable = highest version number that is extracted. */
function versionsOf(doc: DocumentRow) {
  const current = doc.versions[0];
  if (!current) throw new Error(`document ${doc.id} has no versions`);
  const reviewable = doc.versions.find((v) => v.extraction?.status === "extracted") ?? null;
  return { current, reviewable };
}

async function loadValues(db: Db, versionIds: string[]): Promise<Map<string, ValueWithHistoryDto[]>> {
  const rows = await db.extractedValue.findMany({ where: { versionId: { in: versionIds } }, select: { ...valueSelect, versionId: true } });
  const byVersion = new Map<string, ValueWithHistoryDto[]>();
  for (const { versionId, ...row } of rows) {
    const list = byVersion.get(versionId) ?? [];
    list.push(toValue(row));
    byVersion.set(versionId, list);
  }
  return byVersion;
}

function toSummary(doc: DocumentRow, values: Map<string, ValueWithHistoryDto[]>): DocumentSummaryDto {
  const { current, reviewable } = versionsOf(doc);
  const currentSummary = toVersionSummary(current);
  return {
    id: doc.id,
    type: doc.type,
    title: doc.title,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
    status: currentSummary.extraction.status,
    currentVersion: currentSummary,
    reviewableVersionNumber: reviewable?.versionNumber ?? null,
    progress: progressOf(reviewable?.versionNumber ?? null, reviewable ? (values.get(reviewable.id) ?? []) : []),
  };
}

export async function listDocuments(db: Db): Promise<DocumentSummaryDto[]> {
  const docs = await db.document.findMany({ select: documentSelect, orderBy: [{ updatedAt: "desc" }, { id: "asc" }] });
  const reviewableIds = docs.flatMap((d) => versionsOf(d).reviewable?.id ?? []);
  const values = await loadValues(db, reviewableIds);
  return docs.map((d) => toSummary(d, values));
}

export async function getDocument(db: Db, id: string): Promise<DocumentDetailDto | null> {
  const doc = await db.document.findUnique({ where: { id }, select: documentSelect });
  if (!doc) return null;
  const { current, reviewable } = versionsOf(doc);
  const values = await loadValues(db, [...new Set([current.id, ...(reviewable ? [reviewable.id] : [])])]);
  return {
    ...toSummary(doc, values),
    values: inFieldOrder(doc.type, (values.get(current.id) ?? []).map(withoutHistory)),
  };
}

export async function getProgress(db: Db, id: string): Promise<ProgressDto | null> {
  const doc = await db.document.findUnique({ where: { id }, select: documentSelect });
  if (!doc) return null;
  const { reviewable } = versionsOf(doc);
  if (!reviewable) return progressOf(null, []);
  const values = await loadValues(db, [reviewable.id]);
  return progressOf(reviewable.versionNumber, values.get(reviewable.id) ?? []);
}

export async function listVersions(db: Db, documentId: string): Promise<VersionSummaryDto[] | null> {
  const doc = await db.document.findUnique({
    where: { id: documentId },
    select: { versions: { select: versionSummarySelect, orderBy: { versionNumber: "asc" } } },
  });
  return doc ? doc.versions.map(toVersionSummary) : null;
}

export async function getVersion(db: Db, documentId: string, versionNumber: number): Promise<VersionDetailDto | null> {
  const doc = await db.document.findUnique({ where: { id: documentId }, select: documentSelect });
  if (!doc) return null;
  const summary = doc.versions.find((v) => v.versionNumber === versionNumber);
  if (!summary) return null;
  const text = await db.documentVersion.findUniqueOrThrow({
    where: { id: summary.id },
    select: { parsedText: true, parserName: true, parserVersion: true },
  });
  const values = await loadValues(db, [summary.id]);
  const { reviewable } = versionsOf(doc);
  return {
    ...toVersionSummary(summary),
    documentId: doc.id,
    documentType: doc.type,
    reviewable: reviewable?.id === summary.id,
    ...text,
    values: inFieldOrder(doc.type, values.get(summary.id) ?? []),
  };
}

export async function getValue(db: Db, valueId: string): Promise<ValueDto | null> {
  const row = await db.extractedValue.findUnique({ where: { id: valueId }, select: valueSelect });
  return row ? withoutHistory(toValue(row)) : null;
}
