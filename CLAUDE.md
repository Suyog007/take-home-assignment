# CLAUDE.md

PDF → LLM extraction → human review, with versioned re-extraction and review carry-over.
Brief: `README.md`. Decisions (living record, feeds the final README): `docs/decisions.md`.

## Hard rules

- **Postgres is the only source of truth.** Redis only delivers jobs. Nothing a user can see, and nothing that must survive, lives only in Redis.
- **Never keep unverified evidence.** A value whose normalized quote is not an exact substring of *that version's* stored text is a gap (`value: null` + reason). No fuzzy matching, ever.
- **A gap is never a guess.** Missing field → gap with a reason.
- **Failure is a state.** Every error path ends in a persisted status (`failed` + stored error), never only a log line or a thrown exception.
- **Extracted values are immutable.** Reviews are append-only. Old versions are never deleted or mutated.
- **Every state change on an extraction is conditional on status + attempt token.** A worker that lost its lease must be unable to change anything.
- **Uploads never wait for the LLM or for Redis.** Upload endpoints return 202; the API's Redis connection fails fast.
- **Never fake extraction silently.** No API key → visible `failed` with an actionable message. Fake provider only with `LLM_PROVIDER=fake`, labelled FAKE in the UI.
- **Don't change a decision in `docs/decisions.md` without asking the user first.** Don't silently add features or cut scope either; propose, then wait.
- **No feature code without the user's approval of the plan/milestone.**
- Secrets never committed; only `.env.example`.

## Decisions (one line each; details in docs/decisions.md)

1. **Monorepo** — `apps/{api,worker,web}`, `packages/{db,core,config}`; worker is killable/scalable alone, risky logic is pure and unit-testable.
2. **Postgres = truth, Redis = delivery** — upload is one transaction (document + version w/ bytes + SHA-256 + queued extraction), then enqueue and return **202**; fail-fast Redis connection in the API, so Redis down → still 202 + `queued`, reconciler enqueues later; FLUSHALL can't lose anything.
3. **Recovery** — reconciler on worker boot + every ~15s re-enqueues queued / lease-expired extractions; heartbeat lease; 3 attempts with backoff then `failed`; Postgres owns `attempt`/`next_attempt_at`, BullMQ `attempts: 1` + remove on complete/fail, job id `<extractionId>-r<run>-a<attempt>`; manual retry = new run (run+1, attempt 0); `POST /documents/:id/retry`; retry state survives a flush and can't be deduped away.
4. **Timeouts & shutdown** — hard LLM timeout (~60s), lease longer than timeout; graceful SIGTERM (stop taking jobs, finish or release); slow ≠ dead.
5. **Idempotency** — job id dedupe per attempt + unique `(version_id, field)` + guarded commit (only if still `extracting` and owned by this attempt token) + refuse re-extracting an extracted version; one layer per duplicate path.
6. **Corrections = annotation** — immutable extracted value, append-only reviews (approved / corrected + value + note + reviewer), latest wins, gaps correctable, optimistic concurrency (stale latest-review id → 409); carried-over review = new row with `origin = carried_over` + `carried_from_review_id`; keeps provenance.
7. **Reviewable version** — latest extracted version (by version number) is reviewable, older are read-only; review write and carry-over commit both `SELECT … FOR UPDATE` the document row; no review lost in the race.
8. **Evidence validation** — normalize whitespace/line breaks/quotes on both sides, exact substring of that version's stored text, reject very short quotes, **raw** value must appear in its quote, any failure → gap; prompt asks for the full labelled line.
9. **Carry-over** — computed in the same transaction as the new version's results; base = latest extracted version; evidence unchanged = normalized quotes equal OR old quote appears in new text; carry only if evidence unchanged AND normalized values equal AND old value was reviewed; else pending with previous value + review; gap→gap is pending. Invoice v2 must yield exactly `due_date`, `total_amount` pending.
10. **New version mid-extraction = supersede** — new version is current immediately; old extraction cancelled (`superseded`) if queued, may finish as history if mid-run, never current; same SHA-256 as current version → 409.
11. **Storage** — PDF bytes in Postgres (bytea); parse in worker with unpdf; store each version's text + parser name/version; upload validation (PDF, ≤10 MB, known type → else 400; oversize → 413); no extractable text → `failed`.
12. **LLM** — provider interface + fake provider; Fireworks via OpenAI SDK, model from env; flat JSON schema per field `{raw_value, evidence, gap_reason}` (all nullable, either/or in zod); temperature 0; zod re-validation (invalid → failed); LLM returns raw value, code normalizes, both stored; no key → visible failed, fake only via `LLM_PROVIDER=fake`; document text delimited and declared untrusted; prompt version constant stored per extraction; `llm_calls` table, one row per call (run, attempt, model, prompt version, prompt, raw response, tokens, latency, error).
13. **Fallback model** — optional `FALLBACK_MODEL`; within an attempt, after 2 provider errors (timeout/429/5xx) on primary, call fallback; never fall back on gaps/validation; counts toward the 3 attempts; record producing model.
14. **UI** — React Query polling (~2s) only while queued/extracting; list (status, version, progress); detail with normalized value (raw visible) beside quote and quote highlighted in version text; approve/correct with reviewer + note; gaps with reasons; carried-over distinct from pending; changed values show previous value + review; retry on failed; FAKE badge for fake-provider output.
15. **Data rules** — money = decimal string + currency; percent as written; ISO dates; vendor_name as printed; manifest IDs are real document IDs, else UUIDs; progress buckets exclusive (pending/approved/corrected/carried_over), gaps also counted separately.
16. **Running** — `docker compose up`: Postgres + Redis (healthchecks) → one-shot migrate → api, worker, web; idempotent seed of v1 ×3 through the real pipeline; `.env.example` only.
17. **Quality** — pino logs with `extractionId` on every line; Vitest unit tests for core on real fixture text; integration tests on real Postgres/Redis (duplicates, FLUSHALL, supersede, v2 carry-over); GitHub Actions runs turbo lint/test/build.

**API surface:** `POST /documents` (202), `POST /documents/:id/versions` (202), `GET /documents`, `GET /documents/:id`, `GET /documents/:id/versions`, `GET /documents/:id/versions/:n`, `GET /documents/:id/progress`, `POST /documents/:id/retry`, `POST /values/:id/review`.

## Working agreement

- Stop after each milestone: report what was built and how to verify it, then wait for the user's OK.
- Commit locally in small commits; **never push** until the user says so.

## Conventions

- TypeScript strict everywhere, ESM.
- `packages/core` has **no I/O** (no DB, Redis, network, fs). Apps orchestrate; core decides.
- All DB access goes through `packages/db` (Prisma). Raw SQL only where Prisma can't express it, with a comment saying why.
- Validate every boundary with zod: HTTP input, LLM output, env.
- State transitions on extractions are conditional `UPDATE ... WHERE status = ... AND attempt_token = ...`, never read-then-write.
- Every log line in the extraction path carries `extractionId` (and `documentId`, `versionId` where known).
- Tests: Vitest. Unit tests next to code in `core`; integration tests run against real Postgres/Redis.
- Commits: small, one concern each, conventional style (`feat:`, `fix:`, `test:`, `chore:`, `docs:`).

## Commands

```sh
pnpm install
pnpm check                         # turbo: generate + lint + typecheck + test + build
pnpm test:integration              # needs `docker compose up -d postgres redis`; uses a throwaway lomi_test DB
pnpm turbo run test --filter @lomi/core
docker compose up --build          # postgres + redis → migrate (migrations + seed) → api, worker (one shared image) → web (nginx)
# UI: http://localhost:8080   API: http://localhost:3000 (also /api via the UI)
pnpm --filter @lomi/web dev        # Vite dev server, proxies /api to localhost:3000
LLM_PROVIDER=fake FAKE_LLM_DELAY_MS=15000 docker compose up -d worker   # fake LLM, slow mode
```

- Check free disk (`df -h /`) before every Docker build; under ~3 GB, ask the user first. Never prune Docker data without asking.
- Host ports: Postgres **55432**, Redis **56379** (uncommon on purpose; a local Postgres on 5432 would otherwise shadow compose).
- Dev DB: `postgresql://lomi:lomi@localhost:55432/lomi`. Schema changes: edit `packages/db/prisma/schema.prisma`, then `prisma migrate dev --create-only`, review the SQL, apply. Invariants Prisma can't express go in migration SQL **and** a declaration in the schema where possible (so Prisma sees no drift).
- Toolchain pins: Node 22, pnpm 11, TypeScript 6.0.x (typescript-eslint doesn't support TS 7 yet), Prisma 7.10.1 (npm `latest` is an 8.0 RC). Respect pnpm's minimum release age — pin an older version rather than adding `minimumReleaseAgeExclude`. Build scripts allowed only for `prisma`, `@prisma/engines`.
