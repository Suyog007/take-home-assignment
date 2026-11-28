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

export type AddVersionResult =
  | {
      status: "created";
      documentId: string;
      versionId: string;
      versionNumber: number;
      extractionId: string;
      /** Older versions' extractions that were still queued and are now `superseded`. */
      supersededExtractions: number;
    }
  | { status: "document_not_found" }
  | { status: "duplicate_of_current"; currentVersionNumber: number };

/**
 * New version of an existing document, in one transaction under the document
 * row lock (SELECT … FOR UPDATE), so concurrent uploads serialize: each sees the
 * previous one's version and allocates the next number, and an identical file
 * racing itself is caught as a duplicate instead of hitting the unique index.
 *
 * Supersede: the new version is current immediately. Older extractions that are
 * still `queued` become `superseded`; one already `extracting` is left to finish
 * as history (its commit can never make it current — current = highest number).
 */
export async function addDocumentVersion(
  db: Db,
  input: { documentId: string; fileName: string; fileBytes: Uint8Array },
): Promise<AddVersionResult> {
  const sha = sha256Hex(input.fileBytes);

  return db.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM documents WHERE id = ${input.documentId} FOR UPDATE`;
    if (locked.length === 0) return { status: "document_not_found" } as const;

    const current = await tx.documentVersion.findFirst({
      where: { documentId: input.documentId },
      orderBy: { versionNumber: "desc" },
      select: { versionNumber: true, fileSha256: true },
    });
    if (current?.fileSha256 === sha) {
      return { status: "duplicate_of_current", currentVersionNumber: current.versionNumber } as const;
    }

    const versionNumber = (current?.versionNumber ?? 0) + 1;
    const version = await tx.documentVersion.create({
      data: {
        documentId: input.documentId,
        versionNumber,
        fileName: input.fileName,
        fileBytes: new Uint8Array(input.fileBytes),
        fileSha256: sha,
        fileSize: input.fileBytes.byteLength,
        extraction: { create: {} },
      },
      select: { id: true, extraction: { select: { id: true } } },
    });
    if (!version.extraction) throw new Error(`version ${version.id} created without extraction`);

    const superseded = await tx.extraction.updateMany({
      where: {
        status: "queued",
        version: { documentId: input.documentId, versionNumber: { lt: versionNumber } },
      },
      data: { status: "superseded", finishedAt: new Date() },
    });
    await tx.document.update({ where: { id: input.documentId }, data: { updatedAt: new Date() } });

    return {
      status: "created",
      documentId: input.documentId,
      versionId: version.id,
      versionNumber,
      extractionId: version.extraction.id,
      supersededExtractions: superseded.count,
    } as const;
  });
}
