import type { Db } from "./client.js";
import type { ExtractionErrorKind, ExtractionStatus } from "./generated/prisma/client.js";

export type RetryResult =
  | { status: "restarted"; documentId: string; versionNumber: number; extractionId: string; run: number }
  | { status: "document_not_found" }
  | { status: "not_retryable"; versionNumber: number; extractionStatus: ExtractionStatus };

/**
 * Manual retry of the current version's extraction. Only a `failed` extraction
 * can be retried (an extracted version is never re-extracted). It starts a new
 * run with fresh attempts; earlier runs stay in llm_calls as history.
 * Under the document row lock, so it can't race a new-version upload.
 */
export async function retryCurrentExtraction(
  db: Db,
  documentId: string,
  opts: { onlyIfErrorKind?: ExtractionErrorKind } = {},
): Promise<RetryResult> {
  return db.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM documents WHERE id = ${documentId} FOR UPDATE`;
    if (locked.length === 0) return { status: "document_not_found" } as const;

    const current = await tx.documentVersion.findFirstOrThrow({
      where: { documentId },
      orderBy: { versionNumber: "desc" },
      select: { versionNumber: true, extraction: { select: { id: true, status: true, run: true, lastErrorKind: true } } },
    });
    const extraction = current.extraction;
    if (!extraction) throw new Error(`current version of ${documentId} has no extraction`);
    const wrongKind = opts.onlyIfErrorKind !== undefined && extraction.lastErrorKind !== opts.onlyIfErrorKind;
    if (extraction.status !== "failed" || wrongKind) {
      return { status: "not_retryable", versionNumber: current.versionNumber, extractionStatus: extraction.status } as const;
    }

    const run = extraction.run + 1;
    await tx.extraction.update({
      where: { id: extraction.id },
      data: {
        status: "queued",
        run,
        attempt: 0,
        nextAttemptAt: new Date(),
        lastError: null,
        lastErrorKind: null,
        startedAt: null,
        finishedAt: null,
      },
    });
    return { status: "restarted", documentId, versionNumber: current.versionNumber, extractionId: extraction.id, run } as const;
  });
}

/**
 * Run on worker start when the LLM provider is configured: extractions that
 * failed *only* because the LLM wasn't configured are retried automatically
 * (new run, fresh attempts). Any other failure still needs a manual Retry.
 * Current versions only — a failed older version is history. Each document
 * goes through the same locked path as a manual retry, so it can't race an
 * upload or a click on Retry.
 */
export async function retryNotConfiguredExtractions(db: Db): Promise<Extract<RetryResult, { status: "restarted" }>[]> {
  const candidates = await db.extraction.findMany({
    where: { status: "failed", lastErrorKind: "llm_not_configured" },
    select: { version: { select: { documentId: true } } },
  });
  const restarted: Extract<RetryResult, { status: "restarted" }>[] = [];
  for (const documentId of new Set(candidates.map((c) => c.version.documentId))) {
    const result = await retryCurrentExtraction(db, documentId, { onlyIfErrorKind: "llm_not_configured" });
    if (result.status === "restarted") restarted.push(result);
  }
  return restarted;
}
