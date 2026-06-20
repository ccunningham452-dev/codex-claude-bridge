import { appendFile, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BridgeConfig, GitContext, LoopState } from "../contracts/types.js";
import { runCommand } from "../process.js";

export type RunPaths = {
  artifactRoot: string;
  lockPath: string;
  runRoot: string;
  roundRoot: string;
  verificationRoot: string;
  artifactIgnore: ArtifactIgnoreResult;
};

export type ArtifactIgnoreResult =
  | { status: "already_ignored"; pattern: string; probePath: string }
  | { status: "added_to_git_info_exclude"; pattern: string; probePath: string; excludePath: string }
  | { status: "skipped"; reason: string };

export async function createRun(input: {
  cwd: string;
  config: BridgeConfig;
  taskSummary: string;
  round: number;
}): Promise<RunPaths> {
  const artifactIgnore = await ensureArtifactRootIgnored(input.cwd, input.config.artifactRoot);
  const artifactRoot = path.resolve(input.cwd, input.config.artifactRoot);
  const runId = makeRunId(input.taskSummary);
  const runRoot = path.join(artifactRoot, "runs", runId);
  const roundRoot = path.join(runRoot, "rounds", String(input.round));
  const verificationRoot = path.join(runRoot, "verification");

  await mkdir(roundRoot, { recursive: true });
  await mkdir(verificationRoot, { recursive: true });
  await writeJson(path.join(runRoot, "artifact-ignore.json"), artifactIgnore);

  return {
    artifactRoot,
    lockPath: path.join(artifactRoot, "lock"),
    runRoot,
    roundRoot,
    verificationRoot,
    artifactIgnore,
  };
}

export async function acquireLock(paths: RunPaths): Promise<void> {
  await mkdir(paths.artifactRoot, { recursive: true });
  const payload = JSON.stringify(
    {
      runRoot: paths.runRoot,
      pid: process.pid,
      createdAt: new Date().toISOString(),
    },
    null,
    2,
  );
  const handle = await open(paths.lockPath, "wx").catch(async (error: unknown) => {
    if (isAlreadyExists(error)) {
      const existing = await readFile(paths.lockPath, "utf8").catch(() => "unreadable lock");
      throw new Error(`Another bridge run holds ${paths.lockPath}: ${existing}`);
    }
    throw error;
  });
  try {
    await handle.writeFile(payload);
  } finally {
    await handle.close();
  }
  await writeText(path.join(paths.runRoot, "lock-copy.json"), payload);
}

export async function releaseLock(paths: RunPaths): Promise<void> {
  await rm(paths.lockPath, { force: true });
}

export async function writeInitialGitArtifacts(runRoot: string, git: GitContext): Promise<void> {
  await writeText(path.join(runRoot, "initial-git-status.txt"), git.gitStatus);
  await writeJson(path.join(runRoot, "initial-changed-files.json"), git.changedFiles);
  await writeText(path.join(runRoot, "initial-diff.patch"), git.diff);
}

export async function writeLoopState(runRoot: string, state: LoopState): Promise<void> {
  await writeJson(path.join(runRoot, "loop-state.json"), state);
}

export async function snapshotConfig(runRoot: string, config: BridgeConfig): Promise<void> {
  await writeJson(path.join(runRoot, "bridge.config.snapshot.json"), config);
}

export async function copyArtifactToRound(sourcePath: string, roundRoot: string, transform: (value: string) => string = (value) => value): Promise<string> {
  const content = await readFile(sourcePath, "utf8");
  const target = path.join(roundRoot, "artifact-snapshot.md");
  await writeText(target, transform(content));
  return target;
}

export async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export async function writeText(filePath: string, value: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, value, "utf8");
}

function makeRunId(taskSummary: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "").replace("T", "T").replace("Z", "Z");
  const slug =
    taskSummary
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 64) || "run";
  return `${stamp}-${slug}`;
}

async function ensureArtifactRootIgnored(cwd: string, artifactRoot: string): Promise<ArtifactIgnoreResult> {
  const pattern = normaliseArtifactRootPattern(artifactRoot);
  if (!pattern) {
    return { status: "skipped", reason: "artifact root must be a relative path inside the repo" };
  }
  const inside = await runCommand("git", ["rev-parse", "--is-inside-work-tree"], { cwd, timeoutMs: 10_000 });
  if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
    return { status: "skipped", reason: "not_a_git_repo" };
  }

  const probePath = `${pattern}__bridge_ignore_probe__`;
  const ignored = await runCommand("git", ["check-ignore", "-q", probePath], { cwd, timeoutMs: 10_000 });
  if (ignored.exitCode === 0) {
    return { status: "already_ignored", pattern, probePath };
  }

  const excludePathResult = await runCommand("git", ["rev-parse", "--git-path", "info/exclude"], { cwd, timeoutMs: 10_000 });
  if (excludePathResult.exitCode !== 0) {
    return { status: "skipped", reason: "git_exclude_path_unavailable" };
  }
  const excludePath = path.resolve(cwd, excludePathResult.stdout.trim());
  await mkdir(path.dirname(excludePath), { recursive: true });
  const existing = await readFile(excludePath, "utf8").catch(() => "");
  const entry = pattern.endsWith("/") ? pattern : `${pattern}/`;
  if (!existing.split(/\r?\n/).some((line) => line.trim() === entry)) {
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    await appendFile(excludePath, `${prefix}\n# codex-claude-bridge artifacts\n${entry}\n`, "utf8");
  }
  return { status: "added_to_git_info_exclude", pattern: entry, probePath, excludePath };
}

function normaliseArtifactRootPattern(artifactRoot: string): string | undefined {
  if (path.isAbsolute(artifactRoot)) return undefined;
  const normalised = artifactRoot.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!normalised || normalised === "." || normalised.startsWith("../") || normalised.includes("/../")) {
    return undefined;
  }
  return `${normalised}/`;
}

function isAlreadyExists(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}
