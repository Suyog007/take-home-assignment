// Scaffold (M0). Real entrypoint lands in M4.
import { DOCUMENT_TYPES } from "@lomi/core";
import { ExtractionStatus } from "@lomi/db";

export function describeDeps(): string {
  return `@lomi/worker -> @lomi/core (types: ${DOCUMENT_TYPES.join(",")}), @lomi/db (statuses: ${Object.values(ExtractionStatus).join(",")})`;
}

console.log(describeDeps());
