// OPTIONAL live test against the real Fireworks API. Skipped unless
// LIVE_LLM_TEST=1 and FIREWORKS_API_KEY are set; never part of `pnpm check`/CI.
//   set -a; . ../../.env; set +a; LIVE_LLM_TEST=1 pnpm test:live
import { readFileSync } from "node:fs";
import path from "node:path";
import { buildExtractionPrompt, fieldsFor, parseLlmOutput, prepareText, resolveFields, type DocumentType } from "@lomi/core";
import { describe, expect, it } from "vitest";
import { createFireworksProvider } from "./fireworks.js";

const enabled = process.env.LIVE_LLM_TEST === "1" && Boolean(process.env.FIREWORKS_API_KEY);
const models = [process.env.LLM_MODEL, process.env.FALLBACK_MODEL].filter((m): m is string => Boolean(m));
const text = (name: string) => readFileSync(path.resolve(import.meta.dirname, "../../../../packages/core/test/fixtures", `${name}.txt`), "utf8");

async function extract(model: string, type: DocumentType, name: string) {
  const provider = createFireworksProvider({ apiKey: process.env.FIREWORKS_API_KEY ?? "" });
  const prompt = buildExtractionPrompt(type, fieldsFor(type), text(name));
  const result = await provider.complete(prompt, { model, timeoutMs: 60_000, signal: new AbortController().signal });
  if (!result.ok) throw new Error(`${result.kind}: ${result.error}`);
  const parsed = parseLlmOutput(fieldsFor(type), JSON.parse(result.content));
  if (!parsed.ok) throw new Error(parsed.reason);
  return Object.fromEntries(resolveFields(fieldsFor(type), parsed.output, prepareText(text(name))).map((r) => [r.fieldName, r]));
}

describe.skipIf(!enabled).each(models)("live Fireworks: %s", (model) => {
  it("invoice: every field verified, correct total (not the subtotal)", { timeout: 120_000 }, async () => {
    const r = await extract(model, "invoice", "invoice-001");
    expect(Object.values(r).every((f) => f.kind === "value")).toBe(true);
    expect(r.total_amount).toMatchObject({ normalizedValue: "5230.29" });
  });

  it("market report: median household income is a gap, not a guess", { timeout: 120_000 }, async () => {
    const r = await extract(model, "market_report", "market-report-excerpt-001");
    expect(r.median_household_income).toMatchObject({ kind: "gap" });
    expect(r.vacancy_rate).toMatchObject({ normalizedValue: "4.2" });
  });
});
