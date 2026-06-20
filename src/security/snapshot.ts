import { access, lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BridgeConfig } from "../contracts/types.js";
import { redactText } from "./redact.js";
import { matchesAnyPattern, toPosixPath } from "./globs.js";

const ALWAYS_EXCLUDE = [".git/**", ".automation/**", ".claude/**", "node_modules/**"];
const DIRECTORY_SENTINEL = "__bridge_directory_sentinel__";
const MAX_SNAPSHOT_FILES = 5_000;
const MAX_SNAPSHOT_BYTES = 50_000_000;
const MAX_TEXT_FILE_BYTES = 1_000_000;
const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".pdf",
  ".zip",
  ".gz",
  ".tar",
  ".ico",
  ".webp",
  ".woff",
  ".woff2",
]);

export type SanitisedSnapshot = {
  snapshotRoot: string;
  artifactPath?: string;
  copiedFiles: string[];
  skippedFiles: Array<{ path: string; reason: string }>;
  explicitArtifacts: Array<{ path: string; reason: string }>;
  summary: { copiedFileCount: number; copiedBytes: number; skippedFileCount: number };
};

type SnapshotState = {
  copiedFiles: string[];
  skippedFiles: Array<{ path: string; reason: string }>;
  explicitArtifacts: Array<{ path: string; reason: string }>;
  copiedBytes: number;
};

export async function createSanitisedSnapshot(input: {
  sourceRoot: string;
  runRoot: string;
  artifactPath?: string;
  config: BridgeConfig;
}): Promise<SanitisedSnapshot> {
  const snapshotRoot = path.join(input.runRoot, "sanitised-snapshot");
  const state: SnapshotState = {
    copiedFiles: [],
    skippedFiles: [],
    explicitArtifacts: [],
    copiedBytes: 0,
  };
  await mkdir(snapshotRoot, { recursive: true });

  const patterns = [...ALWAYS_EXCLUDE, ...input.config.diff.exclude, ...input.config.redaction.denyReadPatterns];
  await copyTree({
    sourceRoot: input.sourceRoot,
    current: input.sourceRoot,
    targetRoot: snapshotRoot,
    patterns,
    state,
  });

  await writeBridgeClaudeSettings(snapshotRoot);

  let artifactPath: string | undefined;
  if (input.artifactPath) {
    artifactPath = await copyArtifactIntoSnapshot({
      sourceRoot: input.sourceRoot,
      snapshotRoot,
      artifactPath: input.artifactPath,
      patterns,
      state,
    });
  }

  const summary = {
    copiedFileCount: state.copiedFiles.length,
    copiedBytes: state.copiedBytes,
    skippedFileCount: state.skippedFiles.length,
  };

  await writeFile(
    path.join(input.runRoot, "sanitised-snapshot-manifest.json"),
    `${JSON.stringify(
      {
        snapshotRoot,
        artifactPath,
        copiedFiles: state.copiedFiles,
        skippedFiles: state.skippedFiles,
        explicitArtifacts: state.explicitArtifacts,
        summary,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  return {
    snapshotRoot,
    artifactPath,
    copiedFiles: state.copiedFiles,
    skippedFiles: state.skippedFiles,
    explicitArtifacts: state.explicitArtifacts,
    summary,
  };
}

export function renderSnapshotExclusionSummary(skippedFiles: Array<{ path: string; reason: string }>, limit = 80): string {
  if (skippedFiles.length === 0) {
    return "- none";
  }
  const visible = skippedFiles
    .slice(0, limit)
    .map((file) => `- ${file.reason}: ${file.path}`)
    .join("\n");
  const remaining = skippedFiles.length > limit ? `\n- ... ${skippedFiles.length - limit} more omitted; inspect sanitised-snapshot-manifest.json` : "";
  return `${visible}${remaining}`;
}

async function copyTree(input: {
  sourceRoot: string;
  current: string;
  targetRoot: string;
  patterns: string[];
  state: SnapshotState;
}): Promise<void> {
  const entries = await readdir(input.current, { withFileTypes: true });
  for (const entry of entries) {
    const sourcePath = path.join(input.current, entry.name);
    const relativePath = toPosixPath(path.relative(input.sourceRoot, sourcePath));
    if (!relativePath) continue;

    if (matchesAnyPattern(relativePath, input.patterns)) {
      input.state.skippedFiles.push({ path: relativePath, reason: "excluded" });
      continue;
    }

    if (entry.isSymbolicLink()) {
      input.state.skippedFiles.push({ path: relativePath, reason: "symlink" });
      continue;
    }

    if (entry.isDirectory()) {
      if (matchesAnyPattern(`${relativePath}/${DIRECTORY_SENTINEL}`, input.patterns)) {
        input.state.skippedFiles.push({ path: relativePath, reason: "excluded-directory" });
        continue;
      }
      await copyTree({ ...input, current: sourcePath });
      continue;
    }

    if (!entry.isFile()) {
      input.state.skippedFiles.push({ path: relativePath, reason: "not-file" });
      continue;
    }

    const targetPath = path.join(input.targetRoot, relativePath);
    await copyFileRedacted(sourcePath, targetPath, relativePath, input.state);
  }
}

async function copyArtifactIntoSnapshot(input: {
  sourceRoot: string;
  snapshotRoot: string;
  artifactPath: string;
  patterns: string[];
  state: SnapshotState;
}): Promise<string> {
  const relative = path.relative(input.sourceRoot, input.artifactPath);
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) {
    const manifestPath = toPosixPath(relative);
    const snapshotArtifactPath = path.join(input.snapshotRoot, relative);
    if (await fileExists(snapshotArtifactPath)) {
      return snapshotArtifactPath;
    }
    if (matchesAnyPattern(manifestPath, input.patterns)) {
      input.state.explicitArtifacts.push({ path: manifestPath, reason: "explicit-artifact-override" });
    }
    await copyExplicitArtifact(input.artifactPath, snapshotArtifactPath, manifestPath, input.state);
    return snapshotArtifactPath;
  }

  const artifactTarget = path.join(input.snapshotRoot, "bridge-artifact.md");
  input.state.explicitArtifacts.push({ path: "bridge-artifact.md", reason: "external-artifact" });
  await copyExplicitArtifact(input.artifactPath, artifactTarget, "bridge-artifact.md", input.state);
  return artifactTarget;
}

async function copyExplicitArtifact(sourcePath: string, targetPath: string, manifestPath: string, state: SnapshotState): Promise<void> {
  const content = await readTextSnapshotFile(sourcePath, manifestPath, "explicit artifact");
  if (content === undefined) {
    throw new Error(`Explicit artifact ${manifestPath} could not be copied`);
  }
  await mkdir(path.dirname(targetPath), { recursive: true });
  const redacted = redactText(content);
  recordCopiedFile(manifestPath, redacted, state);
  await writeFile(targetPath, redacted, "utf8");
}

async function copyFileRedacted(
  sourcePath: string,
  targetPath: string,
  relativePath: string,
  state: SnapshotState,
): Promise<void> {
  const content = await readTextSnapshotFile(sourcePath, relativePath, "snapshot file", state.skippedFiles);
  if (content === undefined) {
    return;
  }

  await mkdir(path.dirname(targetPath), { recursive: true });
  const redacted = redactText(content);
  recordCopiedFile(relativePath, redacted, state);
  await writeFile(targetPath, redacted, "utf8");
}

async function readTextSnapshotFile(
  sourcePath: string,
  manifestPath: string,
  label: string,
  skippedFiles?: Array<{ path: string; reason: string }>,
): Promise<string | undefined> {
  const stat = await lstat(sourcePath);
  if (stat.size > MAX_TEXT_FILE_BYTES) {
    if (skippedFiles) {
      skippedFiles.push({ path: manifestPath, reason: "too-large" });
      return undefined;
    }
    throw new Error(`${label} ${manifestPath} exceeds ${MAX_TEXT_FILE_BYTES} bytes`);
  }

  if (BINARY_EXTENSIONS.has(path.extname(sourcePath).toLowerCase())) {
    if (skippedFiles) {
      skippedFiles.push({ path: manifestPath, reason: "binary" });
      return undefined;
    }
    throw new Error(`${label} ${manifestPath} appears to be binary`);
  }

  const buffer = await readFile(sourcePath);
  if (buffer.includes(0)) {
    if (skippedFiles) {
      skippedFiles.push({ path: manifestPath, reason: "binary" });
      return undefined;
    }
    throw new Error(`${label} ${manifestPath} appears to be binary`);
  }

  return buffer.toString("utf8");
}

function recordCopiedFile(relativePath: string, content: string, state: SnapshotState): void {
  const byteLength = Buffer.byteLength(content, "utf8");
  const nextFileCount = state.copiedFiles.length + 1;
  const nextBytes = state.copiedBytes + byteLength;
  if (nextFileCount > MAX_SNAPSHOT_FILES || nextBytes > MAX_SNAPSHOT_BYTES) {
    throw new Error(`Sanitised snapshot budget exceeded (${nextFileCount} files, ${nextBytes} bytes)`);
  }
  state.copiedFiles.push(relativePath);
  state.copiedBytes = nextBytes;
}

async function writeBridgeClaudeSettings(snapshotRoot: string): Promise<void> {
  const settingsPath = path.join(snapshotRoot, ".claude", "settings.json");
  await mkdir(path.dirname(settingsPath), { recursive: true });
  await writeFile(settingsPath, `${JSON.stringify({}, null, 2)}\n`, "utf8");
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}
