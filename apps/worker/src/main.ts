// Scaffold (M0). Real entrypoint lands in M4.
import { packageName as core } from "@lomi/core";
import { packageName as db } from "@lomi/db";

export function describeDeps(): string {
  return `@lomi/worker -> ${core}, ${db}`;
}

console.log(describeDeps());
