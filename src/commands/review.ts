import path from "node:path";
import { loadConfig } from "../config.js";
import { parseClaudeJsonOutput } from "../contracts/claude-output.js";
import { readReviewResultSchema } from "../contracts/schema-path.js";
import type { ReviewMode, ReviewRequest, ReviewResult } from "../contracts/types.js";
import { validateReviewResult } from "../contracts/validators.js";
import { collectGitContext } from "../git/collect.js";
import { collectCliVersions, extractClaudeUsage, resolvedReviewerModel, type ClaudeUsage, type CliVersions } from "../metadata.js";
import { assertSafeClaudeReviewArgs, buildClaudeReviewArgs, elideClaudeReviewArgs } from "../providers/claude-cli.js";
import {
  acquireLock,
  copyArtifactToRound,
  createRun,
  releaseLock,
  snapshotConfig,
  writeInitialGitArtifacts,
  writeJson,
  writeLoopState,
  writeText,
} from "../reports/artifacts.js";
import { runCommand } from "../process.js";
import { redactText } from "../security/redact.js";
import { createSanitisedSnapshot, renderSnapshotExclusionSummary } from "../security/snapshot.js";
import type { ParsedArgs } from "../args.js";
import { booleanFlag, numberFlag, stringFlag } from "../args.js";

export async function runReview(args: ParsedArgs): Promise<number> {
  const cwd = path.resolve(stringFlag(args, "cwd", process.cwd()));
  const artifactFlag = args.flags.get("artifact");
  const artifactPath = typeof artifactFlag === "string" ? path.resolve(artifactFlag) : undefined;
  const taskSummary = stringFlag(args, "task", "spec review");
  const mode = parseReviewMode(stringFlag(args, "mode", "spec_review"));
  const round = numberFlag(args, "round", 1);
  const dryRun = booleanFlag(args, "dry-run");

  const { config } = await loadConfig(cwd);
  const baseRef = stringFlag(args, "base", config.defaultBaseBranch);
  const headRef = stringFlag(args, "head", "HEAD");
  const maxReviews = numberFlag(args, "max-reviews", config.loops.spec.maxReviews);
  const threshold = round === 1 ? "low" : config.loops.spec.newFindingSeverityThresholdAfterRound1;

  const git = await collectGitContext({
    cwd,
    baseRef,
    headRef,
    maxDiffBytes: config.diff.maxBytes,
    includeLargeDiff: booleanFlag(args, "include-large-diff"),
  });
  const paths = await createRun({ cwd, config, taskSummary, round });
  await acquireLock(paths);

  try {
    const cliVersions = await collectCliVersions(cwd);
    const schema = await readReviewResultSchema();
    const redactedGit = { ...git, diff: redactText(git.diff) };
    const snapshot = await createSanitisedSnapshot({
      sourceRoot: cwd,
      runRoot: paths.runRoot,
      artifactPath,
      config,
    });
    await snapshotConfig(paths.runRoot, config);
    await writeInitialGitArtifacts(paths.runRoot, redactedGit);
    if (artifactPath) {
      await copyArtifactToRound(artifactPath, paths.roundRoot, redactText);
    }

    const request: ReviewRequest = {
      schemaVersion: "bridge.review_request.v1",
      runId: path.basename(paths.runRoot),
      repoPath: cwd,
      snapshotRoot: snapshot.snapshotRoot,
      branch: git.branch,
      gitHeadSha: git.gitHeadSha,
      gitStatusHash: git.gitStatusHash,
      baseRef,
      headRef,
      taskSummary,
      artifactKind: artifactPath ? (mode === "spec_review" ? "spec" : "diff") : "diff",
      artifactPath: snapshot.artifactPath,
      snapshotSkippedFiles: snapshot.skippedFiles,
      diff: redactedGit.diff,
      changedFiles: redactedGit.changedFiles,
      verification: [],
      ciStatus: "unknown",
      reviewMode: mode,
      reviewRound: round,
      maxReviewRounds: maxReviews,
      newFindingSeverityThreshold: threshold,
      priorFindings: [],
      priorFixResults: [],
      rejectedFindings: [],
      disputedFindings: [],
    };

    const prompt = buildReviewPrompt(request, schema);
    const claudeArgs = buildClaudeReviewArgs({ prompt, schema, config });
    assertSafeClaudeReviewArgs(claudeArgs);

    const baseMetadata = {
      schemaVersion: "bridge.metadata.v1",
      createdAt: new Date().toISOString(),
      command: "review",
      dryRun,
      cwd,
      snapshotRoot: snapshot.snapshotRoot,
      claudeSpawnArgv: ["claude", ...elideClaudeReviewArgs(claudeArgs)],
      cliVersions,
      models: {
        claudeReviewer: resolvedReviewerModel(config),
        codexImplementer: config.models.codexImplementer,
      },
      rounds: [] as Array<{ round: number; claude?: ClaudeUsage }>,
    };

    await writeJson(path.join(paths.runRoot, "metadata.json"), baseMetadata);
    await writeJson(path.join(paths.roundRoot, "review-request.json"), request);
    await writeText(path.join(paths.roundRoot, "claude-prompt.md"), prompt);

    if (dryRun) {
      await writeJson(path.join(paths.runRoot, "dry-run-result.json"), {
        schemaVersion: "bridge.dry_run_result.v1",
        status: "completed",
        runId: request.runId,
      });
      await writeText(path.join(paths.runRoot, "report.md"), `# Bridge Review Dry Run\n\nRun: ${request.runId}\n`);
      console.log(JSON.stringify({ status: "dry_run", runRoot: paths.runRoot }, null, 2));
      return 0;
    }

    const claudeTimeoutMs = config.claude.reviewTimeoutMs;
    const result = await runCommand("claude", claudeArgs, { cwd: snapshot.snapshotRoot, timeoutMs: claudeTimeoutMs });
    if (result.exitCode !== 0) {
      await writeText(path.join(paths.roundRoot, "claude-raw.txt"), result.stdout || result.stderr);
      await blockRun(paths.runRoot, request.runId, mode, round, maxReviews, describeClaudeFailure(result, claudeTimeoutMs, "Claude"));
      return 3;
    }

    let reviewResult: ReviewResult;
    let finalStdout = result.stdout;
    try {
      const parsed = parseClaudeJsonOutput(result.stdout);
      reviewResult = validateReviewResult(parsed, mode);
    } catch (error) {
      await writeText(path.join(paths.roundRoot, "claude-raw-attempt-1.txt"), result.stdout || result.stderr);
      const retryPrompt = buildRetryPrompt(prompt, schema, error instanceof Error ? error.message : String(error), result.stdout || result.stderr);
      const retryArgs = buildClaudeReviewArgs({ prompt: retryPrompt, schema, config });
      assertSafeClaudeReviewArgs(retryArgs);
      const retry = await runCommand("claude", retryArgs, { cwd: snapshot.snapshotRoot, timeoutMs: claudeTimeoutMs });
      if (retry.exitCode !== 0) {
        await writeText(path.join(paths.roundRoot, "claude-raw.txt"), retry.stdout || retry.stderr);
        await blockRun(paths.runRoot, request.runId, mode, round, maxReviews, describeClaudeFailure(retry, claudeTimeoutMs, "Claude retry"));
        return 3;
      }
      finalStdout = retry.stdout;
      try {
        const parsed = parseClaudeJsonOutput(retry.stdout);
        reviewResult = validateReviewResult(parsed, mode);
      } catch (retryError) {
        const reason = retryError instanceof Error ? retryError.message : String(retryError);
        await writeText(path.join(paths.roundRoot, "claude-raw.txt"), retry.stdout || retry.stderr);
        await blockRun(paths.runRoot, request.runId, mode, round, maxReviews, reason);
        return 3;
      }
    }

    const postReviewGit = await collectGitContext({
      cwd,
      baseRef,
      headRef,
      maxDiffBytes: config.diff.maxBytes,
      includeLargeDiff: booleanFlag(args, "include-large-diff"),
    });
    if (postReviewGit.gitHeadSha !== request.gitHeadSha || postReviewGit.gitStatusHash !== request.gitStatusHash) {
      await writeText(path.join(paths.roundRoot, "claude-raw.json"), finalStdout);
      await writeStale(paths.runRoot, request.runId, mode, round, maxReviews, request, postReviewGit);
      return 4;
    }

    await writeText(path.join(paths.roundRoot, "claude-raw.json"), finalStdout);
    const claudeUsage = extractClaudeUsage(finalStdout);
    await writeJson(path.join(paths.runRoot, "metadata.json"), {
      ...baseMetadata,
      rounds: [{ round, claude: claudeUsage }],
    });
    await writeJson(path.join(paths.roundRoot, "review-result.json"), reviewResult);
    await writeText(path.join(paths.roundRoot, "claude-review.md"), renderReviewMarkdown(reviewResult));
    await writeLoopState(paths.runRoot, {
      schemaVersion: "bridge.loop_state.v1",
      runId: request.runId,
      stage: stageForReviewResult(mode, reviewResult.status),
      blockedAt: reviewResult.status === "blocked" ? (mode === "pr_review" ? "pr_reviewing" : "spec_reviewing") : undefined,
      reviewRound: round,
      maxReviewRounds: maxReviews,
      lastReviewResultPath: path.join(paths.roundRoot, "review-result.json"),
      disputedFindingIds: reviewResult.disputedFindingIds,
    });
    await writeText(path.join(paths.runRoot, "report.md"), renderReviewMarkdown(reviewResult, cliVersions, claudeUsage));
    console.log(JSON.stringify({ status: reviewResult.status, runRoot: paths.runRoot }, null, 2));
    return reviewResult.status === "clear" || reviewResult.status === "clear_to_merge" ? 0 : 2;
  } finally {
    await releaseLock(paths);
  }
}

function parseReviewMode(value: string): ReviewMode {
  if (value === "spec_review" || value === "code_review" || value === "pr_review") {
    return value;
  }
  throw new Error(`Invalid --mode ${value}`);
}

function buildReviewPrompt(request: ReviewRequest, schema: string): string {
  return `You are Claude Code reviewing a Codex-produced artifact.

Review mode: ${request.reviewMode}
Round: ${request.reviewRound} of ${request.maxReviewRounds}
Task: ${request.taskSummary}

Review only. Do not edit files.
Return ONLY a JSON object matching bridge.review_result.v1. Do not wrap the JSON in Markdown fences.

Review discipline:
- Review like Claude Code Desktop doing a serious implementation/spec gate, not like a terse lint pass.
- Ground claims against the actual snapshot using Read/Grep/Glob before raising findings.
- Verify load-bearing spec claims against current code, migrations, types, API contracts, tests, and existing patterns.
- Inspect each major section of the artifact in detail; do not skip sections that appear low-risk.
- Put implementation-blocking issues in findings with concrete evidence, impact, and a precise recommendation.
- Write detailed finding evidence and recommendations. Include exact current-code references where possible.
- Use the summary for a detailed verdict, the important positive/negative shape of the review, required pins, and non-blocking notes.
- Populate testGaps with specific missing verification cases, not generic "add tests" advice.
- Prefer fewer, higher-signal findings over broad nit lists.

Repository context:
- Original repo path: ${request.repoPath}
- Claude working directory and review snapshot: ${request.snapshotRoot}
- Treat the snapshot as the source of truth for file reads. Use Read/Grep/Glob inside this snapshot to verify claims.
- The live repo path is included for orientation only. Do not assume files outside the snapshot are available.

Artifact path:
${request.artifactPath ?? "not provided"}

Snapshot exclusions:
These files/directories were not available inside Claude's sanitized snapshot. If a finding depends on missing context, say so.
${renderSnapshotExclusionSummary(request.snapshotSkippedFiles)}

Changed files:
${request.changedFiles.map((file) => `- ${file.status}: ${file.path}`).join("\n") || "- none"}

Diff:
\`\`\`diff
${request.diff}
\`\`\`

Required output JSON schema:
\`\`\`json
${schema}
\`\`\`
`;
}

function buildRetryPrompt(originalPrompt: string, schema: string, validationError: string, rawOutput: string): string {
  return `${originalPrompt}

Your previous response did not parse or validate as bridge.review_result.v1.

Validation error:
${validationError}

Previous raw output:
\`\`\`
${rawOutput.slice(0, 20_000)}
\`\`\`

Retry once. Return ONLY a JSON object matching this schema, with no Markdown fences and no extra keys:
\`\`\`json
${schema}
\`\`\`
`;
}

function renderReviewMarkdown(
  result: { status: string; summary: string; findings: Array<{ id: string; title: string }> },
  cliVersions?: CliVersions,
  claudeUsage?: ClaudeUsage,
): string {
  const findings =
    result.findings.length === 0
      ? "No findings.\n"
      : result.findings.map((finding) => `- ${finding.id}: ${finding.title}`).join("\n");
  const audit =
    cliVersions || claudeUsage
      ? `\n## Audit\n\n- Claude: ${cliVersions?.claude ?? "unknown"}\n- Codex: ${cliVersions?.codex ?? "unknown"}\n- GitHub CLI: ${cliVersions?.gh ?? "unknown"}\n- Git: ${cliVersions?.git ?? "unknown"}\n- Node: ${cliVersions?.node ?? "unknown"}\n- Claude cost USD: ${claudeUsage?.totalCostUsd ?? "unknown"}\n`
      : "";
  return `# Claude Review\n\nStatus: **${result.status}**\n\n${result.summary}\n\n## Findings\n\n${findings}\n${audit}`;
}

function describeClaudeFailure(
  result: { exitCode: number | null; stderr: string; timedOut: boolean },
  timeoutMs: number,
  label: string,
): string {
  if (result.timedOut) return `${label} timed out after ${timeoutMs}ms`;
  return result.stderr.trim() || `${label} exited ${result.exitCode}`;
}

async function writeBlocked(
  runRoot: string,
  runId: string,
  mode: ReviewMode,
  round: number,
  maxReviews: number,
  reason: string,
): Promise<void> {
  await writeLoopState(runRoot, {
    schemaVersion: "bridge.loop_state.v1",
    runId,
    stage: "blocked",
    blockedAt: mode === "pr_review" ? "pr_reviewing" : "spec_reviewing",
    reviewRound: round,
    maxReviewRounds: maxReviews,
    disputedFindingIds: [],
  });
  await writeText(path.join(runRoot, "report.md"), `# Bridge Review Blocked\n\n${reason}\n`);
}

async function blockRun(
  runRoot: string,
  runId: string,
  mode: ReviewMode,
  round: number,
  maxReviews: number,
  reason: string,
): Promise<void> {
  await writeBlocked(runRoot, runId, mode, round, maxReviews, reason);
  console.error(JSON.stringify({ status: "blocked", runRoot, reason }, null, 2));
}

async function writeStale(
  runRoot: string,
  runId: string,
  mode: ReviewMode,
  round: number,
  maxReviews: number,
  request: ReviewRequest,
  postReviewGit: Awaited<ReturnType<typeof collectGitContext>>,
): Promise<void> {
  const reason = "Repository changed while Claude review was running; discard this review result and rerun.";
  await writeLoopState(runRoot, {
    schemaVersion: "bridge.loop_state.v1",
    runId,
    stage: "blocked",
    blockedAt: mode === "pr_review" ? "pr_reviewing" : "spec_reviewing",
    reviewRound: round,
    maxReviewRounds: maxReviews,
    disputedFindingIds: [],
    stale: true,
    staleReason: reason,
  });
  await writeJson(path.join(runRoot, "stale-run.json"), {
    schemaVersion: "bridge.stale_run.v1",
    reason,
    before: {
      gitHeadSha: request.gitHeadSha,
      gitStatusHash: request.gitStatusHash,
    },
    after: {
      gitHeadSha: postReviewGit.gitHeadSha,
      gitStatusHash: postReviewGit.gitStatusHash,
    },
  });
  await writeText(path.join(runRoot, "report.md"), `# Bridge Review Stale\n\n${reason}\n`);
  console.error(JSON.stringify({ status: "stale", runRoot, reason }, null, 2));
}

function stageForReviewResult(mode: ReviewMode, status: string): "spec_clear" | "spec_fixing" | "pr_clear_to_merge" | "pr_fixing" | "blocked" {
  if (status === "blocked") return "blocked";
  if (mode === "pr_review") {
    return status === "clear_to_merge" ? "pr_clear_to_merge" : "pr_fixing";
  }
  return status === "clear" ? "spec_clear" : "spec_fixing";
}
