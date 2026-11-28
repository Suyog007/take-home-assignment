import type { WorkerConfig } from "../config.js";
import { createFakeProvider } from "./fake.js";
import type { LlmProvider } from "./types.js";

export type { LlmCallResult, LlmErrorKind, LlmProvider } from "./types.js";

export const LLM_NOT_CONFIGURED_MESSAGE =
  "LLM not configured: set FIREWORKS_API_KEY in .env and restart the worker (docker compose up -d worker); documents that failed for this reason are retried automatically";

/** Fireworks with no API key: every extraction fails visibly instead of being silently faked. */
function notConfiguredProvider(name: string, reason: string): LlmProvider {
  return {
    name,
    notConfiguredReason: reason,
    complete: () => Promise.resolve({ ok: false, kind: "llm_not_configured", error: reason, rawResponse: null, retryable: false }),
  };
}

export function createProvider(config: WorkerConfig): LlmProvider {
  if (config.LLM_PROVIDER === "fake") return createFakeProvider({ delayMs: config.FAKE_LLM_DELAY_MS, mode: config.FAKE_LLM_MODE });
  if (!config.FIREWORKS_API_KEY.trim()) return notConfiguredProvider("fireworks", LLM_NOT_CONFIGURED_MESSAGE);
  // Fireworks provider (OpenAI SDK, structured output, fallback model) lands in M5.
  return notConfiguredProvider("fireworks", "Fireworks provider not implemented yet (M5)");
}

export function modelFor(llmModel: string, provider: LlmProvider): string {
  return provider.name === "fake" ? "fake-extractor-1" : llmModel || "unset";
}
