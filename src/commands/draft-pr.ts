import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { booleanFlag, stringFlag, type ParsedArgs } from "../args.js";
import { loadConfig } from "../config.js";
import type { DraftPrResult, ImplementationResult } from "../contracts/types.js";
import { currentBranch, hasCommitsAheadOfBase } from "../git/branch.js";
import { runCommand, shellQuote } from "../process.js";
import { acquireLock, createRun, releaseLock, snapshotConfig, writeJson, writeText } from "../reports/artifacts.js";
import { matchesAnyPattern } from "../security/globs.js";

export async function runDraftPr(args: ParsedArgs): Promise<number> {
  const cwd = path.resolve(stringFlag(args, "cwd", process.cwd()));
  const { config } = await loadConfig(cwd);
  const baseRef = stringFlag(args, "base", config.defaultBaseBranch);
  const title = stringFlag(args, "title");
  const dryRun = booleanFlag(args, "dry-run");
  const allowFailingVerification = booleanFlag(args, "allow-failing-verification");
  const runPath = optionalString(args, "run");
  const bodyOverridePath = optionalString(args, "body");
  const implementationRunPath = runPath ? path.resolve(cwd, runPath) : undefined;
  const paths = implementationRunPath
    ? {
        artifactRoot: path.resolve(cwd, config.artifactRoot),
        lockPath: path.resolve(cwd, config.artifactRoot, "lock"),
        runRoot: implementationRunPath,
        roundRoot: path.join(implementationRunPath, "rounds", "1"),
        verificationRoot: path.join(implementationRunPath, "verification"),
        artifactIgnore: { status: "skipped" as const, reason: "existing implementation run" },
      }
    : await createRun({ cwd, config, taskSummary: `Draft PR ${title}`, round: 1 });
  await acquireLock(paths);

  try {
    await snapshotConfig(paths.runRoot, config);
    const draftRoot = path.join(paths.runRoot, "draft-pr");
    await mkdir(draftRoot, { recursive: true });
    const branch = await currentBranch(cwd);
    if (branch === baseRef) {
      return await block(draftRoot, paths.runRoot, { runId: path.basename(paths.runRoot), branch, baseRef, title, reason: "current_branch_is_base" });
    }

    const implementation = implementationRunPath ? await readImplementationResult(implementationRunPath) : undefined;
    const verificationStatus = implementationRunPath ? await readVerificationStatus(implementationRunPath) : undefined;
    if (implementationRunPath && verificationStatus !== "passed" && !allowFailingVerification) {
      return await block(draftRoot, paths.runRoot, { runId: path.basename(paths.runRoot), implementationRunPath, branch, baseRef, title, reason: "verification_not_passed", verificationStatus });
    }

    const status = await gitStatus(cwd);
    const bodyPath = path.join(draftRoot, "pr-body.md");
    const body = bodyOverridePath
      ? await readFile(path.resolve(cwd, bodyOverridePath), "utf8")
      : await buildPrBody({ title, implementation, implementationRunPath, verificationStatus, allowFailingVerification });
    await writeText(bodyPath, body);
    const pushCommand = `git push -u origin ${shellQuote([branch])}`;
    const prCreateCommand = `gh pr create --draft --base ${shellQuote([baseRef])} --head ${shellQuote([branch])} --title ${shellQuote([title])} --body-file ${shellQuote([bodyPath])}`;
    await writeText(path.join(draftRoot, "git-push-command.txt"), `${pushCommand}\n`);
    await writeText(path.join(draftRoot, "gh-pr-create-command.txt"), `${prCreateCommand}\n`);

    if (status.trim() !== "" && !config.git.autoCommitImplementation) {
      const result = draftResult({
        runId: path.basename(paths.runRoot),
        implementationRunPath,
        branch,
        baseRef,
        title,
        bodyPath,
        verificationStatus,
        status: "blocked",
        blockedReason: "uncommitted_changes",
        pushCommand,
        prCreateCommand,
      });
      await writeJson(path.join(draftRoot, "draft-pr-result.json"), result);
      console.log(JSON.stringify({ status: "blocked", runRoot: paths.runRoot, reason: "uncommitted_changes", next: "git add ... && git commit" }, null, 2));
      return 3;
    }

    let resultStatus: DraftPrResult["status"] = "prepared";
    let commitSha: string | undefined;
    if (status.trim() !== "" && config.git.autoCommitImplementation) {
      if (dryRun) {
        resultStatus = "committed";
      } else {
        const unsafeChangedFiles = (await gitStatusPaths(cwd)).filter((file) => matchesAnyPattern(file, config.redaction.denyReadPatterns));
        if (unsafeChangedFiles.length > 0) {
          await writeJson(path.join(draftRoot, "unsafe-changed-files.json"), unsafeChangedFiles);
          return await block(draftRoot, paths.runRoot, { runId: path.basename(paths.runRoot), implementationRunPath, branch, baseRef, title, reason: "unsafe_changed_files", verificationStatus });
        }
        const add = await runCommand("git", ["add", "-A"], { cwd, timeoutMs: 120_000 });
        if (add.exitCode !== 0) {
          await writeCommandFailure(draftRoot, "git_add_failed", add);
          return await block(draftRoot, paths.runRoot, { runId: path.basename(paths.runRoot), implementationRunPath, branch, baseRef, title, reason: "git_add_failed", verificationStatus });
        }
        const commit = await runCommand("git", ["commit", "-m", title], { cwd, timeoutMs: 120_000 });
        if (commit.exitCode !== 0) {
          await writeCommandFailure(draftRoot, "git_commit_failed", commit);
          return await block(draftRoot, paths.runRoot, { runId: path.basename(paths.runRoot), implementationRunPath, branch, baseRef, title, reason: "git_commit_failed", verificationStatus });
        }
        commitSha = await gitSha(cwd);
        resultStatus = "committed";
      }
    }

    const refreshedStatus = await gitStatus(cwd);
    const refreshedAhead = await hasCommitsAheadOfBase(cwd, baseRef);
    if (!refreshedAhead && refreshedStatus.trim() === "") {
      return await block(draftRoot, paths.runRoot, { runId: path.basename(paths.runRoot), implementationRunPath, branch, baseRef, title, reason: "no_changes_or_commits", verificationStatus });
    }

    if (config.git.autoPush) {
      if (dryRun) {
        resultStatus = "pushed";
      } else {
        const push = await runCommand("git", ["push", "-u", "origin", branch], { cwd, timeoutMs: 120_000 });
        if (push.exitCode !== 0) {
          await writeCommandFailure(draftRoot, "git_push_failed", push);
          return await block(draftRoot, paths.runRoot, { runId: path.basename(paths.runRoot), implementationRunPath, branch, baseRef, title, reason: "git_push_failed", verificationStatus });
        }
        resultStatus = "pushed";
      }
    }

    let prUrl: string | undefined;
    if (config.git.createDraftPr) {
      if (dryRun) {
        resultStatus = "draft_pr_created";
        prUrl = "dry-run";
      } else {
        const created = await runCommand(
          "gh",
          ["pr", "create", "--draft", "--base", baseRef, "--head", branch, "--title", title, "--body-file", bodyPath],
          { cwd, timeoutMs: 120_000 },
        );
        if (created.exitCode !== 0) {
          await writeCommandFailure(draftRoot, "gh_pr_create_failed", created);
          return await block(draftRoot, paths.runRoot, { runId: path.basename(paths.runRoot), implementationRunPath, branch, baseRef, title, reason: "gh_pr_create_failed", verificationStatus });
        }
        prUrl = created.stdout.trim() || undefined;
        resultStatus = "draft_pr_created";
      }
    }

    const result = draftResult({
      runId: path.basename(paths.runRoot),
      implementationRunPath,
      branch,
      baseRef,
      title,
      bodyPath,
      verificationStatus,
      status: resultStatus,
      commitSha,
      pushCommand,
      prCreateCommand,
      prUrl,
    });
    await writeJson(path.join(draftRoot, "draft-pr-result.json"), result);
    await appendDraftPrMetadata(paths.runRoot, result);
    if (dryRun) {
      await writeJson(path.join(paths.runRoot, "dry-run-result.json"), {
        schemaVersion: "bridge.dry_run_result.v1",
        status: "completed",
        command: "draft-pr",
        runId: path.basename(paths.runRoot),
      });
    }
    console.log(JSON.stringify({ status: result.status, runRoot: paths.runRoot, pushCommand, prCreateCommand, prUrl }, null, 2));
    return 0;
  } finally {
    await releaseLock(paths);
  }
}

async function block(
  draftRoot: string,
  runRoot: string,
  input: {
    runId: string;
    implementationRunPath?: string;
    branch: string;
    baseRef: string;
    title: string;
    reason: string;
    verificationStatus?: DraftPrResult["verificationStatus"];
  },
): Promise<number> {
  const bodyPath = path.join(draftRoot, "pr-body.md");
  await writeText(bodyPath, `# ${input.title}\n\nBlocked: ${input.reason}\n`);
  const result = draftResult({
    ...input,
    status: "blocked",
    bodyPath,
    blockedReason: input.reason,
  });
  await writeJson(path.join(draftRoot, "draft-pr-result.json"), result);
  console.error(JSON.stringify({ status: "blocked", runRoot, reason: input.reason }, null, 2));
  return input.reason === "verification_not_passed" ? 2 : 3;
}

async function buildPrBody(input: {
  title: string;
  implementation?: ImplementationResult;
  implementationRunPath?: string;
  verificationStatus?: DraftPrResult["verificationStatus"];
  allowFailingVerification: boolean;
}): Promise<string> {
  const dependencyRequests = input.implementation?.dependencyRequests ?? [];
  return `## Summary

- ${input.implementation?.summary ?? input.title}

## Changed Files

${input.implementation?.changedFiles.map((file) => `- ${file}`).join("\n") || "None"}

## Dependency Requests

${dependencyRequests.map((request) => `- ${request.name}: ${request.status} - ${request.reason}`).join("\n") || "None"}

## Verification

- ${input.verificationStatus ?? "unknown"}

## Bridge Disclosures

- Run: ${input.implementationRunPath ?? "not provided"}
- Spec: ${input.implementation?.specPath ?? "not provided"}
- Accept disputes: ${input.implementation?.acceptedDisputes ? "yes" : "no"}
- Allow unreviewed spec: ${input.implementation?.allowedUnreviewedSpec ? "yes" : "no"}
- Accept spec drift: ${input.implementation?.acceptedSpecDrift ? "yes" : "no"}
- Allow failing verification: ${input.allowFailingVerification ? "yes" : "no"}
`;
}

function draftResult(input: {
  runId: string;
  implementationRunPath?: string;
  branch: string;
  baseRef: string;
  title: string;
  bodyPath: string;
  verificationStatus?: DraftPrResult["verificationStatus"];
  status: DraftPrResult["status"];
  blockedReason?: string;
  commitSha?: string;
  pushCommand?: string;
  prCreateCommand?: string;
  prUrl?: string;
}): DraftPrResult {
  return {
    schemaVersion: "bridge.draft_pr_result.v1",
    status: input.status,
    runId: input.runId,
    implementationRunPath: input.implementationRunPath,
    branch: input.branch,
    baseRef: input.baseRef,
    title: input.title,
    bodyPath: input.bodyPath,
    verificationStatus: input.verificationStatus,
    commitSha: input.commitSha,
    pushCommand: input.pushCommand,
    prCreateCommand: input.prCreateCommand,
    prUrl: input.prUrl,
    blockedReason: input.blockedReason,
  };
}

async function writeCommandFailure(draftRoot: string, reason: string, result: Awaited<ReturnType<typeof runCommand>>): Promise<void> {
  await writeText(path.join(draftRoot, `${reason}.txt`), `${result.command} ${shellQuote(result.args)}\n\nexit=${result.exitCode}\n\nSTDOUT\n${result.stdout}\n\nSTDERR\n${result.stderr}`);
}

async function gitSha(cwd: string): Promise<string> {
  const result = await runCommand("git", ["rev-parse", "HEAD"], { cwd, timeoutMs: 30_000 });
  if (result.exitCode !== 0) {
    throw new Error(`git_rev_parse_failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

async function appendDraftPrMetadata(runRoot: string, result: DraftPrResult): Promise<void> {
  const metadataPath = path.join(runRoot, "metadata.json");
  const metadata = JSON.parse(await readFile(metadataPath, "utf8").catch(() => "{}")) as Record<string, unknown>;
  await writeJson(metadataPath, {
    ...metadata,
    draftPr: {
      createdAt: new Date().toISOString(),
      title: result.title,
      baseRef: result.baseRef,
      branch: result.branch,
      status: result.status,
      resultPath: path.join(runRoot, "draft-pr", "draft-pr-result.json"),
    },
  });
}

async function readImplementationResult(runRoot: string): Promise<ImplementationResult> {
  return JSON.parse(await readFile(path.join(runRoot, "implementation", "implementation-result.json"), "utf8")) as ImplementationResult;
}

async function readVerificationStatus(runRoot: string): Promise<DraftPrResult["verificationStatus"]> {
  const parsed = JSON.parse(await readFile(path.join(runRoot, "implementation", "verification-result.json"), "utf8")) as { status?: DraftPrResult["verificationStatus"] };
  return parsed.status;
}

async function gitStatus(cwd: string): Promise<string> {
  const result = await runCommand("git", ["status", "--porcelain"], { cwd, timeoutMs: 30_000 });
  return result.stdout;
}

async function gitStatusPaths(cwd: string): Promise<string[]> {
  const result = await runCommand("git", ["status", "--porcelain", "-z"], { cwd, timeoutMs: 30_000 });
  if (result.exitCode !== 0) {
    throw new Error(`git_status_failed: ${result.stderr || result.stdout}`);
  }
  return parsePorcelainZPaths(result.stdout);
}

function parsePorcelainZPaths(input: string): string[] {
  const tokens = input.split("\0").filter(Boolean);
  const paths: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.length < 4) continue;
    const status = token.slice(0, 2);
    paths.push(token.slice(3));
    if (status.includes("R") || status.includes("C")) {
      index += 1;
    }
  }
  return paths;
}

function optionalString(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === "string" ? value : undefined;
}
