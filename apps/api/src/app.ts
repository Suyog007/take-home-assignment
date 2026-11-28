import multipart from "@fastify/multipart";
import { isDocumentType, type ExtractionJob, type RetryAcceptedDto, type UploadAcceptedDto } from "@lomi/core";
import { addDocumentVersion, createDocumentWithFirstVersion, retryCurrentExtraction, type Db } from "@lomi/db";
import Fastify, { type FastifyError } from "fastify";
import type { Logger } from "pino";
import { z } from "zod";
import { HttpError } from "./http-error.js";
import type { ExtractionEnqueuer } from "@lomi/queue";
import { getDocument, getProgress, getVersion, listDocuments, listVersions } from "./read-models.js";
import { readPdfUpload } from "./uploads.js";

export interface AppDeps {
  db: Db;
  enqueuer: ExtractionEnqueuer;
  log: Logger;
  maxUploadBytes: number;
}

const documentParams = z.object({ id: z.string().min(1).max(200) });
const versionParams = documentParams.extend({ n: z.coerce.number().int().min(1) });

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
