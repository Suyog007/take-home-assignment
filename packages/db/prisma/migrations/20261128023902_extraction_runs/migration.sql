/*
  Warnings:

  - Added the required column `run` to the `llm_calls` table without a default value. This is not possible if the table is not empty.

*/
-- DropIndex
DROP INDEX "llm_calls_extraction_id_attempt_idx";

-- AlterTable
ALTER TABLE "extractions" ADD COLUMN     "run" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "llm_calls" ADD COLUMN     "run" INTEGER NOT NULL;

-- CreateIndex
CREATE INDEX "llm_calls_extraction_id_run_attempt_idx" ON "llm_calls"("extraction_id", "run", "attempt");

-- Runs start at 1; attempts are counted per run.
ALTER TABLE "extractions"
  ADD CONSTRAINT "extractions_run_positive" CHECK ("run" >= 1);

ALTER TABLE "llm_calls"
  ADD CONSTRAINT "llm_calls_run_positive" CHECK ("run" >= 1),
  ADD CONSTRAINT "llm_calls_attempt_positive" CHECK ("attempt" >= 1);
