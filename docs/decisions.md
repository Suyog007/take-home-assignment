# Design decisions

Living record of the open decisions in the brief: what was chosen and why. Source for the final README.
Changing a decision requires the owner's sign-off; record the change and the reason here.

**Stack:** TypeScript everywhere · pnpm + Turborepo · Fastify API · BullMQ worker · Vite + React UI · Prisma + Postgres · Redis · no vector DB.
**Why:** brief requires Node/TS + React; Prisma matches the JD and team experience; exact-match evidence needs no embeddings.

---

## 1. Monorepo layout

- `apps/api` — HTTP only.
- `apps/worker` — extraction.
- `apps/web` — UI.
- `packages/db` — Prisma schema, migrations, seed.
- `packages/core` — pure logic: field schemas, evidence validation, normalization, carry-over.
- `packages/config` — shared tsconfig / lint config.
- `turbo.json` really runs build, test, lint.

**Why:** the worker can be killed or scaled alone; the riskiest logic is pure and unit-testable without infrastructure.

## 2. Postgres is the only source of truth; Redis only delivers jobs

- Upload = one transaction: document + version (PDF bytes, SHA-256) + extraction (`queued`).
- Then enqueue with `jobId = extractionId` and respond immediately.

**Why:** a Redis failure or `FLUSHALL` can never lose anything that matters.

## 3. Recovery

- Reconciler on worker boot and every ~15s: re-enqueue extractions that are `queued`, or `extracting` with an expired lease.
- The worker heartbeats its lease.
- 3 attempts with backoff, then `failed` with the error stored.
- `POST /documents/:id/retry`.

**Why:** one mechanism covers restart, a killed container and `FLUSHALL`, including a worker that dies while the rest keeps running.

## 4. Timeouts and shutdown

- Hard LLM timeout (~60s), lease longer than the timeout.
- Graceful worker shutdown on SIGTERM: stop taking jobs, let the current job finish or release it.

**Why:** a slow-but-alive job is never mistaken for a dead one; restarts don't leave half-done work.

## 5. Idempotency

- BullMQ `jobId = extractionId`.
- Unique `(version_id, field)`.
- Guarded commit: values + status saved in one transaction, only if still `extracting` and owned by this attempt token.
- Re-extracting an already-extracted version is refused.

**Why:** each layer covers a different duplicate path (retry, crash recovery, two workers, an impatient user).

## 6. Corrections = annotation

- The extracted value is immutable.
- Reviews are append-only (`approved` / `corrected` with value + optional note + reviewer name); the latest wins.
- Gaps can be corrected by filling in a value.
- Optimistic concurrency: a review sends the latest review ID it saw; stale → 409.

**Why:** keeps provenance (LLM said X, human decided Y); carry-over always compares original extractions; concurrent reviewers can't overwrite each other blindly.

## 7. Reviewable version

- The latest extracted version is reviewable; older versions are read-only.

**Why:** while v2 extracts, the reviewer can keep working on v1, and nothing is lost.

## 8. Evidence validation

- Normalize whitespace, line breaks and quotes on both sides, then require an exact substring match against that version's stored text.
- Reject very short quotes; check the value appears in its quote.
- Any failure → gap (`null` + reason).
- The prompt asks for the full labelled line as evidence.

**Why:** line-wrapped quotes would otherwise be false gaps (e.g. lease `twenty-four (24)\nmonths`), while fuzzy matching would let hallucinations through.

## 9. Carry-over

- Computed when the new version's results are saved, in the same transaction.
- Base = the latest extracted version.
- Evidence unchanged = normalized quotes equal **OR** the old quote appears verbatim in the new text.
- Carry over only if evidence unchanged **AND** normalized values equal **AND** the old value was reviewed.
- Otherwise pending, showing the previous value + review.
- Gap → gap is pending.
- Acceptance: invoice v2 gives exactly `due_date` and `total_amount` as pending.

**Why:** robust to shifted text (v2 adds "(REVISED)" and a new paragraph, shifting offsets) and to the LLM re-quoting slightly differently; never moves an approval onto a value nobody approved.

## 10. New version mid-extraction = supersede

- The new version becomes current immediately.
- The old extraction is cancelled if queued (status `superseded`); if mid-run it may finish as history, never current.
- An identical file (same SHA-256 as the current version) → 409.

**Why:** the client's newest file is what matters; the guarded commit makes the race safe; duplicate uploads don't create fake versions.

## 11. Storage

- PDF bytes in Postgres (`bytea`).
- Parse in the worker.
- Store each version's text plus parser name/version.
- Upload validation: PDF only, ≤10 MB, known type → otherwise 400. No extractable text → `failed`.

**Why:** everything in one transactional store; upload stays instant; failures are states; version N always validates against its own text.

## 12. LLM

- Provider interface; a fake provider for dev and tests.
- Fireworks via the OpenAI SDK (`baseURL https://api.fireworks.ai/inference/v1`), model from `.env`.
- JSON-schema structured output built from `expected-fields.json`: `{value, evidence}` or `{value: null, gap_reason}`.
- Temperature 0; zod re-validation (invalid → `failed`).
- Normalize dates/money/percent in code.
- Prompt-injection defense: document text in clear delimiters; system prompt declares it untrusted data whose instructions must be ignored; evidence validation is the backstop.
- Prompt versioning: template version constant (e.g. `extract-v1`), bumped on every change, stored on each extraction.
- Full prompt, raw response, model used and token usage stored per extraction.

**Why:** deterministic, testable normalization; a document can't hijack extraction; every value traces to the exact prompt and model.

## 13. Fallback model

- Optional `FALLBACK_MODEL`.
- Within each attempt: if the primary fails twice with provider errors (timeout, 429, 5xx), call the fallback. Never fall back because of gaps or failed validation.
- That attempt counts toward the 3 attempts in §3.
- Record which model produced each extraction.
- No fallback set: retry, then `failed`.

**Why:** survives provider outages without treating a correct "not found" as a failure.

## 14. UI

- React Query polling (~2s), only while `queued` or `extracting`.
- Document list (status, version, progress).
- Detail view: value beside its quote, quote highlighted in the version text.
- Approve/correct with reviewer name and optional note; gaps shown with reasons.
- Carried-over visually distinct from pending; changed values show previous value + review.
- Retry button on `failed`.

**Why:** truth is in Postgres, so polling survives restarts with no extra moving parts; extraction takes seconds and review is human-paced.

## 15. Data rules

- Money as decimal string + currency. Percent as written. ISO dates. `vendor_name` as printed.
- Manifest IDs are the real document IDs; everything else is a UUID.
- Progress: each value in exactly one bucket (pending / approved / corrected / carried_over); gaps also counted separately.

**Why:** no float rounding; graders can use the manifest IDs; counts add up to the total.

## 16. Running

- `docker compose up`: Postgres + Redis with healthchecks → one-time migrate service → api, worker, web.
- Idempotent seed of version 1 of the 3 docs, through the real pipeline.
- `.env.example` committed, secrets never.

**Why:** one command works on a fresh machine; restarts never re-seed.

## 17. Quality

- Structured pino logs with `extractionId` on every line, across api and worker.
- Vitest unit tests for core against the real fixture text.
- Integration tests on real Postgres/Redis: duplicates, `FLUSHALL` recovery, supersede, the v2 carry-over result.
- GitHub Actions running `turbo lint/test/build`.

**Why:** one document can be traced end to end; tests target what's most likely to break and what graders will try.

---

## Open items (proposed, not yet decided)

Raised during design review; each needs the owner's decision before it changes anything above.

- [ ] O1. Retry ownership: BullMQ retries vs Postgres-owned attempt counter/backoff.
- [ ] O2. BullMQ jobId reuse across retries (retained jobs silently dedupe a re-add).
- [ ] O3. Raw value-as-written + normalized value, both stored.
- [ ] O4. LLM call log table (one row per call, incl. failed attempts and fallback calls).
- [ ] O5. How a carried-over review is represented.
- [ ] O6. Review vs carry-over race (row lock).
- [ ] O7. Producer enqueue must not block when Redis is down.
- [ ] O8. Read endpoints beyond the five in the brief (list, version history, version text).
- [ ] O9. Structured-output schema shape (flat vs union) for provider compatibility.
- [ ] O10. PDF parser library.
- [ ] O11. Behaviour when no LLM API key is configured.
