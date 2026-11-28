// Scaffold (M0). Real entrypoint lands in M3.
import { packageName as core } from "@lomi/core";
import { ExtractionStatus } from "@lomi/db";

export function describeDeps(): string {
  return `@lomi/api -> ${core}, @lomi/db (statuses: ${Object.values(ExtractionStatus).join(",")})`;
}

console.log(describeDeps());
