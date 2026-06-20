#!/usr/bin/env node
import { parseArgs } from "./args.js";
import { runAdjudicate } from "./commands/adjudicate.js";
import { runDoctor } from "./commands/doctor.js";
import { runDraftPr } from "./commands/draft-pr.js";
import { runImplement } from "./commands/implement.js";
import { runPrLoop } from "./commands/pr-loop.js";
import { runPrReview } from "./commands/pr-review.js";
import { runReview } from "./commands/review.js";
import { runSpecLoop } from "./commands/spec-loop.js";

const args = parseArgs(process.argv.slice(2));
const command = args.positional[0] ?? "help";

try {
  const exitCode = await dispatch(command, args);
  process.exitCode = exitCode;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

async function dispatch(command: string, parsedArgs: ReturnType<typeof parseArgs>): Promise<number> {
  if (command === "doctor") {
    return await runDoctor(parsedArgs);
  }
  if (command === "review") {
    return await runReview(parsedArgs);
  }
  if (command === "spec-loop") {
    return await runSpecLoop(parsedArgs);
  }
  if (command === "implement") {
    return await runImplement(parsedArgs);
  }
  if (command === "draft-pr") {
    return await runDraftPr(parsedArgs);
  }
  if (command === "pr-review") {
    return await runPrReview(parsedArgs);
  }
  if (command === "pr-loop") {
    return await runPrLoop(parsedArgs);
  }
  if (command === "adjudicate") {
    return await runAdjudicate(parsedArgs);
  }
  printHelp();
  return command === "help" || command === "--help" ? 0 : 1;
}

function printHelp(): void {
  console.log(`codex-claude-bridge

Commands:
  doctor   Check local bridge prerequisites.
  review   Bundle and optionally run one Claude review pass.
  spec-loop Run the spec review/fix convergence loop.
  implement Run Codex implementation from an approved spec.
  draft-pr Prepare a supervised draft PR body and commands.
  pr-review Collect and run one Claude pull request review pass.
  pr-loop  Run the pull request review/fix convergence loop.
  adjudicate Record a human ruling for a parked dispute.

Examples:
  codex-claude-bridge doctor --skip-claude-probe
  codex-claude-bridge review --cwd /repo --artifact spec.md --task "Review spec" --dry-run
  codex-claude-bridge spec-loop --cwd /repo --spec Planning/spec.md --dry-run
  codex-claude-bridge implement --cwd /repo --spec Planning/spec.md --branch feat/example --dry-run
  codex-claude-bridge draft-pr --cwd /repo --base main --title "feat: example" --dry-run
  codex-claude-bridge pr-review --cwd /repo --pr 12 --dry-run
  codex-claude-bridge pr-loop --cwd /repo --pr 12 --allow-unknown-ci
  codex-claude-bridge adjudicate --cwd /repo --run .automation/runs/run --finding P1 --ruling dismissed --reason "Fixed by commit abc123"
`);
}
