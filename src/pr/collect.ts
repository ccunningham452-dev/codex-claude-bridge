import path from "node:path";
import type { BridgeConfig, CiStatus, PrMetadata, ReviewRequest } from "../contracts/types.js";
import { runCommand } from "../process.js";
import { writeJson, writeText } from "../reports/artifacts.js";
import { redactText } from "../security/redact.js";
import { mapGhChecksToCiStatus } from "./ci.js";

export type PrCollection = {
  metadata: PrMetadata;
  rawDiff: string;
  redactedDiff: string;
  changedFiles: ReviewRequest["changedFiles"];
  ciStatus: CiStatus;
  warnings: string[];
};

export async function collectPr(input: {
  cwd: string;
  pr: string;
  repo?: string;
  prRoot: string;
  config: BridgeConfig;
}): Promise<PrCollection> {
  const repoArgs = input.repo ? ["--repo", input.repo] : [];
  const view = await ghJson(input.cwd, ["pr", "view", input.pr, "--json", "number,title,body,state,isDraft,url,baseRefName,baseRefOid,headRefName,headRefOid,headRepositoryOwner,headRepository,commits,files", ...repoArgs]);
  const metadata = parsePrMetadata(view, input.repo);
  const warnings = validatePrMetadata(metadata);
  if (warnings.some((warning) => warning.startsWith("missing critical"))) {
    await writeJson(path.join(input.prRoot, "gh-field-warnings.json"), warnings);
    throw new Error(warningToBlockedReason(warnings.find((warning) => warning.startsWith("missing critical")) ?? "missing critical pr identity"));
  }

  let diff: string;
  try {
    diff = await ghText(input.cwd, ["pr", "diff", input.pr, "--patch", ...repoArgs]);
  } catch (error) {
    warnings.push(`pr_diff_fell_back_to_local_git_diff: ${error instanceof Error ? error.message : String(error)}`);
    diff = await localPrDiff(input.cwd, metadata);
  }
  const checks = await ghJson(input.cwd, ["pr", "checks", input.pr, "--json", "name,state,conclusion,startedAt,completedAt,link,bucket", ...repoArgs]).catch(() => []);
  const ciStatus = mapGhChecksToCiStatus({ checks, headSha: metadata.headRefOid });
  const redactedDiff = redactText(diff);
  const changedFiles = parsePrFiles(view);
  const nameStatus = renderNameStatus(changedFiles);

  await writeJson(path.join(input.prRoot, "pr-view.json"), view);
  await writeText(path.join(input.prRoot, "pr-diff.raw.patch"), diff);
  await writeText(path.join(input.prRoot, "pr-diff.redacted.patch"), redactedDiff);
  await writeText(path.join(input.prRoot, "pr-name-status.txt"), nameStatus);
  await writeJson(path.join(input.prRoot, "pr-checks.json"), Array.isArray(checks) ? checks : []);
  await writeJson(path.join(input.prRoot, "pr-ci-status.json"), ciStatus);
  await writeJson(path.join(input.prRoot, "gh-field-warnings.json"), warnings);

  return { metadata, rawDiff: diff, redactedDiff, changedFiles, ciStatus, warnings };
}

export function parsePrMetadata(value: unknown, repo?: string): PrMetadata {
  const object = expectObject(value);
  return {
    number: typeof object.number === "number" ? object.number : Number(object.number ?? 0),
    title: typeof object.title === "string" ? object.title : "",
    body: typeof object.body === "string" ? object.body : "",
    state: typeof object.state === "string" ? object.state : "",
    isDraft: Boolean(object.isDraft),
    url: typeof object.url === "string" ? object.url : "",
    baseRefName: typeof object.baseRefName === "string" ? object.baseRefName : "",
    baseRefOid: typeof object.baseRefOid === "string" ? object.baseRefOid : undefined,
    headRefName: typeof object.headRefName === "string" ? object.headRefName : "",
    headRefOid: typeof object.headRefOid === "string" ? object.headRefOid : "",
    repo,
  };
}

export function validatePrMetadata(metadata: PrMetadata): string[] {
  const warnings: string[] = [];
  if (!metadata.headRefOid) warnings.push("missing critical headRefOid");
  if (!metadata.headRefName) warnings.push("missing critical headRefName");
  if (!metadata.baseRefName) warnings.push("missing critical baseRefName");
  if (!metadata.baseRefOid) warnings.push("missing non-critical baseRefOid");
  if (!metadata.url) warnings.push("missing non-critical url");
  return warnings;
}

export function warningToBlockedReason(warning: string): string {
  if (warning.includes("headRefOid")) return "pr_head_sha_unavailable";
  if (warning.includes("headRefName")) return "pr_head_ref_unavailable";
  if (warning.includes("baseRefName")) return "pr_base_ref_unavailable";
  return "pr_metadata_unavailable";
}

function parsePrFiles(value: unknown): ReviewRequest["changedFiles"] {
  const object = expectObject(value);
  const files = Array.isArray(object.files) ? object.files : [];
  return files
    .map((file): ReviewRequest["changedFiles"][number] | undefined => {
      if (typeof file !== "object" || file === null || Array.isArray(file)) return undefined;
      const entry = file as Record<string, unknown>;
      const filePath = typeof entry.path === "string" ? entry.path : undefined;
      if (!filePath) return undefined;
      return { path: filePath, status: mapChangeType(typeof entry.changeType === "string" ? entry.changeType : undefined) };
    })
    .filter((file): file is ReviewRequest["changedFiles"][number] => file !== undefined);
}

function mapChangeType(changeType: string | undefined): ReviewRequest["changedFiles"][number]["status"] {
  const normalised = (changeType ?? "").toUpperCase();
  if (normalised === "ADDED") return "added";
  if (normalised === "DELETED") return "deleted";
  if (normalised === "RENAMED") return "renamed";
  return "modified";
}

function renderNameStatus(files: ReviewRequest["changedFiles"]): string {
  return files.map((file) => `${statusLetter(file.status)}\t${file.path}`).join("\n") + (files.length > 0 ? "\n" : "");
}

function statusLetter(status: ReviewRequest["changedFiles"][number]["status"]): string {
  if (status === "added") return "A";
  if (status === "deleted") return "D";
  if (status === "renamed") return "R";
  return "M";
}

async function ghJson(cwd: string, args: string[]): Promise<unknown> {
  const result = await runCommand("gh", args, { cwd, timeoutMs: 120_000 });
  if (result.exitCode !== 0) {
    throw new Error(`gh ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return JSON.parse(result.stdout || "null") as unknown;
}

async function ghText(cwd: string, args: string[]): Promise<string> {
  const result = await runCommand("gh", args, { cwd, timeoutMs: 120_000 });
  if (result.exitCode !== 0) {
    throw new Error(`gh ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

async function localPrDiff(cwd: string, metadata: PrMetadata): Promise<string> {
  const baseRef = metadata.baseRefOid || `origin/${metadata.baseRefName}`;
  const headRef = metadata.headRefOid || `origin/${metadata.headRefName}`;
  const result = await runCommand("git", ["diff", "--no-ext-diff", `${baseRef}...${headRef}`], { cwd, timeoutMs: 120_000 });
  if (result.exitCode !== 0) {
    throw new Error(`git diff --no-ext-diff ${baseRef}...${headRef} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function expectObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected object");
  }
  return value as Record<string, unknown>;
}
