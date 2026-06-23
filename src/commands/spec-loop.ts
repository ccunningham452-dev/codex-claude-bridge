import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../config.js";
import { parseClaudeJsonOutput } from "../contracts/claude-output.js";
import { readReviewResultSchema } from "../contracts/schema-path.js";
import type { DisputedFinding, Finding, FixResult, ReviewRequest, ReviewResult } from "../contracts/types.js";
import { validateReviewResult } from "../contracts/validators.js";
import { collectGitContext } from "../git/collect.js";
import { makeFixResult, parseCodexFixResultContent, parseFailedFixResult } from "../loop/fix-result.js";
import {
  classifySpecReviewFindings,
  enforceAllowedEditPaths,
  mergeUniqueFindings,
  shouldRunSpecFix,
  terminalSpecStage,
} from "../loop/spec-loop.js";
import { collectCliVersions, extractClaudeUsage, resolvedReviewerModel, type ClaudeUsage } from "../metadata.js";
import { runCommand } from "../process.js";
import { assertSafeClaudeReviewArgs, buildClaudeReviewArgs, elideClaudeReviewArgs } from "../providers/claude-cli.js";
import { buildCodexExecArgs } from "../providers/codex-cli.js";
import { hashSpecContent } from "../spec/approval.js";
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
import { redactText } from "../security/redact.js";
import { createSanitisedSnapshot, renderSnapshotExclusionSummary } from "../security/snapshot.js";
import type { ParsedArgs } from "../args.js";
import { booleanFlag, numberFlag, stringFlag } from "../args.js";

export async function runSpecLoop(args: ParsedArgs): Promise<number> {
  const cwd = path.resolve(stringFlag(args, "cwd", process.cwd()));
  const specPath = path.resolve(cwd, stringFlag(args, "spec"));
  const taskSummary = stringFlag(args, "task", `Spec loop ${path.basename(specPath)}`);
  const dryRun = booleanFlag(args, "dry-run");
  const includeLargeDiff = booleanFlag(args, "include-large-diff");

  const { config } = await loadConfig(cwd);
  const baseRef = stringFlag(args, "base", config.defaultBaseBranch);
  const headRef = stringFlag(args, "head", "HEAD");
  const minReviews = numberFlag(args, "min-reviews", config.loops.spec.minReviews);
  const maxReviews = numberFlag(args, "max-reviews", config.loops.spec.maxReviews);
  const schema = await readReviewResultSchema();
  const cliVersions = await collectCliVersions(cwd);
  const paths = await createRun({ cwd, config, taskSummary, round: 1 });
  await acquireLock(paths);

  let priorFindings: Finding[] = [];
  let ignoredFindings: Finding[] = [];
  const priorFixResults: FixResult[] = [];
  let disputedFindings: DisputedFinding[] = [];
  const rounds: Array<{ round: number; claude?: ClaudeUsage }> = [];

  try {
    await snapshotConfig(paths.runRoot, config);
    await writeJson(path.join(paths.runRoot, "metadata.json"), {
      schemaVersion: "bridge.metadata.v1",
      createdAt: new Date().toISOString(),
      command: "spec-loop",
      dryRun,
      cwd,
      specPath,
      minReviews,
      maxReviews,
      cliVersions,
      models: {
        claudeReviewer: resolvedReviewerModel(config),
        codexImplementer: config.models.codexImplementer,
      },
      rounds,
    });

    for (let round = 1; round <= maxReviews; round += 1) {
      const roundRoot = path.join(paths.runRoot, "rounds", String(round));
      await mkdir(roundRoot, { recursive: true });
      const threshold = round === 1 ? "low" : config.loops.spec.newFindingSeverityThresholdAfterRound1;
      const git = await collectGitContext({
        cwd,
        baseRef,
        headRef,
        maxDiffBytes: config.diff.maxBytes,
        includeLargeDiff,
      });
      if (round === 1) {
        await writeInitialGitArtifacts(paths.runRoot, { ...git, diff: redactText(git.diff) });
      }

      const snapshotRunRoot = path.join(roundRoot, "snapshot");
      await rm(snapshotRunRoot, { recursive: true, force: true });
      const snapshot = await createSanitisedSnapshot({ sourceRoot: cwd, runRoot: snapshotRunRoot, artifactPath: specPath, config });
      await copyArtifactToRound(specPath, roundRoot, redactText);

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
        artifactKind: "spec",
        artifactPath: snapshot.artifactPath,
        snapshotSkippedFiles: snapshot.skippedFiles,
        diff: redactText(git.diff),
        changedFiles: git.changedFiles,
        verification: [],
        ciStatus: "unknown",
        reviewMode: "spec_review",
        reviewRound: round,
        maxReviewRounds: maxReviews,
        newFindingSeverityThreshold: threshold,
        priorFindings,
        priorFixResults,
        rejectedFindings: priorFixResults.flatMap((fixResult) =>
          fixResult.rejectedFindings.map((rejection) => ({ ...rejection, rejectedRound: fixResult.round ?? round - 1 })),
        ),
        disputedFindings,
      };
      await writeJson(path.join(roundRoot, "review-request.json"), request);

      const prompt = buildSpecLoopReviewPrompt(
        request,
        schema,
        ignoredFindings,
        round > 1 && round <= minReviews && priorFindings.length === 0,
      );
      await writeText(path.join(roundRoot, "claude-prompt.md"), prompt);
      const claudeArgs = buildClaudeReviewArgs({ prompt, schema, config });
      assertSafeClaudeReviewArgs(claudeArgs);
      await writeJson(path.join(roundRoot, "claude-spawn-argv.json"), ["claude", ...elideClaudeReviewArgs(claudeArgs)]);

      if (dryRun) {
        await writeJson(path.join(paths.runRoot, "dry-run-result.json"), {
          schemaVersion: "bridge.dry_run_result.v1",
          status: "completed",
          runId: request.runId,
          command: "spec-loop",
          reviewRound: round,
        });
        await writeText(path.join(paths.runRoot, "report.md"), `# Spec Loop Dry Run\n\nPrepared round ${round} review artifacts.\n`);
        console.log(JSON.stringify({ status: "dry_run", runRoot: paths.runRoot }, null, 2));
        return 0;
      }

      let reviewResult: ReviewResult;
      try {
        reviewResult = await runClaudeReviewRound({
          claudeArgs,
          cwd: snapshot.snapshotRoot,
          roundRoot,
          mode: "spec_review",
          timeoutMs: config.claude.reviewTimeoutMs,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        await writeLoopState(paths.runRoot, {
          schemaVersion: "bridge.loop_state.v1",
          runId: request.runId,
          stage: "blocked",
          blockedAt: "spec_reviewing",
          reviewRound: round,
          maxReviewRounds: maxReviews,
          disputedFindingIds: disputedFindings.map((dispute) => dispute.id),
        });
        await writeText(path.join(paths.runRoot, "report.md"), `# Spec Loop Blocked\n\n${reason}\n`);
        console.error(JSON.stringify({ status: "blocked", runRoot: paths.runRoot, reason }, null, 2));
        return 3;
      }
      if (reviewResult.status === "blocked") {
        await writeLoopState(paths.runRoot, {
          schemaVersion: "bridge.loop_state.v1",
          runId: request.runId,
          stage: "blocked",
          blockedAt: "spec_reviewing",
          reviewRound: round,
          maxReviewRounds: maxReviews,
          lastReviewResultPath: path.join(roundRoot, "review-result.json"),
          disputedFindingIds: disputedFindings.map((dispute) => dispute.id),
        });
        await writeText(path.join(paths.runRoot, "report.md"), renderSpecLoopReport("blocked", round, disputedFindings, reviewResult));
        console.log(JSON.stringify({ status: "blocked", runRoot: paths.runRoot }, null, 2));
        return 3;
      }

      const postReviewGit = await collectGitContext({
        cwd,
        baseRef,
        headRef,
        maxDiffBytes: config.diff.maxBytes,
        includeLargeDiff,
      });
      if (postReviewGit.gitHeadSha !== request.gitHeadSha || postReviewGit.gitStatusHash !== request.gitStatusHash) {
        const reason = "Repository changed while Claude review was running; discard this review result and rerun.";
        await writeLoopState(paths.runRoot, {
          schemaVersion: "bridge.loop_state.v1",
          runId: request.runId,
          stage: "blocked",
          blockedAt: "spec_reviewing",
          reviewRound: round,
          maxReviewRounds: maxReviews,
          lastReviewResultPath: path.join(roundRoot, "review-result.json"),
          disputedFindingIds: disputedFindings.map((dispute) => dispute.id),
          stale: true,
          staleReason: reason,
        });
        await writeJson(path.join(paths.runRoot, "stale-run.json"), {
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
        await writeText(path.join(paths.runRoot, "report.md"), `# Spec Loop Stale\n\n${reason}\n`);
        console.error(JSON.stringify({ status: "stale", runRoot: paths.runRoot, reason }, null, 2));
        return 4;
      }

      const claudeRaw = await readFile(path.join(roundRoot, "claude-raw.json"), "utf8");
      const claudeUsage = extractClaudeUsage(claudeRaw);
      rounds.push({ round, claude: claudeUsage });
      await writeJson(path.join(paths.runRoot, "metadata.json"), {
        schemaVersion: "bridge.metadata.v1",
        createdAt: new Date().toISOString(),
        command: "spec-loop",
        dryRun,
        cwd,
        specPath,
        minReviews,
        maxReviews,
        claudeSpawnArgv: ["claude", ...elideClaudeReviewArgs(claudeArgs)],
        cliVersions,
        models: {
          claudeReviewer: resolvedReviewerModel(config),
          codexImplementer: config.models.codexImplementer,
        },
        rounds,
      });

      const classified = classifySpecReviewFindings({
        reviewResult,
        priorFindings,
        ignoredFindings,
        priorFixResults,
        disputedFindings,
        round,
        newFindingThreshold: threshold,
      });
      disputedFindings = classified.disputedFindings;
      ignoredFindings = mergeUniqueFindings(ignoredFindings, classified.ignoredNewFindings);
      await writeJson(path.join(paths.runRoot, "disputed-findings.json"), disputedFindings);
      await writeJson(path.join(paths.runRoot, "ignored-findings.json"), ignoredFindings);
      await writeJson(path.join(roundRoot, "finding-classification.json"), classified);

      priorFindings = mergeUniqueFindings(priorFindings, classified.activeFindings);

      const stage = terminalSpecStage({
        reviewStatus: reviewResult.status,
        activeFindingCount: classified.activeFindings.length,
        disputedFindingCount: disputedFindings.length,
        round,
        minReviews,
        maxReviews,
      });
      if (stage) {
        if (stage === "spec_clear" || stage === "spec_clear_with_disputes") {
          const approvedSha = await hashSpecContent(specPath);
          await writeJson(path.join(paths.runRoot, "metadata.json"), {
            schemaVersion: "bridge.metadata.v1",
            createdAt: new Date().toISOString(),
            command: "spec-loop",
            dryRun,
            cwd,
            specPath,
            minReviews,
            maxReviews,
            claudeSpawnArgv: ["claude", ...elideClaudeReviewArgs(claudeArgs)],
            cliVersions,
            models: {
              claudeReviewer: resolvedReviewerModel(config),
              codexImplementer: config.models.codexImplementer,
            },
            approvedArtifact: {
              path: specPath,
              sha256: approvedSha,
              hashSource: "raw_file",
              capturedFromRound: round,
              capturedAt: new Date().toISOString(),
            },
            rounds,
          });
        }
        await writeLoopState(paths.runRoot, {
          schemaVersion: "bridge.loop_state.v1",
          runId: request.runId,
          stage,
          blockedAt: stage === "blocked" ? "spec_reviewing" : undefined,
          reviewRound: round,
          maxReviewRounds: maxReviews,
          lastReviewResultPath: path.join(roundRoot, "review-result.json"),
          disputedFindingIds: disputedFindings.map((dispute) => dispute.id),
        });
        await writeText(path.join(paths.runRoot, "report.md"), renderSpecLoopReport(stage, round, disputedFindings, reviewResult));
        console.log(JSON.stringify({ status: stage, runRoot: paths.runRoot }, null, 2));
        return stage === "spec_clear" ? 0 : stage === "spec_clear_with_disputes" ? 7 : 3;
      }

      if (!shouldRunSpecFix(classified)) {
        continue;
      }

      const fixResult = await runCodexSpecFix({
        cwd,
        specPath,
        roundRoot,
        runId: request.runId,
        round,
        findings: classified.activeFindings,
        config,
      });
      priorFixResults.push(fixResult);
      if (fixResult.status === "blocked") {
        await writeLoopState(paths.runRoot, {
          schemaVersion: "bridge.loop_state.v1",
          runId: request.runId,
          stage: "blocked",
          blockedAt: "spec_fixing",
          reviewRound: round,
          maxReviewRounds: maxReviews,
          lastReviewResultPath: path.join(roundRoot, "review-result.json"),
          lastFixResultPath: path.join(roundRoot, "fix-result.json"),
          disputedFindingIds: disputedFindings.map((dispute) => dispute.id),
        });
        await writeText(path.join(paths.runRoot, "report.md"), renderSpecLoopReport("blocked", round, disputedFindings, reviewResult));
        console.log(JSON.stringify({ status: "blocked", runRoot: paths.runRoot }, null, 2));
        return 3;
      }
    }

    const runId = path.basename(paths.runRoot);
    await writeLoopState(paths.runRoot, {
      schemaVersion: "bridge.loop_state.v1",
      runId,
      stage: "blocked",
      blockedAt: "spec_reviewing",
      reviewRound: maxReviews,
      maxReviewRounds: maxReviews,
      disputedFindingIds: disputedFindings.map((dispute) => dispute.id),
    });
    await writeText(path.join(paths.runRoot, "report.md"), "# Spec Loop Blocked\n\nMaximum review rounds reached.\n");
    console.log(JSON.stringify({ status: "blocked", runRoot: paths.runRoot, reason: "maximum review rounds reached" }, null, 2));
    return 3;
  } finally {
    await releaseLock(paths);
  }
}

function buildSpecLoopReviewPrompt(
  request: ReviewRequest,
  schema: string,
  ignoredFindings: Finding[],
  adversarialMinimumReview: boolean,
): string {
  return `You are Claude Code reviewing a Codex-produced spec.

Review mode: ${request.reviewMode}
Round: ${request.reviewRound} of ${request.maxReviewRounds}
Task: ${request.taskSummary}
New finding threshold this round: ${request.newFindingSeverityThreshold}

Review only. Do not edit files.
Return ONLY a JSON object matching bridge.review_result.v1. Do not wrap the JSON in Markdown fences.

Review discipline:
- Review like Claude Code Desktop doing a serious implementation/spec gate, not like a terse lint pass.
- Inspect each major section of the spec in detail; do not skip sections that appear low-risk.
- Ground claims against the actual snapshot using Read/Grep/Glob before raising findings.
- Verify load-bearing spec claims against current code, migrations, types, API contracts, tests, and existing patterns.
- Put implementation-blocking issues in findings with detailed evidence, impact, and precise recommendations.
- Write detailed finding evidence and recommendations. Include exact current-code references where possible.
- Use the summary for a detailed verdict, the important positive/negative shape of the review, required pins, and non-blocking notes.
- Populate testGaps with specific missing verification cases, not generic "add tests" advice.
- Prefer fewer, higher-signal findings over broad nit lists.

Later rounds are not cold re-reviews:
- Verify whether prior findings are fixed.
- Reuse prior finding ids when re-raising unresolved issues.
- Accept Codex rejections when justified, or re-raise the same finding id when still real.
- Raise new findings only at or above the configured severity threshold.
${adversarialMinimumReview ? "- This is a minimum-review round after an apparent clear path; use an adversarial lens for security, edge cases, test gaps, rollout, and hidden assumptions." : ""}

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

Do not re-raise ignored below-threshold findings unless new evidence makes them meet this round's severity threshold.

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

async function runClaudeReviewRound(input: {
  claudeArgs: string[];
  cwd: string;
  roundRoot: string;
  mode: "spec_review";
  timeoutMs: number;
}): Promise<ReviewResult> {
  const first = await runCommand("claude", input.claudeArgs, { cwd: input.cwd, timeoutMs: input.timeoutMs });
  if (first.exitCode !== 0) {
    await writeText(path.join(input.roundRoot, "claude-raw.txt"), first.stdout || first.stderr);
    throw new Error(describeClaudeFailure(first, input.timeoutMs, "Claude"));
  }

  try {
    const parsed = parseClaudeJsonOutput(first.stdout);
    const reviewResult = validateReviewResult(parsed, input.mode);
    await writeText(path.join(input.roundRoot, "claude-raw.json"), first.stdout);
    await writeJson(path.join(input.roundRoot, "review-result.json"), reviewResult);
    await writeText(path.join(input.roundRoot, "claude-review.md"), renderReviewMarkdown(reviewResult));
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
    const reviewResult = validateReviewResult(parsed, input.mode);
    await writeText(path.join(input.roundRoot, "claude-raw.json"), retry.stdout);
    await writeJson(path.join(input.roundRoot, "review-result.json"), reviewResult);
    await writeText(path.join(input.roundRoot, "claude-review.md"), renderReviewMarkdown(reviewResult));
    return reviewResult;
  }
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

async function runCodexSpecFix(input: {
  cwd: string;
  specPath: string;
  roundRoot: string;
  runId: string;
  round: number;
  findings: Finding[];
  config: Awaited<ReturnType<typeof loadConfig>>["config"];
}): Promise<FixResult> {
  const beforePaths = await collectStatusPaths(input.cwd);
  const beforeScope = enforceAllowedEditPaths(beforePaths, input.config.loops.spec.allowedEditPaths);
  if (beforeScope.outOfScope.length > 0) {
    await writeJson(path.join(input.roundRoot, "edit-scope.json"), beforeScope);
    const blocked = makeFixResult("blocked", input.round, input.findings, [], path.join(input.roundRoot, "codex-final.md"), beforePaths);
    await writeJson(path.join(input.roundRoot, "fix-result.json"), blocked);
    return blocked;
  }

  const fixRequestPath = path.join(input.roundRoot, "fix-request.json");
  const finalMessagePath = path.join(input.roundRoot, "codex-final.md");
  const promptPath = path.join(input.roundRoot, "codex-fix-prompt.md");
  await writeJson(fixRequestPath, {
    schemaVersion: "bridge.fix_request.v1",
    runId: input.runId,
    specPath: input.specPath,
    findings: input.findings,
  });
  const prompt = buildCodexFixPrompt(input.specPath, input.findings, input.config.loops.spec.allowedEditPaths);
  await writeText(promptPath, prompt);
  const codexArgs = buildCodexExecArgs({
    cwd: input.cwd,
    prompt,
    outputLastMessagePath: finalMessagePath,
    config: input.config,
  });
  await writeJson(path.join(input.roundRoot, "codex-spawn-argv.json"), elideCodexExecArgs(codexArgs));
  const result = await runCommand("codex", codexArgs, { cwd: input.cwd, timeoutMs: 600_000 });
  await writeText(path.join(input.roundRoot, "codex-events.jsonl"), result.stdout);
  if (result.exitCode !== 0) {
    const blocked = makeFixResult("blocked", input.round, input.findings, [], finalMessagePath, []);
    await writeJson(path.join(input.roundRoot, "fix-result.json"), blocked);
    return blocked;
  }

  const afterEntries = await collectStatusEntries(input.cwd);
  const afterPaths = afterEntries.map((entry) => entry.path);
  let changedPaths = afterPaths;
  const scope = enforceAllowedEditPaths(afterPaths, input.config.loops.spec.allowedEditPaths);
  await writeJson(path.join(input.roundRoot, "edit-scope.json"), scope);
  if (scope.outOfScope.length > 0) {
    if (!input.config.loops.spec.autoRevertOutOfScopeEdits) {
      const blocked = makeFixResult("blocked", input.round, input.findings, [], finalMessagePath, changedPaths);
      await writeJson(path.join(input.roundRoot, "fix-result.json"), blocked);
      return blocked;
    }
    const trackedOutOfScope = afterEntries
      .filter((entry) => scope.outOfScope.includes(entry.path) && entry.status !== "??")
      .map((entry) => entry.path);
    const untrackedOutOfScope = afterEntries
      .filter((entry) => scope.outOfScope.includes(entry.path) && entry.status === "??")
      .map((entry) => entry.path);
    const restore =
      trackedOutOfScope.length === 0
        ? { exitCode: 0 }
        : await runCommand("git", ["restore", "--", ...trackedOutOfScope], { cwd: input.cwd, timeoutMs: 30_000 });
    const afterRevertPaths = await collectStatusPaths(input.cwd);
    changedPaths = afterRevertPaths;
    await writeJson(path.join(input.roundRoot, "edit-scope.json"), {
      ...scope,
      autoRevertedOutOfScope: restore.exitCode === 0,
      restoreExitCode: restore.exitCode,
      untrackedOutOfScope,
      remainingChangedFiles: afterRevertPaths,
    });
    if (restore.exitCode !== 0 || untrackedOutOfScope.length > 0) {
      const blocked = makeFixResult("blocked", input.round, input.findings, [], finalMessagePath, changedPaths);
      await writeJson(path.join(input.roundRoot, "fix-result.json"), blocked);
      return blocked;
    }
  }

  const parsed = await parseCodexFixResult(finalMessagePath, input.round, changedPaths).catch((error: unknown) =>
    parseFailedFixResult({ error, round: input.round, finalMessagePath, changedFiles: changedPaths }),
  );
  const fixResult = parsed;
  await writeJson(path.join(input.roundRoot, "fix-result.json"), fixResult);
  return fixResult;
}

function buildCodexFixPrompt(specPath: string, findings: Finding[], allowedEditPaths: string[]): string {
  return `You are Codex fixing a spec after Claude review.

Edit only the spec or allowed documentation paths. Do not edit code.

Spec path:
${specPath}

Allowed edit globs:
${allowedEditPaths.map((pattern) => `- ${pattern}`).join("\n")}

Findings to address:
\`\`\`json
${JSON.stringify(findings, null, 2)}
\`\`\`

When done, return a concise JSON object matching bridge.fix_result.v1 with acceptedFindings, rejectedFindings, changedFiles, and verification. If rejecting a finding, include a written reason.`;
}

async function parseCodexFixResult(finalMessagePath: string, round: number, fallbackChangedFiles: string[]): Promise<FixResult> {
  const raw = await readFile(finalMessagePath, "utf8");
  return parseCodexFixResultContent({
    raw,
    round,
    finalMessagePath,
    fallbackChangedFiles,
  });
}

function elideCodexExecArgs(args: string[]): string[] {
  const output = [...args];
  const prompt = output[output.length - 1];
  if (typeof prompt === "string") {
    output[output.length - 1] = "[prompt]";
  }
  return ["codex", ...output];
}

async function collectStatusPaths(cwd: string): Promise<string[]> {
  const entries = await collectStatusEntries(cwd);
  return entries.map((entry) => entry.path);
}

async function collectStatusEntries(cwd: string): Promise<Array<{ status: string; path: string }>> {
  const result = await runCommand("git", ["status", "--porcelain", "-z"], { cwd, timeoutMs: 30_000 });
  if (result.exitCode !== 0) {
    return [];
  }
  const tokens = result.stdout.split("\0").filter(Boolean);
  const entries: Array<{ status: string; path: string }> = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    const status = token.slice(0, 2);
    const filePath = token.slice(3);
    if (!filePath) continue;
    entries.push({ status, path: filePath });
    if (status.startsWith("R") || status.startsWith("C")) {
      index += 1;
    }
  }
  return entries;
}

function renderReviewMarkdown(result: ReviewResult): string {
  const findings = result.findings.length === 0 ? "No findings.\n" : result.findings.map((finding) => `- ${finding.id}: ${finding.title}`).join("\n");
  return `# Claude Review\n\nStatus: **${result.status}**\n\n${result.summary}\n\n## Findings\n\n${findings}\n`;
}

function renderSpecLoopReport(stage: string, round: number, disputes: DisputedFinding[], result: ReviewResult): string {
  return `# Spec Loop Report

Stage: **${stage}**
Round: ${round}
Claude status: ${result.status}

## Summary

${result.summary}

## Open Disputes

${disputes.length === 0 ? "None.\n" : disputes.map((dispute) => `- ${dispute.id}: ${dispute.finding.title}`).join("\n")}
`;
}
