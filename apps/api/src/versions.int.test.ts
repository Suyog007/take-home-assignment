import type { UploadAcceptedDto } from "@lomi/core";
import { truncateAll } from "@lomi/db/testing";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHarness, fixturePdf, inspectQueue, uploadDocument, uploadVersion, variantPdf, type Harness } from "./__tests__/harness.js";

let h: Harness;
const redis = inspectQueue();

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await truncateAll(h.db);
  await redis.flush();
});
afterAll(async () => {
  await h.close();
  await redis.close();
});

async function seedInvoice() {
  const res = await uploadDocument(h.app, "invoice", fixturePdf("invoice-001.pdf"), "invoice-001.pdf");
  return res.json<UploadAcceptedDto>();
}

const versionNumbers = async (documentId: string) =>
  (await h.db.documentVersion.findMany({ where: { documentId }, select: { versionNumber: true }, orderBy: { versionNumber: "asc" } })).map(
    (v) => v.versionNumber,
  );

describe("POST /documents/:id/versions", () => {
  it("accepts a revised file as version 2 (202) and enqueues it", async () => {
    const v1 = await seedInvoice();
    const res = await uploadVersion(h.app, v1.documentId, fixturePdf("invoice-001.v2.pdf"));

    expect(res.statusCode).toBe(202);
    const body = res.json<UploadAcceptedDto>();
    expect(body).toMatchObject({ documentId: v1.documentId, versionNumber: 2, status: "queued", queue: "enqueued" });
    expect(res.headers.location).toBe(`/documents/${v1.documentId}/versions/2`);
    expect(await redis.queue.getJob(`${body.extractionId}-r1-a1`)).toBeDefined();
  });

  it("404 for an unknown document", async () => {
    const res = await uploadVersion(h.app, randomUUID(), fixturePdf("invoice-001.v2.pdf"));
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: "not_found" } });
  });

  it("409 when the file is identical to the current version; nothing created", async () => {
    const v1 = await seedInvoice();
    const res = await uploadVersion(h.app, v1.documentId, fixturePdf("invoice-001.pdf"));
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: "duplicate_version", details: { currentVersionNumber: 1 } } });
    expect(await versionNumbers(v1.documentId)).toEqual([1]);
  });

  it("an older version's file is a legitimate new version (only the current one is a duplicate)", async () => {
    const v1 = await seedInvoice();
    await uploadVersion(h.app, v1.documentId, fixturePdf("invoice-001.v2.pdf"));
    const res = await uploadVersion(h.app, v1.documentId, fixturePdf("invoice-001.pdf")); // revert to v1's content
    expect(res.statusCode).toBe(202);
    expect(await versionNumbers(v1.documentId)).toEqual([1, 2, 3]);
  });

  describe("supersede", () => {
    it("a still-queued older extraction becomes superseded", async () => {
      const v1 = await seedInvoice();
      const res = await uploadVersion(h.app, v1.documentId, fixturePdf("invoice-001.v2.pdf"));
      expect(res.json()).toMatchObject({ supersededExtractions: 1 });
      expect(await h.db.extraction.findUnique({ where: { id: v1.extractionId }, select: { status: true, finishedAt: true } })).toMatchObject({
        status: "superseded",
        finishedAt: expect.any(Date),
      });
    });

    it("an older extraction already running is left to finish as history", async () => {
      const v1 = await seedInvoice();
      await h.db.extraction.update({
        where: { id: v1.extractionId },
        data: { status: "extracting", attempt: 1, attemptToken: randomUUID(), leaseExpiresAt: new Date(Date.now() + 60_000) },
      });
      const res = await uploadVersion(h.app, v1.documentId, fixturePdf("invoice-001.v2.pdf"));
      expect(res.json()).toMatchObject({ versionNumber: 2, supersededExtractions: 0 });
      expect(await h.db.extraction.findUnique({ where: { id: v1.extractionId }, select: { status: true } })).toEqual({ status: "extracting" });
    });

    it("finished extractions of older versions are never touched", async () => {
      const v1 = await seedInvoice();
      await h.db.extraction.update({ where: { id: v1.extractionId }, data: { status: "failed", lastError: "boom", lastErrorKind: "internal" } });
      await uploadVersion(h.app, v1.documentId, fixturePdf("invoice-001.v2.pdf"));
      expect(await h.db.extraction.findUnique({ where: { id: v1.extractionId }, select: { status: true } })).toEqual({ status: "failed" });
    });
  });

  describe("uploads at the same moment (document row lock)", () => {
    it("two different files at once become versions 2 and 3 — never two version 2s", async () => {
      const v1 = await seedInvoice();
      const results = await Promise.all([
        uploadVersion(h.app, v1.documentId, variantPdf("invoice-001.v2.pdf", "a")),
        uploadVersion(h.app, v1.documentId, variantPdf("invoice-001.v2.pdf", "b")),
      ]);
      expect(results.map((r) => r.statusCode)).toEqual([202, 202]);
      expect(results.map((r) => r.json<UploadAcceptedDto>().versionNumber).sort()).toEqual([2, 3]);
      expect(await versionNumbers(v1.documentId)).toEqual([1, 2, 3]);
    });

    it("the same file twice at once: one becomes version 2, the other is a clean 409 (not a 500)", async () => {
      const v1 = await seedInvoice();
      const same = fixturePdf("invoice-001.v2.pdf");
      const results = await Promise.all([uploadVersion(h.app, v1.documentId, same), uploadVersion(h.app, v1.documentId, same)]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([202, 409]);
      expect(await versionNumbers(v1.documentId)).toEqual([1, 2]);
    });

    it("many concurrent uploads get contiguous version numbers and exactly one current extraction each", async () => {
      const v1 = await seedInvoice();
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => uploadVersion(h.app, v1.documentId, variantPdf("invoice-001.v2.pdf", String(i)))),
      );
      expect(results.every((r) => r.statusCode === 202)).toBe(true);
      expect(await versionNumbers(v1.documentId)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      // Every older queued extraction got superseded; only the newest stays queued.
      const statuses = await h.db.extraction.findMany({
        where: { version: { documentId: v1.documentId } },
        select: { status: true, version: { select: { versionNumber: true } } },
        orderBy: { version: { versionNumber: "asc" } },
      });
      expect(statuses.map((s) => s.status)).toEqual([...Array<string>(8).fill("superseded"), "queued"]);
    });
  });
});
