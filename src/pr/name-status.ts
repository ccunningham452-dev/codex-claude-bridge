import type { ReviewRequest } from "../contracts/types.js";

export function parseGhNameStatus(input: string): ReviewRequest["changedFiles"] {
  const files: ReviewRequest["changedFiles"] = [];
  for (const line of input.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const status = parts[0] ?? "M";
    if (status.startsWith("R")) {
      const newPath = parts[2] ?? parts[1];
      if (newPath) files.push({ path: newPath, status: "renamed" });
      continue;
    }
    const filePath = parts[1] ?? parts[0]?.slice(1).trim();
    if (filePath) files.push({ path: filePath, status: mapStatus(status) });
  }
  return files;
}

function mapStatus(status: string): "added" | "modified" | "deleted" | "renamed" {
  if (status.startsWith("A")) return "added";
  if (status.startsWith("D")) return "deleted";
  if (status.startsWith("R")) return "renamed";
  return "modified";
}
