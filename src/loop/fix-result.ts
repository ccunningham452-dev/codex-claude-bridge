import { parseClaudeJsonOutput } from "../contracts/claude-output.js";
import type { Finding, FixResult } from "../contracts/types.js";

export function parseCodexFixResultContent(input: {
  raw: string;
  round: number;
  finalMessagePath: string;
  fallbackChangedFiles: string[];
}): FixResult {
  const parsed = parseClaudeJsonOutput(input.raw) as Partial<FixResult>;
  if (parsed.schemaVersion !== "bridge.fix_result.v1") {
    throw new Error("Codex final message is not a fix result");
  }
  return {
    schemaVersion: "bridge.fix_result.v1",
    status: parsed.status === "partial" || parsed.status === "blocked" ? parsed.status : "fixed",
    round: input.round,
    acceptedFindings: Array.isArray(parsed.acceptedFindings) ? parsed.acceptedFindings.filter((id): id is string => typeof id === "string") : [],
    rejectedFindings: Array.isArray(parsed.rejectedFindings)
      ? parsed.rejectedFindings.filter((finding): finding is { id: string; reason: string } => {
          return (
            typeof finding === "object" &&
            finding !== null &&
            "id" in finding &&
            typeof finding.id === "string" &&
            "reason" in finding &&
            typeof finding.reason === "string"
          );
        })
      : [],
    changedFiles: Array.isArray(parsed.changedFiles)
      ? parsed.changedFiles.filter((file): file is string => typeof file === "string")
      : input.fallbackChangedFiles,
    verification: [],
    finalMessagePath: input.finalMessagePath,
  };
}

export function parseFailedFixResult(input: {
  error: unknown;
  round: number;
  finalMessagePath: string;
  changedFiles: string[];
}): FixResult {
  return {
    ...makeFixResult("partial", input.round, [], [], input.finalMessagePath, input.changedFiles),
    parseFailed: true,
    parseError: input.error instanceof Error ? input.error.message : String(input.error),
  };
}

export function makeFixResult(
  status: FixResult["status"],
  round: number,
  acceptedFindings: Finding[],
  rejectedFindings: FixResult["rejectedFindings"],
  finalMessagePath: string,
  changedFiles: string[],
): FixResult {
  return {
    schemaVersion: "bridge.fix_result.v1",
    status,
    round,
    acceptedFindings: acceptedFindings.map((finding) => finding.id),
    rejectedFindings,
    changedFiles,
    verification: [],
    finalMessagePath,
  };
}
