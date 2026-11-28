import { describe, expect, it } from "vitest";
import { segmentText } from "./highlight.js";

// The real lease text: the tenant quote wraps across a line break.
const lease = 'entered into between Harborview\nResidential LP ("Landlord") and Dana Okafor ("Tenant").';

describe("segmentText", () => {
  it("highlights exactly the stored positions, line break included", () => {
    const start = lease.indexOf("Harborview");
    const end = lease.indexOf('("Tenant")') + '("Tenant")'.length;
    const segs = segmentText(lease, [{ valueId: "tenant", start, end }]);
    expect(segs.map((s) => [s.text, s.valueIds])).toEqual([
      ["entered into between ", []],
      ['Harborview\nResidential LP ("Landlord") and Dana Okafor ("Tenant")', ["tenant"]],
      [".", []],
    ]);
  });

  it("splits overlapping quotes so each piece knows every value that cites it", () => {
    const text = "rent reached $1,985 per month, a year-over-year increase of 3.8%.";
    const rent = { valueId: "rent", start: 0, end: text.indexOf(",", 15) };
    const growth = { valueId: "growth", start: 0, end: text.length - 1 };
    const segs = segmentText(text, [rent, growth]);
    expect(segs[0]).toMatchObject({ valueIds: ["rent", "growth"] });
    expect(segs[1]).toMatchObject({ valueIds: ["growth"] });
    expect(segs.map((s) => s.text).join("")).toBe(text);
  });

  it("ignores ranges outside the text instead of crashing", () => {
    expect(segmentText("abc", [{ valueId: "x", start: 2, end: 99 }])).toEqual([{ text: "abc", start: 0, valueIds: [] }]);
  });
});
