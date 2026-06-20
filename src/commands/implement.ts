import { access, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { booleanFlag, stringFlag, type ParsedArgs } from "../args.js";
import { loadConfig } from "../config.js";
import type { ImplementationResult, LoopState } from "../contracts/types.js";
import { collectGitContext } from "../git/collect.js";
import { ensureImplementationBranch, currentBranch } from "../git/branch.js";
import { classifyDependencyRequests } from "../implementation/dependencies.js";
import { parseImplementationFinalFile } from "../implementation/result.js";
import { collectCliVersions, resolvedReviewerModel } from "../metadata.js";
import { runCommand } from "../process.js";
import { buildCodexExecArgs } from "../providers/codex-cli.js";
import { acquireLock, createRun, releaseLock, snapshotConfig, writeInitialGitArtifacts, writeJson, writeLoopState, writeText } from "../reports/artifacts.js";
import { matchesAnyPattern } from "../security/globs.js";
import { redactText } from "../security/redact.js";
import { discoverApprovedSpecRun, hashSpecContent, loadSpecApproval, type SpecApproval } from "../spec/approval.js";
import { runVerification, renderVerificationSummary } from "../verification/run.js";

export async function runImplement(args: ParsedArgs): Promise<number> {
  const cwd = path.resolve(stringFlag(args, "cwd", process.cwd()));
  const specPath = path.resolve(cwd, stringFlag(args, "spec"));
  if (!(await exists(specPath))) {
    console.error(`Spec not found: ${specPath}`);
    return 1;
  }

  const { config } = await loadConfig(cwd);
  const branch = stringFlag(args, "branch");
  const baseRef = stringFlag(args, "base", config.defaultBaseBranch);
  const taskSummary = stringFlag(args, "task", `Implement ${path.basename(specPath)}`);
  const dryRun = booleanFlag(args, "dry-run");
  const allowDirty = booleanFlag(args, "allow-dirty");
  const allowUnreviewedSpec = booleanFlag(args, "allow-unreviewed-spec");
  const acceptDisputes = booleanFlag(args, "accept-disputes");
  const acceptSpecDrift = booleanFlag(args, "accept-spec-drift");
  const resumePath = optionalString(args, "resume");
  const explicitSpecRun = optionalString(args, "spec-run");
  const paths = await createRun({ cwd, config, taskSummary, round: 1 });
  await acquireLock(paths);
  const implementationRoot = path.join(paths.runRoot, "implementation");
  const finalMessagePath = path.join(implementationRoot, "codex-implement-final.md");
  const runId = path.basename(paths.runRoot);

  try {
    await mkdir(implementationRoot, { recursive: true });
    await snapshotConfig(paths.runRoot, config);
    const cliVersions = await collectCliVersions(cwd);
    const initialGit = await collectGitContext({
      cwd,
      baseRef,
      headRef: "HEAD",
      maxDiffBytes: config.diff.maxBytes,
      includeLargeDiff: booleanFlag(args, "include-large-diff"),
    });
    if (!initialGit.isGitRepo) {
      await writeBlocked(paths.runRoot, runId, "implementing", "not_a_git_repo");
      console.error(JSON.stringify({ status: "blocked", runRoot: paths.runRoot, reason: "not_a_git_repo" }, null, 2));
      return 3;
    }
    await writeInitialGitArtifacts(paths.runRoot, { ...initialGit, diff: redactText(initialGit.diff) });
    if (!allowDirty && initialGit.gitStatus.trim() !== "") {
      await writeBlocked(paths.runRoot, runId, "implementing", "dirty_worktree");
      console.error(JSON.stringify({ status: "blocked", runRoot: paths.runRoot, reason: "dirty_worktree" }, null, 2));
      return 3;
    }

    const specApproval = await resolveSpecApproval({
      cwd,
      artifactRoot: config.artifactRoot,
      specPath,
      explicitSpecRun,
      allowUnreviewedSpec,
      acceptDisputes,
    });
    if (specApproval.status === "blocked") {
      await writeImplementationResult(implementationRoot, baseResult({ runId, specPath, branch, baseRef, finalMessagePath, status: "blocked", blockedReason: specApproval.reason }));
      await writeBlocked(paths.runRoot, runId, "implementing", specApproval.reason);
      console.error(JSON.stringify({ status: "blocked", runRoot: paths.runRoot, reason: specApproval.reason }, null, 2));
      return 3;
    }

    const currentSpecSha256 = await hashSpecContent(specPath);
    if (specApproval.approval && !specApproval.approval.approvedSpecSha256 && !acceptSpecDrift) {
      await writeImplementationResult(
        implementationRoot,
        baseResult({ runId, specPath, branch, baseRef, finalMessagePath, status: "blocked", blockedReason: "missing_approved_spec_hash", currentSpecSha256 }),
      );
      await writeBlocked(paths.runRoot, runId, "implementing", "missing_approved_spec_hash");
      console.error(JSON.stringify({ status: "blocked", runRoot: paths.runRoot, reason: "missing_approved_spec_hash" }, null, 2));
      return 3;
    }
    if (
      specApproval.approval?.approvedSpecSha256 &&
      specApproval.approval.approvedSpecSha256 !== currentSpecSha256 &&
      !acceptSpecDrift
    ) {
      await writeImplementationResult(
        implementationRoot,
        baseResult({
          runId,
          specPath,
          branch,
          baseRef,
          finalMessagePath,
          status: "blocked",
          blockedReason: "spec_changed_since_approval",
          approvedSpecSha256: specApproval.approval.approvedSpecSha256,
          currentSpecSha256,
        }),
      );
      await writeBlocked(paths.runRoot, runId, "implementing", "spec_changed_since_approval");
      console.error(JSON.stringify({ status: "blocked", runRoot: paths.runRoot, reason: "spec_changed_since_approval" }, null, 2));
      return 3;
    }

    const branchPlan = await ensureImplementationBranch({ cwd, branch, baseRef, branchPrefix: config.git.branchPrefix, dryRun });
    if (branchPlan.status === "blocked") {
      await writeImplementationResult(
        implementationRoot,
        baseResult({
          runId,
          specPath,
          branch,
          baseRef,
          finalMessagePath,
          status: "blocked",
          blockedReason: branchPlan.reason,
          approvedSpecSha256: specApproval.approval?.approvedSpecSha256,
          currentSpecSha256,
          baseSha: branchPlan.baseSha,
          startSha: branchPlan.startSha,
        }),
      );
      await writeBlocked(paths.runRoot, runId, "implementing", branchPlan.reason);
      console.error(JSON.stringify({ status: "blocked", runRoot: paths.runRoot, reason: branchPlan.reason, instruction: branchPlan.instruction }, null, 2));
      return 3;
    }

    const prompt = await buildImplementationPrompt({
      cwd,
      specPath,
      taskSummary,
      branch,
      baseRef,
      approval: specApproval.approval,
      configCommands: config.verification.commands,
    });
    await writeText(path.join(implementationRoot, "codex-implement-prompt.md"), redactText(prompt));
    const codexArgs = buildCodexExecArgs({ cwd, prompt, outputLastMessagePath: finalMessagePath, config });
    await writeJson(path.join(implementationRoot, "codex-spawn-argv.json"), ["codex", ...elideCodexArgs(codexArgs)]);
    await writeJson(path.join(paths.runRoot, "metadata.json"), {
      schemaVersion: "bridge.metadata.v1",
      createdAt: new Date().toISOString(),
      command: "implement",
      dryRun,
      cwd,
      specPath,
      specRunPath: specApproval.approval?.runRoot,
      cliVersions,
      models: {
        claudeReviewer: resolvedReviewerModel(config),
        codexImplementer: config.models.codexImplementer,
      },
      codexSpawnArgv: ["codex", ...elideCodexArgs(codexArgs)],
      networkAccess: config.codex.networkAccess,
      branch,
      baseRef,
      baseSha: branchPlan.baseSha,
      startSha: branchPlan.startSha,
      approvedSpecSha256: specApproval.approval?.approvedSpecSha256,
      currentSpecSha256,
    });

    if (dryRun) {
      await writeJson(path.join(paths.runRoot, "dry-run-result.json"), {
        schemaVersion: "bridge.dry_run_result.v1",
        status: "completed",
        command: "implement",
        runId,
      });
      await writeText(path.join(paths.runRoot, "report.md"), `# Implement Dry Run\n\nPrepared implementation prompt for ${specPath}.\n`);
      console.log(JSON.stringify({ status: "dry_run", runRoot: paths.runRoot }, null, 2));
      return 0;
    }

    await writeLoopState(paths.runRoot, baseLoopState(runId, "implementing"));
    const codex = await runCommand("codex", codexArgs, { cwd, timeoutMs: 900_000 });
    await writeText(path.join(implementationRoot, "codex-events.jsonl"), codex.stdout);
    if (codex.exitCode !== 0) {
      await writeText(finalMessagePath, codex.stderr || codex.stdout);
      await writeImplementationResult(
        implementationRoot,
        baseResult({
          runId,
          specPath,
          branch,
          baseRef,
          finalMessagePath,
          status: "blocked",
          blockedReason: "codex_failed",
          approvedSpecSha256: specApproval.approval?.approvedSpecSha256,
          currentSpecSha256,
          baseSha: branchPlan.baseSha,
          startSha: branchPlan.startSha,
          specRunPath: specApproval.approval?.runRoot,
          specStage: specApproval.approval?.stage,
          acceptedDisputes: acceptDisputes,
          acceptedSpecDrift: acceptSpecDrift,
          allowedUnreviewedSpec: allowUnreviewedSpec,
          resumedFromRunPath: resumePath,
        }),
      );
      await writeBlocked(paths.runRoot, runId, "implementing", "codex_failed");
      console.error(JSON.stringify({ status: "blocked", runRoot: paths.runRoot, reason: "codex_failed" }, null, 2));
      return 3;
    }

    const changedFiles = await collectStatusPaths(cwd);
    const fallback = baseResult({
      runId,
      specPath,
      branch,
      baseRef,
      finalMessagePath,
      status: changedFiles.length > 0 ? "implemented" : "blocked",
      blockedReason: changedFiles.length > 0 ? undefined : "no_changes",
      changedFiles,
      approvedSpecSha256: specApproval.approval?.approvedSpecSha256,
      currentSpecSha256,
      baseSha: branchPlan.baseSha,
      startSha: branchPlan.startSha,
      specRunPath: specApproval.approval?.runRoot,
      specStage: specApproval.approval?.stage,
      acceptedDisputes: acceptDisputes,
      acceptedSpecDrift: acceptSpecDrift,
      allowedUnreviewedSpec: allowUnreviewedSpec,
      resumedFromRunPath: resumePath,
    });
    let implementation = await parseImplementationFinalFile({ finalMessagePath, fallback, changedFiles });
    implementation = {
      ...implementation,
      ...authoritativeFields(fallback),
      dependencyRequests: await classifyDependencyRequests({ cwd, requests: implementation.dependencyRequests }),
    };
    if (implementation.changedFiles.length === 0) {
      implementation = { ...implementation, status: "blocked", blockedReason: "no_changes" };
    }

    if (implementation.dependencyRequests.some((request) => request.status === "requested") && !config.codex.networkAccess) {
      implementation = { ...implementation, status: "blocked", blockedReason: "dependency_request" };
      await writeImplementationResult(implementationRoot, implementation);
      await writeBlocked(paths.runRoot, runId, "implementing", "dependency_request");
      console.error(JSON.stringify({ status: "blocked", runRoot: paths.runRoot, reason: "dependency_request" }, null, 2));
      return 3;
    }

    const unsafeChangedFiles = changedFiles.filter((file) => matchesAnyPattern(file, config.redaction.denyReadPatterns));
    if (unsafeChangedFiles.length > 0) {
      implementation = { ...implementation, status: "blocked", blockedReason: "unsafe_changed_files" };
      await writeJson(path.join(implementationRoot, "unsafe-changed-files.json"), unsafeChangedFiles);
      await writeImplementationResult(implementationRoot, implementation);
      await writeBlocked(paths.runRoot, runId, "implementing", "unsafe_changed_files");
      console.error(JSON.stringify({ status: "blocked", runRoot: paths.runRoot, reason: "unsafe_changed_files" }, null, 2));
      return 3;
    }

    await writeLoopState(paths.runRoot, baseLoopState(runId, "verifying"));
    const verification = await runVerification({ cwd, commands: config.verification.commands, outputDir: implementationRoot });
    implementation = {
      ...implementation,
      verificationResultPath: path.join(implementationRoot, "verification-result.json"),
      gitHeadAfter: await gitSha(cwd),
      changedFiles: await collectStatusPaths(cwd),
    };
    if (verification.status === "not_run") {
      implementation = { ...implementation, status: "blocked", blockedReason: "no_verification_commands_configured" };
      await writeImplementationResult(implementationRoot, implementation);
      await writeBlocked(paths.runRoot, runId, "verifying", "no_verification_commands_configured");
      console.error(JSON.stringify({ status: "blocked", runRoot: paths.runRoot, reason: "no_verification_commands_configured" }, null, 2));
      return 3;
    }
    if (verification.status === "failed") {
      await writeImplementationResult(implementationRoot, implementation);
      await writeBlocked(paths.runRoot, runId, "verifying", "verification_failed");
      await writeReport(paths.runRoot, implementation, renderVerificationSummary(verification));
      console.error(JSON.stringify({ status: "verification_failed", runRoot: paths.runRoot, reason: "verification_failed" }, null, 2));
      return 2;
    }

    await writeImplementationResult(implementationRoot, implementation);
    await writeLoopState(paths.runRoot, baseLoopState(runId, "implemented"));
    await writeReport(paths.runRoot, implementation, renderVerificationSummary(verification));
    console.log(JSON.stringify({ status: "implemented", runRoot: paths.runRoot }, null, 2));
    return 0;
  } finally {
    await releaseLock(paths);
  }
}

type ApprovalResolution =
  | { status: "approved"; approval?: SpecApproval }
  | { status: "blocked"; reason: string };

async function resolveSpecApproval(input: {
  cwd: string;
  artifactRoot: string;
  specPath: string;
  explicitSpecRun?: string;
  allowUnreviewedSpec: boolean;
  acceptDisputes: boolean;
}): Promise<ApprovalResolution> {
  if (input.allowUnreviewedSpec && !input.explicitSpecRun) {
    return { status: "approved" };
  }
  const discovery = input.explicitSpecRun
    ? ({ status: "single", runRoot: path.resolve(input.cwd, input.explicitSpecRun) } as const)
    : await discoverApprovedSpecRun({ cwd: input.cwd, artifactRoot: input.artifactRoot, specPath: input.specPath });
  if (discovery.status === "ambiguous") {
    return { status: "blocked", reason: `ambiguous_spec_run: ${discovery.candidates.join(", ")}` };
  }
  const runRoot = discovery.status === "single" ? discovery.runRoot : undefined;
  if (!runRoot) {
    return { status: "blocked", reason: "missing_spec_clear_run" };
  }
  const approval = await loadSpecApproval(runRoot);
  if (approval.stage === "spec_clear_with_disputes" && !input.acceptDisputes) {
    return { status: "blocked", reason: "spec_clear_with_disputes_requires_accept_disputes" };
  }
  if (approval.stage === "spec_clear_with_disputes" && input.allowUnreviewedSpec) {
    return { status: "blocked", reason: "allow_unreviewed_spec_invalid_for_disputed_spec" };
  }
  return { status: "approved", approval };
}

async function buildImplementationPrompt(input: {
  cwd: string;
  specPath: string;
  taskSummary: string;
  branch: string;
  baseRef: string;
  approval?: SpecApproval;
  configCommands: Array<{ name: string; command: string; timeoutMs?: number }>;
}): Promise<string> {
  const spec = await readFile(input.specPath, "utf8");
  return `You are Codex implementing an approved spec.

Task: ${input.taskSummary}
Repo: ${input.cwd}
Branch: ${input.branch}
Base: ${input.baseRef}

Spec approval:
${JSON.stringify(input.approval ?? { mode: "allow_unreviewed_spec" }, null, 2)}

Verification commands:
${input.configCommands.map((command) => `- ${command.name}: ${command.command}`).join("\n") || "- none configured"}

Spec:
\`\`\`md
${spec}
\`\`\`

Edit only files needed to implement the spec. Do not commit. Do not run network dependency installs when network is disabled.

When done, return ONLY JSON matching bridge.implementation_result.v1 with status, dependencyRequests, and summary. The bridge will overwrite git/path fields.`;
}

function baseResult(input: {
  runId: string;
  specPath: string;
  branch: string;
  baseRef: string;
  finalMessagePath: string;
  status: ImplementationResult["status"];
  blockedReason?: string;
  changedFiles?: string[];
  approvedSpecSha256?: string;
  currentSpecSha256?: string;
  baseSha?: string;
  startSha?: string;
  specRunPath?: string;
  specStage?: "spec_clear" | "spec_clear_with_disputes";
  acceptedDisputes?: boolean;
  acceptedSpecDrift?: boolean;
  allowedUnreviewedSpec?: boolean;
  resumedFromRunPath?: string;
}): ImplementationResult {
  return {
    schemaVersion: "bridge.implementation_result.v1",
    status: input.status,
    runId: input.runId,
    specPath: input.specPath,
    specRunPath: input.specRunPath,
    specStage: input.specStage,
    acceptedDisputes: input.acceptedDisputes ?? false,
    allowedUnreviewedSpec: input.allowedUnreviewedSpec ?? false,
    acceptedSpecDrift: input.acceptedSpecDrift ?? false,
    branch: input.branch,
    baseRef: input.baseRef,
    baseSha: input.baseSha ?? "",
    startSha: input.startSha ?? "",
    gitHeadBefore: input.startSha ?? "",
    gitHeadAfter: input.startSha ?? "",
    approvedSpecSha256: input.approvedSpecSha256,
    currentSpecSha256: input.currentSpecSha256 ?? "",
    changedFiles: input.changedFiles ?? [],
    dependencyRequests: [],
    resumedFromRunPath: input.resumedFromRunPath,
    finalMessagePath: input.finalMessagePath,
    blockedReason: input.blockedReason,
    summary: input.blockedReason ? `Blocked: ${input.blockedReason}` : "Implementation completed.",
  };
}

function authoritativeFields(result: ImplementationResult): Partial<ImplementationResult> {
  return {
    runId: result.runId,
    specPath: result.specPath,
    specRunPath: result.specRunPath,
    specStage: result.specStage,
    acceptedDisputes: result.acceptedDisputes,
    allowedUnreviewedSpec: result.allowedUnreviewedSpec,
    acceptedSpecDrift: result.acceptedSpecDrift,
    branch: result.branch,
    baseRef: result.baseRef,
    baseSha: result.baseSha,
    startSha: result.startSha,
    gitHeadBefore: result.gitHeadBefore,
    approvedSpecSha256: result.approvedSpecSha256,
    currentSpecSha256: result.currentSpecSha256,
    changedFiles: result.changedFiles,
    resumedFromRunPath: result.resumedFromRunPath,
    finalMessagePath: result.finalMessagePath,
  };
}

async function writeImplementationResult(root: string, result: ImplementationResult): Promise<void> {
  await writeJson(path.join(root, "implementation-result.json"), result);
}

function baseLoopState(runId: string, stage: LoopState["stage"], blockedReason?: string): LoopState {
  return {
    schemaVersion: "bridge.loop_state.v1",
    runId,
    stage,
    blockedAt: stage === "blocked" ? "implementing" : undefined,
    reviewRound: 0,
    maxReviewRounds: 0,
    disputedFindingIds: [],
    blockedReason,
  };
}

async function writeBlocked(runRoot: string, runId: string, blockedAt: "implementing" | "verifying", reason: string): Promise<void> {
  await writeLoopState(runRoot, {
    schemaVersion: "bridge.loop_state.v1",
    runId,
    stage: "blocked",
    blockedAt,
    reviewRound: 0,
    maxReviewRounds: 0,
    disputedFindingIds: [],
    blockedReason: reason,
  });
}

async function writeReport(runRoot: string, result: ImplementationResult, verificationSummary: string): Promise<void> {
  await writeText(
    path.join(runRoot, "report.md"),
    `# Implementation Report

Status: **${result.status}**

${result.summary}

Parse failed: ${result.parseFailed ? "yes" : "no"}

## Changed Files

${result.changedFiles.map((file) => `- ${file}`).join("\n") || "None."}

## Verification

${verificationSummary}
`,
  );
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

function optionalString(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function elideCodexArgs(args: string[]): string[] {
  const output = [...args];
  if (typeof output[output.length - 1] === "string") {
    output[output.length - 1] = "[prompt]";
  }
  return output;
}
