// Fallback policy within one attempt: primary, primary again, then the fallback
// model — only on timeouts/429/5xx. Never on bad JSON, a 4xx or gaps.
import { LLM_CALL_HISTORY_ORDER } from "@lomi/db";
import { truncateAll } from "@lomi/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHarness, job, never, type Harness } from "./__tests__/harness.js";
import { fakeExtract } from "./llm/fake.js";
import type { LlmCallResult, LlmProvider } from "./llm/index.js";
import { processJob } from "./process.js";

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await truncateAll(h.db);
  await h.flushRedis();
});
afterAll(() => h.close());

type Script = "ok" | "ok-with-gaps" | "503" | "429" | "timeout" | "400" | "bad-json";

/** A "fireworks"-named provider (so the fallback is in play) that answers from a script, recording the models it was asked for. */
function scripted(steps: Script[]): LlmProvider & { models: string[] } {
  const models: string[] = [];
  const fail = (error: string, eligible: boolean): LlmCallResult => ({ ok: false, kind: "provider_error", error, rawResponse: null, retryable: eligible, fallbackEligible: eligible });
  return {
    name: "fireworks",
    notConfiguredReason: null,
    models,
    complete(prompt, { model }) {
      models.push(model);
      const step = steps.shift() ?? "ok";
      const ok = (content: string): LlmCallResult => ({ ok: true, content, rawResponse: `{"body":${JSON.stringify(content)}}`, inputTokens: 900, outputTokens: 200 });
      switch (step) {
        case "ok": return Promise.resolve(ok(JSON.stringify(fakeExtract(prompt))));
        case "ok-with-gaps": {
          const output = fakeExtract(prompt);
          for (const k of Object.keys(output)) output[k] = { raw_value: null, evidence: null, gap_reason: "not stated" };
          return Promise.resolve(ok(JSON.stringify(output)));
        }
        case "bad-json": return Promise.resolve(ok("not json at all"));
        case "503": return Promise.resolve(fail("HTTP 503: overloaded", true));
        case "429": return Promise.resolve(fail("HTTP 429: too many requests", true));
        case "timeout": return Promise.resolve(fail("timed out after 60000ms", true));
        case "400": return Promise.resolve(fail("HTTP 400: unknown model", false));
      }
    },
  };
}

const withModels = { LLM_MODEL: "primary-model", FALLBACK_MODEL: "fallback-model" };
const calls = (extractionId: string) => h.db.llmCall.findMany({ where: { extractionId }, orderBy: [...LLM_CALL_HISTORY_ORDER] });
const summary = async (extractionId: string) => (await calls(extractionId)).map((c) => [c.attempt, c.model, c.isFallback, c.errorKind]);

describe("fallback model", () => {
  it("primary fails twice with provider errors → the fallback answers; every call recorded in order", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    const provider = scripted(["503", "timeout", "ok"]);
    expect(await processJob(h.deps(provider, withModels), job(doc.extractionId), never)).toBe("extracted");

    expect(provider.models).toEqual(["primary-model", "primary-model", "fallback-model"]);
    expect(await summary(doc.extractionId)).toEqual([
      [1, "primary-model", false, "provider_error"],
      [1, "primary-model", false, "provider_error"],
      [1, "fallback-model", true, null],
    ]);
    // The extraction records the model that actually produced the values.
    expect(await h.db.extraction.findUniqueOrThrow({ where: { id: doc.extractionId } })).toMatchObject({ status: "extracted", model: "fallback-model" });
    expect((await calls(doc.extractionId))[2]).toMatchObject({ inputTokens: 900, outputTokens: 200, rawResponse: expect.stringContaining("body") });
  });

  it("primary recovers on its second call → no fallback", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    const provider = scripted(["429", "ok"]);
    expect(await processJob(h.deps(provider, withModels), job(doc.extractionId), never)).toBe("extracted");
    expect(provider.models).toEqual(["primary-model", "primary-model"]);
    expect((await h.db.extraction.findUniqueOrThrow({ where: { id: doc.extractionId } })).model).toBe("primary-model");
  });

  it("all three fail → the attempt fails (retried later), naming every model tried", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    expect(await processJob(h.deps(scripted(["503", "503", "503"]), withModels), job(doc.extractionId), never)).toBe("will_retry");
    expect((await h.db.extraction.findUniqueOrThrow({ where: { id: doc.extractionId } })).lastError).toBe(
      "HTTP 503: overloaded (tried: primary-model, primary-model, fallback-model (fallback))",
    );
    expect(await calls(doc.extractionId)).toHaveLength(3);
  });

  it("no FALLBACK_MODEL configured → primary twice, then the attempt fails", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    const provider = scripted(["503", "503"]);
    expect(await processJob(h.deps(provider, { LLM_MODEL: "primary-model", FALLBACK_MODEL: "" }), job(doc.extractionId), never)).toBe("will_retry");
    expect(provider.models).toEqual(["primary-model", "primary-model"]);
  });

  it("bad JSON never falls back (the attempt fails and is retried)", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    const provider = scripted(["bad-json"]);
    expect(await processJob(h.deps(provider, withModels), job(doc.extractionId), never)).toBe("will_retry");
    expect(provider.models).toEqual(["primary-model"]);
    expect(await summary(doc.extractionId)).toEqual([[1, "primary-model", false, "invalid_response"]]);
  });

  it("a 4xx (bad key, unknown model) never falls back and doesn't retry", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    const provider = scripted(["400"]);
    expect(await processJob(h.deps(provider, withModels), job(doc.extractionId), never)).toBe("failed");
    expect(provider.models).toEqual(["primary-model"]);
  });

  it("gaps are a valid answer, not a reason to fall back", async () => {
    const doc = await h.seed("invoice", "invoice-001.pdf");
    const provider = scripted(["ok-with-gaps"]);
    expect(await processJob(h.deps(provider, withModels), job(doc.extractionId), never)).toBe("extracted");
    expect(provider.models).toEqual(["primary-model"]);
    expect(await h.db.extractedValue.count({ where: { gapReason: { not: null } } })).toBe(5);
  });
});
