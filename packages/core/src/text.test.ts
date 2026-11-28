import { describe, expect, it } from "vitest";
import { normalizeText, occurrences, prepareText, toSourceRange } from "./text.js";

describe("normalizeText", () => {
  it("collapses whitespace runs and line breaks to single spaces and trims", () => {
    expect(normalizeText("  Total Due:      $5,230.29 \n\n next\tline  ")).toBe("Total Due: $5,230.29 next line");
  });

  it("maps curly quotes and dash variants to ASCII", () => {
    expect(normalizeText("\u201CTenant\u201D \u2018x\u2019 a\u2013b\u2014c")).toBe('"Tenant" \'x\' a-b-c');
  });

  it("applies Unicode compatibility forms (ligatures, non-breaking space)", () => {
    expect(normalizeText("of\uFB01ce\u00A0supplies")).toBe("office supplies");
  });

  it("drops invisible characters PDF extractors emit", () => {
    expect(normalizeText("INV\u200B-2025\u00AD-0847")).toBe("INV-2025-0847");
  });

  it("does not change letters, digits or case", () => {
    expect(normalizeText("MERIDIAN Office 0847")).toBe("MERIDIAN Office 0847");
  });
});

describe("prepareText / toSourceRange", () => {
  it("maps a normalized match back to exact source positions across a line break", () => {
    const source = "rent of $2,350.00, due on\nthe first   day";
    const text = prepareText(source);
    const needle = "due on the first day";
    const at = text.normalized.indexOf(needle);
    const range = toSourceRange(text, at, at + needle.length);
    expect(source.slice(range.start, range.end)).toBe("due on\nthe first   day");
  });

  it("handles characters that expand under normalization (ligatures)", () => {
    const source = "the of\uFB01ce is open";
    const text = prepareText(source);
    const at = text.normalized.indexOf("office");
    const range = toSourceRange(text, at, at + "office".length);
    expect(source.slice(range.start, range.end)).toBe("of\uFB01ce");
  });

  it("handles astral-plane characters without splitting surrogate pairs", () => {
    const source = "a \u{1D7D9} b";
    const text = prepareText(source);
    const range = toSourceRange(text, 0, text.normalized.length);
    expect(source.slice(range.start, range.end)).toBe(source);
  });

  it("rejects ranges outside the text", () => {
    expect(() => toSourceRange(prepareText("abc"), 2, 10)).toThrow(RangeError);
  });
});

describe("occurrences", () => {
  it("finds every match", () => {
    expect(occurrences("$275.00 x $275.00", "$275.00")).toEqual([0, 10]);
    expect(occurrences("abc", "")).toEqual([]);
  });
});
