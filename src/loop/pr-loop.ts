import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { DisputedFinding, Finding, FixResult, LoopStage, ReviewResult, Severity } from "../contracts/types.js";
import { classifySpecReviewFindings, mergeUniqueFindings, type FindingClassification } from "./spec-loop.js";

export type PriorPrRunDiscovery =
  | { status: "none" }
  | { status: "single"; runRoot: string }
  | { status: "ambiguous"; candidates: string[] };

export type PrConvergenceState = {
  priorFindings: Finding[];
  ignoredFindings: Finding[];
  priorFixResults: FixResult[];
  disputedFindings: DisputedFinding[];
  lastReviewRound: number;
  consecutiveVerificationFailures: number;
  priorRunPath?: string;
};

export function classifyPrReviewFindings(input: {
  reviewResult: ReviewResult;
  priorFindings: Finding[];
  ignoredFindings?: Finding[];
  priorFixResults: FixResult[];
  disputedFindings: DisputedFinding[];
  round: number;
  newFindingThreshold: Severity;
}): FindingClassification {
  return classifySpecReviewFindings(input);
}

export function terminalPrStage(input: {
  reviewStatus: ReviewResult["status"];
  activeFindingCount: number;
  disputedFindingCount: number;
  ciStatus: "passed" | "failed" | "pending" | "unknown";
  allowUnknownCi: boolean;
}): LoopStage | "blocked_ci_unknown" | "blocked_ci_pending" | "blocked_ci_failed" | undefined {
  if (input.reviewStatus === "blocked") return "blocked";
  if (input.activeFindingCount > 0) return undefined;
  if (input.reviewStatus !== "clear_to_merge") return undefined;
  if (input.ciStatus === "failed") return "blocked_ci_failed";
  if (input.ciStatus === "pending") return "blocked_ci_pending";
  if (input.ciStatus === "unknown" && !input.allowUnknownCi) return "blocked_ci_unknown";
  return input.disputedFindingCount > 0 ? "pr_clear_to_merge_with_disputes" : "pr_clear_to_merge";
}

export async function discoverPriorPrRun(input: {
  cwd: string;
  artifactRoot: string;
  repo?: string;
  prNumber: number;
  excludeRunRoot?: string;
}): Promise<PriorPrRunDiscovery> {
  const runsRoot = path.resolve(input.cwd, input.artifactRoot, "runs");
  const entries = await readdir(runsRoot, { withFileTypes: true }).catch(() => []);
  const candidates: Array<{ runRoot: string; createdAt: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const runRoot = path.join(runsRoot, entry.name);
    if (input.excludeRunRoot && path.resolve(runRoot) === path.resolve(input.excludeRunRoot)) continue;
    const metadata = await readJson(path.join(runRoot, "metadata.json"));
    if (!metadata) continue;
    if (metadata.command !== "pr-loop" && metadata.command !== "pr-review") continue;
    const pr = metadata.pr as Record<string, unknown> | undefined;
    if (Number(pr?.number) !== input.prNumber) continue;
    if (input.repo && typeof pr?.repo === "string" && pr.repo !== input.repo) continue;
    candidates.push({ runRoot, createdAt: String(metadata.createdAt ?? entry.name) });
  }
  candidates.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  if (candidates.length === 0) return { status: "none" };
  if (candidates.length > 1 && candidates[0].createdAt === candidates[1].createdAt) {
    return { status: "ambiguous", candidates: candidates.filter((candidate) => candidate.createdAt === candidates[0].createdAt).map((candidate) => candidate.runRoot) };
  }
  return { status: "single", runRoot: candidates[0].runRoot };
}

export async function loadPrConvergenceState(runRoot: string): Promise<PrConvergenceState> {
  const metadata = await readJson(path.join(runRoot, "metadata.json"));
  const convergenceArtifact = await readJson(path.join(runRoot, "convergence.json"));
  const ignoredFindings = await readJsonArray<Finding>(path.join(runRoot, "ignored-findings.json"));
  const disputedFindings = await readJsonArray<DisputedFinding>(path.join(runRoot, "disputed-findings.json"));
  const priorFindings = await readJsonArray<Finding>(path.join(runRoot, "prior-findings.json"));
  const priorFixResults = await readFixResults(runRoot);
  const loopState = await readJson(path.join(runRoot, "loop-state.json"));
  const convergence = (metadata?.convergence as Record<string, unknown> | undefined) ?? convergenceArtifact;
  return {
    priorFindings,
    ignoredFindings,
    priorFixResults,
    disputedFindings,
    lastReviewRound: Number(loopState?.reviewRound ?? convergence?.lastReviewRound ?? 0),
    consecutiveVerificationFailures: Number(convergence?.consecutiveVerificationFailures ?? 0),
    priorRunPath: runRoot,
  };
}

export function emptyPrConvergenceState(): PrConvergenceState {
  return {
    priorFindings: [],
    ignoredFindings: [],
    priorFixResults: [],
    disputedFindings: [],
    lastReviewRound: 0,
    consecutiveVerificationFailures: 0,
  };
}

export function mergePriorFindings(existing: Finding[], additions: Finding[]): Finding[] {
  return mergeUniqueFindings(existing, additions);
}

export function adjudicateDispute(input: {
  disputes: DisputedFinding[];
  findingId: string;
  ruling: "accepted" | "dismissed";
  reason: string;
  decidedAt?: string;
}): { disputes: DisputedFinding[]; adjudicated: DisputedFinding } {
  const index = input.disputes.findIndex((dispute) => dispute.id === input.findingId);
  if (index === -1) {
    throw new Error(`Finding ${input.findingId} is not parked as a dispute`);
  }
  const adjudicated: DisputedFinding = {
    ...input.disputes[index],
    ruling: {
      decidedBy: "chris",
      decision: input.ruling,
      reason: input.reason,
      decidedAt: input.decidedAt ?? new Date().toISOString(),
    },
  };
  if (input.ruling === "dismissed") {
    return {
      adjudicated,
      disputes: input.disputes.filter((_, disputeIndex) => disputeIndex !== index),
    };
  }
  const disputes = [...input.disputes];
  disputes[index] = adjudicated;
  return { adjudicated, disputes };
}

async function readFixResults(runRoot: string): Promise<FixResult[]> {
  const roundsRoot = path.join(runRoot, "rounds");
  const entries = await readdir(roundsRoot, { withFileTypes: true }).catch(() => []);
  const results: FixResult[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const result = await readJson(path.join(roundsRoot, entry.name, "fix-result.json"));
    if (result?.schemaVersion === "bridge.fix_result.v1") {
      results.push(result as FixResult);
    }
  }
  results.sort((left, right) => (left.round ?? 0) - (right.round ?? 0));
  return results;
}

async function readJsonArray<T>(filePath: string): Promise<T[]> {
  const parsed = await readJsonAny(filePath);
  return Array.isArray(parsed) ? (parsed as T[]) : [];
}

async function readJson(filePath: string): Promise<Record<string, unknown> | undefined> {
  const parsed = await readJsonAny(filePath);
  return isObject(parsed) ? parsed : undefined;
}

async function readJsonAny(filePath: string): Promise<Record<string, unknown> | unknown[] | undefined> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown> | unknown[];
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
