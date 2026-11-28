import { describe, expect, it } from "vitest";
import { fixtureText, invoiceV1Output, invoiceV2Output } from "./__tests__/fixtures.js";
import { decideCarryOver, type PreviousValue } from "./carry-over.js";
import { resolveFields, type FieldResult } from "./extraction.js";
import { fieldsFor } from "./fields.js";
import type { LlmOutput } from "./llm-output.js";
import { prepareText } from "./text.js";

const fields = fieldsFor("invoice");
const v1Text = prepareText(fixtureText("invoice-001"));
const v2Text = prepareText(fixtureText("invoice-001.v2"));

/** v1 as stored after extraction, with every value reviewed (unless told otherwise). */
function storedV1(output: LlmOutput = invoiceV1Output, reviewed = true): Map<string, PreviousValue> {
  return new Map(
    resolveFields(fields, output, v1Text).map((r) => [
      r.fieldName,
      {
        valueId: `v1-${r.fieldName}`,
        normalizedValue: r.kind === "value" ? r.normalizedValue : null,
        currency: r.kind === "value" ? r.currency : null,
        evidence: r.kind === "value" ? r.evidence : null,
        latestReviewId: reviewed ? `review-${r.fieldName}` : null,
      },
    ]),
  );
}

function decideAll(previous: Map<string, PreviousValue>, v2Output: LlmOutput) {
  const current: FieldResult[] = resolveFields(fields, v2Output, v2Text);
  return Object.fromEntries(
    current.map((c) => [c.fieldName, decideCarryOver(previous.get(c.fieldName) ?? null, c, v2Text)]),
  );
}

const pendingFields = (decisions: Record<string, { result: string }>) =>
  Object.entries(decisions)
    .filter(([, d]) => d.result !== "carried_over")
    .map(([field]) => field)
    .sort();

describe("invoice v1 → v2 (acceptance)", () => {
  it("leaves exactly due_date and total_amount for re-review", () => {
    const decisions = decideAll(storedV1(), invoiceV2Output);
    expect(pendingFields(decisions)).toEqual(["due_date", "total_amount"]);
    expect(decisions.due_date).toMatchObject({ result: "evidence_changed", previousValueId: "v1-due_date" });
    expect(decisions.total_amount).toMatchObject({ result: "evidence_changed", previousValueId: "v1-total_amount" });
  });

  it("carries the latest review of each unchanged value", () => {
    const decisions = decideAll(storedV1(), invoiceV2Output);
    for (const field of ["invoice_number", "issue_date", "vendor_name"]) {
      expect(decisions[field]).toEqual({
        result: "carried_over",
        previousValueId: `v1-${field}`,
        carriedFromReviewId: `review-${field}`,
      });
    }
  });

  it("still carries over when the model quotes an unchanged field from a different passage", () => {
    // v2 adds "This revised invoice supersedes the version issued on 2025-09-14 ..."
    const requoted: LlmOutput = {
      ...invoiceV2Output,
      issue_date: {
        raw_value: "2025-09-14",
        evidence: "This revised invoice supersedes the version issued on 2025-09-14",
        gap_reason: null,
      },
    };
    expect(pendingFields(decideAll(storedV1(), requoted))).toEqual(["due_date", "total_amount"]);
  });

  it("is unaffected by the text shifting (v2 inserts '(REVISED)' and a paragraph)", () => {
    expect(v2Text.source.indexOf("Invoice Number")).not.toBe(v1Text.source.indexOf("Invoice Number"));
    expect(pendingFields(decideAll(storedV1(), invoiceV2Output))).toEqual(["due_date", "total_amount"]);
  });
});

describe("decideCarryOver rules", () => {
  it("never moves an approval onto a different value, even with unchanged evidence", () => {
    // Same quote line, but the model now reads the value differently.
    const changed: LlmOutput = {
      ...invoiceV2Output,
      vendor_name: { raw_value: "MERIDIAN OFFICE SUPPLIES", evidence: "MERIDIAN OFFICE SUPPLIES LLC", gap_reason: null },
    };
    expect(decideAll(storedV1(), changed).vendor_name).toMatchObject({ result: "value_changed", carriedFromReviewId: null });
  });

  it("does not carry over from an unreviewed value", () => {
    expect(decideAll(storedV1(invoiceV1Output, false), invoiceV2Output).invoice_number).toMatchObject({
      result: "previous_unreviewed",
      carriedFromReviewId: null,
    });
  });

  it("a gap in the new version is always pending (gap → gap included)", () => {
    const gap = { raw_value: null, evidence: null, gap_reason: "not stated" };
    const v1WithGap = storedV1({ ...invoiceV1Output, issue_date: gap });
    const decisions = decideAll(v1WithGap, { ...invoiceV2Output, issue_date: gap });
    expect(decisions.issue_date).toMatchObject({ result: "gap", previousValueId: "v1-issue_date" });
  });

  it("a value that was a gap before is pending as changed evidence", () => {
    const v1WithGap = storedV1({ ...invoiceV1Output, issue_date: { raw_value: null, evidence: null, gap_reason: "x" } });
    expect(decideAll(v1WithGap, invoiceV2Output).issue_date).toMatchObject({ result: "evidence_changed" });
  });

  it("with no previous version everything is pending as new", () => {
    const decisions = decideAll(new Map(), invoiceV2Output);
    for (const d of Object.values(decisions)) expect(d).toEqual({ result: "no_previous", previousValueId: null, carriedFromReviewId: null });
  });
});
