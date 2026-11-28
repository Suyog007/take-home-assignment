import type { Prisma } from "./generated/prisma/client.js";

/**
 * The one order for showing LLM call history. Several calls can share
 * (run, attempt) — primary twice, then the fallback — so calls inside an
 * attempt are ordered by when they were made (`id` only breaks exact ties).
 */
export const LLM_CALL_HISTORY_ORDER = [
  { run: "asc" },
  { attempt: "asc" },
  { createdAt: "asc" },
  { id: "asc" },
] as const satisfies Prisma.LlmCallOrderByWithRelationInput[];
