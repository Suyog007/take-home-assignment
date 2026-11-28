import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { blankPdf } from "./__tests__/pdfs.js";
import { PARSER_VERSION, parsePdf } from "./parser.js";

const root = path.resolve(import.meta.dirname, "../../..");
const fixture = (name: string) => readFileSync(path.join(root, "fixtures/documents", `${name}.pdf`));
const snapshot = (name: string) => readFileSync(path.join(root, "packages/core/test/fixtures", `${name}.txt`), "utf8");

describe("parsePdf", () => {
  it("pins the installed unpdf version that the stored parser_version claims", () => {
    const pkg = JSON.parse(readFileSync(path.join(import.meta.dirname, "../node_modules/unpdf/package.json"), "utf8")) as { version: string };
    expect(pkg.version).toBe(PARSER_VERSION);
  });

  // The core tests run against these snapshots; this keeps them honest.
  it.each(["invoice-001", "invoice-001.v2", "lease-excerpt-001", "market-report-excerpt-001"])(
    "%s.pdf parses to exactly the text snapshot core's tests use",
    async (name) => {
      const result = await parsePdf(fixture(name));
      expect(result).toEqual({ ok: true, text: snapshot(name) });
    },
  );

  it("a corrupt PDF is a parse_error, not a throw", async () => {
    const result = await parsePdf(Buffer.from("%PDF-1.7\nthis is not really a pdf"));
    expect(result).toMatchObject({ ok: false, kind: "parse_error" });
  });

  it("a PDF without text is no_text", async () => {
    const result = await parsePdf(blankPdf());
    expect(result).toMatchObject({ ok: false, kind: "no_text" });
  });
});
