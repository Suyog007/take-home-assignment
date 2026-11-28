// The queue contract shared by the API (producer), the worker (consumer) and the
// reconciler (re-producer). A job means "run attempt N of run R of this
// extraction"; Postgres decides whether that attempt is still wanted.
import { z } from "zod";

// BullMQ rejects ":" in queue names and custom job ids.
export const EXTRACTION_QUEUE = "extractions";

export const extractionJobSchema = z
  .object({
    extractionId: z.uuid(),
    run: z.number().int().min(1),
    attempt: z.number().int().min(1),
  })
  .strict();

export type ExtractionJob = z.infer<typeof extractionJobSchema>;

/** One job id per attempt: re-enqueueing the same attempt dedupes, a new attempt or run never collides. */
export function extractionJobId(job: ExtractionJob): string {
  return `${job.extractionId}-r${job.run}-a${job.attempt}`;
}
