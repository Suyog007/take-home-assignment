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
- Then enqueue (job id = `<extractionId>-<attempt>`, see §3) and respond immediately with **202 Accepted** (the work happens after the response).
- The API's Redis connection fails fast (offline queue disabled, short command timeout). If enqueue fails, the upload still returns 202 with the row `queued`; the reconciler enqueues it later.

**Why:** a Redis failure or `FLUSHALL` can never lose anything that matters, and an upload never waits on Redis. (ioredis would otherwise buffer commands while Redis is down and the upload would hang.)

## 3. Recovery

- Reconciler on worker boot and every ~15s: re-enqueue extractions that are `queued`, or `extracting` with an expired lease.
- The worker heartbeats its lease.
- 3 attempts with backoff, then `failed` with the error stored.
- **Postgres owns retry state:** `attempt` and `next_attempt_at` live on the extraction row. BullMQ runs with `attempts: 1`, `removeOnComplete` and `removeOnFail`. The job id carries run and attempt: `<extractionId>-r<run>-a<attempt>` (`-` rather than `:`, which BullMQ rejects in custom ids — verify against the installed version).
- `POST /documents/:id/retry` starts a **new run**: `run + 1`, `attempt` back to 0, so the user gets 3 fresh attempts. Earlier runs stay in `llm_calls`. Job id = `<extractionId>-r<run>-a<attempt>`; (run, attempt) never repeats.

**Why:** one mechanism covers restart, a killed container and `FLUSHALL`, including a worker that dies while the rest keeps running. Retry state survives a flush, and a retry can never be silently swallowed by BullMQ deduplicating against a retained job with the same id.

## 4. Timeouts and shutdown

- Hard LLM timeout (~60s), lease longer than the timeout.
- Graceful worker shutdown on SIGTERM: stop taking jobs, let the current job finish or release it.

**Why:** a slow-but-alive job is never mistaken for a dead one; restarts don't leave half-done work.

## 5. Idempotency

- BullMQ job id = `<extractionId>-r<run>-a<attempt>` (one job per attempt; dedupes re-enqueues of the same attempt).
- Unique `(version_id, field)`.
- Guarded commit: values + status saved in one transaction, only if still `extracting` and owned by this attempt token.
- Re-extracting an already-extracted version is refused.

**Why:** each layer covers a different duplicate path (retry, crash recovery, two workers, an impatient user).

## 6. Corrections = annotation

- The extracted value is immutable.
- Reviews are append-only (`approved` / `corrected` with value + optional note + reviewer name); the latest wins.
- Gaps can be corrected by filling in a value.
- Optimistic concurrency: a review sends the latest review ID it saw; stale → 409.
- A carried-over review is a **new review row** on the new version's value with `origin = carried_over` and `carried_from_review_id` pointing at the source review. Latest-wins and the 409 check work unchanged.

**Why:** keeps provenance (LLM said X, human decided Y); carry-over always compares original extractions; concurrent reviewers can't overwrite each other blindly.

## 7. Reviewable version

- The latest extracted version is reviewable; older versions are read-only.
- "Latest extracted" is ordered by **version number**, not finish time (a late-finishing v1 never becomes reviewable again after v2 is extracted).
- The review write and the carry-over commit both lock the document row (`SELECT … FOR UPDATE`), so they serialize.

**Why:** while v2 extracts, the reviewer can keep working on v1, and nothing is lost — no review can slip in between "carry-over read v1's reviews" and "v1 became read-only".

## 8. Evidence validation

- Normalize whitespace, line breaks and quotes on both sides, then require an exact substring match against that version's stored text.
- Reject very short quotes; check the **raw value** (as written) appears in its quote.
- Any failure → gap (`null` + reason).
- The prompt asks for the full labelled line as evidence.

**Why:** line-wrapped quotes would otherwise be false gaps (e.g. lease `twenty-four (24)\nmonths`), while fuzzy matching would let hallucinations through. The value check uses the raw value because a normalized date or amount (`2025-03-01`, `5230.29`) never appears word for word in the text.

## 9. Carry-over

- Computed when the new version's results are saved, in the same transaction.
- Base = the latest extracted version.
- Evidence unchanged = normalized quotes equal **OR** the old quote appears verbatim in the new text.
- Carry over only if evidence unchanged **AND** normalized values equal **AND** the old value was reviewed.
- Runs under the document row lock (§7); the carried review is a new row (§6).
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
- Parse in the worker with **unpdf** (pdf.js); gives clean single-spaced lines on the fixtures.
- Store each version's text plus parser name/version.
- Upload validation: PDF only, ≤10 MB, known type → otherwise 400 (oversize → 413, see §20). No extractable text → `failed`.

**Why:** everything in one transactional store; upload stays instant; failures are states; version N always validates against its own text.

## 12. LLM

- Provider interface; a fake provider for dev and tests.
- Fireworks via the OpenAI SDK (`baseURL https://api.fireworks.ai/inference/v1`), model from `.env`; an empty `LLM_MODEL` falls back to `deepseek-v4p1-flash`, so `FIREWORKS_API_KEY` is the only required setting (QA M1).
- JSON-schema structured output built from `expected-fields.json`, **flat per field**: `{raw_value, evidence, gap_reason}`, all nullable. The either/or rule (value + evidence, or gap_reason) is enforced in zod, not the JSON schema.
- Temperature 0; zod re-validation (invalid → `failed`).
- The LLM returns `raw_value` exactly as written; code normalizes dates/money/percent into `normalized_value`. **Both are stored.** Carry-over compares normalized; the UI shows normalized with raw visible.
- **No API key → no silent fake.** Extraction goes `failed` with "LLM not configured — set FIREWORKS_API_KEY in .env and click Retry"; retry works once the key is added. The fake provider runs only when `LLM_PROVIDER=fake` is set explicitly, and the UI labels its output **FAKE**. Never an automatic fallback.
- Prompt-injection defense: document text in clear delimiters; system prompt declares it untrusted data whose instructions must be ignored; evidence validation is the backstop.
- Prompt versioning: template version constant (e.g. `extract-v1`), bumped on every change, stored on each extraction.
- **`llm_calls` table, one row per call:** extraction, run, attempt, model, prompt version, prompt, raw response, tokens, latency, error. Failed and fallback calls are kept, never overwritten. Several calls can share (run, attempt) (primary twice, then fallback), so the index is not unique; history is always shown in `LLM_CALL_HISTORY_ORDER` = run, attempt, created_at, id.

**Why:** deterministic, testable normalization; a flat schema is accepted by strict structured-output modes that handle `anyOf`/`oneOf` poorly; a document can't hijack extraction; every value traces to the exact prompt and model, including the calls that failed. The brief requires LLM-based extraction, so faking it silently would hide a misconfiguration.

## 13. Fallback model

- Optional `FALLBACK_MODEL`.
- Within each attempt: if the primary fails twice with provider errors (timeout, 429, 5xx), call the fallback. Never fall back because of gaps or failed validation.
- That attempt counts toward the 3 attempts in §3.
- Record which model produced each extraction (and every call in `llm_calls`).
- No fallback set: retry, then `failed`.

**Why:** survives provider outages without treating a correct "not found" as a failure.

## 14. UI

- React Query polling (~2s), only while `queued` or `extracting`.
- Document list (status, version, progress).
- Detail view: normalized value beside its quote (raw value visible), quote highlighted in the version text.
- FAKE badge on anything produced by the fake provider.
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

## 18. Schema (M1)

```
documents 1─* document_versions 1─1 extractions 1─* llm_calls
                     │                    │
                     └──────1─* extracted_values *─1┘
                                   │   └─ previous_value_id → same field in the carry-over base version
                                   └─1─* reviews (append-only; based_on_review_id, carried_from_review_id)
```

- **One extraction per version** (unique `version_id`). Retries are attempts on that row; nothing ever creates a second extraction for a version.
- **Current version** = highest `version_number`, allocated under the document row lock; not a stored pointer that could drift.
- **`carry_over_result`** on each value records *why* it is carried or pending (`no_previous`, `carried_over`, `evidence_changed`, `value_changed`, `previous_unreviewed`, `gap`) — so "why does this need review?" is answerable from data, not recomputed.
- **`evidence_start` / `evidence_end`** offsets into the version's `parsed_text`, for highlighting.
- **Invariants enforced by Postgres**, not just code (migration SQL):
  - value XOR gap: a value has raw + normalized + evidence + offsets and no gap reason; a gap has only a gap reason. Unverified evidence can't be stored by any code path.
  - unique `(version_id, field_name)`; `extracting` requires attempt token + lease; `failed` requires a stored error; `corrected` requires a value; `carried_over` requires its source review.
  - unique `(value_id, based_on_review_id) NULLS NOT DISTINCT` — backstop for the optimistic-concurrency 409, including two "first" reviews.
- Postgres/Redis host ports 55432/56379 so a local install on the default ports can't shadow compose, published on **127.0.0.1 only** (dev password / no password must not reach the network — QA M3).

## 19. Core rules (M2)

- **Matching normalization** (both sides, identical): whitespace runs → one space, trim, curly quotes → straight, dash variants → `-`, NFKC (ligatures, NBSP), invisible chars dropped. Case, letters and digits never change. Each normalized char keeps its source index, so **stored `evidence` is the exact source slice** (original line breaks) and `evidence_start/end` are source positions.
- **Minimum quote length 6** normalized chars (`MIN_EVIDENCE_LENGTH`). The raw value must be inside the quote. First occurrence is used for positions; the occurrence count is reported.
- **Normalization** (string ops, no floats): dates → ISO (named months, ISO, numeric only when day/month order is unambiguous — otherwise a gap); money → decimal string with ≥2 decimals + currency (`$`→USD, `€`→EUR, `£`→GBP, or an ISO code), formats that would need guessing (European `1.234,50`) are refused; number → digits or English words (`twenty-four (24)` → `24`); percent → number as written (`4.2%` → `4.2`). Several different numbers in one value → gap.
- **Gap reasons** are prefixed by cause: `not found in document:` (model said so), `evidence rejected:`, `value rejected:`, `missing from the model's response`. A rejected quote is echoed in the reason (`evidence rejected: quoted "…" not found in text`, truncated at 200 chars) so the reviewer sees what the model tried; the value stays null and the quote is not stored as evidence.
- **LLM output**: exactly the expected fields; blank strings read as null; either/or violation or wrong shape → invalid response (attempt fails, retried), never patched.
- **Carry-over order**: no previous → gap → previous was a gap → evidence changed → value changed → previous unreviewed → carried over.
- Field definitions are a TS constant in core; a test fails if they drift from `fixtures/expected-fields.json`.
- Core tests run on unpdf 2.2.2 text snapshots (`packages/core/test/fixtures/*.txt`); the worker's parser test (M4) asserts the parser still produces them byte for byte.

## 20. API (M3)

- **Uploads → 202 Accepted** with `Location` (`/documents/:id` or `/documents/:id/versions/:n`) and `{documentId, versionId, versionNumber, extractionId, status: "queued", queue: "enqueued" | "deferred", supersededExtractions}`. `deferred` = Redis was unavailable; the row is `queued` and the reconciler enqueues it.
- **Fail-fast producer:** ioredis with the offline queue disabled and `maxRetriesPerRequest: 1`, plus a 500 ms cap on `queue.add`. The BullMQ `Queue` is created only after the connection's first `ready` — created earlier, its one-time initialization fails against the unconnected client and every later add fails too (found in testing).
- **BullMQ 6** (current major, stable since July 2026; uses `skipWaitingForReady`, which exists for exactly this HTTP-producer case). Confirmed it rejects `:` in custom job ids. `msgpackr-extract` native build denied; the pure-JS path is used.
- **Validation:** PDF detected by magic bytes (`%PDF-`), not the client's Content-Type; exactly one file named `file`; known `type`; ≤10 MB. Over the size limit → **413** `file_too_large` (the standard status for an oversized payload); every other validation failure → 400 (`invalid_upload`, `not_a_pdf`, `unknown_document_type`). Body is always `{error: {code, message}}`.
- **New version:** under `SELECT … FOR UPDATE` on the document row; same SHA-256 as the *current* version → 409 `duplicate_version` (re-uploading an older version's file is a legitimate new version); still-`queued` older extractions → `superseded`; `extracting` ones left alone; finished ones never touched.
- **Read endpoints:** `GET /documents`, `GET /documents/:id`, `GET /documents/:id/progress`, `GET /documents/:id/versions`, `GET /documents/:id/versions/:n`, `GET /health`. Explicit Prisma `select` everywhere — lists never load PDF bytes or parsed text.
- **`GET /documents/:id`**: `status` = current version's extraction status; `values` = the current version's values (empty until extracted); `reviewableVersionNumber` + `progress` point at the latest *extracted* version, so while v2 extracts the UI keeps showing v1 for review.
- **Progress** is for the reviewable version (`versionNumber` in the response; `null` + zeros before anything is extracted).
- **Integration tests** use per-package databases (`lomi_test`, `lomi_api_test`) and Redis db 15, derived from `TEST_DATABASE_URL` / `TEST_REDIS_URL`, so packages run in parallel.

## 21. Worker (M4)

```
upload ─► Postgres: extraction queued ─► (enqueue, fail-fast) ─► Redis job <id>-r<run>-a<n>
                     ▲                                               │
       reconciler ───┤ boot + every 15s:                             ▼
                     │  extracting + lease expired → queued/failed   worker: claim (queued→extracting,
                     │  queued + due → enqueue (dedupes)               token, lease) ─ heartbeat
                     │                                                 parse (once per version)
                     │                                                 LLM call → llm_calls row
                     │                                                 JSON + zod → evidence → normalize
                     └──── failure: queued + next_attempt_at (backoff) commit: doc row lock, owned?, values
                                    or failed + error                  + carry-over + status (1 txn)
```

- **Claim** is a conditional update: `status = queued AND run = R AND attempt = n-1 AND next_attempt_at <= now`. Anything else (duplicate delivery, old run/attempt, superseded, not yet due) is dropped. A new token and a lease are set on claim.
- **Lease 90 s > LLM timeout 60 s**, heartbeat every 10 s (config refuses lease ≤ timeout or heartbeat > lease/3). A heartbeat that finds the row no longer ours aborts the attempt.
- **Commit** takes the document row lock (same as uploads, retries and — M6 — reviews), checks ownership (status + token) and writes values, carried-over review rows and `extracted` in one transaction. Carry-over base = latest *extracted* version with a lower number.
- **Retry policy:** provider errors and invalid responses retry with backoff (5 s, 10 s); parse errors, PDFs with no text and "LLM not configured" fail at once (retrying the same input can't help — the user's Retry starts a new run). Unexpected errors retry.
- **Reconciler** is the one recovery path for restart, kill and FLUSHALL: expired leases → `queued` (or `failed` on the last attempt) with "the worker stopped responding (lease expired)"; due `queued` rows → enqueue. Respects `next_attempt_at`; never touches superseded/extracted/failed. Works off Postgres even with Redis down.
- **Graceful shutdown (SIGTERM):** stop taking jobs; running attempts get `SHUTDOWN_GRACE_MS` (20 s) to finish; past that they are released (`queued`, "interrupted: the worker shut down…", next attempt enqueued). An interrupted attempt counts — (run, attempt) never repeats. **Note: a normal restart therefore also uses up an attempt** when an extraction is still running past the grace period; after 3 such attempts the extraction goes to `failed` and the user has to hit Retry (a new run with 3 fresh attempts). Compose `stop_grace_period: 30s` > 20 s so Docker never SIGKILLs a clean shutdown.
- **No API key** → `failed` immediately with "LLM not configured: set FIREWORKS_API_KEY in .env and restart the worker (docker compose up -d worker); documents that failed for this reason are retried automatically". (Restart is in the message: env changes only reach a running container when it's recreated.)
- **Auto-retry after configuring:** when a worker starts with a configured provider, every *current-version* extraction that failed with `llm_not_configured` — and only that error — is restarted as a new run (same locked path as a manual Retry), one log line each ("auto-retrying an extraction that failed only because it was not configured"). All other failures still need a manual Retry. Otherwise someone who starts without a key would have to click Retry on every document.
- **Fake provider** (`LLM_PROVIDER=fake`, labelled FAKE): label-based extraction that behaves like a careful model on the fixtures; `FAKE_LLM_DELAY_MS` slow mode; `FAKE_LLM_MODE` = `provider_error` | `invalid_json` | `hallucinate` to exercise failure paths.
- **Parser snapshot check:** a worker test parses the four fixture PDFs with the pinned unpdf and asserts the text equals core's test snapshots byte for byte, and that the installed version equals the stored `parser_version`.
- **`packages/queue`** (added): the fail-fast BullMQ producer, shared by api (uploads, retry) and worker (backoff, reconciler). The worker can't import from `apps/api`, and duplicating the fail-fast logic would let the two drift.
- **Prompt builder** lives in core (pure, versioned `extract-v1`), pulled forward from M5 so the fake and real providers share one prompt.

## 23. Review API (M6)

`POST /values/:id/review` — body `{decision: "approved" | "corrected", reviewer, note?, correctedValue?, correctedCurrency?, basedOnReviewId}` → **201** `{review, value, progress}`.

- **Annotation model:** a review never changes the extracted value; `effectiveValue` = correction if the latest review is a correction, else the extraction. Reviews are append-only; the latest wins.
- **Approving a gap** = "confirmed, not in the document" (bucket `approved`, effective value null). **Correcting a gap** fills in a value.
- **Corrections are normalized** with the same rules as extracted values (`"$5,300"` → `5300.00 USD`, `"September 15, 2025"` → `2025-09-15`); an unparseable correction → 400 `invalid_correction` with the reason. Money without a symbol keeps the extracted value's currency; a conflicting explicit currency → 400.
- **`basedOnReviewId` is required** (null when the reviewer saw no review). If it isn't the value's current latest review → **409 `stale_review`** with `latestReviewId`, so the UI can reload and show what changed. Backstop: unique `(value_id, based_on_review_id) NULLS NOT DISTINCT`.
- **Document row lock** (`SELECT … FOR UPDATE`), the same lock as the worker's commit/carry-over, uploads and retries. Inside it: the value's version must be the latest *extracted* version, else **409 `version_not_reviewable`** (`versionNumber`, `reviewableVersionNumber`); older versions are read-only. While v2 is still extracting, v1 stays reviewable, and the review is carried over when v2 commits.
- **Validation:** reviewer required (trimmed, ≤100), note ≤2,000, corrected value required for `corrected` and forbidden for `approved`, `correctedCurrency` only on money fields, unknown fields rejected → 400. Unknown value → 404.
- **Unusual corrections are warned about, not rejected** (QA item): a negative amount or a negative/fractional number shows a warning in the correction form and the button becomes "Save anyway". Credit notes and prorated terms are legitimate, and the field definitions don't say which fields forbid them, so a hard rule would be a guess.
- **Progress** after every review is returned; each value is in exactly one bucket (pending / approved / corrected / carried_over), so the buckets always add up to the total. A human review on a carried-over value moves it to `approved`/`corrected`.

## 24. Docker image (M6)

- **One shared image** (`lomi-extraction-app`, ~570 MB) for api, worker and migrate; compose builds it once (on `migrate`) and runs it with a different command per service (`pull_policy: never` on the others).
- Before: three images (~500 MB each) and three full builder stages per `up --build` — about 5 GB of disk per rebuild. After: one install, one build, one image — about 2.3 GB per full rebuild.
- Stages: store (`pnpm fetch` from the lockfile only, into an explicit store; cached until the lockfile changes) → builder (`pnpm install --offline`, the workspace's own `turbo build`) → prod-deps (clean tree + store, `pnpm install --offline --prod` for api/worker/db, `@lomi/config` excluded) → runtime (prod `node_modules` + compiled `dist/` + Prisma schema/migrations/config; no sources). ~545 MB.
- **No tool download mid-build** (QA: `pnpm dlx turbo prune` flaked once on a fresh build). pnpm is pinned with `corepack prepare` in the base layer; the web image builds with `pnpm --filter "@lomi/web..." run build` (dependency order, no turbo needed).
- Trade-off accepted: every service carries the others' compiled code (a few hundred KB) and the Prisma CLI (~150 MB, needed only by migrate). Per-service minimal images would matter for production deploys, not for one `docker compose up`. The web image (M7) stays separate (static files on nginx).

## 25. Review UI (M7)

- **Vite + React + React Query + React Router**, plain CSS. Served by its **own nginx image** (~60 MB) on host port 8080; nginx proxies `/api/*` to the api container (same origin, no CORS; `client_max_body_size 12m` so the API's 413 is what users see). In dev, Vite proxies `/api` the same way.
- **List** groups documents into *Needs attention* (failed, or anything left to review — pending gaps included: "1 to review (1 gap)"), *In progress* (queued/extracting), *Done*. Each row: status, current version (and "reviewing vN" when an older version is under review), progress bar, carried-over count, FAKE badge, Retry on failed, heartbeat-lost warning.
- **Detail** defaults to the version under review (latest extracted). On a read-only (older) version all sections start expanded (QA m6), and unreviewed values sit under "Not reviewed" with neutral styling instead of "Needs review" with the orange border, since nothing can be acted on. Sections in order: *Gaps* (first, so a pending gap is visible without scrolling — QA feedback), *Needs review* (changed-since-last-version first), *Carried over* (collapsed, still approvable/correctable), *Reviewed* (collapsed). Each card: value (raw shown only when it differs from the displayed value), verbatim quote, "show in text" highlighting the exact stored positions in the version's text (overlapping quotes handled), previous value + who reviewed it for changed values, latest review line.
- **Banners:** failed + Retry (current version only); "Extracting · attempt n of 3"; an older error shown as "previous attempt: …"; **"Worker heartbeat lost, recovering…"** once the lease has expired (computed by the API's clock: `heartbeatLost`); "vN is extracting — keep reviewing vM"; read-only notice on older versions; FAKE badge.
- **Reviewer name** asked once (modal) and remembered in localStorage (wrapped in try/catch — private mode falls back to memory); changeable in the header.
- **409s:** `stale_review` refetches the version and shows a **page-level** notice "Someone else reviewed <field> just now (approved by ben)…"; `version_not_reviewable` says the version became read-only and switches to the reviewable one. Page-level because the reload usually moves the value to another (collapsed) section, which recreates its card — a message inside the card was lost (QA M2).
- **Uploads:** new document (type, optional title, PDF) and new version; the version dialog warns when the current version is still queued/extracting that the upload supersedes it.
- **Polling** every 2 s only while the list/document/version has something queued or extracting; otherwise refetch on focus and after actions.
- API additions for the UI: `leaseExpiresAt` + `heartbeatLost` on extractions, `pendingGaps` in progress, `GET /documents/:id/versions` used by the switcher.

## 22. Carried into later milestones

- **README (M8)** — done: the brief moved to `docs/assignment-brief.md`, and `README.md` includes these lines:
  - If the worker is killed, a document shows `extracting` for about 1.5–2 minutes (the 90 s lease, plus up to 15 s until the next recovery pass) before it recovers on its own.
  - Use `docker compose up --build` after pulling changes (an old `migrate` image won't apply new migrations).
- ~~UI (M7) — heartbeat-lost message and "previous attempt"~~ done in M7 (§25).

## Design review amendments (2026-11-28)

All open items from the first design review were accepted; the sections above already include them.

- O1. **Retry ownership** → Postgres owns `attempt` / `next_attempt_at`; BullMQ `attempts: 1` + remove on complete/fail. (§3)
- O2. **Job id reuse** → job id `<extractionId>-r<run>-a<attempt>`; a retry can't be deduped away. (§3, §5)
- O3. **Raw + normalized value** → both stored; raw checked against quote, normalized compared for carry-over. (§8, §12)
- O4. **LLM call log** → `llm_calls`, one row per call incl. failures and fallbacks. (§12)
- O5. **Carried-over review** → new review row, `origin = carried_over`, `carried_from_review_id`. (§6)
- O6. **Review vs carry-over race** → document row lock in both; latest extracted by version number. (§7)
- O7. **Enqueue with Redis down** → fail-fast producer connection; upload still 202 + `queued`. (§2)
- O8. **Read endpoints** → `GET /documents`, `GET /documents/:id/versions`, `GET /documents/:id/versions/:n` (text, values, reviews). Brief requires old versions to stay queryable; the UI needs a list.
- O9. **Schema shape** → flat nullable `{raw_value, evidence, gap_reason}` + zod either/or. (§12)
- O10. **Parser** → unpdf. (§11)
- O11. **No API key** → visible `failed` with an actionable message; fake only via `LLM_PROVIDER=fake`, labelled FAKE. (§12)
- Also: upload endpoints return **202 Accepted** instead of 201, since extraction happens after the response. (§2)
