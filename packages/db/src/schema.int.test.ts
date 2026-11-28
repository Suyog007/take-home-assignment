import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "./client.js";
import { createDocumentWithFirstVersion } from "./documents.js";
import { TEST_DATABASE_URL, truncateAll } from "./testing/index.js";

// The CHECK constraints and unique indexes are the last line of defence for the
// hard rules; these tests prove Postgres itself rejects violations.
const db = createDb(TEST_DATABASE_URL);

beforeEach(() => truncateAll(db));
afterAll(() => db.$disconnect());

describe("database invariants", () => {
  async function seededValueContext() {
    const created = await createDocumentWithFirstVersion(db, {
      type: "invoice",
      title: "t",
      fileName: "f.pdf",
      fileBytes: new TextEncoder().encode("%PDF-1.4 test"),
    });
    return { versionId: created.versionId, extractionId: created.extractionId };
  }

  it("allows exactly one extraction per version", async () => {
    const { versionId } = await seededValueContext();
    await expect(db.extraction.create({ data: { versionId } })).rejects.toThrow();
  });

  it("rejects a value that has both evidence and a gap reason", async () => {
    const ctx = await seededValueContext();
    await expect(
      db.extractedValue.create({
        data: {
          ...ctx,
          fieldName: "total_amount",
          fieldType: "money",
          rawValue: "$1.00",
          normalizedValue: "1.00",
          evidence: "Total Due: $1.00",
          evidenceStart: 0,
          evidenceEnd: 16,
          gapReason: "not found",
        },
      }),
    ).rejects.toThrow(/extracted_values_value_xor_gap/);
  });

  it("rejects a value without evidence (unverified values can't be stored)", async () => {
    const ctx = await seededValueContext();
    await expect(
      db.extractedValue.create({
        data: { ...ctx, fieldName: "total_amount", fieldType: "money", rawValue: "$1.00", normalizedValue: "1.00" },
      }),
    ).rejects.toThrow(/extracted_values_value_xor_gap/);
  });

  it("rejects a duplicate value for the same version and field", async () => {
    const ctx = await seededValueContext();
    const gap = { ...ctx, fieldName: "due_date", fieldType: "date" as const, gapReason: "not found" };
    await db.extractedValue.create({ data: gap });
    await expect(db.extractedValue.create({ data: gap })).rejects.toThrow();
  });

  it("rejects a second review built on the same base (including the first review)", async () => {
    const ctx = await seededValueContext();
    const value = await db.extractedValue.create({
      data: { ...ctx, fieldName: "due_date", fieldType: "date", gapReason: "not found" },
    });
    const first = { valueId: value.id, decision: "approved" as const, reviewer: "a" };
    await db.review.create({ data: first });
    await expect(db.review.create({ data: { ...first, reviewer: "b" } })).rejects.toThrow();
  });

  it("allows approving a gap (confirmed, not in the document) and correcting one", async () => {
    const ctx = await seededValueContext();
    const gap = await db.extractedValue.create({
      data: { ...ctx, fieldName: "median_household_income", fieldType: "money", gapReason: "not in document" },
    });
    const approval = await db.review.create({
      data: { valueId: gap.id, decision: "approved", reviewer: "a", note: "confirmed, not in the document" },
    });
    await expect(
      db.review.create({
        data: {
          valueId: gap.id,
          decision: "corrected",
          correctedValue: "85000.00",
          correctedCurrency: "USD",
          reviewer: "b",
          basedOnReviewId: approval.id,
        },
      }),
    ).resolves.toBeDefined();
  });

  it("rejects a correction without a value", async () => {
    const ctx = await seededValueContext();
    const gap = await db.extractedValue.create({
      data: { ...ctx, fieldName: "due_date", fieldType: "date", gapReason: "not found" },
    });
    await expect(
      db.review.create({ data: { valueId: gap.id, decision: "corrected", reviewer: "a" } }),
    ).rejects.toThrow(/reviews_corrected_has_value/);
  });

  it("rejects an extracting row without an owner or lease", async () => {
    const { extractionId } = await seededValueContext();
    await expect(
      db.extraction.update({ where: { id: extractionId }, data: { status: "extracting" } }),
    ).rejects.toThrow(/extractions_extracting_is_owned/);
  });

  it("rejects a failed extraction without a stored error", async () => {
    const { extractionId } = await seededValueContext();
    await expect(
      db.extraction.update({ where: { id: extractionId }, data: { status: "failed" } }),
    ).rejects.toThrow(/extractions_failed_has_error/);
  });
});
