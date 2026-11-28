import type { ExtractionPrompt } from "@lomi/core";

export type LlmErrorKind = "llm_not_configured" | "provider_error" | "invalid_response";

export type LlmCallResult =
  | {
      ok: true;
      /** The model's answer (expected: JSON matching the response schema). */
      content: string;
      /** Exactly what the provider returned, e.g. the full response body incl. reasoning (stored in llm_calls). */
      rawResponse: string;
      inputTokens: number | null;
      outputTokens: number | null;
    }
  | {
      ok: false;
      kind: LlmErrorKind;
      error: string;
      rawResponse: string | null;
      /** Worth another attempt later (with backoff). */
      retryable: boolean;
      /**
       * Only provider-side trouble — timeout, 429, 5xx, connection failure — may
       * switch to the fallback model. Never bad JSON, a cut-off answer or gaps.
       */
      fallbackEligible: boolean;
    };

export interface LlmProvider {
  /** "fireworks" | "fake" — stored on the extraction; "fake" is labelled FAKE in the UI. */
  readonly name: string;
  /** null when the provider can't run at all (e.g. no API key). */
  readonly notConfiguredReason: string | null;
  complete(prompt: ExtractionPrompt, opts: { model: string; timeoutMs: number; signal: AbortSignal }): Promise<LlmCallResult>;
}
