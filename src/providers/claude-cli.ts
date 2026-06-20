import type { BridgeConfig } from "../contracts/types.js";

export const REVIEW_ALLOWED_TOOLS = "Read,Grep,Glob";

export function buildClaudeReviewArgs(input: {
  prompt: string;
  schema?: string;
  config: BridgeConfig;
}): string[] {
  const args = [
    "-p",
    input.prompt,
    "--output-format",
    "json",
    "--permission-mode",
    "dontAsk",
    "--allowedTools",
    REVIEW_ALLOWED_TOOLS,
  ];

  if (input.config.models.claudeReviewer !== "default") {
    args.push("--model", input.config.models.claudeReviewer);
  }

  args.push("--effort", input.config.claude.effort);

  if (input.config.claude.strictMcpConfig) {
    args.push("--strict-mcp-config");
  }

  if (input.config.claude.settingSources.length > 0) {
    args.push("--setting-sources", input.config.claude.settingSources.join(","));
  }

  if (input.schema) {
    args.push("--json-schema", input.schema);
  }

  return args;
}

export function assertSafeClaudeReviewArgs(args: string[]): void {
  const allowedToolsIndex = args.indexOf("--allowedTools");
  if (allowedToolsIndex === -1 || args[allowedToolsIndex + 1] !== REVIEW_ALLOWED_TOOLS) {
    throw new Error(`Claude review args must include --allowedTools ${REVIEW_ALLOWED_TOOLS}`);
  }
  if (!args.includes("--strict-mcp-config")) {
    throw new Error("Claude review args must include --strict-mcp-config");
  }
  const effortIndex = args.indexOf("--effort");
  if (effortIndex === -1 || !["low", "medium", "high", "xhigh", "max"].includes(args[effortIndex + 1] ?? "")) {
    throw new Error("Claude review args must include a valid --effort value");
  }
  const settingSourcesIndex = args.indexOf("--setting-sources");
  if (settingSourcesIndex === -1 || args[settingSourcesIndex + 1] !== "project") {
    throw new Error("Claude review args must pin --setting-sources project");
  }
}

export function elideClaudeReviewArgs(args: string[]): string[] {
  return elideArgValue(elideArgValue(args, "-p", "[prompt]"), "--json-schema", "[schema]");
}

function elideArgValue(args: string[], flag: string, replacement: string): string[] {
  const output = [...args];
  const index = output.indexOf(flag);
  if (index !== -1 && output[index + 1] !== undefined) {
    output[index + 1] = replacement;
  }
  return output;
}
