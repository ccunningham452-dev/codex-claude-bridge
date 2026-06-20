import type { BridgeConfig } from "../contracts/types.js";

export function buildCodexExecArgs(input: {
  cwd: string;
  prompt: string;
  outputLastMessagePath: string;
  config: BridgeConfig;
}): string[] {
  const networkValue = input.config.codex.networkAccess ? "true" : "false";
  const args = [
    "exec",
    "-C",
    input.cwd,
    "--sandbox",
    input.config.codex.sandbox,
    "-c",
    `sandbox_workspace_write.network_access=${networkValue}`,
    "-c",
    `model_reasoning_effort="${input.config.codex.effort}"`,
    "--json",
    "--output-last-message",
    input.outputLastMessagePath,
  ];
  if (input.config.codex.neutralizeUserConfigWhereSupported) {
    args.push("--ignore-user-config");
  }
  if (input.config.models.codexImplementer !== "default") {
    args.push("--model", input.config.models.codexImplementer);
  }
  args.push(input.prompt);
  assertSafeCodexExecArgs(args);
  return args;
}

export function assertSafeCodexExecArgs(args: string[]): void {
  const sandboxIndex = args.indexOf("--sandbox");
  if (sandboxIndex === -1 || args[sandboxIndex + 1] !== "workspace-write") {
    throw new Error("Codex exec args must include --sandbox workspace-write");
  }
  if (args.includes("--dangerously-bypass-approvals-and-sandbox")) {
    throw new Error("Codex exec args must never include dangerous bypass mode");
  }
  if (!args.includes('model_reasoning_effort="high"') && !args.includes('model_reasoning_effort="medium"') && !args.includes('model_reasoning_effort="low"')) {
    throw new Error("Codex exec args must include a valid model_reasoning_effort override");
  }
}
