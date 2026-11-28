import multipart from "@fastify/multipart";
import {
  isDocumentType,
  normalizeValue,
  type ExtractionJob,
  type ReviewAcceptedDto,
  type RetryAcceptedDto,
  type UploadAcceptedDto,
} from "@lomi/core";
import { addDocumentVersion, createDocumentWithFirstVersion, createReview, retryCurrentExtraction, type Db } from "@lomi/db";
import Fastify, { type FastifyError } from "fastify";
import type { Logger } from "pino";
import { z } from "zod";
import { HttpError } from "./http-error.js";
import type { ExtractionEnqueuer } from "@lomi/queue";
import { getDocument, getProgress, getValue, getVersion, listDocuments, listVersions } from "./read-models.js";
import { readPdfUpload } from "./uploads.js";

export interface AppDeps {
  db: Db;
  enqueuer: ExtractionEnqueuer;
  log: Logger;
  maxUploadBytes: number;
}

const documentParams = z.object({ id: z.string().min(1).max(200) });
const versionParams = documentParams.extend({ n: z.coerce.number().int().min(1) });
const valueParams = z.object({ id: z.uuid() });

const reviewBody = z
  .object({
    decision: z.enum(["approved", "corrected"]),
    reviewer: z.string().trim().min(1, "reviewer is required").max(100),
    note: z.string().trim().max(2_000).nullish(),
    correctedValue: z.string().trim().max(500).nullish(),
    correctedCurrency: z.string().regex(/^[A-Z]{3}$/, "a 3-letter ISO code, e.g. USD").nullish(),
    // Required (null allowed): the client must say which review it was looking at.
    basedOnReviewId: z.uuid().nullable(),
  })
  .strict()
  .superRefine((b, ctx) => {
    if (b.decision === "corrected" && !b.correctedValue) {
      ctx.addIssue({ code: "custom", path: ["correctedValue"], message: "a correction needs a value" });
    }
    if (b.decision === "approved" && (b.correctedValue || b.correctedCurrency)) {
      ctx.addIssue({ code: "custom", path: ["correctedValue"], message: "an approval has no corrected value (approve as-is, or correct)" });
    }
  });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, "invalid_request", z.prettifyError(result.error));
  return result.data;
}

const notFound = (what: string) => new HttpError(404, "not_found", `${what} not found`);

export function buildApp(deps: AppDeps) {
  const app = Fastify({ loggerInstance: deps.log, disableRequestLogging: false });

  app.register(multipart, {
    limits: { fileSize: deps.maxUploadBytes, files: 2, fields: 10, fieldSize: 1_000 },
  });

  app.setErrorHandler((err: FastifyError | HttpError, request, reply) => {
    if (err instanceof HttpError) return reply.status(err.statusCode).send(err.toBody());
    const { code } = err;
    if (code === "FST_REQ_FILE_TOO_LARGE") {
      const mb = (deps.maxUploadBytes / (1024 * 1024)).toFixed(1);
      return reply.status(413).send(new HttpError(413, "file_too_large", `the file exceeds ${mb} MB`).toBody());
    }
    if (code.startsWith("FST_") && err.statusCode === 400) {
      return reply.status(400).send(new HttpError(400, "invalid_request", err.message).toBody());
    }
    request.log.error({ err }, "unhandled error");
    return reply.status(500).send(new HttpError(500, "internal", "internal error").toBody());
  });

  /**
   * After the row is committed as `queued`: try to enqueue, never fail the
   * upload over it. A deferred job is picked up by the worker's reconciler.
   */
  async function enqueueAfterCommit(job: ExtractionJob): Promise<UploadAcceptedDto["queue"]> {
    const result = await deps.enqueuer.enqueue(job);
    if (result.ok) return "enqueued";
    deps.log.warn({ extractionId: job.extractionId, jobId: result.jobId, error: result.error }, "enqueue deferred to reconciler");
    return "deferred";
  }

  app.get("/health", async () => {
    await deps.db.$queryRaw`SELECT 1`;
    return { ok: true, redis: deps.enqueuer.isReady() ? "connected" : "unavailable" };
  });

  app.post("/documents", async (request, reply) => {
    const { fields, file } = await readPdfUpload(request);
    const type = fields.type ?? "";
    if (!isDocumentType(type)) {
      throw new HttpError(400, "unknown_document_type", `type must be one of invoice, lease, market_report (got "${type}")`);
    }
    const title = fields.title?.trim() || file.fileName.replace(/\.pdf$/i, "");

    const created = await createDocumentWithFirstVersion(deps.db, { type, title, fileName: file.fileName, fileBytes: file.bytes });
    request.log.info({ ...created }, "document uploaded");
    const queue = await enqueueAfterCommit({ extractionId: created.extractionId, run: 1, attempt: 1 });

    const body: UploadAcceptedDto = { ...created, versionNumber: 1, status: "queued", queue, supersededExtractions: 0 };
    return reply.status(202).header("location", `/documents/${created.documentId}`).send(body);
  });

  app.post("/documents/:id/versions", async (request, reply) => {
    const { id } = parse(documentParams, request.params);
    const { file } = await readPdfUpload(request);

    const result = await addDocumentVersion(deps.db, { documentId: id, fileName: file.fileName, fileBytes: file.bytes });
    if (result.status === "document_not_found") throw notFound(`document ${id}`);
    if (result.status === "duplicate_of_current") {
      throw new HttpError(409, "duplicate_version", `this file is identical to the current version (v${result.currentVersionNumber})`, {
        currentVersionNumber: result.currentVersionNumber,
      });
    }

    const { status: _created, ...created } = result;
    request.log.info({ ...created }, "document version uploaded");
    const queue = await enqueueAfterCommit({ extractionId: created.extractionId, run: 1, attempt: 1 });

    const body: UploadAcceptedDto = { ...created, status: "queued", queue };
    return reply.status(202).header("location", `/documents/${id}/versions/${created.versionNumber}`).send(body);
  });

  /** Retry a failed extraction of the current version: a new run with fresh attempts. */
  app.post("/documents/:id/retry", async (request, reply) => {
    const { id } = parse(documentParams, request.params);
    const result = await retryCurrentExtraction(deps.db, id);
    if (result.status === "document_not_found") throw notFound(`document ${id}`);
    if (result.status === "not_retryable") {
      throw new HttpError(409, "not_retryable", `only a failed extraction can be retried (version ${result.versionNumber} is ${result.extractionStatus})`, {
        versionNumber: result.versionNumber,
        extractionStatus: result.extractionStatus,
      });
    }
    request.log.info({ ...result }, "extraction retry requested");
    const queue = await enqueueAfterCommit({ extractionId: result.extractionId, run: result.run, attempt: 1 });
    const body: RetryAcceptedDto = { ...result, status: "queued", queue };
    return reply.status(202).header("location", `/documents/${id}`).send(body);
  });

  /**
   * Approve a value as-is (also how a gap is confirmed: "not in the document"),
   * or correct it. Corrections are annotations: the extracted value never changes.
   */
  app.post("/values/:id/review", async (request, reply) => {
    const { id } = parse(valueParams, request.params);
    const body = parse(reviewBody, request.body);

    const value = await deps.db.extractedValue.findUnique({ where: { id }, select: { fieldType: true, currency: true } });
    if (!value) throw notFound(`value ${id}`);

    if (body.correctedCurrency && value.fieldType !== "money") {
      throw new HttpError(400, "invalid_correction", `correctedCurrency only applies to money fields (this is a ${value.fieldType} field)`);
    }

    let correctedValue: string | null = null;
    let correctedCurrency: string | null = null;
    if (body.decision === "corrected") {
      const normalized = normalizeValue(value.fieldType, body.correctedValue ?? "");
      if (!normalized.ok) throw new HttpError(400, "invalid_correction", `corrected ${value.fieldType}: ${normalized.reason}`);
      if (value.fieldType === "money") {
        if (normalized.currency && body.correctedCurrency && normalized.currency !== body.correctedCurrency) {
          throw new HttpError(400, "invalid_correction", `currency ${body.correctedCurrency} conflicts with the value's ${normalized.currency}`);
        }
        correctedCurrency = normalized.currency ?? body.correctedCurrency ?? value.currency;
      }
      correctedValue = normalized.value;
    }

    const result = await createReview(deps.db, {
      valueId: id,
      decision: body.decision,
      correctedValue,
      correctedCurrency,
      note: body.note || null,
      reviewer: body.reviewer,
      basedOnReviewId: body.basedOnReviewId,
    });
    if (result.status === "value_not_found") throw notFound(`value ${id}`);
    if (result.status === "version_not_reviewable") {
      throw new HttpError(
        409,
        "version_not_reviewable",
        `version ${result.versionNumber} is read-only; only the latest extracted version${result.reviewableVersionNumber ? ` (v${result.reviewableVersionNumber})` : ""} can be reviewed`,
        { versionNumber: result.versionNumber, reviewableVersionNumber: result.reviewableVersionNumber },
      );
    }
    if (result.status === "stale") {
      throw new HttpError(409, "stale_review", "this value was reviewed after you loaded it; reload and review again", {
        latestReviewId: result.latestReviewId,
      });
    }

    request.log.info({ valueId: id, reviewId: result.reviewId, decision: body.decision, documentId: result.documentId }, "value reviewed");
    const [updated, progress] = await Promise.all([getValue(deps.db, id), getProgress(deps.db, result.documentId)]);
    if (!updated || !progress) throw new Error(`value ${id} vanished after review`);
    if (!updated.latestReview) throw new Error(`review ${result.reviewId} not visible`);
    const response: ReviewAcceptedDto = { review: updated.latestReview, value: updated, progress };
    return reply.status(201).send(response);
  });

  app.get("/documents", async () => listDocuments(deps.db));

  app.get("/documents/:id", async (request) => {
    const { id } = parse(documentParams, request.params);
    return (await getDocument(deps.db, id)) ?? Promise.reject(notFound(`document ${id}`));
  });

  app.get("/documents/:id/progress", async (request) => {
    const { id } = parse(documentParams, request.params);
    return (await getProgress(deps.db, id)) ?? Promise.reject(notFound(`document ${id}`));
  });

  app.get("/documents/:id/versions", async (request) => {
    const { id } = parse(documentParams, request.params);
    return (await listVersions(deps.db, id)) ?? Promise.reject(notFound(`document ${id}`));
  });

  app.get("/documents/:id/versions/:n", async (request) => {
    const { id, n } = parse(versionParams, request.params);
    return (await getVersion(deps.db, id, n)) ?? Promise.reject(notFound(`version ${n} of document ${id}`));
  });

  return app;
}

export type App = ReturnType<typeof buildApp>;
