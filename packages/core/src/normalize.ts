// Raw value (exactly as written in the document) → canonical normalized value.
// Deterministic and string-based: no floats, so "5,230.29" can never become 5230.2899.
//
//   string  → whitespace-collapsed, as printed (case kept)
//   date    → ISO YYYY-MM-DD; numeric dates only when day/month order is unambiguous
//   money   → decimal string with at least 2 decimals, plus ISO currency when stated
//   number  → decimal string ("24"); accepts digits or English number words
//   percent → decimal string of the number as written ("4.2" for "4.2%")
import type { FieldType } from "./fields.js";
import { normalizeText } from "./text.js";

export type Normalized =
  | { ok: true; value: string; currency: string | null }
  | { ok: false; reason: string };

const ok = (value: string, currency: string | null = null): Normalized => ({ ok: true, value, currency });
const fail = (reason: string): Normalized => ({ ok: false, reason });

export function normalizeValue(type: FieldType, raw: string): Normalized {
  const value = normalizeText(raw);
  if (value.length === 0) return fail("value is empty");
  switch (type) {
    case "string":
      return ok(value);
    case "date":
      return normalizeDate(value);
    case "money":
      return normalizeMoney(value);
    case "number":
      return normalizeNumber(value);
    case "percent":
      return normalizePercent(value);
  }
}

// ---------------------------------------------------------------- dates

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

function monthNumber(name: string): number | undefined {
  const key = name.toLowerCase();
  const full: Record<string, number> = {
    january: 1, february: 2, march: 3, april: 4, june: 6, july: 7, august: 8,
    september: 9, october: 10, november: 11, december: 12,
  };
  return full[key] ?? MONTHS[key];
}

function isoDate(year: number, month: number, day: number): string | undefined {
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return undefined;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function normalizeDate(value: string): Normalized {
  const v = value.replace(/\.$/, "");
  let m: RegExpExecArray | null;
  let iso: string | undefined;

  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(v))) {
    iso = isoDate(Number(m[1]), Number(m[2]), Number(m[3]));
  } else if ((m = /^([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/.exec(v))) {
    // March 1, 2025 · Mar. 1 2025 · March 1st, 2025
    const month = monthNumber(m[1] ?? "");
    if (month === undefined) return fail(`unknown month "${m[1]}"`);
    iso = isoDate(Number(m[3]), month, Number(m[2]));
  } else if ((m = /^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\.?,?\s+(\d{4})$/.exec(v))) {
    // 1 March 2025
    const month = monthNumber(m[2] ?? "");
    if (month === undefined) return fail(`unknown month "${m[2]}"`);
    iso = isoDate(Number(m[3]), month, Number(m[1]));
  } else if ((m = /^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/.exec(v))) {
    // Numeric: accept only when exactly one of month/day and day/month is a real date.
    const a = Number(m[1]);
    const b = Number(m[2]);
    const year = Number(m[3]);
    const monthFirst = isoDate(year, a, b);
    const dayFirst = isoDate(year, b, a);
    if (monthFirst && dayFirst && monthFirst !== dayFirst) {
      return fail(`ambiguous numeric date "${value}" (day/month order unknown)`);
    }
    iso = monthFirst ?? dayFirst;
  } else {
    return fail(`unrecognized date format "${value}"`);
  }

  return iso ? ok(iso) : fail(`"${value}" is not a valid calendar date`);
}

// ---------------------------------------------------------------- numbers

// A whole number token: "5,230.29", "24", "-3.5". Never a fragment of a longer
// number — "1.234,50" (European format) yields no token instead of "1".
const NUMBER_TOKEN = /(?<![\d.,])-?\d{1,3}(?:,\d{3})+(?:\.\d+)?(?![\d,]|\.\d)|(?<![\d.,])-?\d+(?:\.\d+)?(?![\d,]|\.\d)/g;

/** "1,234.500" → "1234.5" ; "-007" → "-7". String ops only. */
function canonicalDecimal(token: string, minDecimals = 0): string {
  const negative = token.startsWith("-");
  const [intPartRaw = "", fracRaw = ""] = token.replace(/^-/, "").replace(/,/g, "").split(".");
  const intPart = intPartRaw.replace(/^0+(?=\d)/, "");
  let frac = fracRaw.replace(/0+$/, "");
  if (frac.length < minDecimals) frac = frac.padEnd(minDecimals, "0");
  const body = frac.length > 0 ? `${intPart}.${frac}` : intPart;
  return negative && /[1-9]/.test(body) ? `-${body}` : body;
}

function singleNumber(value: string): { token: string } | { error: string } {
  const tokens = [...value.matchAll(NUMBER_TOKEN)].map((t) => t[0]);
  const distinct = [...new Set(tokens.map((t) => canonicalDecimal(t)))];
  if (distinct.length === 0) return { error: `no number found in "${value}"` };
  if (distinct.length > 1) return { error: `ambiguous: several numbers in "${value}"` };
  return { token: tokens[0] ?? "" };
}

const UNITS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = {
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

/** English number words 0–999 ("twenty-four", "one hundred and five"). */
function parseNumberWords(value: string): number | undefined {
  const words = value.toLowerCase().split(/[\s-]+/).filter((w) => w !== "and" && w.length > 0);
  if (words.length === 0) return undefined;
  let total = 0;
  let current = 0;
  for (const word of words) {
    if (word in UNITS) current += UNITS[word] ?? 0;
    else if (word in TENS) current += TENS[word] ?? 0;
    else if (word === "hundred" && current > 0) current *= 100;
    else return undefined;
  }
  total += current;
  return total;
}

function normalizeNumber(value: string): Normalized {
  const found = singleNumber(value);
  if ("token" in found) return ok(canonicalDecimal(found.token));
  const words = parseNumberWords(value);
  return words === undefined ? fail(found.error) : ok(String(words));
}

// ---------------------------------------------------------------- money

const CURRENCY_SYMBOLS: Record<string, string> = { $: "USD", "€": "EUR", "£": "GBP" };
const CURRENCY_CODES = ["USD", "EUR", "GBP", "CAD", "AUD"];

function normalizeMoney(value: string): Normalized {
  const accounting = /^\((.*)\)$/.exec(value); // (1,000.00) = negative
  const body = accounting ? accounting[1] ?? "" : value;

  const found = singleNumber(body);
  if ("error" in found) return fail(found.error);

  const symbols = [...new Set([...body].filter((c) => c in CURRENCY_SYMBOLS).map((c) => CURRENCY_SYMBOLS[c]))];
  const codes = CURRENCY_CODES.filter((code) => new RegExp(`\\b${code}\\b`).test(body.toUpperCase()));
  const currencies = [...new Set([...symbols, ...codes])];
  if (currencies.length > 1) return fail(`conflicting currencies in "${value}"`);

  const amount = canonicalDecimal(found.token, 2);
  const signed = accounting && !amount.startsWith("-") ? `-${amount}` : amount;
  return ok(signed, currencies[0] ?? null);
}

// ---------------------------------------------------------------- percent

function normalizePercent(value: string): Normalized {
  const found = singleNumber(value);
  if ("error" in found) return fail(found.error);
  if (/\d\s*(%|percent|per cent)/i.test(value) || /^-?[\d.,]+$/.test(value)) {
    return ok(canonicalDecimal(found.token));
  }
  return fail(`"${value}" is not a percentage`);
}
