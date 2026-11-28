import { describe, expect, it } from "vitest";
import { packageName } from "./index.js";

describe("scaffold", () => {
  it("builds and runs tests", () => {
    expect(packageName).toBe("@lomi/core");
  });
});
