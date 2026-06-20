import { readFile } from "node:fs/promises";
import type { DependencyRequest, ImplementationResult } from "../contracts/types.js";

export function parseImplementationFinalMessage(input: {
  raw: string;
  fallback: ImplementationResult;
  changedFiles: string[];
}): ImplementationResult {
  try {
    const parsed = JSON.parse(input.raw) as Record<string, unknown>;
    return validateImplementationResult({
      ...input.fallback,
      status: isImplementationStatus(parsed.status) ? parsed.status : input.fallback.status,
      dependencyRequests: parseDependencyRequests(parsed.dependencyRequests),
      summary: typeof parsed.summary === "string" ? parsed.summary : input.fallback.summary,
    });
  } catch {
    return {
      ...input.fallback,
      status: input.changedFiles.length > 0 ? "partial" : "blocked",
      parseFailed: true,
      blockedReason: input.changedFiles.length > 0 ? undefined : "invalid_codex_final_json",
      summary: input.changedFiles.length > 0 ? "Codex changed files but did not return valid implementation JSON." : "Codex did not return valid implementation JSON.",
    };
  }
}

export async function parseImplementationFinalFile(input: {
  finalMessagePath: string;
  fallback: ImplementationResult;
  changedFiles: string[];
}): Promise<ImplementationResult> {
  const raw = await readFile(input.finalMessagePath, "utf8").catch(() => undefined);
  if (raw === undefined) {
    return {
      ...input.fallback,
      status: input.changedFiles.length > 0 ? "partial" : "blocked",
      parseFailed: true,
      blockedReason: input.changedFiles.length > 0 ? undefined : "missing_codex_final_message",
      summary: input.changedFiles.length > 0 ? "Codex changed files but did not write a final implementation message." : "Codex did not write a final implementation message.",
    };
  }
  return parseImplementationFinalMessage({ raw, fallback: input.fallback, changedFiles: input.changedFiles });
}

export function validateImplementationResult(result: ImplementationResult): ImplementationResult {
  if (result.schemaVersion !== "bridge.implementation_result.v1") {
    throw new Error("Implementation result schemaVersion must be bridge.implementation_result.v1");
  }
  if (!isImplementationStatus(result.status)) {
    throw new Error("Implementation result status is invalid");
  }
  return result;
}

function parseDependencyRequests(value: unknown): DependencyRequest[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .map((item) => ({
      name: typeof item.name === "string" ? item.name : "unknown",
      reason: typeof item.reason === "string" ? item.reason : "No reason provided.",
      installCommand: typeof item.installCommand === "string" ? item.installCommand : undefined,
      status: item.status === "already_satisfied" ? "already_satisfied" : "requested",
    }));
}

function isImplementationStatus(value: unknown): value is ImplementationResult["status"] {
  return value === "implemented" || value === "partial" || value === "blocked";
}
