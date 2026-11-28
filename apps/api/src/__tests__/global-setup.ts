import { recreateTestDatabase } from "@lomi/db/testing";

export default async function setup(): Promise<void> {
  await recreateTestDatabase(process.env.TEST_DATABASE_URL);
}
