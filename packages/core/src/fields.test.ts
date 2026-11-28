import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FIELD_DEFINITIONS, fieldsFor, isDocumentType } from "./fields.js";

describe("field definitions", () => {
  it("match fixtures/expected-fields.json exactly", () => {
    const file = path.resolve(import.meta.dirname, "../../../fixtures/expected-fields.json");
    const expected: unknown = JSON.parse(readFileSync(file, "utf8"));
    expect(FIELD_DEFINITIONS).toEqual(expected);
  });

  it("cover every document type in the manifest", () => {
    const file = path.resolve(import.meta.dirname, "../../../fixtures/documents.json");
    const manifest = JSON.parse(readFileSync(file, "utf8")) as { type: string }[];
    for (const { type } of manifest) {
      expect(isDocumentType(type)).toBe(true);
      if (isDocumentType(type)) expect(fieldsFor(type).length).toBeGreaterThan(0);
    }
  });

  it("rejects unknown document types", () => {
    expect(isDocumentType("receipt")).toBe(false);
  });
});
