// Turns validated LLM output into what gets stored: per field, either a value
// whose evidence was verified against this version's text, or a gap with a reason.
import { verifyEvidence } from "./evidence.js";
import type { FieldDefinition, FieldType } from "./fields.js";
import type { LlmOutput } from "./llm-output.js";
import { normalizeValue } from "./normalize.js";
import type { PreparedText } from "./text.js";

export type FieldResult =
  | {
      kind: "value";
      fieldName: string;
      fieldType: FieldType;
      rawValue: string;
      normalizedValue: string;
      currency: string | null;
      /** Exact passage from the stored text (original line breaks kept). */
      evidence: string;
      evidenceStart: number;
      evidenceEnd: number;
    }
  | { kind: "gap"; fieldName: string; fieldType: FieldType; gapReason: string };

export function resolveFields(
  fields: readonly FieldDefinition[],
  output: LlmOutput,
  text: PreparedText,
): FieldResult[] {
  return fields.map((def): FieldResult => {
    const gap = (gapReason: string): FieldResult => ({
      kind: "gap",
      fieldName: def.field,
      fieldType: def.type,
      gapReason,
    });

    const item = output[def.field];
    if (!item) return gap("missing from the model's response");
    if (item.raw_value === null || item.evidence === null) {
      return gap(`not found in document: ${item.gap_reason ?? "no reason given"}`);
    }

    const evidence = verifyEvidence(text, item.evidence, item.raw_value);
    if (!evidence.ok) return gap(`evidence rejected: ${evidence.reason}`);

    const normalized = normalizeValue(def.type, item.raw_value);
    if (!normalized.ok) return gap(`value rejected: ${normalized.reason}`);

    return {
      kind: "value",
      fieldName: def.field,
      fieldType: def.type,
      rawValue: item.raw_value,
      normalizedValue: normalized.value,
      currency: normalized.currency,
      evidence: evidence.quote,
      evidenceStart: evidence.start,
      evidenceEnd: evidence.end,
    };
  });
}
