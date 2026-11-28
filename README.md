# Document extraction with human review

PDFs go in, an LLM extracts the fields for the document type, and a reviewer approves or corrects every value next to the exact passage it came from. When a revised version arrives, reviews whose evidence didn't change carry over; only what changed comes back for review.

The original brief is in [`docs/assignment-brief.md`](docs/assignment-brief.md). Every design decision, with its reason, is in [`docs/decisions.md`](docs/decisions.md); this README is the summary.

---

## Run it

```sh
cp .env.example .env          # add FIREWORKS_API_KEY (LLM_MODEL / FALLBACK_MODEL are optional)
docker compose up --build
```

Open **http://localhost:8080**. Compose starts Postgres and Redis, runs migrations, seeds version 1 of the three sample documents, then starts the API, the worker and the UI. Extraction of the seeds starts right away.

- **No API key?** The stack still starts. Each document shows `failed` with *"LLM not configured: set FIREWORKS_API_KEY in .env and restart the worker…"*. Add the key, run `docker compose up -d worker`, and the documents that failed for that reason are retried automatically.
- **Only `FIREWORKS_API_KEY` is required.** `LLM_PROVIDER` defaults to `fireworks` and `LLM_MODEL` to `deepseek-v4p1-flash`; `FALLBACK_MODEL` is optional (no fallback when empty). `LLM_PROVIDER=fake` runs a deterministic stand-in (its output is labelled **FAKE** in the UI). It's never used automatically.
- **After pulling changes**, use `--build`: an old image won't run new migrations.
- **If the worker is killed**, a document can show `extracting` for about 1.5–2 minutes (the 90 s lease, plus up to 15 s until the next recovery pass) before it recovers by itself; once the lease has expired the UI says *"worker heartbeat lost, recovering…"*.
- Host ports: UI 8080, API 3000, Postgres 55432, Redis 56379 (uncommon on purpose, so a local Postgres/Redis doesn't get in the way).

### What to click first

1. The list shows three documents under **Needs attention**. The market report says *"6 to review (1 gap)"*.
2. Open the **market report**: `median_household_income` is a **gap** (it isn't in the document), with the model's reason. Click a value card, and its quote is highlighted in the document text on the right.
3. Open the **invoice** and approve all five values (it asks your name once).
4. **Upload new version** → `fixtures/documents/invoice-001.v2.pdf`. While v2 extracts you can keep reviewing v1. When it's done, exactly **`due_date` and `total_amount`** need review, each showing the previous value and who approved it; the other three are **carried over**.
5. Switch to **v1** in the version picker: it's read-only, and its reviews are still there.

### Try the failure cases

```sh
# Slow fake LLM, so you can interrupt it mid-extraction
LLM_PROVIDER=fake FAKE_LLM_DELAY_MS=15000 LLM_TIMEOUT_MS=20000 LEASE_MS=30000 docker compose up -d worker
# upload a document in the UI, then within ~10 s, one of:

# kill: the lease expires → attempt 2 (same fake settings, so it stays on the fake LLM)
docker compose kill worker && LLM_PROVIDER=fake FAKE_LLM_DELAY_MS=15000 LLM_TIMEOUT_MS=20000 LEASE_MS=30000 docker compose up -d worker
# restart: graceful — the running attempt finishes or is released
docker compose restart
# flush: nothing is lost; the reconciler re-enqueues
docker compose exec redis redis-cli FLUSHALL && docker compose restart

# back to the real model from .env
docker compose up -d worker
```

A `docker compose up` that recreates the worker without those variables brings it back on the real model, so they're repeated on the kill line. `restart` keeps the container's existing environment.

`FAKE_LLM_MODE=provider_error | invalid_json | hallucinate` exercises retries, invalid responses and the evidence check. `hallucinate` only invents `median_household_income`, so it only does something on a **market report** (upload `fixtures/documents/market-report-excerpt-001.pdf` as type *market report*): the invented quote is rejected and the field stays a gap, with the claimed quote in the reason.

---

## Layout

```
apps/
  api/        Fastify HTTP API. Uploads, reads, reviews, retry. No extraction work.
  worker/     BullMQ consumer: parse → LLM → verify → commit; reconciler; graceful shutdown.
  web/        Vite + React review UI, served by its own nginx image (proxies /api).
packages/
  core/       Pure logic, no I/O: field definitions, text normalization, evidence
              verification, value normalization, carry-over rules, prompt, API types.
  db/         Prisma schema, migrations, seed, and every multi-row transition that needs
              the document row lock (new version, review, retry).
  queue/      The fail-fast BullMQ producer, shared by api and worker.
  config/     Shared tsconfig and ESLint config.
```

**Why these boundaries:** the riskiest logic (is this quote really in the text? did the evidence change?) lives in `core` with no I/O, so it's unit-tested against the real fixture text in milliseconds. The worker is a separate process, so it can be killed, restarted or scaled on its own; that's how the restart and kill behaviour is tested. `db` owns transactions so the locking rules exist in one place.

`turbo.json` wires `generate` (Prisma client) → `build` / `typecheck` / `lint` / `test`, with caching; `pnpm check` runs all of them. One shared Docker image serves api, worker and migrate (one install, one build). Per-service images would make more sense for production deploys, but aren't worth the build time and disk here.

---

## Schema

```
documents 1─* document_versions 1─1 extractions 1─* llm_calls
                     │                   │
                     └─────1─* extracted_values *─1┘
                                  │   └─ previous_value_id → same field in the version it was compared with
                                  └─1─* reviews (append-only)
```

| Table | Why it's shaped this way |
|---|---|
| `documents` | Manifest ids (`doc-invoice-001`) for seeds, UUIDs for uploads. The current version is the highest `version_number`, so there's no pointer to drift. |
| `document_versions` | Immutable PDF bytes + SHA-256, plus **that version's parsed text** and parser name/version. Evidence for version N is always checked and shown against version N's text, even after N+1 exists. Unique `(document_id, version_number)`. |
| `extractions` | **One per version.** Status, `run` / `attempt` / `next_attempt_at`, attempt token and lease. This is where retry state lives, so a Redis flush can't lose it. |
| `llm_calls` | One row per LLM call: prompt, raw response (incl. the model's reasoning), model, fallback flag, tokens, latency, error. Failed and fallback calls are kept. |
| `extracted_values` | Immutable. Either a verified value (raw as written, normalized, evidence + positions in the text) **or** a gap with a reason, enforced by a `CHECK`. `carry_over_result` records why it's carried or pending. |
| `reviews` | Append-only; latest wins. `approved` / `corrected` (corrections are annotations: the extracted value never changes). `based_on_review_id` for optimistic concurrency; `carried_from_review_id` for carried-over reviews. |

Rules Prisma can't express are `CHECK` constraints and a `NULLS NOT DISTINCT` unique index in the migration SQL, so no code path can store a value without evidence, a correction without a value, or two reviews built on the same base.

---

## How extraction is coordinated

**Postgres is the only source of truth. Redis only delivers jobs.**

```
upload ──► one transaction: document + version + extraction(queued) ──► 202 Accepted
                │
                └─► enqueue job <extractionId>-r<run>-a<attempt>  (fail-fast; if Redis is down
                                                                    the row stays queued)
worker:  claim (queued → extracting, token + lease, only if run/attempt/due match)
         heartbeat the lease ─ parse once per version ─ LLM ─ validate ─ verify evidence
         commit: document row lock → still ours? → values + carry-over + status, one transaction
reconciler (worker boot + every 15 s):
         extracting with expired lease → queued (or failed on the last attempt)
         queued and due               → enqueue (dedupes if the job is still in Redis)
```

| What happens | What the system does |
|---|---|
| Redis is down at upload | Upload still returns 202: the producer doesn't buffer commands and gives up after at most 500 ms; the row is `queued`; the reconciler enqueues it. |
| `FLUSHALL` | Jobs vanish; Postgres still has every `queued` row and the retry schedule; the reconciler re-enqueues. Nothing visible lives in Redis. |
| `docker compose restart` | SIGTERM: no new jobs; running attempts get 20 s to finish, otherwise they're released back to `queued`. |
| Worker killed | Its lease (90 s, heartbeated every 10 s, longer than the 60 s LLM timeout) expires; the reconciler re-queues the attempt. |
| Same job twice / two workers | Only the claim that matches `(run, attempt)` while `queued` wins; the commit checks the token; `(version_id, field)` is unique. Re-extracting an extracted version is refused. |
| LLM error | Timeout/429/5xx: the primary model again, then the fallback model, within the attempt; then backoff (5 s, 10 s); after 3 attempts `failed` with the error, and **Retry** starts a new run with 3 fresh attempts. Bad JSON, a cut-off answer or a 4xx never use the fallback. |
| Parse error / no text | `failed` immediately (retrying the same bytes can't help). |

---

## Decisions the brief left open

| Question | Choice | Why |
|---|---|---|
| Correction model | **Annotation.** The extracted value is immutable; reviews are append-only. | Keeps provenance (model said X, human decided Y); carry-over always compares original extractions. |
| Evidence check | Normalize whitespace, line breaks, quotes and dashes on both sides, then an **exact substring** of that version's text. The raw value must be inside its quote; quotes under 6 characters are rejected. Any failure → gap with the claimed quote in the reason. | Line-wrapped quotes would otherwise be false gaps; fuzzy matching would let hallucinations through. |
| "Evidence unchanged" | Normalized quotes equal, **or** the old quote still appears in the new text, **and** the normalized value is unchanged, **and** the old value was reviewed. | Robust to text shifting (v2 inserts "(REVISED)" and a paragraph) and to the model re-quoting differently; an approval never moves onto a different value. |
| New version mid-extraction | **Supersede.** The new version is current at once; a queued older extraction becomes `superseded`; a running one finishes as history. Identical file → 409. | The client's newest file is what matters; the commit lock makes the race safe. |
| Reviewing while v2 extracts | The latest **extracted** version is reviewable; older ones are read-only. Reviews made meanwhile carry over. | Nothing blocks the reviewer; nothing is lost. |
| Stored text vs re-parsing | **Stored** per version with parser name/version (unpdf, pinned; a test checks it still produces the same text). | Version N must keep validating against its own text. |
| Polling vs streaming | **Polling** (2 s) only while something is queued/extracting. | The truth is in Postgres, so polling survives restarts with no extra moving parts; extraction takes seconds, review is human-paced. |
| LLM | Fireworks via the OpenAI SDK, strict JSON schema, temperature 0, flat `{raw_value, evidence, gap_reason}` per field validated again with zod. Values are normalized in code. Document text is delimited and declared untrusted. | Deterministic normalization; a schema strict modes accept; a document can't steer the extraction. |
| Concurrent reviewers | The client sends the latest review id it saw; stale → 409 and the UI reloads and says who reviewed it. | No silent overwrites. |
| Upload limits | PDF by magic bytes, ≤10 MB (413), known type; other problems 400. | Fail at the door with a clear reason. |

## What I cut, and what I'd do next

- **No auth.** The reviewer types their name. Next: real users (e.g. Clerk) and per-client tenancy.
- **No deployment / live link.** Next: Cloud Run for the API and web, a worker service with min instances, Cloud SQL and Memorystore, Terraform.
- **The UI shows the parsed text, not the rendered PDF.** Next: a PDF.js viewer with the quote highlighted on the page.
- **Single-page fixtures.** Long documents would need chunking and per-page evidence positions.
- **One prompt for all types.** Next: an eval set per document type that runs on every prompt change (`PROMPT_VERSION` is already stored on every extraction).

## Known limitations

Found in end-to-end QA and left as they are for now. None loses data or leaves a document stuck; each says what you'd see and what I'd change.

- **A Postgres restart costs an attempt.** If Postgres restarts while an attempt is running, the worker's next query fails (`57P01`) and recording that failure fails on the same dead connection. The document stays `extracting`, with no error shown, until the lease expires (~90 s); the next attempt then succeeds. *Next:* catch errors while recording a failure, and retry that write on a fresh connection.
- **`docker compose restart` mid-extraction can take ~20 s and use up an attempt.** Compose stops Postgres at the same moment as the worker, so the running attempt can't finish inside the 20 s grace period; it's released and redone as the next attempt (same cause as above). The document always completes.
- **An LLM call interrupted by a kill or shutdown leaves no `llm_calls` row.** Rows are written when a call returns, so a call cut off mid-flight isn't in the history (the next attempt's call is). *Next:* insert the row before calling and update it afterwards.
- **The prompt's delimiters aren't escaped.** A document containing the literal `<<<DOCUMENT_TEXT_END>>>` could step outside the "untrusted data" framing. Evidence verification still rejects any value whose quote isn't verbatim in the text. *Next:* strip or escape the delimiter in the document text.
- **A new version isn't checked against the document's type.** Any PDF can be uploaded as a new version (an invoice PDF as version 2 of a market report is accepted); it's extracted with the document's fields and mostly comes back as gaps.
- **"Gap = `value: null`" in the brief maps to several fields here.** A gap has `isGap: true` and a `gapReason`, with `rawValue`, `normalizedValue` and `effectiveValue.value` all `null`; there's no single field called `value`.
- **PDF parsing has no timeout.** A pathological PDF could block the worker's event loop (and its heartbeats) while pdf.js parses it; the lease then expires and the attempt is retried, up to 3 times. *Next:* parse in a worker thread with a time limit.

## At 10,000 documents

- **Reads:** `GET /documents` loads every document and its values; it needs pagination plus progress counts kept on the version row (or a materialized view) instead of computed per request.
- **Storage:** PDF bytes move from `bytea` to object storage (S3/GCS), with the key in Postgres.
- **Reconciler:** scan in batches with `FOR UPDATE SKIP LOCKED` and the existing `(status, next_attempt_at)` index; run it on one leader, not every worker.
- **Throughput and cost:** BullMQ rate limiting per provider, more worker replicas, token spend tracked from `llm_calls` (already recorded), and alerts on fallback rate and gap rate per prompt version.
- **History tables:** `llm_calls` grows fastest; partition or archive by month.
- **UI:** server-sent events would beat polling once many reviewers watch many documents.

## Tests

```sh
pnpm check                  # lint + typecheck + unit tests + build (turbo, cached)
docker compose up -d postgres redis
pnpm test:integration       # real Postgres + Redis, per-package test databases
LIVE_LLM_TEST=1 pnpm --filter @lomi/worker test:live   # optional, real Fireworks (needs the key in the env)
```

About 140 unit tests and 120 integration tests, aimed at what's most likely to break:

- **Evidence and carry-over:** run on the real fixture text. Line-wrapped quotes, hallucinated quotes, and invoice v1 → v2 giving exactly `due_date` + `total_amount`.
- **Worker:** duplicate delivery, two workers at once, a lost lease that can't commit, heartbeats, `FLUSHALL` + restart, a killed worker, graceful shutdown, every failure state, and the fallback policy.
- **API:** 202 uploads with Redis down, concurrent uploads becoming v2/v3 (row lock), 409s, read-only versions, progress buckets adding up.
- **UI:** ordering, the gap card, the raw-value rule, the 409 message, highlight positions.

CI (`.github/workflows/ci.yml`) runs the same against Postgres and Redis service containers, and builds the Docker images.

---

Built with Claude Code as a pair; the session logs are linked in the submission.
