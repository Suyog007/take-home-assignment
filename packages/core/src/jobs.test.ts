import { describe, expect, it } from "vitest";
import { extractionJobId, extractionJobSchema } from "./jobs.js";

const id = "7b4f4b26-0317-48eb-b1f2-904a247383b2";

describe("extraction jobs", () => {
  it("builds a job id unique per run and attempt, without ':' (BullMQ rejects it)", () => {
    expect(extractionJobId({ extractionId: id, run: 2, attempt: 1 })).toBe(`${id}-r2-a1`);
    expect(extractionJobId({ extractionId: id, run: 1, attempt: 2 })).not.toBe(extractionJobId({ extractionId: id, run: 2, attempt: 1 }));
    expect(extractionJobId({ extractionId: id, run: 1, attempt: 1 })).not.toContain(":");
  });

  it("validates job payloads strictly", () => {
    expect(extractionJobSchema.safeParse({ extractionId: id, run: 1, attempt: 1 }).success).toBe(true);
    expect(extractionJobSchema.safeParse({ extractionId: "x", run: 1, attempt: 1 }).success).toBe(false);
    expect(extractionJobSchema.safeParse({ extractionId: id, run: 0, attempt: 1 }).success).toBe(false);
    expect(extractionJobSchema.safeParse({ extractionId: id, run: 1, attempt: 1, extra: true }).success).toBe(false);
  });
});
