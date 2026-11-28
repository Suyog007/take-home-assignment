import { describe, expect, it } from "vitest";
import { fixtureText } from "./__tests__/fixtures.js";
import { MIN_EVIDENCE_LENGTH, verifyEvidence } from "./evidence.js";
import { prepareText } from "./text.js";

const lease = prepareText(fixtureText("lease-excerpt-001"));
const invoiceV1 = prepareText(fixtureText("invoice-001"));
const invoiceV2 = prepareText(fixtureText("invoice-001.v2"));
const report = prepareText(fixtureText("market-report-excerpt-001"));

describe("verifyEvidence — line-wrapped quotes (lease)", () => {
  // In the parsed text: 'between Harborview\nResidential LP ("Landlord") and Dana Okafor ("Tenant").'
  const quote = 'Harborview Residential LP ("Landlord") and Dana Okafor ("Tenant")';

  it("accepts a quote the model joined with a space where the PDF has a line break", () => {
    const check = verifyEvidence(lease, quote, "Dana Okafor");
    expect(check.ok).toBe(true);
  });

  it("returns positions in the ORIGINAL stored text, so the highlight covers the wrapped passage", () => {
    const check = verifyEvidence(lease, quote, "Dana Okafor");
    if (!check.ok) throw new Error(check.reason);
    const expected = 'Harborview\nResidential LP ("Landlord") and Dana Okafor ("Tenant")';
    expect(lease.source.slice(check.start, check.end)).toBe(expected);
    expect(check.quote).toBe(expected);
    expect(check.start).toBe(lease.source.indexOf("Harborview\nResidential"));
  });

  it("maps the term quote across its line break too", () => {
    const check = verifyEvidence(lease, "The initial term of this Lease shall be twenty-four (24) months", "twenty-four (24)");
    if (!check.ok) throw new Error(check.reason);
    expect(check.quote).toBe("The initial term of this Lease shall be twenty-four (24)\nmonths");
  });

  it("accepts curly quotes from the model against straight quotes in the PDF", () => {
    const curly = "Harborview Residential LP (\u201CLandlord\u201D) and Dana Okafor (\u201CTenant\u201D)";
    expect(verifyEvidence(lease, curly, "Dana Okafor").ok).toBe(true);
  });
});

describe("verifyEvidence — hallucination defence", () => {
  it("rejects a plausible but invented passage", () => {
    const check = verifyEvidence(report, "Median household income in the submarket was $78,400", "$78,400");
    expect(check).toEqual({
      ok: false,
      reason: 'quoted "Median household income in the submarket was $78,400" not found in text',
    });
  });

  it("rejects a near-miss paraphrase (no fuzzy matching)", () => {
    // Real text: "The overall vacancy rate declined to 4.2%"
    expect(verifyEvidence(report, "The overall vacancy rate fell to 4.2%", "4.2%").ok).toBe(false);
    expect(verifyEvidence(report, "the overall vacancy rate declined to 4.2%", "4.2%").ok).toBe(false);
  });

  it("rejects a real quote when the value is not in it", () => {
    const check = verifyEvidence(invoiceV1, "Total Due: $5,230.29", "$4,815.00");
    expect(check).toEqual({ ok: false, reason: 'value "$4,815.00" not found in quoted "Total Due: $5,230.29"' });
  });

  it("validates against the version being extracted, not another version", () => {
    expect(verifyEvidence(invoiceV2, "Due Date: 2025-11-13", "2025-11-13").ok).toBe(true);
    expect(verifyEvidence(invoiceV1, "Due Date: 2025-11-13", "2025-11-13").ok).toBe(false);
  });

  it("rejects quotes too short to prove anything", () => {
    const check = verifyEvidence(report, "4.2%", "4.2%");
    expect(check).toMatchObject({ ok: false, reason: expect.stringMatching(/^quoted "4\.2%" is too short/) });
    expect("4.2%".length).toBeLessThan(MIN_EVIDENCE_LENGTH);
  });

  it("truncates very long claimed quotes in the reason", () => {
    const check = verifyEvidence(report, `Invented ${"x".repeat(500)} $1`, "$1");
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason.length).toBeLessThan(260);
  });

  it("rejects empty evidence and empty values", () => {
    expect(verifyEvidence(report, "   ", "x").ok).toBe(false);
    expect(verifyEvidence(report, "Reporting Period: Q3 2025", " ").ok).toBe(false);
  });
});

describe("verifyEvidence — repeated passages", () => {
  it("reports how many times a quote appears and uses the first", () => {
    // "2025-09-14" appears twice in v2 (issue date + the new "supersedes" sentence).
    const check = verifyEvidence(invoiceV2, "2025-09-14", "2025-09-14");
    if (!check.ok) throw new Error(check.reason);
    expect(check.occurrences).toBe(2);
    expect(check.start).toBe(invoiceV2.source.indexOf("2025-09-14"));
  });
});
