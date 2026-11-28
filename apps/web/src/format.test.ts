import { describe, expect, it } from "vitest";
import { formatValue, rawIfDifferent } from "./format.js";

describe("formatValue", () => {
  it("groups money without floats and adds the currency; percent gets its sign", () => {
    expect(formatValue("money", "6126.45", "USD")).toBe("6,126.45 USD");
    expect(formatValue("money", "1234567.00", null)).toBe("1,234,567.00");
    expect(formatValue("percent", "4.2", null)).toBe("4.2%");
    expect(formatValue("date", "2025-03-01", null)).toBe("2025-03-01");
    expect(formatValue("money", null, null)).toBe("—");
  });
});

describe("rawIfDifferent", () => {
  const v = (fieldType: "money" | "date" | "string" | "percent" | "number", rawValue: string, normalizedValue: string, currency: string | null = null) => ({ fieldType, rawValue, normalizedValue, currency });
  it("shows the raw text only when it differs from what's displayed", () => {
    expect(rawIfDifferent(v("money", "$6,126.45", "6126.45", "USD"))).toBe("$6,126.45");
    expect(rawIfDifferent(v("date", "March 1, 2025", "2025-03-01"))).toBe("March 1, 2025");
    expect(rawIfDifferent(v("number", "twenty-four (24)", "24"))).toBe("twenty-four (24)");
    expect(rawIfDifferent(v("date", "2025-09-14", "2025-09-14"))).toBeNull();
    expect(rawIfDifferent(v("string", "INV-2025-0847", "INV-2025-0847"))).toBeNull();
    expect(rawIfDifferent(v("percent", "4.2%", "4.2"))).toBeNull();
  });
});
