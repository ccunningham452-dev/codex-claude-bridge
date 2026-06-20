import { runCommand } from "../process.js";

export type BranchPlan =
  | {
      status: "ready";
      branch: string;
      baseSha: string;
      startSha: string;
      created: boolean;
    }
  | {
      status: "blocked";
      reason: string;
      instruction?: string;
      baseSha?: string;
      startSha?: string;
    };

export async function currentBranch(cwd: string): Promise<string> {
  return (await gitText(cwd, ["branch", "--show-current"])).trim() || "detached";
}

export async function resolveRef(cwd: string, ref: string): Promise<string> {
  return (await gitText(cwd, ["rev-parse", ref])).trim();
}

export async function hasCommitsAheadOfBase(cwd: string, baseRef: string, branch = "HEAD"): Promise<boolean> {
  const output = (await gitText(cwd, ["rev-list", "--count", `${baseRef}..${branch}`])).trim();
  return Number(output) > 0;
}

export function safeBranchName(name: string, baseRef: string, prefix: string, existing: boolean): boolean {
  if (name === baseRef) return false;
  if (!existing && !name.startsWith(prefix)) return false;
  if (name.startsWith("-") || name.includes("..") || name.includes("//") || name.endsWith("/") || name.endsWith(".")) return false;
  return /^[A-Za-z0-9._/-]+$/.test(name);
}

export async function ensureImplementationBranch(input: {
  cwd: string;
  branch: string;
  baseRef: string;
  branchPrefix: string;
  dryRun?: boolean;
}): Promise<BranchPlan> {
  const baseSha = await resolveRef(input.cwd, input.baseRef);
  const exists = await branchExists(input.cwd, input.branch);
  if (!safeBranchName(input.branch, input.baseRef, input.branchPrefix, exists)) {
    return { status: "blocked", reason: "unsafe_branch_name", baseSha };
  }

  if (input.dryRun) {
    return { status: "ready", branch: input.branch, baseSha, startSha: baseSha, created: !exists };
  }

  if (!exists) {
    const currentSha = await resolveRef(input.cwd, "HEAD");
    if (currentSha !== baseSha) {
      return {
        status: "blocked",
        reason: "non_base_head",
        instruction: `git checkout ${input.baseRef} && git pull --ff-only`,
        baseSha,
        startSha: currentSha,
      };
    }
    const checkout = await runCommand("git", ["checkout", "-b", input.branch, baseSha], { cwd: input.cwd, timeoutMs: 30_000 });
    if (checkout.exitCode !== 0) {
      return { status: "blocked", reason: "branch_create_failed", instruction: checkout.stderr.trim(), baseSha, startSha: currentSha };
    }
    return { status: "ready", branch: input.branch, baseSha, startSha: baseSha, created: true };
  }

  const checkout = await runCommand("git", ["checkout", input.branch], { cwd: input.cwd, timeoutMs: 30_000 });
  if (checkout.exitCode !== 0) {
    return { status: "blocked", reason: "branch_checkout_failed", instruction: checkout.stderr.trim(), baseSha };
  }
  const mergeBase = (await gitText(input.cwd, ["merge-base", input.branch, input.baseRef])).trim();
  if (mergeBase !== baseSha) {
    return { status: "blocked", reason: "branch_base_mismatch", instruction: `git rebase ${input.baseRef}`, baseSha, startSha: await resolveRef(input.cwd, "HEAD") };
  }
  return { status: "ready", branch: input.branch, baseSha, startSha: await resolveRef(input.cwd, "HEAD"), created: false };
}

async function branchExists(cwd: string, branch: string): Promise<boolean> {
  const result = await runCommand("git", ["rev-parse", "--verify", "--quiet", branch], { cwd, timeoutMs: 30_000 });
  return result.exitCode === 0;
}

async function gitText(cwd: string, args: string[]): Promise<string> {
  const result = await runCommand("git", args, { cwd, timeoutMs: 30_000 });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
}
