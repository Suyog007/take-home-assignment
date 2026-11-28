import { describe, expect, it } from "vitest";
import { invoiceV1Output } from "./__tests__/fixtures.js";
import { fieldsFor } from "./fields.js";
import { parseLlmOutput } from "./llm-output.js";

const invoice = fieldsFor("invoice");

describe("parseLlmOutput", () => {
  it("accepts a well-formed response", () => {
    expect(parseLlmOutput(invoice, invoiceV1Output).ok).toBe(true);
  });

  it("treats blank strings as null (common provider quirk)", () => {
    const parsed = parseLlmOutput(invoice, {
      ...invoiceV1Output,
      due_date: { raw_value: "", evidence: " ", gap_reason: "not stated" },
    });
    expect(parsed.ok && parsed.output.due_date).toEqual({ raw_value: null, evidence: null, gap_reason: "not stated" });
  });

  it.each([
    ["a value with a gap reason", { raw_value: "x", evidence: "Due Date: x", gap_reason: "unsure" }],
    ["a value without evidence", { raw_value: "2025-10-14", evidence: null, gap_reason: null }],
    ["evidence without a value", { raw_value: null, evidence: "Due Date: 2025-10-14", gap_reason: null }],
    ["nothing at all", { raw_value: null, evidence: null, gap_reason: null }],
  ])("rejects %s (either/or rule)", (_label, field) => {
    expect(parseLlmOutput(invoice, { ...invoiceV1Output, due_date: field }).ok).toBe(false);
  });

  it("rejects missing fields, unexpected fields and non-objects", () => {
    const { due_date: _omit, ...missing } = invoiceV1Output;
    expect(parseLlmOutput(invoice, missing).ok).toBe(false);
    expect(parseLlmOutput(invoice, { ...invoiceV1Output, payment_terms: invoiceV1Output.due_date }).ok).toBe(false);
    expect(parseLlmOutput(invoice, "INV-2025-0847").ok).toBe(false);
    expect(parseLlmOutput(invoice, null).ok).toBe(false);
  });

  it("explains what was wrong", () => {
    const parsed = parseLlmOutput(invoice, { ...invoiceV1Output, due_date: { raw_value: 1 } });
    expect(parsed).toMatchObject({ ok: false, reason: expect.stringContaining("due_date") });
  });
});
