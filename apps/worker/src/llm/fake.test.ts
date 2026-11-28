import { readFileSync } from "node:fs";
import path from "node:path";
import { buildExtractionPrompt, fieldsFor, parseLlmOutput, prepareText, resolveFields, type DocumentType } from "@lomi/core";
import { describe, expect, it } from "vitest";
import { createFakeProvider, fakeExtract } from "./fake.js";

const snapshot = (name: string) =>
  readFileSync(path.resolve(import.meta.dirname, "../../../../packages/core/test/fixtures", `${name}.txt`), "utf8");

function run(type: DocumentType, name: string, mode: Parameters<typeof fakeExtract>[1] = "normal") {
  const text = snapshot(name);
  const prompt = buildExtractionPrompt(type, fieldsFor(type), text);
  const parsed = parseLlmOutput(fieldsFor(type), fakeExtract(prompt, mode));
  if (!parsed.ok) throw new Error(parsed.reason);
  return Object.fromEntries(resolveFields(fieldsFor(type), parsed.output, prepareText(text)).map((r) => [r.fieldName, r]));
}

describe("fake provider on the fixtures", () => {
  it("invoice v1: all five fields verified", () => {
    const r = run("invoice", "invoice-001");
    expect(Object.values(r).every((f) => f.kind === "value")).toBe(true);
    expect(r.total_amount).toMatchObject({ normalizedValue: "5230.29" });
  });

  it("lease: all five verified, including line-wrapped quotes", () => {
    const r = run("lease", "lease-excerpt-001");
    expect(Object.values(r).every((f) => f.kind === "value")).toBe(true);
    expect(r.term_months).toMatchObject({ normalizedValue: "24" });
  });

  it("market report: median household income is a gap", () => {
    const r = run("market_report", "market-report-excerpt-001");
    expect(r.median_household_income).toMatchObject({ kind: "gap" });
    expect(Object.values(r).filter((f) => f.kind === "value")).toHaveLength(5);
  });

  it("hallucinate mode invents a median income, which evidence validation turns into a gap", () => {
    const r = run("market_report", "market-report-excerpt-001", "hallucinate");
    expect(r.median_household_income).toMatchObject({ kind: "gap", gapReason: expect.stringMatching(/^evidence rejected: quoted .* not found in text$/) });
  });

  it("failure modes and slow mode", async () => {
    const prompt = buildExtractionPrompt("invoice", fieldsFor("invoice"), snapshot("invoice-001"));
    const signal = new AbortController().signal;
    await expect(createFakeProvider({ delayMs: 0, mode: "provider_error" }).complete(prompt, { model: "m", timeoutMs: 1000, signal })).resolves.toMatchObject({
      ok: false,
      kind: "provider_error",
      retryable: true,
    });
    const invalid = await createFakeProvider({ delayMs: 0, mode: "invalid_json" }).complete(prompt, { model: "m", timeoutMs: 1000, signal });
    expect(invalid.ok && (() => JSON.parse(invalid.rawResponse) as unknown)).toThrow();
    // Slow mode longer than the timeout → a provider timeout.
    await expect(createFakeProvider({ delayMs: 500, mode: "normal" }).complete(prompt, { model: "m", timeoutMs: 50, signal })).resolves.toMatchObject({
      ok: false,
      kind: "provider_error",
      error: expect.stringMatching(/timed out/),
    });
  });
});
