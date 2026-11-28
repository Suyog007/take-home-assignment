import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "./client.js";
import { createDocumentWithFirstVersion } from "./documents.js";
import { LLM_CALL_HISTORY_ORDER } from "./llm-calls.js";
import { TEST_DATABASE_URL, truncateAll } from "./testing/index.js";

const db = createDb(TEST_DATABASE_URL);
beforeEach(() => truncateAll(db));
afterAll(() => db.$disconnect());

describe("LLM call history", () => {
  it("orders by run, attempt, then call time — several calls may share an attempt", async () => {
    const { extractionId } = await createDocumentWithFirstVersion(db, {
      type: "invoice",
      title: "t",
      fileName: "f.pdf",
      fileBytes: new TextEncoder().encode("%PDF-1.4 x"),
    });
    const call = (run: number, attempt: number, model: string, isFallback: boolean, at: string) =>
      db.llmCall.create({
        data: {
          extractionId, run, attempt, model, isFallback, provider: "fireworks",
          promptVersion: "extract-v1", request: {}, createdAt: new Date(at),
        },
      });
    // Inserted out of order on purpose.
    await call(2, 1, "primary", false, "2026-11-28T10:05:00.000Z");
    await call(1, 1, "fallback", true, "2026-11-28T10:00:02.000Z");
    await call(1, 1, "primary", false, "2026-11-28T10:00:00.000Z");
    await call(1, 1, "primary", false, "2026-11-28T10:00:01.000Z");
    await call(1, 2, "primary", false, "2026-11-28T10:01:00.000Z");

    const history = await db.llmCall.findMany({ where: { extractionId }, orderBy: [...LLM_CALL_HISTORY_ORDER] });
    expect(history.map((c) => [c.run, c.attempt, c.model, c.createdAt.toISOString().slice(14, 19)])).toEqual([
      [1, 1, "primary", "00:00"],
      [1, 1, "primary", "00:01"],
      [1, 1, "fallback", "00:02"],
      [1, 2, "primary", "01:00"],
      [2, 1, "primary", "05:00"],
    ]);
  });

  it("rejects run or attempt below 1", async () => {
    const { extractionId } = await createDocumentWithFirstVersion(db, {
      type: "invoice", title: "t", fileName: "f.pdf", fileBytes: new TextEncoder().encode("%PDF-1.4 y"),
    });
    const base = { extractionId, provider: "fake", model: "m", promptVersion: "p", request: {} };
    await expect(db.llmCall.create({ data: { ...base, run: 0, attempt: 1 } })).rejects.toThrow(/llm_calls_run_positive/);
    await expect(db.llmCall.create({ data: { ...base, run: 1, attempt: 0 } })).rejects.toThrow(/llm_calls_attempt_positive/);
  });
});
