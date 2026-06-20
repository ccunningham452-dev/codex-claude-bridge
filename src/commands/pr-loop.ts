import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { booleanFlag, numberFlag, stringFlag, type ParsedArgs } from "../args.js";
import { loadConfig } from "../config.js";
import type { BridgeConfig, CiStatus, Finding, FixResult, LoopState } from "../contracts/types.js";
import { parseCodexFixResultContent, parseFailedFixResult } from "../loop/fix-result.js";
import { emptyPrConvergenceState, type PrConvergenceState } from "../loop/pr-loop.js";
import { mapGhChecksToCiStatus } from "../pr/ci.js";
import { runCommand, shellQuote } from "../process.js";
import { buildCodexExecArgs } from "../providers/codex-cli.js";
import { acquireLock, createRun, releaseLock, snapshotConfig, writeJson, writeLoopState, writeText } from "../reports/artifacts.js";
import { redactText } from "../security/redact.js";
import { runVerification, renderVerificationSummary } from "../verification/run.js";
import { runPrReviewPass } from "./pr-review.js";

export async function runPrLoop(args: ParsedArgs): Promise<number> {
  const cwd = path.resolve(stringFlag(args, "cwd", process.cwd()));
  const { config } = await loadConfig(cwd);
  const taskSummary = stringFlag(args, "task", "PR loop");
  const dryRun = booleanFlag(args, "dry-run");
  const maxReviews = numberFlag(args, "max-reviews", config.loops.pr.maxReviews);
  const allowUnknownCi = booleanFlag(args, "allow-unknown-ci");
  const includeLargeDiff = booleanFlag(args, "include-large-diff");
  const pr = stringFlag(args, "pr");
  const repo = optionalString(args, "repo");
  const baseRef = stringFlag(args, "base", config.defaultBaseBranch);
  const paths = await createRun({ cwd, config, taskSummary, round: 1 });
  await acquireLock(paths);
  const runId = path.basename(paths.runRoot);

  try {
    await snapshotConfig(paths.runRoot, config);
    if (config.git.autoPush && !config.git.autoCommitImplementation) {
      await block(paths.runRoot, runId, "pr_fixing", 0, maxReviews, "auto_push_requires_auto_commit");
      console.error(JSON.stringify({ status: "blocked", runRoot: paths.runRoot, reason: "auto_push_requires_auto_commit" }, null, 2));
      return 3;
    }

    let state: PrConvergenceState | undefined;
    for (let index = 0; index < maxReviews; index += 1) {
      const review = await runPrReviewPass({
        cwd,
        paths: {
          ...paths,
          roundRoot: path.join(paths.runRoot, "rounds", String((state?.lastReviewRound ?? 0) + 1)),
        },
        config,
        command: "pr-loop",
        pr,
        repo,
        baseRef,
        taskSummary,
        dryRun,
        includeLargeDiff,
        allowUnknownCi,
        explicitPriorRun: optionalString(args, "prior-run"),
        maxReviews,
        priorState: state,
      });
      if (dryRun || review.exitCode === 0 || review.exitCode === 7 || review.exitCode === 3 || review.exitCode === 4) {
        return review.exitCode;
      }
      if (review.activeFindings.length === 0) {
        return review.exitCode;
      }

      const nextState: PrConvergenceState = {
        priorFindings: review.priorFindings,
        ignoredFindings: review.ignoredFindings,
        disputedFindings: review.disputedFindings,
        priorFixResults: state?.priorFixResults ?? [],
        consecutiveVerificationFailures: state?.consecutiveVerificationFailures ?? 0,
        lastReviewRound: review.round,
        priorRunPath: paths.runRoot,
      };
      const fix = await runCodexPrFix({
        cwd,
        runRoot: paths.runRoot,
        roundRoot: path.join(paths.runRoot, "rounds", String(review.round)),
        runId,
        round: review.round,
        findings: review.activeFindings,
        config,
        prNumber: review.collection?.metadata.number ?? Number(pr),
        prTitle: review.collection?.metadata.title ?? taskSummary,
      });
      nextState.priorFixResults = [...nextState.priorFixResults, fix];
      await writeJson(path.join(paths.runRoot, "prior-fix-results.json"), nextState.priorFixResults);
      if (fix.status === "blocked") {
        await block(paths.runRoot, runId, "pr_fixing", review.round, maxReviews, fix.blockedReason ?? "codex_pr_fix_blocked");
        return 3;
      }

      const verification = await runVerification({ cwd, commands: config.verification.commands, outputDir: path.join(paths.runRoot, "rounds", String(review.round), "verification") });
      await writeJson(path.join(paths.runRoot, "rounds", String(review.round), "verification-summary.json"), verification);
      if (verification.status === "not_run") {
        await block(paths.runRoot, runId, "pr_fixing", review.round, maxReviews, "no_verification_commands_configured");
        return 3;
      }
      if (verification.status === "failed") {
        nextState.consecutiveVerificationFailures += 1;
        await writeConvergence(paths.runRoot, nextState);
        if (nextState.consecutiveVerificationFailures >= config.loops.pr.maxConsecutiveVerificationFailures) {
          await block(paths.runRoot, runId, "pr_fixing", review.round, maxReviews, "verification_failure_circuit_breaker");
          return 3;
        }
        await writeText(path.join(paths.runRoot, "report.md"), `# PR Loop Verification Failed\n\n${renderVerificationSummary(verification)}\n`);
        console.error(JSON.stringify({ status: "verification_failed", runRoot: paths.runRoot }, null, 2));
        return 2;
      }
      nextState.consecutiveVerificationFailures = 0;

      if (!config.git.autoCommitImplementation) {
        const pushCommand = `git push -u origin ${shellQuote([review.collection?.metadata.headRefName ?? "HEAD"])}`;
        await writeConvergence(paths.runRoot, nextState);
        await writeLoopState(paths.runRoot, {
          schemaVersion: "bridge.loop_state.v1",
          runId,
          stage: "pr_fixing",
          blockedAt: undefined,
          reviewRound: review.round,
          maxReviewRounds: maxReviews,
          lastReviewResultPath: path.join(paths.runRoot, "rounds", String(review.round), "review-result.json"),
          lastFixResultPath: path.join(paths.runRoot, "rounds", String(review.round), "fix-result.json"),
          disputedFindingIds: review.disputedFindings.map((dispute) => dispute.id),
        });
        await writeText(
          path.join(paths.runRoot, "report.md"),
          `# PR Loop Paused\n\nLocal fixes and verification passed. Commit and push manually, then re-run pr-loop.\n\nSuggested push after committing:\n\n\`${pushCommand}\`\n`,
        );
        console.log(JSON.stringify({ status: "paused_for_manual_push", runRoot: paths.runRoot, pushCommand }, null, 2));
        return 0;
      }

      const commit = await commitFixes({ cwd, config, findingIds: review.activeFindings.map((finding) => finding.id), runId });
      if (commit.status === "blocked") {
        await block(paths.runRoot, runId, "pr_fixing", review.round, maxReviews, commit.reason);
        return 3;
      }
      fix.commitSha = commit.commitSha;
      await writeJson(path.join(paths.runRoot, "rounds", String(review.round), "fix-result.json"), fix);
      if (!config.git.autoPush) {
        await writeConvergence(paths.runRoot, nextState);
        await writeLoopState(paths.runRoot, {
          schemaVersion: "bridge.loop_state.v1",
          runId,
          stage: "pr_fixing",
          reviewRound: review.round,
          maxReviewRounds: maxReviews,
          lastReviewResultPath: path.join(paths.runRoot, "rounds", String(review.round), "review-result.json"),
          lastFixResultPath: path.join(paths.runRoot, "rounds", String(review.round), "fix-result.json"),
          disputedFindingIds: review.disputedFindings.map((dispute) => dispute.id),
        });
        console.log(JSON.stringify({ status: "committed_pause_for_push", runRoot: paths.runRoot, commitSha: commit.commitSha }, null, 2));
        return 0;
      }

      const push = await runCommand("git", ["push"], { cwd, timeoutMs: 120_000 });
      if (push.exitCode !== 0) {
        await writeText(path.join(paths.runRoot, "rounds", String(review.round), "git-push-failed.txt"), push.stderr || push.stdout);
        await block(paths.runRoot, runId, "pr_fixing", review.round, maxReviews, "git_push_failed");
        return 3;
      }
      const ciAfterPush = await waitForCiAfterPush({
        cwd,
        pr,
        repo,
        headSha: commit.commitSha,
        timeoutSeconds: config.verification.ciWaitSeconds,
        outputPath: path.join(paths.runRoot, "rounds", String(review.round), "post-push-ci-status.json"),
      });
      if (ciAfterPush.status === "failed") {
        await block(paths.runRoot, runId, "pr_fixing", review.round, maxReviews, "ci_failed_after_push");
        return 3;
      }
      if (ciAfterPush.status === "pending") {
        await block(paths.runRoot, runId, "pr_fixing", review.round, maxReviews, "ci_pending_after_wait");
        return 3;
      }
      state = nextState;
      await writeConvergence(paths.runRoot, state);
    }

    await block(paths.runRoot, runId, "pr_reviewing", maxReviews, maxReviews, "maximum_review_rounds_reached");
    return 3;
  } finally {
    await releaseLock(paths);
  }
}

async function runCodexPrFix(input: {
  cwd: string;
  runRoot: string;
  roundRoot: string;
  runId: string;
  round: number;
  findings: Finding[];
  config: BridgeConfig;
  prNumber: number;
  prTitle: string;
}): Promise<FixResult> {
  const beforeStatus = await gitStatus(input.cwd);
  if (beforeStatus.trim() !== "") {
    const blocked = baseFixResult(input, "blocked", [], [], "dirty_worktree_before_pr_fix");
    await writeJson(path.join(input.roundRoot, "fix-result.json"), blocked);
    return blocked;
  }

  const finalMessagePath = path.join(input.roundRoot, "codex-pr-fix-final.md");
  const prompt = buildCodexPrFixPrompt(input.prNumber, input.prTitle, input.findings);
  await writeText(path.join(input.roundRoot, "codex-pr-fix-prompt.md"), redactText(prompt));
  const codexArgs = buildCodexExecArgs({ cwd: input.cwd, prompt, outputLastMessagePath: finalMessagePath, config: input.config });
  await writeJson(path.join(input.roundRoot, "codex-spawn-argv.json"), ["codex", ...elideCodexArgs(codexArgs)]);
  const result = await runCommand("codex", codexArgs, { cwd: input.cwd, timeoutMs: 900_000 });
  await writeText(path.join(input.roundRoot, "codex-events.jsonl"), result.stdout);
  if (result.exitCode !== 0) {
    const blocked = baseFixResult(input, "blocked", [], [], "codex_failed");
    await writeJson(path.join(input.roundRoot, "fix-result.json"), blocked);
    return blocked;
  }

  const changedFiles = await collectStatusPaths(input.cwd);
  let fixResult: FixResult;
  try {
    fixResult = parseCodexFixResultContent({
      raw: await readFile(finalMessagePath, "utf8"),
      round: input.round,
      finalMessagePath,
      fallbackChangedFiles: changedFiles,
    });
  } catch (error) {
    fixResult = parseFailedFixResult({ error, round: input.round, finalMessagePath, changedFiles });
  }
  fixResult = {
    ...fixResult,
    changedFiles,
    blockedReason: changedFiles.length === 0 ? "no_changes" : fixResult.blockedReason,
    status: changedFiles.length === 0 ? "blocked" : fixResult.status,
  };
  await writeJson(path.join(input.roundRoot, "fix-result.json"), fixResult);
  return fixResult;
}

function buildCodexPrFixPrompt(prNumber: number, prTitle: string, findings: Finding[]): string {
  return `You are Codex fixing a pull request after Claude review.

PR: #${prNumber} ${prTitle}

Address only these active findings. Do not commit or push.

Findings:
\`\`\`json
${JSON.stringify(findings, null, 2)}
\`\`\`

When done, return ONLY JSON matching bridge.fix_result.v1 with acceptedFindings, rejectedFindings, changedFiles, verification, and finalMessagePath. If rejecting a finding, include a written reason.`;
}

function baseFixResult(
  input: { round: number; findings: Finding[]; roundRoot: string },
  status: FixResult["status"],
  acceptedFindings: Finding[],
  rejectedFindings: FixResult["rejectedFindings"],
  blockedReason?: string,
): FixResult {
  return {
    schemaVersion: "bridge.fix_result.v1",
    status,
    round: input.round,
    acceptedFindings: acceptedFindings.map((finding) => finding.id),
    rejectedFindings,
    changedFiles: [],
    verification: [],
    finalMessagePath: path.join(input.roundRoot, "codex-pr-fix-final.md"),
    blockedReason,
  };
}

async function commitFixes(input: {
  cwd: string;
  config: BridgeConfig;
  findingIds: string[];
  runId: string;
}): Promise<{ status: "committed"; commitSha: string } | { status: "blocked"; reason: string }> {
  const add = await runCommand("git", ["add", "-A"], { cwd: input.cwd, timeoutMs: 120_000 });
  if (add.exitCode !== 0) return { status: "blocked", reason: "git_add_failed" };
  const message = input.config.git.reviewCommitMessage
    .replace("{ids}", input.findingIds.join(","))
    .replace("{runId}", input.runId);
  const commit = await runCommand("git", ["commit", "-m", message], { cwd: input.cwd, timeoutMs: 120_000 });
  if (commit.exitCode !== 0) return { status: "blocked", reason: "git_commit_failed" };
  return { status: "committed", commitSha: await gitSha(input.cwd) };
}

async function waitForCiAfterPush(input: {
  cwd: string;
  pr: string;
  repo?: string;
  headSha: string;
  timeoutSeconds: number;
  outputPath: string;
}): Promise<CiStatus> {
  const deadline = Date.now() + input.timeoutSeconds * 1000;
  let latest = await collectCi(input);
  while (latest.status === "pending" && Date.now() < deadline) {
    await sleep(Math.min(5_000, Math.max(250, deadline - Date.now())));
    latest = await collectCi(input);
  }
  await writeJson(input.outputPath, latest);
  return latest;
}

async function collectCi(input: { cwd: string; pr: string; repo?: string; headSha: string }): Promise<CiStatus> {
  const repoArgs = input.repo ? ["--repo", input.repo] : [];
  const result = await runCommand(
    "gh",
    ["pr", "checks", input.pr, "--json", "name,state,conclusion,startedAt,completedAt,link,bucket", ...repoArgs],
    { cwd: input.cwd, timeoutMs: 120_000 },
  );
  if (result.exitCode !== 0) {
    return mapGhChecksToCiStatus({ checks: [], headSha: input.headSha });
  }
  return mapGhChecksToCiStatus({ checks: JSON.parse(result.stdout || "[]") as unknown, headSha: input.headSha });
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function writeConvergence(runRoot: string, state: PrConvergenceState): Promise<void> {
  await writeJson(path.join(runRoot, "prior-findings.json"), state.priorFindings);
  await writeJson(path.join(runRoot, "ignored-findings.json"), state.ignoredFindings);
  await writeJson(path.join(runRoot, "disputed-findings.json"), state.disputedFindings);
  const convergence = {
    schemaVersion: "bridge.pr_convergence.v1",
    priorRunPath: state.priorRunPath,
    lastReviewRound: state.lastReviewRound,
    consecutiveVerificationFailures: state.consecutiveVerificationFailures,
  };
  await writeJson(path.join(runRoot, "convergence.json"), convergence);
  const metadata = await readJsonObject(path.join(runRoot, "metadata.json"));
  if (metadata) {
    await writeJson(path.join(runRoot, "metadata.json"), { ...metadata, convergence });
  }
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

async function block(
  runRoot: string,
  runId: string,
  blockedAt: "pr_reviewing" | "pr_fixing",
  round: number,
  maxReviews: number,
  reason: string,
): Promise<void> {
  await writeLoopState(runRoot, {
    schemaVersion: "bridge.loop_state.v1",
    runId,
    stage: "blocked",
    blockedAt,
    reviewRound: round,
    maxReviewRounds: maxReviews,
    disputedFindingIds: [],
    blockedReason: reason,
  });
  await writeText(path.join(runRoot, "report.md"), `# PR Loop Blocked\n\n${reason}\n`);
}

async function gitStatus(cwd: string): Promise<string> {
  const result = await runCommand("git", ["status", "--porcelain"], { cwd, timeoutMs: 30_000 });
  return result.stdout;
}

async function collectStatusPaths(cwd: string): Promise<string[]> {
  const result = await runCommand("git", ["status", "--porcelain", "-z"], { cwd, timeoutMs: 30_000 });
  if (result.exitCode !== 0) return [];
  const tokens = result.stdout.split("\0").filter(Boolean);
  const files: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    const status = token.slice(0, 2);
    const filePath = token.slice(3);
    if (filePath) files.push(filePath);
    if (status.startsWith("R") || status.startsWith("C")) index += 1;
  }
  return files;
}

async function gitSha(cwd: string): Promise<string> {
  const result = await runCommand("git", ["rev-parse", "HEAD"], { cwd, timeoutMs: 30_000 });
  return result.stdout.trim();
}

function elideCodexArgs(args: string[]): string[] {
  const output = [...args];
  if (typeof output[output.length - 1] === "string") {
    output[output.length - 1] = "[prompt]";
  }
  return output;
}

function optionalString(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === "string" ? value : undefined;
}
