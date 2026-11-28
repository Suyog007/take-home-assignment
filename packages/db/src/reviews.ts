import type { Db } from "./client.js";
import { Prisma, type ReviewDecision } from "./generated/prisma/client.js";

export interface ReviewInput {
  valueId: string;
  decision: ReviewDecision;
  /** Normalized, like ExtractedValue.normalizedValue. Required for "corrected", absent for "approved". */
  correctedValue: string | null;
  correctedCurrency: string | null;
  note: string | null;
  reviewer: string;
  /** The latest review id the reviewer saw (null = they saw none). Optimistic concurrency. */
  basedOnReviewId: string | null;
}

export type ReviewResult =
  | { status: "created"; reviewId: string; documentId: string; versionNumber: number }
  | { status: "value_not_found" }
  /** Only the latest extracted version is reviewable; older versions are read-only. */
  | { status: "version_not_reviewable"; versionNumber: number; reviewableVersionNumber: number | null }
  /** Someone reviewed this value after the reviewer loaded it. */
  | { status: "stale"; latestReviewId: string | null };

/**
 * Append a review, under the document row lock — the same lock the worker's
 * commit (carry-over) and new-version uploads take — so a review can't slip in
 * between "carry-over read the base version's reviews" and "a newer version
 * became the reviewable one", and two reviewers can't both build on the same
 * latest review.
 */
export async function createReview(db: Db, input: ReviewInput): Promise<ReviewResult> {
  const value = await db.extractedValue.findUnique({
    where: { id: input.valueId },
    select: { version: { select: { id: true, versionNumber: true, documentId: true } } },
  });
  if (!value) return { status: "value_not_found" };
  const { documentId, versionNumber } = value.version;

  try {
    return await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM documents WHERE id = ${documentId} FOR UPDATE`;

      const reviewable = await tx.documentVersion.findFirst({
        where: { documentId, extraction: { status: "extracted" } },
        orderBy: { versionNumber: "desc" },
        select: { id: true, versionNumber: true },
      });
      if (reviewable?.id !== value.version.id) {
        return { status: "version_not_reviewable", versionNumber, reviewableVersionNumber: reviewable?.versionNumber ?? null } as const;
      }

      const latest = await tx.review.findFirst({
        where: { valueId: input.valueId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true },
      });
      if ((latest?.id ?? null) !== input.basedOnReviewId) return { status: "stale", latestReviewId: latest?.id ?? null } as const;

      const review = await tx.review.create({
        data: {
          valueId: input.valueId,
          decision: input.decision,
          origin: "human",
          correctedValue: input.correctedValue,
          correctedCurrency: input.correctedCurrency,
          note: input.note,
          reviewer: input.reviewer,
          basedOnReviewId: input.basedOnReviewId,
        },
        select: { id: true },
      });
      return { status: "created", reviewId: review.id, documentId, versionNumber } as const;
    });
  } catch (err) {
    // Backstop: unique (value_id, based_on_review_id) NULLS NOT DISTINCT.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const latest = await db.review.findFirst({ where: { valueId: input.valueId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { id: true } });
      return { status: "stale", latestReviewId: latest?.id ?? null };
    }
    throw err;
  }
}
