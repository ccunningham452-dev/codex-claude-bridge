import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function getReviewResultSchemaPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "review-result.schema.json");
}

export async function readReviewResultSchema(): Promise<string> {
  return readFile(getReviewResultSchemaPath(), "utf8");
}
