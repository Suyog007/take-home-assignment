// Fireworks through the OpenAI SDK (OpenAI-compatible endpoint), strict JSON
// schema, temperature 0. The SDK's own retries are off: retry and fallback
// policy belongs to the worker, where every call is recorded.
import OpenAI, { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from "openai";
import type { LlmCallResult, LlmProvider } from "./types.js";

export const FIREWORKS_BASE_URL = "https://api.fireworks.ai/inference/v1";
/** Room for the models' reasoning before the JSON answer; a cut-off answer is an invalid response. */
export const MAX_OUTPUT_TOKENS = 4_000;

const providerError = (error: string, fallbackEligible: boolean, rawResponse: string | null = null): LlmCallResult => ({
  ok: false,
  kind: "provider_error",
  error,
  rawResponse,
  retryable: fallbackEligible, // timeouts/429/5xx are worth retrying; other 4xx (bad key, unknown model) are not
  fallbackEligible,
});

export function createFireworksProvider(opts: { apiKey: string; baseURL?: string }): LlmProvider {
  const client = new OpenAI({ apiKey: opts.apiKey, baseURL: opts.baseURL ?? FIREWORKS_BASE_URL, maxRetries: 0 });

  return {
    name: "fireworks",
    notConfiguredReason: null,
    async complete(prompt, { model, timeoutMs, signal }): Promise<LlmCallResult> {
      let response: OpenAI.Chat.Completions.ChatCompletion;
      try {
        response = await client.chat.completions.create(
          {
            model,
            temperature: 0,
            max_tokens: MAX_OUTPUT_TOKENS,
            messages: [
              { role: "system", content: prompt.system },
              { role: "user", content: prompt.user },
            ],
            response_format: {
              type: "json_schema",
              json_schema: { name: prompt.schemaName, schema: prompt.responseSchema, strict: true },
            },
          },
          { timeout: timeoutMs, signal },
        );
      } catch (err) {
        if (err instanceof APIUserAbortError || signal.aborted) throw signal.reason ?? err; // shutdown / lost lease
        if (err instanceof APIConnectionTimeoutError) return providerError(`timed out after ${timeoutMs}ms`, true);
        if (err instanceof APIConnectionError) return providerError(`connection failed: ${err.message}`, true);
        if (err instanceof APIError) {
          const rawStatus: unknown = err.status; // typed `any` by the SDK
          const status = typeof rawStatus === "number" ? rawStatus : 0;
          const eligible = status === 429 || status >= 500;
          const detail: unknown = err.error;
          const body = detail === undefined ? null : JSON.stringify(detail);
          return providerError(`HTTP ${status}: ${err.message}`, eligible, body);
        }
        throw err;
      }

      const rawResponse = JSON.stringify(response);
      const choice = response.choices[0];
      const tokens = { inputTokens: response.usage?.prompt_tokens ?? null, outputTokens: response.usage?.completion_tokens ?? null };
      const invalid = (error: string): LlmCallResult => ({ ok: false, kind: "invalid_response", error, rawResponse, retryable: true, fallbackEligible: false });

      if (!choice) return invalid("the response has no choices");
      if (choice.finish_reason === "length") return invalid(`the answer was cut off at ${MAX_OUTPUT_TOKENS} output tokens`);
      const content = choice.message.content;
      if (!content?.trim()) return invalid("the response has no content");
      return { ok: true, content, rawResponse, ...tokens };
    },
  };
}
