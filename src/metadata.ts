import type { BridgeConfig } from "./contracts/types.js";
import { runCommand } from "./process.js";

export type CliVersions = {
  node: string;
  claude?: string;
  codex?: string;
  gh?: string;
  git?: string;
};

export type ClaudeUsage = {
  totalCostUsd?: number;
  usage?: unknown;
  rawModel?: string;
};

export async function collectCliVersions(cwd: string): Promise<CliVersions> {
  const [claude, codex, gh, git] = await Promise.all([
    versionOrUndefined("claude", ["--version"], cwd),
    versionOrUndefined("codex", ["--version"], cwd),
    versionOrUndefined("gh", ["--version"], cwd),
    versionOrUndefined("git", ["--version"], cwd),
  ]);

  return {
    node: process.version,
    claude,
    codex,
    gh,
    git,
  };
}

export function resolvedReviewerModel(config: BridgeConfig): string {
  return config.models.claudeReviewer;
}

export function extractClaudeUsage(raw: string): ClaudeUsage {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  return {
    totalCostUsd: typeof parsed.total_cost_usd === "number" ? parsed.total_cost_usd : undefined,
    usage: parsed.usage,
    rawModel: typeof parsed.model === "string" ? parsed.model : undefined,
  };
}

async function versionOrUndefined(command: string, args: string[], cwd: string): Promise<string | undefined> {
  const result = await runCommand(command, args, { cwd, timeoutMs: 20_000 }).catch(() => undefined);
  if (!result || result.exitCode !== 0) {
    return undefined;
  }
  return (result.stdout || result.stderr).trim();
}

