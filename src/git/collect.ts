import { createHash } from "node:crypto";
import type { GitContext, ReviewRequest } from "../contracts/types.js";
import { runCommand } from "../process.js";

export async function collectGitContext(input: {
  cwd: string;
  baseRef: string;
  headRef: string;
  maxDiffBytes: number;
  includeLargeDiff?: boolean;
}): Promise<GitContext> {
  const isRepo = await isGitRepo(input.cwd);
  if (!isRepo) {
    return {
      isGitRepo: false,
      branch: "not-a-git-repo",
      gitHeadSha: "not-a-git-repo",
      gitStatus: "",
      gitStatusHash: hashText(""),
      changedFiles: [],
      diff: "",
    };
  }

  const [branch, headSha, status, diffNameStatus, diff] = await Promise.all([
    gitText(input.cwd, ["branch", "--show-current"]),
    gitText(input.cwd, ["rev-parse", "HEAD"]),
    gitText(input.cwd, ["status", "--porcelain"]),
    gitText(input.cwd, ["diff", "--name-status", "-z", `${input.baseRef}...${input.headRef}`]),
    gitText(input.cwd, ["diff", "--no-ext-diff", `${input.baseRef}...${input.headRef}`]),
  ]);

  const cappedDiff = input.includeLargeDiff ? diff : capUtf8Bytes(diff, input.maxDiffBytes);

  return {
    isGitRepo: true,
    branch: branch.trim() || "detached",
    gitHeadSha: headSha.trim(),
    gitStatus: status,
    gitStatusHash: hashText(status),
    changedFiles: parseNameStatusZ(diffNameStatus),
    diff: cappedDiff,
  };
}

async function isGitRepo(cwd: string): Promise<boolean> {
  const result = await runCommand("git", ["rev-parse", "--is-inside-work-tree"], { cwd, timeoutMs: 10_000 });
  return result.exitCode === 0 && result.stdout.trim() === "true";
}

async function gitText(cwd: string, args: string[]): Promise<string> {
  const result = await runCommand("git", args, { cwd, timeoutMs: 30_000 });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

export function parseNameStatusZ(input: string): ReviewRequest["changedFiles"] {
  const tokens = input.split("\0").filter(Boolean);
  const files: ReviewRequest["changedFiles"] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const statusRaw = tokens[index] ?? "M";
    if (statusRaw.startsWith("R")) {
      const _oldPath = tokens[index + 1];
      const newPath = tokens[index + 2];
      if (newPath) {
        files.push({ path: newPath, status: "renamed" });
      }
      index += 2;
      continue;
    }
    const filePath = tokens[index + 1];
    if (filePath) {
      files.push({ path: filePath, status: mapGitStatus(statusRaw) });
    }
    index += 1;
  }
  return files;
}

function mapGitStatus(status: string): "added" | "modified" | "deleted" | "renamed" {
  if (status.startsWith("A")) return "added";
  if (status.startsWith("D")) return "deleted";
  if (status.startsWith("R")) return "renamed";
  return "modified";
}

function hashText(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function capUtf8Bytes(input: string, maxBytes: number): string {
  const buffer = Buffer.from(input, "utf8");
  if (buffer.byteLength <= maxBytes) {
    return input;
  }
  return `${buffer.subarray(0, maxBytes).toString("utf8")}\n\n[bridge: diff truncated at ${maxBytes} bytes]\n`;
}
