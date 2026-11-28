import type { Db } from "./client.js";
import type { ExtractionStatus } from "./generated/prisma/client.js";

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
export async function retryCurrentExtraction(db: Db, documentId: string): Promise<RetryResult> {
  return db.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM documents WHERE id = ${documentId} FOR UPDATE`;
    if (locked.length === 0) return { status: "document_not_found" } as const;

    const current = await tx.documentVersion.findFirstOrThrow({
      where: { documentId },
      orderBy: { versionNumber: "desc" },
      select: { versionNumber: true, extraction: { select: { id: true, status: true, run: true } } },
    });
    const extraction = current.extraction;
    if (!extraction) throw new Error(`current version of ${documentId} has no extraction`);
    if (extraction.status !== "failed") {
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
