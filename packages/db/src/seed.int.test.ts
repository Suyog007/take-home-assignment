import { readFile } from "node:fs/promises";
import path from "node:path";
import { pino } from "pino";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "./client.js";
import { sha256Hex } from "./documents.js";
import { seedFixtures } from "./seed.js";
import { TEST_DATABASE_URL, truncateAll } from "./testing/index.js";

const fixturesDir = path.resolve(import.meta.dirname, "../../../fixtures");
const silent = pino({ level: "silent" });
const db = createDb(TEST_DATABASE_URL);

beforeEach(() => truncateAll(db));
afterAll(() => db.$disconnect());

async function counts() {
  return {
    documents: await db.document.count(),
    versions: await db.documentVersion.count(),
    extractions: await db.extraction.count(),
  };
}

describe("seedFixtures", () => {
  it("seeds version 1 of each manifest document with a queued extraction", async () => {
    const outcomes = await seedFixtures(db, fixturesDir, silent);

    expect(outcomes.map((o) => o.result)).toEqual(["created", "created", "created"]);
    expect(await counts()).toEqual({ documents: 3, versions: 3, extractions: 3 });

    const versions = await db.documentVersion.findMany({
      include: { extraction: true, document: true },
      orderBy: { documentId: "asc" },
    });
    expect(versions.map((v) => [v.documentId, v.document.type, v.versionNumber])).toEqual([
      ["doc-invoice-001", "invoice", 1],
      ["doc-lease-001", "lease", 1],
      ["doc-report-001", "market_report", 1],
    ]);
    for (const v of versions) {
      expect(v.extraction?.status).toBe("queued");
      expect(v.extraction?.attempt).toBe(0);
      expect(v.parsedText).toBeNull(); // parsing is the worker's job
    }
  });

  it("stores the exact v1 bytes and their SHA-256, never the v2 file", async () => {
    await seedFixtures(db, fixturesDir, silent);
    const v1 = await readFile(path.join(fixturesDir, "documents/invoice-001.pdf"));
    const v2 = await readFile(path.join(fixturesDir, "documents/invoice-001.v2.pdf"));

    const invoice = await db.documentVersion.findFirstOrThrow({
      where: { documentId: "doc-invoice-001" },
    });
    expect(Buffer.from(invoice.fileBytes).equals(v1)).toBe(true);
    expect(invoice.fileSha256).toBe(sha256Hex(v1));
    expect(invoice.fileSize).toBe(v1.byteLength);
    expect(await db.documentVersion.count({ where: { fileSha256: sha256Hex(v2) } })).toBe(0);
  });

  it("is idempotent: a second run changes nothing", async () => {
    await seedFixtures(db, fixturesDir, silent);
    const before = await db.extraction.findMany({ orderBy: { id: "asc" } });

    const outcomes = await seedFixtures(db, fixturesDir, silent);

    expect(outcomes.every((o) => o.result === "already_present")).toBe(true);
    expect(await counts()).toEqual({ documents: 3, versions: 3, extractions: 3 });
    expect(await db.extraction.findMany({ orderBy: { id: "asc" } })).toEqual(before);
  });

  it("is safe when two seeds race", async () => {
    await Promise.all([
      seedFixtures(db, fixturesDir, silent),
      seedFixtures(db, fixturesDir, silent),
    ]);
    expect(await counts()).toEqual({ documents: 3, versions: 3, extractions: 3 });
  });
});
