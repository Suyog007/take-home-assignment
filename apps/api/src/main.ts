// Scaffold (M0). Real entrypoint lands in M3.
import { packageName as core } from "@lomi/core";
import { packageName as db } from "@lomi/db";

export function describeDeps(): string {
  return `@lomi/api -> ${core}, ${db}`;
}

console.log(describeDeps());
