// The Fireworks provider against a local stand-in for the OpenAI-compatible API:
// request shape (strict schema, temperature 0) and error classification.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { buildExtractionPrompt, fieldsFor } from "@lomi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFireworksProvider, MAX_OUTPUT_TOKENS } from "./fireworks.js";

const prompt = buildExtractionPrompt("invoice", fieldsFor("invoice"), "Invoice Number: INV-1");
const answer = JSON.stringify({ invoice_number: { raw_value: "INV-1", evidence: "Invoice Number: INV-1", gap_reason: null } });

let server: Server;
let baseURL = "";
const requests: Record<string, unknown>[] = [];

const completion = (content: string | null, finish = "stop") => ({
  id: "chatcmpl-test",
  object: "chat.completion",
  created: 0,
  model: "m",
  choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", content, reasoning_content: "thinking…" } }],
  usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
});

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

beforeAll(async () => {
  server = createServer((req, res) => {
    void body(req).then((json) => {
      requests.push(json);
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      switch (json.model) {
        case "ok": return send(200, completion(answer));
        case "rate-limited": return send(429, { error: { message: "too many requests" } });
        case "server-error": return send(503, { error: { message: "overloaded" } });
        case "bad-request": return send(400, { error: { message: "unknown model" } });
        case "unauthorized": return send(401, { error: { message: "invalid api key" } });
        case "cut-off": return send(200, completion('{"invoice_number": {"raw_val', "length"));
        case "empty": return send(200, completion(null));
        case "slow": return void setTimeout(() => send(200, completion(answer)), 1_000);
        default: return send(404, { error: { message: "no such model" } });
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const call = (model: string, timeoutMs = 2_000) =>
  createFireworksProvider({ apiKey: "test-key", baseURL }).complete(prompt, { model, timeoutMs, signal: new AbortController().signal });

describe("Fireworks provider", () => {
  it("sends a strict JSON schema at temperature 0 and returns content, raw body and tokens", async () => {
    const result = await call("ok");
    expect(result).toMatchObject({ ok: true, content: answer, inputTokens: 100, outputTokens: 20 });
    if (result.ok) expect(JSON.parse(result.rawResponse)).toMatchObject({ choices: [{ message: { reasoning_content: "thinking…" } }] });

    const sent = requests.at(-1);
    expect(sent).toMatchObject({
      model: "ok",
      temperature: 0,
      max_tokens: MAX_OUTPUT_TOKENS,
      response_format: { type: "json_schema", json_schema: { name: "invoice_extraction", strict: true, schema: prompt.responseSchema } },
      messages: [
        { role: "system", content: prompt.system },
        { role: "user", content: prompt.user },
      ],
    });
  });

  it.each([
    ["rate-limited", "HTTP 429"],
    ["server-error", "HTTP 503"],
  ])("%s → provider_error, retryable, fallback-eligible", async (model, message) => {
    expect(await call(model)).toMatchObject({ ok: false, kind: "provider_error", retryable: true, fallbackEligible: true, error: expect.stringContaining(message) });
  });

  it("a timeout → provider_error, fallback-eligible", async () => {
    expect(await call("slow", 100)).toMatchObject({ ok: false, kind: "provider_error", fallbackEligible: true, error: expect.stringMatching(/timed out after 100ms/) });
  });

  it("a connection failure → provider_error, fallback-eligible", async () => {
    const result = await createFireworksProvider({ apiKey: "k", baseURL: "http://127.0.0.1:1/v1" }).complete(prompt, {
      model: "ok", timeoutMs: 2_000, signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ ok: false, kind: "provider_error", fallbackEligible: true });
  });

  it.each(["bad-request", "unauthorized"])("%s (4xx) → provider_error, NOT retryable and NOT fallback-eligible", async (model) => {
    expect(await call(model)).toMatchObject({ ok: false, kind: "provider_error", retryable: false, fallbackEligible: false });
  });

  it("a cut-off answer → invalid_response, never a fallback", async () => {
    expect(await call("cut-off")).toMatchObject({ ok: false, kind: "invalid_response", fallbackEligible: false, error: expect.stringMatching(/cut off/) });
  });

  it("an empty answer → invalid_response, never a fallback", async () => {
    expect(await call("empty")).toMatchObject({ ok: false, kind: "invalid_response", fallbackEligible: false });
  });

  it("shutdown/lost lease mid-call aborts (throws) instead of being recorded as a provider error", async () => {
    const ctrl = new AbortController();
    const pending = createFireworksProvider({ apiKey: "k", baseURL }).complete(prompt, { model: "slow", timeoutMs: 5_000, signal: ctrl.signal });
    ctrl.abort(new Error("shutdown"));
    await expect(pending).rejects.toThrow("shutdown");
  });
});
