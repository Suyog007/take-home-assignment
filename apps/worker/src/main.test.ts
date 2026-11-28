import { describe, expect, it } from "vitest";
import { DOCUMENT_TYPES } from "@lomi/core";

describe("scaffold", () => {
  it("resolves workspace packages", () => {
    expect(DOCUMENT_TYPES).toContain("invoice");
  });
});
