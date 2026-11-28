// Every extraction state transition the worker makes. Each one is a conditional
// UPDATE (status + attempt token in the WHERE), never read-then-write, so a
// worker that lost its lease — or a duplicate delivery — can't change anything.
import { randomUUID } from "node:crypto";
import {
  decideCarryOver,
  prepareText,
  type DocumentType,
  type ExtractionJob,
  type FieldResult,
  type PreviousValue,
} from "@lomi/core";
import type { Db, ExtractionErrorKind, Prisma } from "@lomi/db";

export interface Claim {
  extractionId: string;
  run: number;
  attempt: number;
  maxAttempts: number;
  token: string;
  versionId: string;
  versionNumber: number;
  documentId: string;
  documentType: DocumentType;
}

/**
 * queued → extracting for exactly this (run, attempt), if it's due. Returns null
 * for a stale or duplicate job (wrong run/attempt, superseded, already running
 * or done, or not due yet) — the caller just drops it.
 */
export async function claimAttempt(db: Db, job: ExtractionJob, leaseMs: number, provider: string): Promise<Claim | null> {
  const token = randomUUID();
  const now = new Date();
  const { count } = await db.extraction.updateMany({
    where: { id: job.extractionId, status: "queued", run: job.run, attempt: job.attempt - 1, nextAttemptAt: { lte: now } },
    data: {
      status: "extracting",
      attempt: job.attempt,
      attemptToken: token,
      leaseExpiresAt: new Date(now.getTime() + leaseMs),
      startedAt: now,
      finishedAt: null,
      // Recorded on claim, so a failed attempt is labelled too (e.g. FAKE in the UI), not only a success.
      provider,
    },
  });
  if (count !== 1) return null;

  const row = await db.extraction.findUniqueOrThrow({
    where: { id: job.extractionId },
    select: {
      maxAttempts: true,
      version: { select: { id: true, versionNumber: true, document: { select: { id: true, type: true } } } },
    },
  });
  return {
    extractionId: job.extractionId,
    run: job.run,
    attempt: job.attempt,
    maxAttempts: row.maxAttempts,
    token,
    versionId: row.version.id,
    versionNumber: row.version.versionNumber,
    documentId: row.version.document.id,
    documentType: row.version.document.type,
  };
}

/** Extend the lease while this attempt still owns the row. false = ownership lost; stop working. */
export async function heartbeat(db: Db, claim: Claim, leaseMs: number): Promise<boolean> {
  const { count } = await db.extraction.updateMany({
    where: { id: claim.extractionId, status: "extracting", attemptToken: claim.token },
    data: { leaseExpiresAt: new Date(Date.now() + leaseMs) },
  });
  return count === 1;
}

/** The version's stored text, or its PDF bytes when it hasn't been parsed yet. */
export async function loadVersionForParsing(db: Db, versionId: string) {
  const v = await db.documentVersion.findUniqueOrThrow({ where: { id: versionId }, select: { parsedText: true } });
  if (v.parsedText !== null) return { parsedText: v.parsedText, fileBytes: null };
  const { fileBytes } = await db.documentVersion.findUniqueOrThrow({ where: { id: versionId }, select: { fileBytes: true } });
  return { parsedText: null, fileBytes };
}

/** Store a version's text once; if another attempt already stored it, keep and return that. */
export async function saveParsedText(db: Db, versionId: string, text: string, parser: { name: string; version: string }): Promise<string> {
  await db.documentVersion.updateMany({
    where: { id: versionId, parsedText: null },
    data: { parsedText: text, parserName: parser.name, parserVersion: parser.version, parsedAt: new Date() },
  });
  const stored = await db.documentVersion.findUniqueOrThrow({ where: { id: versionId }, select: { parsedText: true } });
  return stored.parsedText ?? text;
}

export interface LlmCallRecord {
  provider: string;
  model: string;
  isFallback: boolean;
  promptVersion: string;
  request: Prisma.InputJsonObject;
  rawResponse: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number;
  error: string | null;
  errorKind: ExtractionErrorKind | null;
}

export async function recordLlmCall(db: Db, claim: Claim, call: LlmCallRecord): Promise<void> {
  await db.llmCall.create({
    data: { extractionId: claim.extractionId, run: claim.run, attempt: claim.attempt, ...call, request: call.request },
  });
}

export type CommitResult =
  | { status: "committed"; values: number; carriedOver: number; pending: number; baseVersionNumber: number | null }
  | { status: "lost_ownership" };

/**
 * Save the values and mark the extraction extracted — in one transaction, under
 * the document row lock (the same lock reviews and new-version uploads take),
 * and only if this attempt still owns the row. Carry-over is decided here, in
 * the same transaction, against the latest extracted version below this one,
 * so no review can land on the base version between "read its reviews" and
 * "this version became the reviewable one".
 */
export async function commitSuccess(
  db: Db,
  claim: Claim,
  input: { results: FieldResult[]; text: string; provider: string; model: string; promptVersion: string },
): Promise<CommitResult> {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM documents WHERE id = ${claim.documentId} FOR UPDATE`;

    const owned = await tx.extraction.updateMany({
      where: { id: claim.extractionId, status: "extracting", attemptToken: claim.token },
      data: {
        status: "extracted",
        finishedAt: new Date(),
        attemptToken: null,
        leaseExpiresAt: null,
        lastError: null,
        lastErrorKind: null,
        provider: input.provider,
        model: input.model,
        promptVersion: input.promptVersion,
      },
    });
    if (owned.count !== 1) return { status: "lost_ownership" } as const;

    const base = await tx.documentVersion.findFirst({
      where: { documentId: claim.documentId, versionNumber: { lt: claim.versionNumber }, extraction: { status: "extracted" } },
      orderBy: { versionNumber: "desc" },
      select: {
        versionNumber: true,
        values: {
          select: {
            id: true,
            fieldName: true,
            normalizedValue: true,
            currency: true,
            evidence: true,
            reviews: {
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              take: 1,
              select: { id: true, decision: true, correctedValue: true, correctedCurrency: true, note: true, reviewer: true },
            },
          },
        },
      },
    });
    const previous = new Map<string, PreviousValue>();
    const latestReviews = new Map<string, NonNullable<typeof base>["values"][number]["reviews"][number]>();
    for (const v of base?.values ?? []) {
      const latest = v.reviews[0];
      previous.set(v.fieldName, {
        valueId: v.id,
        normalizedValue: v.normalizedValue,
        currency: v.currency,
        evidence: v.evidence,
        latestReviewId: latest?.id ?? null,
      });
      if (latest) latestReviews.set(v.fieldName, latest);
    }

    const text = prepareText(input.text);
    let carriedOver = 0;
    for (const result of input.results) {
      const prev = previous.get(result.fieldName) ?? null;
      const decision = decideCarryOver(prev, result, text);
      const value = await tx.extractedValue.create({
        data: {
          versionId: claim.versionId,
          extractionId: claim.extractionId,
          fieldName: result.fieldName,
          fieldType: result.fieldType,
          ...(result.kind === "value"
            ? {
                rawValue: result.rawValue,
                normalizedValue: result.normalizedValue,
                currency: result.currency,
                evidence: result.evidence,
                evidenceStart: result.evidenceStart,
                evidenceEnd: result.evidenceEnd,
              }
            : { gapReason: result.gapReason }),
          previousValueId: decision.previousValueId,
          carryOverResult: decision.result,
        },
        select: { id: true },
      });
      const src = latestReviews.get(result.fieldName);
      if (decision.result === "carried_over" && src) {
        await tx.review.create({
          data: {
            valueId: value.id,
            decision: src.decision,
            origin: "carried_over",
            correctedValue: src.correctedValue,
            correctedCurrency: src.correctedCurrency,
            note: src.note,
            reviewer: src.reviewer,
            carriedFromReviewId: decision.carriedFromReviewId,
          },
        });
        carriedOver++;
      }
    }

    return {
      status: "committed",
      values: input.results.length,
      carriedOver,
      pending: input.results.length - carriedOver,
      baseVersionNumber: base?.versionNumber ?? null,
    } as const;
  });
}

export type FailureResult =
  | { status: "will_retry"; nextAttempt: number; delayMs: number }
  | { status: "failed" }
  | { status: "lost_ownership" };

/**
 * A failed attempt. Retryable and attempts left → back to queued with backoff
 * (next_attempt_at in Postgres, so a flush can't lose the schedule).
 * Otherwise → failed with the error stored. A failure is a state.
 */
export async function recordFailure(
  db: Db,
  claim: Claim,
  failure: { kind: ExtractionErrorKind; error: string; retryable: boolean; backoffMs: number },
): Promise<FailureResult> {
  const owner = { id: claim.extractionId, status: "extracting" as const, attemptToken: claim.token };
  const common = { attemptToken: null, leaseExpiresAt: null, lastError: failure.error, lastErrorKind: failure.kind };

  if (failure.retryable && claim.attempt < claim.maxAttempts) {
    const { count } = await db.extraction.updateMany({
      where: owner,
      data: { ...common, status: "queued", nextAttemptAt: new Date(Date.now() + failure.backoffMs) },
    });
    return count === 1 ? { status: "will_retry", nextAttempt: claim.attempt + 1, delayMs: failure.backoffMs } : { status: "lost_ownership" };
  }

  const { count } = await db.extraction.updateMany({ where: owner, data: { ...common, status: "failed", finishedAt: new Date() } });
  return count === 1 ? { status: "failed" } : { status: "lost_ownership" };
}
