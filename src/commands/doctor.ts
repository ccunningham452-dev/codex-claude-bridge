import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { loadConfig } from "../config.js";
import { parseClaudeJsonOutput } from "../contracts/claude-output.js";
import { readReviewResultSchema } from "../contracts/schema-path.js";
import { validateReviewResult } from "../contracts/validators.js";
import { assertSafeClaudeReviewArgs, buildClaudeReviewArgs, elideClaudeReviewArgs } from "../providers/claude-cli.js";
import { assertSafeCodexExecArgs, buildCodexExecArgs } from "../providers/codex-cli.js";
import { runCommand, shellQuote } from "../process.js";
import type { ParsedArgs } from "../args.js";
import { booleanFlag, stringFlag } from "../args.js";

type Check = {
  name: string;
  status: "passed" | "failed" | "skipped";
  detail: string;
};

export async function runDoctor(args: ParsedArgs): Promise<number> {
  const cwd = stringFlag(args, "cwd", process.cwd());
  const skipClaudeProbe = booleanFlag(args, "skip-claude-probe");
  const checks: Check[] = [];

  const { config, path: configPath } = await loadConfig(cwd);
  checks.push({
    name: "config",
    status: "passed",
    detail: configPath ? `loaded ${configPath}` : "using built-in defaults",
  });

  checks.push({
    name: "node",
    status: "passed",
    detail: process.version,
  });

  await checkVersion(checks, "claude", ["--version"]);
  await checkVersion(checks, "codex", ["--version"]);
  await checkVersion(checks, "gh", ["--version"]);
  await checkVersion(checks, "git", ["--version"]);

  const schema = await readReviewResultSchema();
  const claudeArgs = buildClaudeReviewArgs({ prompt: "doctor smoke", schema, config });
  try {
    assertSafeClaudeReviewArgs(claudeArgs);
    checks.push({
      name: "claude-spawn-policy",
      status: "passed",
      detail: shellQuote(["claude", ...elideClaudeReviewArgs(claudeArgs)]),
    });
  } catch (error) {
    checks.push({
      name: "claude-spawn-policy",
      status: "failed",
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  const codexArgs = buildCodexExecArgs({
    cwd,
    prompt: "doctor smoke",
    outputLastMessagePath: ".automation/runs/doctor/codex-final.md",
    config,
  });
  try {
    assertSafeCodexExecArgs(codexArgs);
    checks.push({
      name: "codex-spawn-policy",
      status: "passed",
      detail: shellQuote(["codex", ...codexArgs]),
    });
  } catch (error) {
    checks.push({
      name: "codex-spawn-policy",
      status: "failed",
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  checks.push({
    name: "codex-network",
    status: "passed",
    detail: config.codex.networkAccess
      ? "workspace-write network access is enabled by config"
      : "workspace-write network access is disabled by config",
  });
  await checkCodexUserConfig(checks);

  if (skipClaudeProbe) {
    checks.push({ name: "claude-json-probe", status: "skipped", detail: "skipped by --skip-claude-probe" });
  } else {
    await runClaudeJsonProbe(checks, config);
  }

  const failed = checks.some((check) => check.status === "failed");
  console.log(JSON.stringify({ status: failed ? "failed" : "passed", checks }, null, 2));
  return failed ? 6 : 0;
}

async function checkCodexUserConfig(checks: Check[]): Promise<void> {
  const configPath = path.join(homedir(), ".codex", "config.toml");
  const raw = await readFile(configPath, "utf8").catch(() => undefined);
  if (!raw) {
    checks.push({ name: "codex-user-config", status: "passed", detail: "no ~/.codex/config.toml found" });
    return;
  }

  const notable: string[] = [];
  if (raw.includes('sandbox_mode = "danger-full-access"')) {
    notable.push("global sandbox_mode=danger-full-access");
  }
  if (raw.includes('approval_policy = "never"')) {
    notable.push("global approval_policy=never");
  }
  if (raw.includes("notify")) {
    notable.push("notify hook configured");
  }
  if (raw.includes("[plugins") || raw.includes("[mcp_servers")) {
    notable.push("plugins or MCP servers configured");
  }

  checks.push({
    name: "codex-user-config",
    status: "passed",
    detail:
      notable.length === 0
        ? "user config present; no notable bridge hazards detected"
        : `user config present (${notable.join(", ")}); bridge codex spawns override sandbox/network explicitly`,
  });
}

async function checkVersion(checks: Check[], command: string, args: string[]): Promise<void> {
  try {
    const result = await runCommand(command, args, { timeoutMs: 20_000 });
    checks.push({
      name: command,
      status: result.exitCode === 0 ? "passed" : "failed",
      detail: (result.stdout || result.stderr).trim(),
    });
  } catch (error) {
    checks.push({
      name: command,
      status: "failed",
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}

async function runClaudeJsonProbe(checks: Check[], config: Awaited<ReturnType<typeof loadConfig>>["config"]): Promise<void> {
  const schema = await readReviewResultSchema();
  const prompt =
    'This is a structured output health check for a local CLI. It is not a code review. Do not inspect files. Return exactly this JSON object and no other text: {"schemaVersion":"bridge.review_result.v1","status":"clear","summary":"doctor ok","findings":[],"resolvedFindingIds":[],"reRaisedFindingIds":[],"acceptedRejectionIds":[],"disputedFindingIds":[],"testGaps":[]}';
  const args = buildClaudeReviewArgs({ prompt, schema, config });
  const result = await runCommand("claude", args, { timeoutMs: 120_000 });
  if (result.exitCode !== 0) {
    checks.push({
      name: "claude-json-probe",
      status: "failed",
      detail: result.stderr.trim(),
    });
    return;
  }

  try {
    const parsed = parseClaudeJsonOutput(result.stdout);
    validateReviewResult(parsed, "spec_review");
    checks.push({
      name: "claude-json-probe",
      status: "passed",
      detail: "claude returned schema-valid bridge.review_result.v1 JSON",
    });
  } catch (error) {
    checks.push({
      name: "claude-json-probe",
      status: "failed",
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}
