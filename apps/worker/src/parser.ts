// PDF → text. The parser name and version are stored with every version's
// text, so a future parser change never silently alters old versions' evidence.
import { extractText, getDocumentProxy } from "unpdf";

export const PARSER_NAME = "unpdf";
/** Pinned in package.json; parser.test.ts fails if the installed version differs. */
export const PARSER_VERSION = "2.2.2";

export type ParseResult = { ok: true; text: string } | { ok: false; kind: "parse_error" | "no_text"; error: string };

export async function parsePdf(bytes: Uint8Array): Promise<ParseResult> {
  let text: string;
  try {
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    ({ text } = await extractText(pdf, { mergePages: true }));
  } catch (err) {
    return { ok: false, kind: "parse_error", error: `could not parse the PDF: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (text.trim().length === 0) {
    return { ok: false, kind: "no_text", error: "the PDF has no extractable text (scanned or image-only PDFs are not supported)" };
  }
  return { ok: true, text };
}
