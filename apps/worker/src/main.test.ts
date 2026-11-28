import { describe, expect, it } from "vitest";
import { packageName as core } from "@lomi/core";

describe("scaffold", () => {
  it("resolves workspace packages", () => {
    expect(core).toBe("@lomi/core");
  });
});
