-- CreateEnum
CREATE TYPE "DocumentType" AS ENUM ('invoice', 'lease', 'market_report');

-- CreateEnum
CREATE TYPE "FieldType" AS ENUM ('string', 'date', 'money', 'number', 'percent');

-- CreateEnum
CREATE TYPE "ExtractionStatus" AS ENUM ('queued', 'extracting', 'extracted', 'failed', 'superseded');

-- CreateEnum
CREATE TYPE "ExtractionErrorKind" AS ENUM ('llm_not_configured', 'provider_error', 'invalid_response', 'parse_error', 'no_text', 'internal');

-- CreateEnum
CREATE TYPE "ReviewDecision" AS ENUM ('approved', 'corrected');

-- CreateEnum
CREATE TYPE "ReviewOrigin" AS ENUM ('human', 'carried_over');

-- CreateEnum
CREATE TYPE "CarryOverResult" AS ENUM ('no_previous', 'carried_over', 'evidence_changed', 'value_changed', 'previous_unreviewed', 'gap');

-- CreateTable
CREATE TABLE "documents" (
    "id" TEXT NOT NULL,
    "type" "DocumentType" NOT NULL,
    "title" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document_versions" (
    "id" UUID NOT NULL,
    "document_id" TEXT NOT NULL,
    "version_number" INTEGER NOT NULL,
    "file_name" TEXT NOT NULL,
    "file_bytes" BYTEA NOT NULL,
    "file_sha256" TEXT NOT NULL,
    "file_size" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "parsed_text" TEXT,
    "parser_name" TEXT,
    "parser_version" TEXT,
    "parsed_at" TIMESTAMPTZ(3),

    CONSTRAINT "document_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "extractions" (
    "id" UUID NOT NULL,
    "version_id" UUID NOT NULL,
    "status" "ExtractionStatus" NOT NULL DEFAULT 'queued',
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 3,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempt_token" UUID,
    "lease_expires_at" TIMESTAMPTZ(3),
    "last_error" TEXT,
    "last_error_kind" "ExtractionErrorKind",
    "provider" TEXT,
    "model" TEXT,
    "prompt_version" TEXT,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "extractions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "llm_calls" (
    "id" UUID NOT NULL,
    "extraction_id" UUID NOT NULL,
    "attempt" INTEGER NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "is_fallback" BOOLEAN NOT NULL DEFAULT false,
    "prompt_version" TEXT NOT NULL,
    "request" JSONB NOT NULL,
    "raw_response" TEXT,
    "input_tokens" INTEGER,
    "output_tokens" INTEGER,
    "latency_ms" INTEGER,
    "error" TEXT,
    "error_kind" "ExtractionErrorKind",
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "llm_calls_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "extracted_values" (
    "id" UUID NOT NULL,
    "version_id" UUID NOT NULL,
    "extraction_id" UUID NOT NULL,
    "field_name" TEXT NOT NULL,
    "field_type" "FieldType" NOT NULL,
    "raw_value" TEXT,
    "normalized_value" TEXT,
    "currency" TEXT,
    "evidence" TEXT,
    "evidence_start" INTEGER,
    "evidence_end" INTEGER,
    "gap_reason" TEXT,
    "previous_value_id" UUID,
    "carry_over_result" "CarryOverResult",
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "extracted_values_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reviews" (
    "id" UUID NOT NULL,
    "value_id" UUID NOT NULL,
    "decision" "ReviewDecision" NOT NULL,
    "origin" "ReviewOrigin" NOT NULL DEFAULT 'human',
    "corrected_value" TEXT,
    "corrected_currency" TEXT,
    "note" TEXT,
    "reviewer" TEXT NOT NULL,
    "based_on_review_id" UUID,
    "carried_from_review_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "reviews_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "document_versions_file_sha256_idx" ON "document_versions"("file_sha256");

-- CreateIndex
CREATE UNIQUE INDEX "document_versions_document_id_version_number_key" ON "document_versions"("document_id", "version_number");

-- CreateIndex
CREATE UNIQUE INDEX "extractions_version_id_key" ON "extractions"("version_id");

-- CreateIndex
CREATE INDEX "extractions_status_next_attempt_at_idx" ON "extractions"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "extractions_status_lease_expires_at_idx" ON "extractions"("status", "lease_expires_at");

-- CreateIndex
CREATE INDEX "llm_calls_extraction_id_attempt_idx" ON "llm_calls"("extraction_id", "attempt");

-- CreateIndex
CREATE UNIQUE INDEX "extracted_values_version_id_field_name_key" ON "extracted_values"("version_id", "field_name");

-- CreateIndex
CREATE INDEX "reviews_value_id_created_at_idx" ON "reviews"("value_id", "created_at");

-- AddForeignKey
ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_version_id_fkey" FOREIGN KEY ("version_id") REFERENCES "document_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "llm_calls" ADD CONSTRAINT "llm_calls_extraction_id_fkey" FOREIGN KEY ("extraction_id") REFERENCES "extractions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extracted_values" ADD CONSTRAINT "extracted_values_version_id_fkey" FOREIGN KEY ("version_id") REFERENCES "document_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extracted_values" ADD CONSTRAINT "extracted_values_extraction_id_fkey" FOREIGN KEY ("extraction_id") REFERENCES "extractions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extracted_values" ADD CONSTRAINT "extracted_values_previous_value_id_fkey" FOREIGN KEY ("previous_value_id") REFERENCES "extracted_values"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_value_id_fkey" FOREIGN KEY ("value_id") REFERENCES "extracted_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_based_on_review_id_fkey" FOREIGN KEY ("based_on_review_id") REFERENCES "reviews"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_carried_from_review_id_fkey" FOREIGN KEY ("carried_from_review_id") REFERENCES "reviews"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Invariants Prisma's schema language can't express. Enforced by Postgres so
-- no code path (API, worker, seed, a future script) can violate them.
-- ---------------------------------------------------------------------------

ALTER TABLE "document_versions"
  ADD CONSTRAINT "document_versions_version_number_positive" CHECK ("version_number" >= 1),
  ADD CONSTRAINT "document_versions_file_size_positive" CHECK ("file_size" > 0),
  ADD CONSTRAINT "document_versions_sha256_format" CHECK ("file_sha256" ~ '^[0-9a-f]{64}$');

ALTER TABLE "extractions"
  ADD CONSTRAINT "extractions_attempt_range" CHECK ("attempt" >= 0 AND "attempt" <= "max_attempts"),
  -- An extracting row is always owned by exactly one attempt and has a lease.
  ADD CONSTRAINT "extractions_extracting_is_owned" CHECK (
    "status" <> 'extracting' OR ("attempt_token" IS NOT NULL AND "lease_expires_at" IS NOT NULL)
  ),
  ADD CONSTRAINT "extractions_failed_has_error" CHECK (
    "status" <> 'failed' OR "last_error" IS NOT NULL
  );

-- A value is either verified (raw value + evidence, no gap reason) or a gap
-- (gap reason only). Unverified evidence can never be stored.
ALTER TABLE "extracted_values"
  ADD CONSTRAINT "extracted_values_value_xor_gap" CHECK (
    (
      "gap_reason" IS NULL
      AND "raw_value" IS NOT NULL
      AND "normalized_value" IS NOT NULL
      AND "evidence" IS NOT NULL
      AND "evidence_start" IS NOT NULL
      AND "evidence_end" IS NOT NULL
    )
    OR (
      "gap_reason" IS NOT NULL
      AND "raw_value" IS NULL
      AND "normalized_value" IS NULL
      AND "currency" IS NULL
      AND "evidence" IS NULL
      AND "evidence_start" IS NULL
      AND "evidence_end" IS NULL
    )
  ),
  ADD CONSTRAINT "extracted_values_evidence_range" CHECK (
    "evidence_start" IS NULL OR ("evidence_start" >= 0 AND "evidence_end" > "evidence_start")
  );

ALTER TABLE "reviews"
  ADD CONSTRAINT "reviews_corrected_has_value" CHECK (
    "decision" <> 'corrected' OR "corrected_value" IS NOT NULL
  ),
  ADD CONSTRAINT "reviews_approved_has_no_value" CHECK (
    "decision" <> 'approved' OR ("corrected_value" IS NULL AND "corrected_currency" IS NULL)
  ),
  ADD CONSTRAINT "reviews_carried_has_source" CHECK (
    ("origin" = 'carried_over') = ("carried_from_review_id" IS NOT NULL)
  ),
  ADD CONSTRAINT "reviews_reviewer_not_blank" CHECK (length(btrim("reviewer")) > 0);

-- Optimistic concurrency backstop: at most one review per (value, base review).
-- NULLS NOT DISTINCT makes "first review of a value" (base = NULL) unique too.
CREATE UNIQUE INDEX "reviews_value_id_based_on_review_id_key"
  ON "reviews" ("value_id", "based_on_review_id") NULLS NOT DISTINCT;
