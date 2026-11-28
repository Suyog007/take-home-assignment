import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "pino";
import { z } from "zod";
import type { Db } from "./client.js";
import { createDocumentWithFirstVersion } from "./documents.js";
import { DocumentType, Prisma } from "./generated/prisma/client.js";

const manifestSchema = z.array(
  z.object({
    id: z.string().min(1),
    type: z.enum(DocumentType),
    title: z.string().min(1),
    versions: z
      .array(z.object({ version: z.number().int().positive(), file: z.string().min(1) }))
      .min(1),
  }),
);

export type SeedOutcome = { documentId: string; result: "created" | "already_present" };

/**
 * Seeds version 1 of every manifest document, through the same create path the
 * API uses. Postgres only: extractions start `queued` and the worker's reconciler
 * enqueues them. Idempotent — an existing document id is left untouched.
 */
export async function seedFixtures(db: Db, fixturesDir: string, log: Logger): Promise<SeedOutcome[]> {
  const manifestPath = path.join(fixturesDir, "documents.json");
  const manifest = manifestSchema.parse(JSON.parse(await readFile(manifestPath, "utf8")));
  const outcomes: SeedOutcome[] = [];

  for (const entry of manifest) {
    const v1 = entry.versions.find((v) => v.version === 1);
    if (!v1) throw new Error(`manifest entry ${entry.id} has no version 1`);

    if (await db.document.findUnique({ where: { id: entry.id }, select: { id: true } })) {
      outcomes.push({ documentId: entry.id, result: "already_present" });
      continue;
    }

    const fileBytes = await readFile(path.join(fixturesDir, v1.file));
    try {
      const created = await createDocumentWithFirstVersion(db, {
        id: entry.id,
        type: entry.type,
        title: entry.title,
        fileName: path.basename(v1.file),
        fileBytes,
      });
      log.info({ ...created }, "seeded document version 1");
      outcomes.push({ documentId: entry.id, result: "created" });
    } catch (err) {
      // A concurrent seed won the race; that's the same end state.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        outcomes.push({ documentId: entry.id, result: "already_present" });
        continue;
      }
      throw err;
    }
  }

  return outcomes;
}
