import { describe, expect, it } from "vitest";
import { fixtureText, invoiceV1Output, leaseOutput, marketReportOutput } from "./__tests__/fixtures.js";
import { resolveFields, type FieldResult } from "./extraction.js";
import { fieldsFor } from "./fields.js";
import { prepareText } from "./text.js";

const byField = (results: FieldResult[]) => Object.fromEntries(results.map((r) => [r.fieldName, r]));

describe("resolveFields on the real fixtures", () => {
  it("invoice v1: every field verified and normalized", () => {
    const text = prepareText(fixtureText("invoice-001"));
    const r = byField(resolveFields(fieldsFor("invoice"), invoiceV1Output, text));
    expect(r.invoice_number).toMatchObject({ kind: "value", normalizedValue: "INV-2025-0847" });
    expect(r.issue_date).toMatchObject({ kind: "value", normalizedValue: "2025-09-14" });
    expect(r.due_date).toMatchObject({ kind: "value", normalizedValue: "2025-10-14" });
    expect(r.vendor_name).toMatchObject({ kind: "value", normalizedValue: "MERIDIAN OFFICE SUPPLIES LLC" });
    expect(r.total_amount).toMatchObject({
      kind: "value",
      rawValue: "$5,230.29",
      normalizedValue: "5230.29",
      currency: "USD",
      evidence: "Total Due: $5,230.29",
    });
  });

  it("lease: line-wrapped evidence is kept with original positions; words become numbers", () => {
    const text = prepareText(fixtureText("lease-excerpt-001"));
    const r = byField(resolveFields(fieldsFor("lease"), leaseOutput, text));
    const tenant = r.tenant_name;
    if (tenant?.kind !== "value") throw new Error("tenant_name should be a value");
    expect(text.source.slice(tenant.evidenceStart, tenant.evidenceEnd)).toBe(tenant.evidence);
    expect(tenant.evidence).toContain("\n");
    expect(r.lease_start).toMatchObject({ normalizedValue: "2025-03-01" });
    expect(r.term_months).toMatchObject({ rawValue: "twenty-four (24)", normalizedValue: "24" });
    expect(r.monthly_rent).toMatchObject({ normalizedValue: "2350.00", currency: "USD" });
    expect(r.security_deposit).toMatchObject({ normalizedValue: "3525.00", currency: "USD" });
  });

  it("market report: the absent median household income is a gap with the model's reason", () => {
    const text = prepareText(fixtureText("market-report-excerpt-001"));
    const r = byField(resolveFields(fieldsFor("market_report"), marketReportOutput, text));
    expect(r.median_household_income).toEqual({
      kind: "gap",
      fieldName: "median_household_income",
      fieldType: "money",
      gapReason: "not found in document: The report does not state a median household income.",
    });
    expect(r.vacancy_rate).toMatchObject({ normalizedValue: "4.2" });
    expect(r.year_over_year_rent_growth).toMatchObject({ normalizedValue: "3.8" });
    expect(r.average_rent_1br).toMatchObject({ normalizedValue: "1985.00", currency: "USD" });
  });
});

describe("resolveFields never keeps a guess", () => {
  const text = prepareText(fixtureText("market-report-excerpt-001"));
  const fields = fieldsFor("market_report");

  it("a hallucinated median income becomes a gap, and its invented quote is not kept", () => {
    const r = byField(
      resolveFields(
        fields,
        {
          ...marketReportOutput,
          median_household_income: {
            raw_value: "$78,400",
            evidence: "Median household income in the submarket was $78,400",
            gap_reason: null,
          },
        },
        text,
      ),
    );
    expect(r.median_household_income).toMatchObject({
      kind: "gap",
      gapReason: 'evidence rejected: quoted "Median household income in the submarket was $78,400" not found in text',
    });
    expect(r.median_household_income).not.toHaveProperty("evidence");
  });

  it("a real quote attached to the wrong number (2-bedroom rent for 1-bedroom) becomes a gap", () => {
    const r = byField(
      resolveFields(
        fields,
        {
          ...marketReportOutput,
          average_rent_1br: {
            raw_value: "$2,540",
            evidence: "Average asking rent for a one-bedroom unit reached $1,985 per month",
            gap_reason: null,
          },
        },
        text,
      ),
    );
    expect(r.average_rent_1br).toMatchObject({ kind: "gap", gapReason: expect.stringMatching(/^evidence rejected: value "\$2,540" not found in quoted "Average asking rent/) });
  });

  it("a verified value that can't be normalized becomes a gap", () => {
    const r = byField(
      resolveFields(
        fields,
        {
          ...marketReportOutput,
          // In the quote verbatim, but two different percentages: can't pick one.
          vacancy_rate: { raw_value: "4.2%, down from 4.9%", evidence: "declined to 4.2%, down from\n4.9%", gap_reason: null },
        },
        text,
      ),
    );
    expect(r.vacancy_rate).toMatchObject({ kind: "gap", gapReason: expect.stringMatching(/^value rejected/) });
  });

  it("a field missing from the response is a gap, not dropped", () => {
    const { report_quarter: _omit, ...partial } = marketReportOutput;
    const results = resolveFields(fields, partial, text);
    expect(results).toHaveLength(fields.length);
    expect(byField(results).report_quarter).toMatchObject({ kind: "gap", gapReason: /missing/ });
  });
});
