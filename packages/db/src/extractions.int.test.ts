import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "./client.js";
import { addDocumentVersion, createDocumentWithFirstVersion } from "./documents.js";
import { retryNotConfiguredExtractions } from "./extractions.js";
import type { ExtractionErrorKind } from "./generated/prisma/client.js";
import { TEST_DATABASE_URL, truncateAll } from "./testing/index.js";

const db = createDb(TEST_DATABASE_URL);
beforeEach(() => truncateAll(db));
afterAll(() => db.$disconnect());

let n = 0;
async function failedDoc(kind: ExtractionErrorKind) {
  const doc = await createDocumentWithFirstVersion(db, {
    type: "invoice", title: kind, fileName: "f.pdf", fileBytes: new TextEncoder().encode(`%PDF-1.4 ${kind} ${n++}`),
  });
  await db.extraction.update({ where: { id: doc.extractionId }, data: { status: "failed", attempt: 1, lastError: kind, lastErrorKind: kind } });
  return doc;
}
const get = (id: string) => db.extraction.findUniqueOrThrow({ where: { id } });

describe("retryNotConfiguredExtractions", () => {
  it("restarts only extractions that failed because the LLM was not configured", async () => {
    const notConfigured = await failedDoc("llm_not_configured");
    const providerError = await failedDoc("provider_error");
    const parseError = await failedDoc("parse_error");

    const restarted = await retryNotConfiguredExtractions(db);

    expect(restarted).toEqual([expect.objectContaining({ documentId: notConfigured.documentId, extractionId: notConfigured.extractionId, run: 2 })]);
    expect(await get(notConfigured.extractionId)).toMatchObject({ status: "queued", run: 2, attempt: 0, lastError: null, lastErrorKind: null });
    expect(await get(providerError.extractionId)).toMatchObject({ status: "failed", run: 1 });
    expect(await get(parseError.extractionId)).toMatchObject({ status: "failed", run: 1 });
  });

  it("skips a failed older version (history) — only the current version is retried", async () => {
    const doc = await failedDoc("llm_not_configured");
    await addDocumentVersion(db, { documentId: doc.documentId, fileName: "v2.pdf", fileBytes: new TextEncoder().encode("%PDF-1.4 v2") });
    expect(await retryNotConfiguredExtractions(db)).toEqual([]);
    expect(await get(doc.extractionId)).toMatchObject({ status: "failed", run: 1 });
  });

  it("is idempotent: a second pass finds nothing", async () => {
    await failedDoc("llm_not_configured");
    expect(await retryNotConfiguredExtractions(db)).toHaveLength(1);
    expect(await retryNotConfiguredExtractions(db)).toHaveLength(0);
  });
});
