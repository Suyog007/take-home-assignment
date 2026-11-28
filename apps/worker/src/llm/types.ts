import type { ExtractionPrompt } from "@lomi/core";

export type LlmErrorKind = "llm_not_configured" | "provider_error" | "invalid_response";

export type LlmCallResult =
  | {
      ok: true;
      /** Exactly what the provider returned (stored in llm_calls for debugging). */
      rawResponse: string;
      inputTokens: number | null;
      outputTokens: number | null;
    }
  | { ok: false; kind: LlmErrorKind; error: string; rawResponse: string | null; retryable: boolean };

export interface LlmProvider {
  /** "fireworks" | "fake" — stored on the extraction; "fake" is labelled FAKE in the UI. */
  readonly name: string;
  /** null when the provider can't run at all (e.g. no API key). */
  readonly notConfiguredReason: string | null;
  complete(prompt: ExtractionPrompt, opts: { model: string; timeoutMs: number; signal: AbortSignal }): Promise<LlmCallResult>;
}
