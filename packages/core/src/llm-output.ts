// Shape of the LLM's structured output, re-validated with zod whatever the
// provider claims. Flat per field ({raw_value, evidence, gap_reason}, all
// nullable) because strict structured-output modes handle unions poorly; the
// either/or rule lives here instead. A response that breaks it is invalid
// (extraction attempt fails and is retried), not silently patched.
import { z } from "zod";
import type { FieldDefinition } from "./fields.js";

// Providers sometimes send "" where null was asked for; treat blank as absent.
const nullableText = z
  .string()
  .nullable()
  .transform((v) => (v === null || v.trim() === "" ? null : v));

export const llmFieldSchema = z
  .object({ raw_value: nullableText, evidence: nullableText, gap_reason: nullableText })
  .strict()
  .superRefine((f, ctx) => {
    const found = f.raw_value !== null && f.evidence !== null && f.gap_reason === null;
    const gap = f.raw_value === null && f.evidence === null && f.gap_reason !== null;
    if (!found && !gap) {
      ctx.addIssue({
        code: "custom",
        message: "must be either {raw_value, evidence} with gap_reason null, or {gap_reason} with raw_value and evidence null",
      });
    }
  });

export type LlmField = z.infer<typeof llmFieldSchema>;

/** Exactly the expected fields, no more, no fewer. */
export function llmOutputSchema(fields: readonly FieldDefinition[]) {
  const shape: Record<string, typeof llmFieldSchema> = {};
  for (const f of fields) shape[f.field] = llmFieldSchema;
  return z.object(shape).strict();
}

export type LlmOutput = Record<string, LlmField>;

export type ParsedLlmOutput = { ok: true; output: LlmOutput } | { ok: false; reason: string };

export function parseLlmOutput(fields: readonly FieldDefinition[], raw: unknown): ParsedLlmOutput {
  const result = llmOutputSchema(fields).safeParse(raw);
  if (result.success) return { ok: true, output: result.data };
  return { ok: false, reason: z.prettifyError(result.error) };
}
