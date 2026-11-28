// One extraction attempt, end to end:
//
//   claim (queued → extracting, lease) ──► heartbeat every HEARTBEAT_MS
//     │
//     ├─ parse PDF once per version (stored with parser name/version)
//     ├─ LLM call (recorded in llm_calls, success or not)
//     ├─ JSON + zod validation of the response
//     ├─ evidence verification + normalization (core)
//     └─ commit: values + carry-over + status, one transaction, document row lock,
//                only if this attempt still owns the row
//
// Every failure ends in a persisted state (retry with backoff, or failed).
import {
  buildExtractionPrompt,
  fieldsFor,
  parseLlmOutput,
  prepareText,
  resolveFields,
  type ExtractionJob,
} from "@lomi/core";
import type { Db, ExtractionErrorKind } from "@lomi/db";
import type { ExtractionEnqueuer } from "@lomi/queue";
import type { Logger } from "pino";
import type { WorkerConfig } from "./config.js";
import { modelFor, type LlmProvider } from "./llm/index.js";
import { PARSER_NAME, PARSER_VERSION, parsePdf } from "./parser.js";
import { claimAttempt, commitSuccess, heartbeat, loadVersionForParsing, recordFailure, recordLlmCall, saveParsedText, type Claim } from "./store.js";

export type ProcessConfig = Pick<
  WorkerConfig,
  "LEASE_MS" | "HEARTBEAT_MS" | "LLM_TIMEOUT_MS" | "BACKOFF_BASE_MS" | "LLM_MODEL"
>;

export interface ProcessDeps {
  db: Db;
  provider: LlmProvider;
  enqueuer: ExtractionEnqueuer;
  config: ProcessConfig;
  log: Logger;
}

export type ProcessOutcome =
  | "skipped" // stale/duplicate job: not ours to run
  | "extracted"
  | "will_retry"
  | "failed"
  | "released" // interrupted by shutdown; back in the queue (or failed if it was the last attempt)
  | "lost_ownership"; // lease lost mid-run; someone else owns the attempt now

class ShutdownAbort extends Error {}
class LostOwnership extends Error {}

type Failure = { kind: ExtractionErrorKind; error: string; retryable: boolean };

export function backoffMs(base: number, attempt: number): number {
  return base * 2 ** Math.max(0, attempt - 1);
}

export async function processJob(deps: ProcessDeps, job: ExtractionJob, shutdown: AbortSignal): Promise<ProcessOutcome> {
  const { db, config } = deps;
  const claim = await claimAttempt(db, job, config.LEASE_MS);
  if (!claim) {
    deps.log.debug({ extractionId: job.extractionId, run: job.run, attempt: job.attempt }, "job is stale or not due; dropped");
    return "skipped";
  }

  const log = deps.log.child({
    extractionId: claim.extractionId,
    documentId: claim.documentId,
    versionId: claim.versionId,
    versionNumber: claim.versionNumber,
    run: claim.run,
    attempt: claim.attempt,
  });
  log.info("attempt claimed");

  const ownership = new AbortController();
  const signal = AbortSignal.any([shutdown, ownership.signal]);
  const beat = setInterval(() => {
    heartbeat(db, claim, config.LEASE_MS)
      .then((owned) => {
        if (!owned) ownership.abort(new LostOwnership("lease lost"));
      })
      .catch((err: unknown) => log.warn({ err }, "heartbeat failed")); // transient DB error: try again next beat
  }, config.HEARTBEAT_MS);

  const fail = async (failure: Failure, outcomeOnRetry: ProcessOutcome = "will_retry"): Promise<ProcessOutcome> => {
    const result = await recordFailure(db, claim, { ...failure, backoffMs: backoffMs(config.BACKOFF_BASE_MS, claim.attempt) });
    if (result.status === "lost_ownership") return "lost_ownership";
    if (result.status === "failed") {
      log.warn({ kind: failure.kind, error: failure.error }, "extraction failed");
      return outcomeOnRetry === "released" ? "released" : "failed";
    }
    log.warn({ kind: failure.kind, error: failure.error, nextAttempt: result.nextAttempt, delayMs: result.delayMs }, "attempt failed; will retry");
    const enqueued = await deps.enqueuer.enqueue(
      { extractionId: claim.extractionId, run: claim.run, attempt: result.nextAttempt },
      { delayMs: result.delayMs },
    );
    if (!enqueued.ok) log.warn({ error: enqueued.error }, "retry enqueue deferred to reconciler");
    return outcomeOnRetry;
  };

  try {
    const outcome = await runAttempt(deps, claim, log, signal);
    if ("failure" in outcome) return await fail(outcome.failure);
    return outcome.outcome;
  } catch (err) {
    const reason: unknown = signal.reason;
    if (ownership.signal.aborted || reason instanceof LostOwnership) {
      log.warn("lease lost mid-attempt; abandoning without changes");
      return "lost_ownership";
    }
    if (shutdown.aborted) {
      log.warn("worker shutting down; releasing attempt");
      return await fail({ kind: "internal", error: "interrupted: the worker shut down before this attempt finished", retryable: true }, "released");
    }
    log.error({ err }, "unexpected error in attempt");
    return await fail({ kind: "internal", error: `unexpected error: ${err instanceof Error ? err.message : String(err)}`, retryable: true });
  } finally {
    clearInterval(beat);
  }
}

async function runAttempt(
  deps: ProcessDeps,
  claim: Claim,
  log: Logger,
  signal: AbortSignal,
): Promise<{ outcome: ProcessOutcome } | { failure: Failure }> {
  const { db, provider, config } = deps;
  const throwIfAborted = () => {
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new ShutdownAbort("aborted");
  };

  // 1. Text: parse once per version; later attempts and versions reuse what's stored.
  const stored = await loadVersionForParsing(db, claim.versionId);
  let text = stored.parsedText;
  if (text === null) {
    const parsed = await parsePdf(stored.fileBytes ?? new Uint8Array());
    // Deterministic: retrying the same bytes gives the same result, so no automatic retry.
    if (!parsed.ok) return { failure: { kind: parsed.kind, error: parsed.error, retryable: false } };
    text = await saveParsedText(db, claim.versionId, parsed.text, { name: PARSER_NAME, version: PARSER_VERSION });
    log.info({ chars: text.length }, "parsed");
  }
  throwIfAborted();

  // 2. LLM.
  const fields = fieldsFor(claim.documentType);
  const prompt = buildExtractionPrompt(claim.documentType, fields, text);
  if (provider.notConfiguredReason) {
    return { failure: { kind: "llm_not_configured", error: provider.notConfiguredReason, retryable: false } };
  }
  const model = modelFor(config.LLM_MODEL, provider);
  const started = performance.now();
  const call = await provider.complete(prompt, { model, timeoutMs: config.LLM_TIMEOUT_MS, signal });
  const latencyMs = Math.round(performance.now() - started);

  const record = (rawResponse: string | null, error: Failure | null, tokens = { input: null as number | null, output: null as number | null }) =>
    recordLlmCall(db, claim, {
      provider: provider.name,
      model,
      isFallback: false,
      promptVersion: prompt.promptVersion,
      request: { system: prompt.system, user: prompt.user, schemaName: prompt.schemaName, responseSchema: prompt.responseSchema, timeoutMs: config.LLM_TIMEOUT_MS },
      rawResponse,
      inputTokens: tokens.input,
      outputTokens: tokens.output,
      latencyMs,
      error: error?.error ?? null,
      errorKind: error?.kind ?? null,
    });

  if (!call.ok) {
    const failure: Failure = { kind: call.kind, error: call.error, retryable: call.retryable };
    await record(call.rawResponse, failure);
    return { failure };
  }
  throwIfAborted();

  // 3. Validate the response shape. Invalid → this attempt fails (retried), never patched.
  let json: unknown;
  try {
    json = JSON.parse(call.rawResponse);
  } catch {
    const failure: Failure = { kind: "invalid_response", error: "the model's response is not valid JSON", retryable: true };
    await record(call.rawResponse, failure, { input: call.inputTokens, output: call.outputTokens });
    return { failure };
  }
  const output = parseLlmOutput(fields, json);
  if (!output.ok) {
    const failure: Failure = { kind: "invalid_response", error: `the model's response does not match the schema: ${output.reason}`, retryable: true };
    await record(call.rawResponse, failure, { input: call.inputTokens, output: call.outputTokens });
    return { failure };
  }
  await record(call.rawResponse, null, { input: call.inputTokens, output: call.outputTokens });

  // 4. Verify evidence against this version's text, normalize, commit.
  const results = resolveFields(fields, output.output, prepareText(text));
  const committed = await commitSuccess(db, claim, { results, text, provider: provider.name, model, promptVersion: prompt.promptVersion });
  if (committed.status === "lost_ownership") {
    log.warn("lost ownership before commit; nothing saved");
    return { outcome: "lost_ownership" };
  }
  log.info(
    { values: committed.values, gaps: results.filter((r) => r.kind === "gap").length, carriedOver: committed.carriedOver, baseVersion: committed.baseVersionNumber },
    "extracted",
  );
  return { outcome: "extracted" };
}
