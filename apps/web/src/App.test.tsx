import { describe, expect, it } from "vitest";
import { renderToString } from "react-dom/server";
import { App } from "./App.js";

describe("scaffold", () => {
  it("renders", () => {
    expect(renderToString(<App />)).toContain("@lomi/core");
  });
});
