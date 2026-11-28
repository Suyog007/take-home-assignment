import { z } from "zod";

const ms = (fallback: number) => z.coerce.number().int().nonnegative().default(fallback);

/** Used when LLM_MODEL is unset or empty, so the API key is the only thing a new setup needs. */
export const DEFAULT_LLM_MODEL = "deepseek-v4p1-flash";
// Compose passes unset variables as "" — treat blank like missing.
const blankToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

const envSchema = z
  .object({
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

    LLM_PROVIDER: z.enum(["fireworks", "fake"]).default("fireworks"),
    FIREWORKS_API_KEY: z.string().default(""),
    LLM_MODEL: z.preprocess(blankToUndefined, z.string().trim().default(DEFAULT_LLM_MODEL)),
    FALLBACK_MODEL: z.string().default(""),
    /** Hard limit per LLM call. */
    LLM_TIMEOUT_MS: ms(60_000),
    /** Pause before the second primary call / the fallback call within one attempt. */
    LLM_RETRY_DELAY_MS: ms(1_000),

    /** Fake provider only: per-call delay ("slow mode", to kill the worker mid-run) and behaviour. */
    FAKE_LLM_DELAY_MS: ms(0),
    FAKE_LLM_MODE: z.enum(["normal", "provider_error", "invalid_json", "hallucinate"]).default("normal"),

    /** A claimed attempt's lease. Must outlive the LLM timeout so slow-but-alive is never mistaken for dead. */
    LEASE_MS: ms(90_000),
    HEARTBEAT_MS: ms(10_000),
    RECONCILE_INTERVAL_MS: ms(15_000),
    /** Backoff before attempt n+1 = BACKOFF_BASE_MS * 2^(n-1). */
    BACKOFF_BASE_MS: ms(5_000),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).default(2),
    /** On SIGTERM, how long a running attempt may keep going before it is released. */
    SHUTDOWN_GRACE_MS: ms(20_000),
    ENQUEUE_TIMEOUT_MS: ms(1_000),
  })
  .superRefine((c, ctx) => {
    if (c.LEASE_MS <= c.LLM_TIMEOUT_MS) {
      ctx.addIssue({ code: "custom", path: ["LEASE_MS"], message: "must be longer than LLM_TIMEOUT_MS" });
    }
    if (c.HEARTBEAT_MS * 3 > c.LEASE_MS) {
      ctx.addIssue({ code: "custom", path: ["HEARTBEAT_MS"], message: "must be at most a third of LEASE_MS (several missed beats before expiry)" });
    }
  });

export type WorkerConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) throw new Error(`invalid environment:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
