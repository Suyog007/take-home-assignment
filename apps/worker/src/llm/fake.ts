// Deterministic stand-in for an LLM, for dev and tests — only when explicitly
// selected (LLM_PROVIDER=fake), never as an automatic fallback. Its output is
// labelled FAKE in the UI.
//
// It behaves like a careful model on the fixture documents (finds labelled
// values, quotes the full line, reports a gap when a field isn't stated) and
// has modes to exercise failure paths, plus a delay ("slow mode") so a worker
// can be killed mid-run.
import type { ExtractionPrompt, LlmOutput } from "@lomi/core";
import type { LlmCallResult, LlmProvider } from "./types.js";

export type FakeMode = "normal" | "provider_error" | "invalid_json" | "hallucinate";

const S = String.raw;

// field → pattern over the document text; group 1 is the raw value, the whole match is the evidence.
const PATTERNS: Record<string, RegExp> = {
  invoice_number: new RegExp(S`Invoice Number:\s*(\S+)`),
  issue_date: new RegExp(S`Issue Date:\s*(\S+)`),
  due_date: new RegExp(S`Due Date:\s*(\S+)`),
  vendor_name: new RegExp(S`^([A-Z][A-Z .,&]+(?:LLC|INC|LTD|CORP)\.?)$`, "m"),
  total_amount: new RegExp(S`Total Due:\s*(\$[\d,]+\.\d{2})`),
  tenant_name: new RegExp(S`and\s+([A-Z][a-z]+\s+[A-Z][a-z]+)\s+\("Tenant"\)`),
  monthly_rent: new RegExp(S`monthly\s+rent\s+of\s+(\$[\d,]+\.\d{2})`),
  security_deposit: new RegExp(S`the\s+sum\s+of\s+(\$[\d,]+\.\d{2})\s+as\s+a\s+security\s+deposit`),
  lease_start: new RegExp(S`commencing\s+on\s+([A-Z][a-z]+\s+\d{1,2},\s+\d{4})`),
  term_months: new RegExp(S`shall\s+be\s+([a-z-]+\s+\(\d+\))\s+months`),
  report_quarter: new RegExp(S`Reporting Period:\s*(Q[1-4] \d{4})`),
  market_area: new RegExp(S`Market Area:\s*(.+)`),
  vacancy_rate: new RegExp(S`vacancy\s+rate\s+declined\s+to\s+(\d+(?:\.\d+)?%)`),
  average_rent_1br: new RegExp(S`one-bedroom\s+unit\s+reached\s+(\$[\d,]+)\s+per\s+month`),
  year_over_year_rent_growth: new RegExp(S`year-over-year\s+increase\s+of\s+(\d+(?:\.\d+)?%)`),
  median_household_income: new RegExp(S`median\s+household\s+income[^$]*(\$[\d,]+)`, "i"),
};

function documentText(prompt: ExtractionPrompt): string {
  const match = /<<<DOCUMENT_TEXT_START>>>\n([\s\S]*)\n<<<DOCUMENT_TEXT_END>>>/.exec(prompt.user);
  return match?.[1] ?? "";
}

function fieldNames(prompt: ExtractionPrompt): string[] {
  return Object.keys((prompt.responseSchema.properties ?? {}));
}

export function fakeExtract(prompt: ExtractionPrompt, mode: FakeMode = "normal"): LlmOutput {
  const text = documentText(prompt);
  const output: LlmOutput = {};
  for (const field of fieldNames(prompt)) {
    const m = PATTERNS[field]?.exec(text);
    output[field] =
      m?.[1] !== undefined
        ? { raw_value: m[1], evidence: m[0].replace(/\s+/g, " "), gap_reason: null }
        : { raw_value: null, evidence: null, gap_reason: `The document does not state ${field.replaceAll("_", " ")}.` };
  }
  if (mode === "hallucinate" && "median_household_income" in output) {
    output.median_household_income = {
      raw_value: "$78,400",
      evidence: "Median household income in the submarket was $78,400",
      gap_reason: null,
    };
  }
  return output;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason as Error);
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason as Error);
    }, { once: true });
  });
}

export function createFakeProvider(opts: { delayMs: number; mode: FakeMode }): LlmProvider {
  return {
    name: "fake",
    notConfiguredReason: null,
    async complete(prompt, { timeoutMs, signal }): Promise<LlmCallResult> {
      const timeout = AbortSignal.timeout(timeoutMs);
      const combined = AbortSignal.any([signal, timeout]);
      try {
        if (opts.delayMs > 0) await sleep(opts.delayMs, combined);
      } catch {
        if (signal.aborted) throw signal.reason;
        return { ok: false, kind: "provider_error", error: `timed out after ${timeoutMs}ms`, rawResponse: null, retryable: true, fallbackEligible: true };
      }
      if (opts.mode === "provider_error") {
        return { ok: false, kind: "provider_error", error: "fake provider: 503 Service Unavailable", rawResponse: null, retryable: true, fallbackEligible: true };
      }
      if (opts.mode === "invalid_json") {
        const content = "Sure! Here are the fields: invoice_number = INV-2025-0847";
        return { ok: true, content, rawResponse: content, inputTokens: null, outputTokens: null };
      }
      const content = JSON.stringify(fakeExtract(prompt, opts.mode));
      return { ok: true, content, rawResponse: content, inputTokens: null, outputTokens: null };
    },
  };
}
