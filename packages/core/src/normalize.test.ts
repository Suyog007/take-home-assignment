import { describe, expect, it } from "vitest";
import { normalizeValue } from "./normalize.js";

const value = (v: string, currency: string | null = null) => ({ ok: true, value: v, currency });
const failure = (pattern: RegExp) => ({ ok: false, reason: expect.stringMatching(pattern) });

describe("normalizeValue — date", () => {
  it.each([
    ["2025-09-14", "2025-09-14"],
    ["March 1, 2025", "2025-03-01"],
    ["Mar. 1, 2025", "2025-03-01"],
    ["March 1st, 2025", "2025-03-01"],
    ["1 March 2025", "2025-03-01"],
    ["February 28, 2027", "2027-02-28"],
    ["10/14/2025", "2025-10-14"], // only month/day is valid
    ["14/10/2025", "2025-10-14"], // only day/month is valid
  ])("%s → %s", (raw, iso) => {
    expect(normalizeValue("date", raw)).toEqual(value(iso));
  });

  it("rejects ambiguous numeric dates instead of guessing", () => {
    expect(normalizeValue("date", "03/01/2025")).toEqual(failure(/ambiguous/));
  });

  it("rejects impossible dates and unknown formats", () => {
    expect(normalizeValue("date", "February 30, 2025")).toEqual(failure(/not a valid calendar date/));
    expect(normalizeValue("date", "Smarch 1, 2025")).toEqual(failure(/unknown month/));
    expect(normalizeValue("date", "next Tuesday")).toEqual(failure(/unrecognized date format/));
  });
});

describe("normalizeValue — money", () => {
  it.each([
    ["$5,230.29", "5230.29", "USD"],
    ["$1,985", "1985.00", "USD"],
    ["USD 2,350.00", "2350.00", "USD"],
    ["3525", "3525.00", null],
    ["(1,000.00)", "-1000.00", null],
    ["$0.50", "0.50", "USD"],
    ["$12.345", "12.345", "USD"],
  ])("%s → %s %s", (raw, amount, currency) => {
    expect(normalizeValue("money", raw)).toEqual(value(amount, currency));
  });

  it("never goes through floating point", () => {
    expect(normalizeValue("money", "$6,126.45")).toEqual(value("6126.45", "USD"));
    expect(normalizeValue("money", "$0.10")).toEqual(value("0.10", "USD"));
  });

  it("rejects values with no amount, several amounts, or conflicting currencies", () => {
    expect(normalizeValue("money", "not stated")).toEqual(failure(/no number/));
    expect(normalizeValue("money", "$4,815.00 / $5,230.29")).toEqual(failure(/several numbers/));
    expect(normalizeValue("money", "$5 EUR")).toEqual(failure(/conflicting currencies/));
  });

  it("refuses formats it would have to guess (European separators) rather than misreading them", () => {
    expect(normalizeValue("money", "€1.234,50")).toEqual(failure(/no number/));
    expect(normalizeValue("number", "1.234,5")).toEqual(failure(/no number/));
  });
});

describe("normalizeValue — number", () => {
  it.each([
    ["24", "24"],
    ["twenty-four (24)", "24"],
    ["twenty-four", "24"],
    ["one hundred and five", "105"],
    ["1,200", "1200"],
    ["2.50", "2.5"],
  ])("%s → %s", (raw, n) => {
    expect(normalizeValue("number", raw)).toEqual(value(n));
  });

  it("rejects when the written number and digits disagree or nothing is numeric", () => {
    expect(normalizeValue("number", "24 or 36")).toEqual(failure(/several numbers/));
    expect(normalizeValue("number", "a couple")).toEqual(failure(/no number/));
  });
});

describe("normalizeValue — percent", () => {
  it.each([
    ["4.2%", "4.2"],
    ["3.8 %", "3.8"],
    ["8.625%", "8.625"],
    ["4.2 percent", "4.2"],
    ["4.20", "4.2"],
  ])("%s → %s (as written, not a fraction)", (raw, p) => {
    expect(normalizeValue("percent", raw)).toEqual(value(p));
  });

  it("rejects non-percentages", () => {
    expect(normalizeValue("percent", "4.2 basis points")).toEqual(failure(/not a percentage/));
  });
});

describe("normalizeValue — string", () => {
  it("keeps the value as printed, whitespace collapsed", () => {
    expect(normalizeValue("string", "  MERIDIAN OFFICE\nSUPPLIES LLC ")).toEqual(value("MERIDIAN OFFICE SUPPLIES LLC"));
  });

  it("rejects empty strings", () => {
    expect(normalizeValue("string", "   ")).toEqual(failure(/empty/));
  });
});
