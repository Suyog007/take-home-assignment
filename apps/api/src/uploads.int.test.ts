import type { UploadAcceptedDto } from "@lomi/core";
import { truncateAll } from "@lomi/db/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createHarness,
  DEAD_REDIS_URL,
  fixturePdf,
  inspectQueue,
  multipart,
  uploadDocument,
  TEST_REDIS_URL,
  type Harness,
} from "./__tests__/harness.js";

// Same live Redis, but a URL the harness doesn't wait on (query string differs).
const TEST_REDIS_URL_FOR_FRESH = `${TEST_REDIS_URL}?fresh=1`;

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

describe("POST /documents", () => {
  it("responds 202 with the queued extraction, before any extraction work", async () => {
    const res = await uploadDocument(h.app, "invoice", fixturePdf("invoice-001.pdf"), "invoice-001.pdf");

    expect(res.statusCode).toBe(202);
    const body = res.json<UploadAcceptedDto>();
    expect(body).toMatchObject({ versionNumber: 1, status: "queued", queue: "enqueued", supersededExtractions: 0 });
    expect(res.headers.location).toBe(`/documents/${body.documentId}`);

    const doc = await h.db.document.findUniqueOrThrow({
      where: { id: body.documentId },
      select: { type: true, title: true, versions: { select: { versionNumber: true, fileSize: true, parsedText: true, extraction: true } } },
    });
    expect(doc).toMatchObject({ type: "invoice", title: "invoice-001" });
    expect(doc.versions).toHaveLength(1);
    expect(doc.versions[0]).toMatchObject({ versionNumber: 1, parsedText: null, extraction: { status: "queued", run: 1, attempt: 0 } });
  });

  it("puts exactly one job in Redis, keyed by extraction, run and attempt", async () => {
    const body = (await uploadDocument(h.app, "lease", fixturePdf("lease-excerpt-001.pdf"))).json<UploadAcceptedDto>();
    const jobId = `${body.extractionId}-r1-a1`;
    const job = await redis.queue.getJob(jobId);
    expect(job?.data).toEqual({ extractionId: body.extractionId, run: 1, attempt: 1 });
    expect(job?.opts.attempts).toBe(1);
    expect(await redis.queue.getJobCounts("waiting")).toEqual({ waiting: 1 });
  });

  it("uses the title field when given", async () => {
    const res = await h.app.inject({
      method: "POST",
      url: "/documents",
      ...multipart({ type: "lease", title: "Harbor St lease" }, [{ fileName: "x.pdf", bytes: fixturePdf("lease-excerpt-001.pdf") }]),
    });
    const { documentId } = res.json<UploadAcceptedDto>();
    expect(await h.db.document.findUnique({ where: { id: documentId }, select: { title: true } })).toEqual({ title: "Harbor St lease" });
  });

  describe("validation (nothing stored)", () => {
    const cases: [string, () => ReturnType<typeof multipart>, string][] = [
      ["unknown type", () => multipart({ type: "receipt" }, [{ fileName: "a.pdf", bytes: fixturePdf("invoice-001.pdf") }]), "unknown_document_type"],
      ["missing type", () => multipart({}, [{ fileName: "a.pdf", bytes: fixturePdf("invoice-001.pdf") }]), "unknown_document_type"],
      ["missing file", () => multipart({ type: "invoice" }), "invalid_upload"],
      ["empty file", () => multipart({ type: "invoice" }, [{ fileName: "a.pdf", bytes: Buffer.alloc(0) }]), "invalid_upload"],
      ["not a PDF (despite the content type)", () => multipart({ type: "invoice" }, [{ fileName: "a.pdf", bytes: Buffer.from("hello, I am text") }]), "not_a_pdf"],
      [
        "two files",
        () =>
          multipart({ type: "invoice" }, [
            { fileName: "a.pdf", bytes: fixturePdf("invoice-001.pdf") },
            { fileName: "b.pdf", bytes: fixturePdf("lease-excerpt-001.pdf") },
          ]),
        "invalid_upload",
      ],
    ];

    it.each(cases)("%s", async (_label, body, code) => {
      const res = await h.app.inject({ method: "POST", url: "/documents", ...body() });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: { code } });
      expect(await h.db.document.count()).toBe(0);
    });

    it("not multipart at all", async () => {
      const res = await h.app.inject({ method: "POST", url: "/documents", payload: { type: "invoice" } });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: { code: "invalid_upload" } });
    });

    it("file over the size limit → 413 (not 400)", async () => {
      const small = await createHarness({ maxUploadBytes: 1024 });
      try {
        const res = await uploadDocument(small.app, "invoice", fixturePdf("invoice-001.pdf")); // ~1.6 KB
        expect(res.statusCode).toBe(413);
        expect(res.json()).toMatchObject({ error: { code: "file_too_large" } });
        expect(await small.db.document.count()).toBe(0);
      } finally {
        await small.close();
      }
    });
  });
});

describe("uploads never wait on Redis", () => {
  let down: Harness;
  beforeAll(async () => {
    down = await createHarness({ redisUrl: DEAD_REDIS_URL });
  });
  afterEach(() => truncateAll(down.db));
  afterAll(() => down.close());

  it("Redis down: still 202 quickly, row queued in Postgres, enqueue deferred to the reconciler", async () => {
    const started = performance.now();
    const res = await uploadDocument(down.app, "invoice", fixturePdf("invoice-001.pdf"));
    const elapsed = performance.now() - started;

    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ status: "queued", queue: "deferred" });
    expect(elapsed).toBeLessThan(1_500);

    const { extractionId } = res.json<UploadAcceptedDto>();
    expect(await down.db.extraction.findUnique({ where: { id: extractionId }, select: { status: true } })).toEqual({ status: "queued" });
  });

  it("Redis down: several uploads in a row each stay fast (no buffered backlog)", async () => {
    for (const name of ["invoice-001.pdf", "lease-excerpt-001.pdf", "market-report-excerpt-001.pdf"]) {
      const started = performance.now();
      const res = await uploadDocument(down.app, "invoice", fixturePdf(name));
      expect(res.statusCode).toBe(202);
      expect(performance.now() - started).toBeLessThan(1_500);
    }
  });
});

describe("enqueuer before Redis is connected", () => {
  it("fails fast instead of waiting, and the upload is still accepted", async () => {
    const fresh = await createHarness({ redisUrl: `${TEST_REDIS_URL_FOR_FRESH}` });
    try {
      // Immediately after start-up the producer may not be connected yet.
      const started = performance.now();
      const res = await uploadDocument(fresh.app, "invoice", fixturePdf("invoice-001.pdf"));
      expect(res.statusCode).toBe(202);
      expect(performance.now() - started).toBeLessThan(1_500);
    } finally {
      await truncateAll(fresh.db);
      await fresh.close();
    }
  });
});
