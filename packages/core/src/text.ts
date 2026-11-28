// Text normalization for evidence matching. Applied identically to the document
// text and to quotes, so "verbatim" tolerates only presentation differences
// (line wraps, runs of spaces, curly vs straight quotes, dash variants, Unicode
// compatibility forms) — never different words.
//
// Every normalized character remembers which source character produced it, so a
// match found in normalized space maps back to exact positions in the stored
// text (needed to highlight line-wrapped quotes correctly).

const CHAR_MAP: Record<string, string> = {
  "\u2018": "'", "\u2019": "'", "\u201A": "'", "\u201B": "'", "\u2032": "'",
  "\u201C": '"', "\u201D": '"', "\u201E": '"', "\u201F": '"', "\u2033": '"',
  "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2013": "-", "\u2014": "-", "\u2015": "-", "\u2212": "-",
};

// Invisible characters PDF extractors emit (zero-width spaces/joiners, BOM, soft hyphen).
const INVISIBLE = /[\u200B-\u200D\u2060\uFEFF\u00AD]/u;
const WHITESPACE = /\s/u;

export interface PreparedText {
  /** The original text, exactly as stored. */
  source: string;
  /** Normalized text used for matching. */
  normalized: string;
  /** origin[i] = index in `source` of the character that produced normalized[i]. */
  origin: number[];
}

export function prepareText(source: string): PreparedText {
  let normalized = "";
  const origin: number[] = [];
  let whitespaceStart = -1;

  for (let i = 0; i < source.length; ) {
    const ch = String.fromCodePoint(source.codePointAt(i) ?? 0);
    const width = ch.length;

    if (WHITESPACE.test(ch)) {
      if (whitespaceStart < 0) whitespaceStart = i;
    } else if (!INVISIBLE.test(ch)) {
      // A run of whitespace becomes one space; leading/trailing runs are dropped.
      if (whitespaceStart >= 0 && normalized.length > 0) {
        normalized += " ";
        origin.push(whitespaceStart);
      }
      whitespaceStart = -1;

      const mapped = CHAR_MAP[ch] ?? ch.normalize("NFKC");
      for (let k = 0; k < mapped.length; k++) origin.push(i);
      normalized += mapped;
    }
    i += width;
  }

  return { source, normalized, origin };
}

export function normalizeText(value: string): string {
  return prepareText(value).normalized;
}

/** Map a [start, end) range in normalized space back to a [start, end) range in source. */
export function toSourceRange(text: PreparedText, start: number, end: number): { start: number; end: number } {
  const first = text.origin[start];
  const last = text.origin[end - 1];
  if (first === undefined || last === undefined || end <= start) {
    throw new RangeError(`normalized range [${start}, ${end}) is outside the text`);
  }
  const lastWidth = String.fromCodePoint(text.source.codePointAt(last) ?? 0).length;
  return { start: first, end: last + lastWidth };
}

/** All start indices of `needle` in `haystack` (overlapping matches included). */
export function occurrences(haystack: string, needle: string): number[] {
  const found: number[] = [];
  if (needle.length === 0) return found;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + 1)) found.push(i);
  return found;
}
