import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { booleanFlag, numberFlag, stringFlag, type ParsedArgs } from "../args.js";
import { loadConfig } from "../config.js";
import { parseClaudeJsonOutput } from "../contracts/claude-output.js";
import { readReviewResultSchema } from "../contracts/schema-path.js";
import type { BridgeConfig, Finding, FixResult, LoopState, ReviewRequest, ReviewResult } from "../contracts/types.js";
import { validateReviewResult } from "../contracts/validators.js";
import { currentBranch, resolveRef } from "../git/branch.js";
import { collectGitContext } from "../git/collect.js";
import {
  classifyPrReviewFindings,
  discoverPriorPrRun,
  emptyPrConvergenceState,
  loadPrConvergenceState,
  mergePriorFindings,
  terminalPrStage,
  type PrConvergenceState,
} from "../loop/pr-loop.js";
import { collectCliVersions, extractClaudeUsage, resolvedReviewerModel, type ClaudeUsage, type CliVersions } from "../metadata.js";
import { collectPr, type PrCollection } from "../pr/collect.js";
import { runCommand } from "../process.js";
import { assertSafeClaudeReviewArgs, buildClaudeReviewArgs, elideClaudeReviewArgs } from "../providers/claude-cli.js";
import {
  acquireLock,
  createRun,
  releaseLock,
  snapshotConfig,
  writeInitialGitArtifacts,
  writeJson,
  writeLoopState,
  writeText,
  type RunPaths,
} from "../reports/artifacts.js";
import { redactText } from "../security/redact.js";
import { createSanitisedSnapshot, renderSnapshotExclusionSummary } from "../security/snapshot.js";

export type PrReviewPassResult = {
  exitCode: number;
  runId: string;
  round: number;
  stage?: LoopState["stage"];
  blockedReason?: string;
  collection?: PrCollection;
  reviewResult?: ReviewResult;
  activeFindings: Finding[];
  disputedFindings: PrConvergenceState["disputedFindings"];
  ignoredFindings: Finding[];
  priorFindings: Finding[];
};

export async function runPrReview(args: ParsedArgs): Promise<number> {
  const cwd = path.resolve(stringFlag(args, "cwd", process.cwd()));
  const { config } = await loadConfig(cwd);
  const taskSummary = stringFlag(args, "task", "PR review");
  const paths = await createRun({ cwd, config, taskSummary, round: 1 });
  await acquireLock(paths);

  try {
    const result = await runPrReviewPass({
      cwd,
      paths,
      config,
      command: "pr-review",
      pr: stringFlag(args, "pr"),
      repo: optionalString(args, "repo"),
      baseRef: stringFlag(args, "base", config.defaultBaseBranch),
      taskSummary,
      dryRun: booleanFlag(args, "dry-run"),
      includeLargeDiff: booleanFlag(args, "include-large-diff"),
      allowUnknownCi: booleanFlag(args, "allow-unknown-ci"),
      explicitPriorRun: optionalString(args, "prior-run"),
      requestedRound: args.flags.has("round") ? numberFlag(args, "round", 1) : undefined,
      maxReviews: numberFlag(args, "max-reviews", config.loops.pr.maxReviews),
    });
    return result.exitCode;
  } finally {
    await releaseLock(paths);
  }
}

export async function runPrReviewPass(input: {
  cwd: string;
  paths: RunPaths;
  config: BridgeConfig;
  command: "pr-review" | "pr-loop";
  pr: string;
  repo?: string;
  baseRef: string;
  taskSummary: string;
  dryRun: boolean;
  includeLargeDiff: boolean;
  allowUnknownCi: boolean;
  explicitPriorRun?: string;
  requestedRound?: number;
  maxReviews: number;
  priorState?: PrConvergenceState;
}): Promise<PrReviewPassResult> {
  const runId = path.basename(input.paths.runRoot);
  const cliVersions = await collectCliVersions(input.cwd);
  const schema = await readReviewResultSchema();
  await snapshotConfig(input.paths.runRoot, input.config);

  const prRoot = path.join(input.paths.roundRoot, "pr");
  await mkdir(prRoot, { recursive: true });
  const collection = await collectPr({ cwd: input.cwd, pr: input.pr, repo: input.repo, prRoot, config: input.config }).catch(async (error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    await writeBlocked(input.paths.runRoot, runId, "pr_reviewing", 0, input.maxReviews, reason);
    await writeText(path.join(input.paths.runRoot, "report.md"), `# PR Review Blocked\n\n${reason}\n`);
    console.error(JSON.stringify({ status: "blocked", runRoot: input.paths.runRoot, reason }, null, 2));
    return undefined;
  });
  if (!collection) {
    return emptyResult({ input, runId, exitCode: 3, blockedReason: "pr_collection_failed" });
  }

  const localCheck = await validateLocalPrIdentity(input.cwd, input.baseRef, collection, input.config.artifactRoot);
  if (localCheck.status === "blocked") {
    await writeBlocked(input.paths.runRoot, runId, "pr_reviewing", 0, input.maxReviews, localCheck.reason);
    await writeText(path.join(input.paths.runRoot, "report.md"), `# PR Review Blocked\n\n${localCheck.reason}\n`);
    console.error(JSON.stringify({ status: "blocked", runRoot: input.paths.runRoot, reason: localCheck.reason }, null, 2));
    return emptyResult({ input, runId, exitCode: 3, blockedReason: localCheck.reason, collection });
  }

  const priorState = input.priorState ?? (await resolvePriorState(input, collection));
  if (priorState === "ambiguous") {
    const reason = "ambiguous_prior_pr_run";
    await writeBlocked(input.paths.runRoot, runId, "pr_reviewing", 0, input.maxReviews, reason);
    await writeText(path.join(input.paths.runRoot, "report.md"), `# PR Review Blocked\n\n${reason}\n`);
    console.error(JSON.stringify({ status: "blocked", runRoot: input.paths.runRoot, reason }, null, 2));
    return emptyResult({ input, runId, exitCode: 3, blockedReason: reason, collection });
  }

  const round = input.requestedRound ?? Math.max(1, priorState.lastReviewRound + 1);
  const roundRoot = path.join(input.paths.runRoot, "rounds", String(round));
  await mkdir(roundRoot, { recursive: true });
  const threshold = round === 1 ? "low" : input.config.loops.pr.newFindingSeverityThresholdAfterRound1;
  const git = await collectGitContext({
    cwd: input.cwd,
    baseRef: input.baseRef,
    headRef: "HEAD",
    maxDiffBytes: input.config.diff.maxBytes,
    includeLargeDiff: input.includeLargeDiff,
  });
  await writeInitialGitArtifacts(input.paths.runRoot, { ...git, diff: redactText(git.diff) });

  const prArtifactPath = path.join(roundRoot, "pr-artifact.md");
  await writeText(prArtifactPath, renderPrArtifact(collection));
  const snapshot = await createSanitisedSnapshot({
    sourceRoot: input.cwd,
    runRoot: path.join(roundRoot, "snapshot"),
    artifactPath: prArtifactPath,
    config: input.config,
  });

  const request: ReviewRequest = {
    schemaVersion: "bridge.review_request.v1",
    runId,
    repoPath: input.cwd,
    snapshotRoot: snapshot.snapshotRoot,
    branch: git.branch,
    gitHeadSha: git.gitHeadSha,
    gitStatusHash: git.gitStatusHash,
    baseRef: input.baseRef,
    headRef: collection.metadata.headRefName,
    taskSummary: input.taskSummary,
    artifactKind: "pr",
    artifactPath: snapshot.artifactPath,
    snapshotSkippedFiles: snapshot.skippedFiles,
    diff: collection.redactedDiff,
    changedFiles: collection.changedFiles,
    verification: [],
    ciStatus: collection.ciStatus.status,
    reviewMode: "pr_review",
    reviewRound: round,
    maxReviewRounds: input.maxReviews,
    newFindingSeverityThreshold: threshold,
    priorFindings: priorState.priorFindings,
    priorFixResults: priorState.priorFixResults,
    rejectedFindings: priorState.priorFixResults.flatMap((fixResult) =>
      fixResult.rejectedFindings.map((rejection) => ({ ...rejection, rejectedRound: fixResult.round ?? Math.max(1, round - 1) })),
    ),
    disputedFindings: priorState.disputedFindings,
  };
  const prompt = buildPrReviewPrompt(request, schema, collection, priorState.ignoredFindings);
  const claudeArgs = buildClaudeReviewArgs({ prompt, schema, config: input.config });
  assertSafeClaudeReviewArgs(claudeArgs);

  await writeMetadata({
    input,
    runId,
    round,
    cliVersions,
    collection,
    claudeSpawnArgv: ["claude", ...elideClaudeReviewArgs(claudeArgs)],
    rounds: [],
    priorState,
  });
  await writeJson(path.join(roundRoot, "review-request.json"), request);
  await writeText(path.join(roundRoot, "claude-prompt.md"), prompt);
  await writeJson(path.join(roundRoot, "claude-spawn-argv.json"), ["claude", ...elideClaudeReviewArgs(claudeArgs)]);

  if (input.dryRun) {
    await writeJson(path.join(input.paths.runRoot, "dry-run-result.json"), {
      schemaVersion: "bridge.dry_run_result.v1",
      status: "completed",
      command: input.command,
      runId,
      reviewRound: round,
    });
    await writeText(path.join(input.paths.runRoot, "report.md"), `# PR Review Dry Run\n\nPrepared round ${round} review artifacts for PR #${collection.metadata.number}.\n`);
    console.log(JSON.stringify({ status: "dry_run", runRoot: input.paths.runRoot }, null, 2));
    return {
      exitCode: 0,
      runId,
      round,
      collection,
      activeFindings: [],
      disputedFindings: priorState.disputedFindings,
      ignoredFindings: priorState.ignoredFindings,
      priorFindings: priorState.priorFindings,
    };
  }

  let reviewResult: ReviewResult;
  try {
    reviewResult = await runClaudePrReview({
      claudeArgs,
      cwd: snapshot.snapshotRoot,
      roundRoot,
      timeoutMs: input.config.claude.reviewTimeoutMs,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await writeBlocked(input.paths.runRoot, runId, "pr_reviewing", round, input.maxReviews, reason);
    await writeText(path.join(input.paths.runRoot, "report.md"), `# PR Review Blocked\n\n${reason}\n`);
    console.error(JSON.stringify({ status: "blocked", runRoot: input.paths.runRoot, reason }, null, 2));
    return emptyResult({ input, runId, round, exitCode: 3, blockedReason: reason, collection, priorState });
  }

  const postReviewHead = await resolveRef(input.cwd, "HEAD");
  if (postReviewHead !== collection.metadata.headRefOid) {
    const reason = "pr_head_changed_during_review";
    await writeBlocked(input.paths.runRoot, runId, "pr_reviewing", round, input.maxReviews, reason);
    await writeJson(path.join(input.paths.runRoot, "stale-run.json"), {
      schemaVersion: "bridge.stale_run.v1",
      reason,
      before: collection.metadata.headRefOid,
      after: postReviewHead,
    });
    console.error(JSON.stringify({ status: "stale", runRoot: input.paths.runRoot, reason }, null, 2));
    return emptyResult({ input, runId, round, exitCode: 4, blockedReason: reason, collection, priorState });
  }

  const claudeRaw = await readFile(path.join(roundRoot, "claude-raw.json"), "utf8");
  const claudeUsage = extractClaudeUsage(claudeRaw);
  const classified = classifyPrReviewFindings({
    reviewResult,
    priorFindings: priorState.priorFindings,
    ignoredFindings: priorState.ignoredFindings,
    priorFixResults: priorState.priorFixResults,
    disputedFindings: priorState.disputedFindings,
    round,
    newFindingThreshold: threshold,
  });
  const ignoredFindings = mergePriorFindings(priorState.ignoredFindings, classified.ignoredNewFindings);
  const priorFindings = mergePriorFindings(priorState.priorFindings, classified.activeFindings);
  const disputedFindings = classified.disputedFindings;
  await writeJson(path.join(input.paths.runRoot, "prior-findings.json"), priorFindings);
  await writeJson(path.join(input.paths.runRoot, "ignored-findings.json"), ignoredFindings);
  await writeJson(path.join(input.paths.runRoot, "disputed-findings.json"), disputedFindings);
  await writeJson(path.join(roundRoot, "finding-classification.json"), classified);
  await writeMetadata({
    input,
    runId,
    round,
    cliVersions,
    collection,
    claudeSpawnArgv: ["claude", ...elideClaudeReviewArgs(claudeArgs)],
    rounds: [{ round, claude: claudeUsage }],
    priorState: { ...priorState, lastReviewRound: round },
  });

  const terminal = terminalPrStage({
    reviewStatus: reviewResult.status,
    activeFindingCount: classified.activeFindings.length,
    disputedFindingCount: disputedFindings.length,
    ciStatus: collection.ciStatus.status,
    allowUnknownCi: input.allowUnknownCi,
  });
  if (terminal === "blocked_ci_unknown") {
    const reason = "ci_unknown_requires_allow_unknown_ci";
    await writeBlocked(input.paths.runRoot, runId, "pr_reviewing", round, input.maxReviews, reason);
    await writeText(path.join(input.paths.runRoot, "report.md"), renderPrReport("blocked", round, reviewResult, collection, disputedFindings, reason));
    console.error(JSON.stringify({ status: "blocked", runRoot: input.paths.runRoot, reason }, null, 2));
    return {
      exitCode: 3,
      runId,
      round,
      collection,
      reviewResult,
      blockedReason: reason,
      activeFindings: classified.activeFindings,
      disputedFindings,
      ignoredFindings,
      priorFindings,
    };
  }
  if (terminal === "blocked_ci_failed") {
    const reason = "ci_failed";
    await writeBlocked(input.paths.runRoot, runId, "pr_reviewing", round, input.maxReviews, reason);
    await writeText(path.join(input.paths.runRoot, "report.md"), renderPrReport("blocked", round, reviewResult, collection, disputedFindings, reason));
    console.error(JSON.stringify({ status: "blocked", runRoot: input.paths.runRoot, reason }, null, 2));
    return {
      exitCode: 3,
      runId,
      round,
      collection,
      reviewResult,
      blockedReason: reason,
      activeFindings: classified.activeFindings,
      disputedFindings,
      ignoredFindings,
      priorFindings,
    };
  }
  if (terminal === "blocked_ci_pending") {
    const reason = "ci_pending";
    await writeBlocked(input.paths.runRoot, runId, "pr_reviewing", round, input.maxReviews, reason);
    await writeText(path.join(input.paths.runRoot, "report.md"), renderPrReport("blocked", round, reviewResult, collection, disputedFindings, reason));
    console.error(JSON.stringify({ status: "blocked", runRoot: input.paths.runRoot, reason }, null, 2));
    return {
      exitCode: 3,
      runId,
      round,
      collection,
      reviewResult,
      blockedReason: reason,
      activeFindings: classified.activeFindings,
      disputedFindings,
      ignoredFindings,
      priorFindings,
    };
  }
  const stage = terminal ?? (classified.activeFindings.length > 0 ? "pr_fixing" : "pr_reviewing");
  await writeLoopState(input.paths.runRoot, {
    schemaVersion: "bridge.loop_state.v1",
    runId,
    stage,
    blockedAt: stage === "blocked" ? "pr_reviewing" : undefined,
    reviewRound: round,
    maxReviewRounds: input.maxReviews,
    lastReviewResultPath: path.join(roundRoot, "review-result.json"),
    disputedFindingIds: disputedFindings.map((dispute) => dispute.id),
  });
  await writeText(path.join(input.paths.runRoot, "report.md"), renderPrReport(stage, round, reviewResult, collection, disputedFindings));
  console.log(JSON.stringify({ status: stage, runRoot: input.paths.runRoot }, null, 2));
  return {
    exitCode: stage === "pr_clear_to_merge" ? 0 : stage === "pr_clear_to_merge_with_disputes" ? 7 : reviewResult.status === "findings" ? 2 : 3,
    runId,
    round,
    stage,
    collection,
    reviewResult,
    activeFindings: classified.activeFindings,
    disputedFindings,
    ignoredFindings,
    priorFindings,
  };
}

async function resolvePriorState(
  input: {
    cwd: string;
    paths: RunPaths;
    config: BridgeConfig;
    repo?: string;
    explicitPriorRun?: string;
  },
  collection: PrCollection,
): Promise<PrConvergenceState | "ambiguous"> {
  if (input.explicitPriorRun) {
    return await loadPrConvergenceState(path.resolve(input.cwd, input.explicitPriorRun));
  }
  const discovery = await discoverPriorPrRun({
    cwd: input.cwd,
    artifactRoot: input.config.artifactRoot,
    repo: input.repo,
    prNumber: collection.metadata.number,
    excludeRunRoot: input.paths.runRoot,
  });
  if (discovery.status === "ambiguous") {
    await writeJson(path.join(input.paths.runRoot, "ambiguous-pr-runs.json"), discovery.candidates);
    return "ambiguous";
  }
  return discovery.status === "single" ? await loadPrConvergenceState(discovery.runRoot) : emptyPrConvergenceState();
}

async function validateLocalPrIdentity(
  cwd: string,
  baseRef: string,
  collection: PrCollection,
  artifactRoot: string,
): Promise<{ status: "ok" } | { status: "blocked"; reason: string }> {
  const branch = await currentBranch(cwd);
  if (branch !== collection.metadata.headRefName) {
    return { status: "blocked", reason: "local_branch_not_pr_head" };
  }
  const headSha = await resolveRef(cwd, "HEAD");
  if (headSha !== collection.metadata.headRefOid) {
    return { status: "blocked", reason: "local_head_not_pr_head" };
  }
  if (baseRef !== collection.metadata.baseRefName) {
    return { status: "blocked", reason: "local_base_not_pr_base" };
  }
  const status = await gitStatus(cwd, artifactRoot);
  if (status.trim() !== "") {
    return { status: "blocked", reason: "dirty_worktree" };
  }
  return { status: "ok" };
}

async function gitStatus(cwd: string, artifactRoot: string): Promise<string> {
  const result = await runCommand("git", ["status", "--porcelain"], { cwd, timeoutMs: 30_000 });
  if (result.exitCode !== 0) {
    throw new Error(`git status failed: ${result.stderr.trim()}`);
  }
  return result.stdout
    .split(/\r?\n/)
    .filter((line) => {
      if (!line) return false;
      const changedPath = line.slice(3);
      return changedPath !== artifactRoot && !changedPath.startsWith(`${artifactRoot}/`);
    })
    .join("\n");
}

async function runClaudePrReview(input: { claudeArgs: string[]; cwd: string; roundRoot: string; timeoutMs: number }): Promise<ReviewResult> {
  const first = await runCommand("claude", input.claudeArgs, { cwd: input.cwd, timeoutMs: input.timeoutMs });
  if (first.exitCode !== 0) {
    await writeText(path.join(input.roundRoot, "claude-raw.txt"), first.stdout || first.stderr);
    throw new Error(describeClaudeFailure(first, input.timeoutMs, "Claude"));
  }
  try {
    const parsed = parseClaudeJsonOutput(first.stdout);
    const reviewResult = validateReviewResult(parsed, "pr_review");
    await writeText(path.join(input.roundRoot, "claude-raw.json"), first.stdout);
    await writeJson(path.join(input.roundRoot, "review-result.json"), reviewResult);
    await writeText(path.join(input.roundRoot, "claude-review.md"), renderClaudeReview(reviewResult));
    return reviewResult;
  } catch (error) {
    await writeText(path.join(input.roundRoot, "claude-raw-attempt-1.txt"), first.stdout || first.stderr);
    const retryPrompt = `${promptFromClaudeArgs(input.claudeArgs)}

Your previous response did not parse or validate as bridge.review_result.v1.
Validation error: ${error instanceof Error ? error.message : String(error)}

Return ONLY corrected JSON.`;
    const retryArgs = replaceClaudePromptArg(input.claudeArgs, retryPrompt);
    const retry = await runCommand("claude", retryArgs, { cwd: input.cwd, timeoutMs: input.timeoutMs });
    if (retry.exitCode !== 0) {
      await writeText(path.join(input.roundRoot, "claude-raw.txt"), retry.stdout || retry.stderr);
      throw new Error(describeClaudeFailure(retry, input.timeoutMs, "Claude retry"));
    }
    const parsed = parseClaudeJsonOutput(retry.stdout);
    const reviewResult = validateReviewResult(parsed, "pr_review");
    await writeText(path.join(input.roundRoot, "claude-raw.json"), retry.stdout);
    await writeJson(path.join(input.roundRoot, "review-result.json"), reviewResult);
    await writeText(path.join(input.roundRoot, "claude-review.md"), renderClaudeReview(reviewResult));
    return reviewResult;
  }
}

function buildPrReviewPrompt(request: ReviewRequest, schema: string, collection: PrCollection, ignoredFindings: Finding[]): string {
  return `You are Claude Code reviewing a pull request produced by Codex.

Review mode: pr_review
Round: ${request.reviewRound} of ${request.maxReviewRounds}
Task: ${request.taskSummary}
PR: #${collection.metadata.number} ${collection.metadata.title}
Base: ${collection.metadata.baseRefName}
Head: ${collection.metadata.headRefName} ${collection.metadata.headRefOid}
CI status: ${collection.ciStatus.status}
New finding threshold this round: ${request.newFindingSeverityThreshold}

Review only. Do not edit files.
Return ONLY a JSON object matching bridge.review_result.v1. Do not wrap the JSON in Markdown fences.
For pr_review, use status "clear_to_merge" only when the PR is ready to merge from your review perspective.

Review discipline:
- Review like Claude Code Desktop doing a serious PR gate, not like a terse lint pass.
- Inspect each changed file and each relevant surrounding contract in detail; do not skip small diffs if they touch money, auth, persistence, geometry, exports, or customer-visible behaviour.
- Ground claims against the actual snapshot using Read/Grep/Glob before raising findings.
- Verify load-bearing PR claims against current code, migrations, types, API contracts, tests, and existing patterns.
- Put merge-blocking issues in findings with detailed evidence, impact, and precise recommendations.
- Write detailed finding evidence and recommendations. Include exact current-code references where possible.
- Use the summary for a detailed verdict, what was verified, what is safe, required fixes, and non-blocking notes.
- Populate testGaps with specific missing verification cases, not generic "add tests" advice.
- Prefer fewer, higher-signal findings over broad nit lists.

Later rounds are not cold re-reviews:
- Verify whether prior findings are fixed.
- Reuse prior finding ids when re-raising unresolved issues.
- Accept Codex rejections when justified, or re-raise the same finding id when still real.
- Raise new findings only at or above the configured severity threshold.
- Do not re-raise ignored below-threshold findings unless new evidence makes them meet this round's severity threshold.

Repository context:
- Original repo path: ${request.repoPath}
- Claude working directory and review snapshot: ${request.snapshotRoot}
- Treat the snapshot as the source of truth for file reads. Use Read/Grep/Glob inside this snapshot to verify claims.
- The live repo path is included for orientation only. Do not assume files outside the snapshot are available.

Artifact path:
${request.artifactPath ?? "not provided"}

Prior findings:
\`\`\`json
${JSON.stringify(request.priorFindings, null, 2)}
\`\`\`

Prior fix results:
\`\`\`json
${JSON.stringify(request.priorFixResults, null, 2)}
\`\`\`

Rejected findings:
\`\`\`json
${JSON.stringify(request.rejectedFindings, null, 2)}
\`\`\`

Disputed findings:
\`\`\`json
${JSON.stringify(request.disputedFindings, null, 2)}
\`\`\`

Previously ignored below-threshold findings:
\`\`\`json
${JSON.stringify(ignoredFindings, null, 2)}
\`\`\`

Snapshot exclusions:
These files/directories were not available inside Claude's sanitized snapshot. If a finding depends on missing context, say so.
${renderSnapshotExclusionSummary(request.snapshotSkippedFiles)}

Changed files:
${request.changedFiles.map((file) => `- ${file.status}: ${file.path}`).join("\n") || "- none"}

Redacted PR diff:
\`\`\`diff
${request.diff}
\`\`\`

Required output JSON schema:
\`\`\`json
${schema}
\`\`\`
`;
}

function renderPrArtifact(collection: PrCollection): string {
  return `# Pull Request Artifact

## PR

- Number: ${collection.metadata.number}
- Title: ${collection.metadata.title}
- URL: ${collection.metadata.url || "unknown"}
- State: ${collection.metadata.state}
- Draft: ${collection.metadata.isDraft ? "yes" : "no"}
- Base: ${collection.metadata.baseRefName} ${collection.metadata.baseRefOid ?? "unknown"}
- Head: ${collection.metadata.headRefName} ${collection.metadata.headRefOid}

## CI

- Status: ${collection.ciStatus.status}
- Collected: ${collection.ciStatus.collectedAt}

${collection.ciStatus.checks.map((check) => `- ${check.name}: ${check.conclusion ?? check.state ?? check.bucket ?? "unknown"}`).join("\n") || "No checks reported."}

## Changed Files

${collection.changedFiles.map((file) => `- ${file.status}: ${file.path}`).join("\n") || "None."}

## Redacted Diff

\`\`\`diff
${collection.redactedDiff}
\`\`\`
`;
}

function renderPrReport(
  stage: string,
  round: number,
  result: ReviewResult,
  collection: PrCollection,
  disputes: PrConvergenceState["disputedFindings"],
  blockedReason?: string,
): string {
  return `# PR Review Report

Stage: **${stage}**
Round: ${round}
PR: #${collection.metadata.number} ${collection.metadata.title}
CI: ${collection.ciStatus.status}
${blockedReason ? `Blocked reason: ${blockedReason}\n` : ""}
${result.summary}

## Findings

${result.findings.map((finding) => `- ${finding.id} [${finding.severity}] ${finding.title}`).join("\n") || "None."}

## Disputes

${disputes.map((dispute) => `- ${dispute.id}: ${dispute.ruling?.decision ?? "parked"} - ${dispute.reason}`).join("\n") || "None."}
`;
}

function renderClaudeReview(result: ReviewResult): string {
  return `# Claude PR Review

Status: **${result.status}**

${result.summary}

${result.findings.map((finding) => `- ${finding.id} [${finding.severity}] ${finding.title}`).join("\n") || "No findings."}
`;
}

async function writeMetadata(input: {
  input: {
    cwd: string;
    paths: RunPaths;
    config: BridgeConfig;
    command: "pr-review" | "pr-loop";
    dryRun: boolean;
    repo?: string;
    allowUnknownCi: boolean;
  };
  runId: string;
  round: number;
  cliVersions: CliVersions;
  collection: PrCollection;
  claudeSpawnArgv: string[];
  rounds: Array<{ round: number; claude?: ClaudeUsage }>;
  priorState: PrConvergenceState;
}): Promise<void> {
  await writeJson(path.join(input.input.paths.runRoot, "metadata.json"), {
    schemaVersion: "bridge.metadata.v1",
    createdAt: new Date().toISOString(),
    command: input.input.command,
    dryRun: input.input.dryRun,
    cwd: input.input.cwd,
    cliVersions: input.cliVersions,
    models: {
      claudeReviewer: resolvedReviewerModel(input.input.config),
      codexImplementer: input.input.config.models.codexImplementer,
    },
    pr: {
      number: input.collection.metadata.number,
      repo: input.input.repo,
      url: input.collection.metadata.url,
      baseRefName: input.collection.metadata.baseRefName,
      headRefName: input.collection.metadata.headRefName,
      headRefOid: input.collection.metadata.headRefOid,
    },
    ciStatus: input.collection.ciStatus,
    allowUnknownCi: input.input.allowUnknownCi,
    claudeSpawnArgv: input.claudeSpawnArgv,
    convergence: {
      priorRunPath: input.priorState.priorRunPath,
      lastReviewRound: input.round,
      consecutiveVerificationFailures: input.priorState.consecutiveVerificationFailures,
    },
    rounds: input.rounds,
  });
}

async function writeBlocked(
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
}

function emptyResult(input: {
  input: { maxReviews: number };
  runId: string;
  round?: number;
  exitCode: number;
  blockedReason?: string;
  collection?: PrCollection;
  priorState?: PrConvergenceState;
}): PrReviewPassResult {
  const priorState = input.priorState ?? emptyPrConvergenceState();
  return {
    exitCode: input.exitCode,
    runId: input.runId,
    round: input.round ?? 0,
    blockedReason: input.blockedReason,
    collection: input.collection,
    activeFindings: [],
    disputedFindings: priorState.disputedFindings,
    ignoredFindings: priorState.ignoredFindings,
    priorFindings: priorState.priorFindings,
  };
}

function promptFromClaudeArgs(args: string[]): string {
  const promptIndex = args.indexOf("-p");
  if (promptIndex === -1 || typeof args[promptIndex + 1] !== "string") {
    throw new Error("Claude args missing -p prompt");
  }
  return args[promptIndex + 1];
}

function replaceClaudePromptArg(args: string[], prompt: string): string[] {
  const output = [...args];
  const promptIndex = output.indexOf("-p");
  if (promptIndex === -1 || output[promptIndex + 1] === undefined) {
    throw new Error("Claude args missing -p prompt");
  }
  output[promptIndex + 1] = prompt;
  return output;
}

function describeClaudeFailure(
  result: { exitCode: number | null; stderr: string; timedOut: boolean },
  timeoutMs: number,
  label: string,
): string {
  if (result.timedOut) return `${label} timed out after ${timeoutMs}ms`;
  return result.stderr.trim() || `${label} exited ${result.exitCode}`;
}

function optionalString(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === "string" ? value : undefined;
}
