import { readFile } from "node:fs/promises";
import path from "node:path";
import { stringFlag, type ParsedArgs } from "../args.js";
import type { DisputedFinding, LoopState } from "../contracts/types.js";
import { adjudicateDispute } from "../loop/pr-loop.js";
import { writeJson, writeLoopState } from "../reports/artifacts.js";

export async function runAdjudicate(args: ParsedArgs): Promise<number> {
  const cwd = path.resolve(stringFlag(args, "cwd", process.cwd()));
  const runRoot = path.resolve(cwd, stringFlag(args, "run"));
  const findingId = stringFlag(args, "finding");
  const ruling = parseRuling(stringFlag(args, "ruling"));
  const reason = stringFlag(args, "reason");
  const disputesPath = path.join(runRoot, "disputed-findings.json");
  const loopStatePath = path.join(runRoot, "loop-state.json");
  const disputes = await readJson<DisputedFinding[]>(disputesPath, []);
  const loopState = await readJson<LoopState>(loopStatePath);
  const result = adjudicateDispute({ disputes, findingId, ruling, reason });

  await writeJson(disputesPath, result.disputes);
  await writeJson(path.join(runRoot, "adjudication-result.json"), {
    schemaVersion: "bridge.adjudication_result.v1",
    findingId,
    ruling,
    reason,
    adjudicated: result.adjudicated,
    remainingDisputeIds: result.disputes.map((dispute) => dispute.id),
  });

  if (ruling === "accepted") {
    const blockedAt = isPrStage(loopState?.stage) ? "pr_fixing" : "spec_fixing";
    await writeLoopState(runRoot, {
      schemaVersion: "bridge.loop_state.v1",
      runId: loopState?.runId ?? path.basename(runRoot),
      stage: "blocked",
      blockedAt,
      reviewRound: loopState?.reviewRound ?? 0,
      maxReviewRounds: loopState?.maxReviewRounds ?? 0,
      lastReviewResultPath: loopState?.lastReviewResultPath,
      lastFixResultPath: loopState?.lastFixResultPath,
      disputedFindingIds: result.disputes.map((dispute) => dispute.id),
      blockedReason: "accepted_dispute_requires_fix",
    });
    console.error(JSON.stringify({ status: "blocked", runRoot, reason: "accepted_dispute_requires_fix" }, null, 2));
    return 3;
  }

  if (loopState && result.disputes.length === 0) {
    const stage = cleanStage(loopState.stage);
    await writeLoopState(runRoot, {
      ...loopState,
      stage,
      disputedFindingIds: [],
      blockedReason: undefined,
      blockedAt: undefined,
    });
  } else if (loopState) {
    await writeLoopState(runRoot, {
      ...loopState,
      disputedFindingIds: result.disputes.map((dispute) => dispute.id),
    });
  }
  console.log(JSON.stringify({ status: "adjudicated", runRoot, remainingDisputes: result.disputes.length }, null, 2));
  return 0;
}

function parseRuling(value: string): "accepted" | "dismissed" {
  if (value === "accepted" || value === "dismissed") {
    return value;
  }
  throw new Error("--ruling must be accepted or dismissed");
}

function isPrStage(stage: LoopState["stage"] | undefined): boolean {
  return stage === "pr_reviewing" || stage === "pr_fixing" || stage === "pr_clear_to_merge" || stage === "pr_clear_to_merge_with_disputes";
}

function cleanStage(stage: LoopState["stage"]): LoopState["stage"] {
  if (stage === "spec_clear_with_disputes") return "spec_clear";
  if (stage === "pr_clear_to_merge_with_disputes") return "pr_clear_to_merge";
  return stage;
}

async function readJson<T>(filePath: string, fallback?: T): Promise<T> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as T;
  } catch (error) {
    if (fallback !== undefined) return fallback;
    throw error;
  }
}
