import { createHash, randomUUID } from "node:crypto";
import type { Db } from "./client.js";
import type { DocumentType } from "./generated/prisma/client.js";

export interface NewDocumentInput {
  /** Manifest id for seeded documents; a UUID is generated otherwise. */
  id?: string;
  type: DocumentType;
  title: string;
  fileName: string;
  fileBytes: Uint8Array;
}

export interface CreatedDocument {
  documentId: string;
  versionId: string;
  extractionId: string;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Document + version 1 (bytes, SHA-256) + a queued extraction, in one statement
 * (Prisma runs nested creates in a single transaction). Nothing touches Redis:
 * the caller may enqueue afterwards, and the reconciler enqueues it if that fails.
 */
export async function createDocumentWithFirstVersion(
  db: Db,
  input: NewDocumentInput,
): Promise<CreatedDocument> {
  const doc = await db.document.create({
    data: {
      id: input.id ?? randomUUID(),
      type: input.type,
      title: input.title,
      versions: {
        create: {
          versionNumber: 1,
          fileName: input.fileName,
          fileBytes: new Uint8Array(input.fileBytes),
          fileSha256: sha256Hex(input.fileBytes),
          fileSize: input.fileBytes.byteLength,
          extraction: { create: {} },
        },
      },
    },
    select: { id: true, versions: { select: { id: true, extraction: { select: { id: true } } } } },
  });

  const version = doc.versions[0];
  if (!version?.extraction) throw new Error(`document ${doc.id} created without version/extraction`);
  return { documentId: doc.id, versionId: version.id, extractionId: version.extraction.id };
}
