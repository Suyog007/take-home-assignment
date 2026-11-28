import { describe, expect, it } from "vitest";
import { DEFAULT_LLM_MODEL, loadConfig } from "./config.js";

const base = { DATABASE_URL: "postgresql://x", REDIS_URL: "redis://x" };

describe("worker config", () => {
  it("the API key is the only LLM setting a new setup needs", () => {
    const c = loadConfig({ ...base, FIREWORKS_API_KEY: "k" });
    expect(c).toMatchObject({ LLM_PROVIDER: "fireworks", LLM_MODEL: DEFAULT_LLM_MODEL, FALLBACK_MODEL: "" });
  });

  it("an empty LLM_MODEL (as compose passes unset variables) falls back to the default", () => {
    expect(loadConfig({ ...base, LLM_MODEL: "" }).LLM_MODEL).toBe(DEFAULT_LLM_MODEL);
    expect(loadConfig({ ...base, LLM_MODEL: "   " }).LLM_MODEL).toBe(DEFAULT_LLM_MODEL);
  });

  it("an explicit model wins", () => {
    expect(loadConfig({ ...base, LLM_MODEL: "glm-5p3" }).LLM_MODEL).toBe("glm-5p3");
  });

  it("refuses a lease that isn't longer than the LLM timeout", () => {
    expect(() => loadConfig({ ...base, LLM_TIMEOUT_MS: "60000", LEASE_MS: "60000" })).toThrow(/LEASE_MS/);
  });
});
