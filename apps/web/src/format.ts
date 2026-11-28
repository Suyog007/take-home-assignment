// How values are shown to a reviewer. Display only — stored values stay canonical.
import type { FieldType, ValueDto } from "@lomi/core";

/** "6126.45" → "6,126.45" without going through floats. */
function groupThousands(decimal: string): string {
  const [int = "", frac] = decimal.replace(/^-/, "").split(".");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${decimal.startsWith("-") ? "-" : ""}${grouped}${frac !== undefined ? `.${frac}` : ""}`;
}

export function formatValue(type: FieldType, value: string | null, currency: string | null): string {
  if (value === null) return "—";
  switch (type) {
    case "money":
      return `${groupThousands(value)}${currency ? ` ${currency}` : ""}`;
    case "percent":
      return `${value}%`;
    default:
      return value;
  }
}

/** The raw text is worth showing only when it differs from what's displayed ("$6,126.45" vs "6,126.45 USD"). */
export function rawIfDifferent(v: Pick<ValueDto, "fieldType" | "rawValue" | "normalizedValue" | "currency">): string | null {
  if (v.rawValue === null) return null;
  const raw = v.rawValue.trim();
  const shown = formatValue(v.fieldType, v.normalizedValue, v.currency);
  return raw === shown || raw === v.normalizedValue ? null : raw;
}

export function fieldLabel(field: string): string {
  return field.replaceAll("_", " ");
}

export function timeAgo(iso: string | null, now = Date.now()): string {
  if (!iso) return "";
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return new Date(iso).toLocaleString();
}

/**
 * Corrections that are valid but unusual enough to double-check before saving.
 * A warning, not a rule: credit notes can be negative, a prorated term can be
 * fractional — and the field definitions don't say which fields forbid it.
 */
export function correctionWarning(type: FieldType, input: string): string | null {
  const v = input.trim();
  if (type === "money" && (/^-|^\(.*\)$|\s-\d|-\$|\$-/.test(v))) return "This is a negative amount. Save it only if the document really shows a negative amount (e.g. a credit).";
  if (type === "number" && /-\s*\d/.test(v)) return "This is a negative number. Is that right?";
  if (type === "number" && /\d\.\d*[1-9]/.test(v)) return "This is not a whole number. Is that right?";
  return null;
}
