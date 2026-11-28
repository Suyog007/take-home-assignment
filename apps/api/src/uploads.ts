import type {} from "@fastify/multipart"; // request.parts() / isMultipart() types
import type { FastifyRequest } from "fastify";
import { HttpError } from "./http-error.js";

export interface Upload {
  fields: Record<string, string>;
  file: { fileName: string; bytes: Buffer };
}

const PDF_MAGIC = Buffer.from("%PDF-");

/**
 * Reads a multipart upload with exactly one file. The PDF check is on the
 * content (magic bytes), not the client-supplied Content-Type, which curl and
 * some browsers get wrong.
 */
export async function readPdfUpload(request: FastifyRequest): Promise<Upload> {
  if (!request.isMultipart()) {
    throw new HttpError(400, "invalid_upload", "expected multipart/form-data with a `file` field");
  }

  const fields: Record<string, string> = {};
  let file: Upload["file"] | undefined;

  for await (const part of request.parts()) {
    if (part.type === "file") {
      if (file) throw new HttpError(400, "invalid_upload", "exactly one file is allowed");
      if (part.fieldname !== "file") throw new HttpError(400, "invalid_upload", "the file field must be named `file`");
      // Throws FST_REQ_FILE_TOO_LARGE past the configured limit (mapped to 413).
      file = { fileName: part.filename || "document.pdf", bytes: await part.toBuffer() };
    } else if (typeof part.value === "string") {
      fields[part.fieldname] = part.value;
    }
  }

  if (!file) throw new HttpError(400, "invalid_upload", "missing `file`");
  if (file.bytes.byteLength === 0) throw new HttpError(400, "invalid_upload", "the file is empty");
  if (!file.bytes.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
    throw new HttpError(400, "not_a_pdf", "the file is not a PDF");
  }
  return { fields, file };
}
