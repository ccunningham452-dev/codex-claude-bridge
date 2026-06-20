import type { DisputedFinding, Finding, FixResult, LoopStage, ReviewResult, Severity } from "../contracts/types.js";
import { matchesAnyPattern } from "../security/globs.js";

const SEVERITY_RANK: Record<Severity, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

export type FindingClassification = {
  activeFindings: Finding[];
  ignoredNewFindings: Finding[];
  newDisputes: DisputedFinding[];
  disputedFindings: DisputedFinding[];
};

export type EditScopeResult = {
  allowed: string[];
  outOfScope: string[];
};

export function classifySpecReviewFindings(input: {
  reviewResult: ReviewResult;
  priorFindings: Finding[];
  ignoredFindings?: Finding[];
  priorFixResults: FixResult[];
  disputedFindings: DisputedFinding[];
  round: number;
  newFindingThreshold: Severity;
}): FindingClassification {
  const disputed = [...input.disputedFindings];
  const activeFindings: Finding[] = [];
  const ignoredNewFindings: Finding[] = [];
  const newDisputes: DisputedFinding[] = [];

  for (const finding of input.reviewResult.findings) {
    if (matchesDispute(finding, disputed)) {
      continue;
    }

    const ignored = findMatchingFinding(finding, input.ignoredFindings ?? []);
    if (ignored && input.round > 1 && !meetsSeverityThreshold(finding.severity, input.newFindingThreshold)) {
      ignoredNewFindings.push(finding);
      continue;
    }

    const rejected = findRejectedFinding(finding, input.priorFixResults, input.priorFindings);
    if (rejected) {
      const dispute: DisputedFinding = {
        id: finding.id,
        finding,
        reason: rejected.reason,
        disputedRound: input.round,
      };
      disputed.push(dispute);
      newDisputes.push(dispute);
      continue;
    }

    if (isNewFinding(finding, input.priorFindings) && input.round > 1 && !meetsSeverityThreshold(finding.severity, input.newFindingThreshold)) {
      ignoredNewFindings.push(finding);
      continue;
    }

    activeFindings.push(finding);
  }

  return {
    activeFindings,
    ignoredNewFindings,
    newDisputes,
    disputedFindings: disputed,
  };
}

export function terminalSpecStage(input: {
  reviewStatus: ReviewResult["status"];
  activeFindingCount: number;
  disputedFindingCount: number;
  round: number;
  minReviews: number;
  maxReviews: number;
}): LoopStage | undefined {
  if (input.reviewStatus === "blocked") {
    return "blocked";
  }
  if (input.activeFindingCount > 0) {
    return input.round >= input.maxReviews ? "blocked" : undefined;
  }
  if (input.round < input.minReviews) {
    return undefined;
  }
  return input.disputedFindingCount > 0 ? "spec_clear_with_disputes" : "spec_clear";
}

export function shouldRunSpecFix(classification: Pick<FindingClassification, "activeFindings">): boolean {
  return classification.activeFindings.length > 0;
}

export function mergeUniqueFindings(existing: Finding[], additions: Finding[]): Finding[] {
  const merged = [...existing];
  for (const finding of additions) {
    if (!findMatchingFinding(finding, merged)) {
      merged.push(finding);
    }
  }
  return merged;
}

export function enforceAllowedEditPaths(changedPaths: string[], allowedPatterns: string[]): EditScopeResult {
  const allowed: string[] = [];
  const outOfScope: string[] = [];
  for (const changedPath of changedPaths) {
    if (matchesAnyPattern(changedPath, allowedPatterns)) {
      allowed.push(changedPath);
    } else {
      outOfScope.push(changedPath);
    }
  }
  return { allowed, outOfScope };
}

function findRejectedFinding(
  finding: Finding,
  priorFixResults: FixResult[],
  priorFindings: Finding[],
): { id: string; reason: string } | undefined {
  for (const fixResult of priorFixResults) {
    for (const rejected of fixResult.rejectedFindings) {
      if (rejected.id === finding.id) {
        return rejected;
      }
      const prior = priorFindings.find((priorFinding) => priorFinding.id === rejected.id);
      if (prior?.stableKey === finding.stableKey) {
        return rejected;
      }
    }
  }
  return undefined;
}

function matchesDispute(finding: Finding, disputes: DisputedFinding[]): boolean {
  return disputes.some((dispute) => dispute.id === finding.id || dispute.finding.stableKey === finding.stableKey);
}

function isNewFinding(finding: Finding, priorFindings: Finding[]): boolean {
  return !findMatchingFinding(finding, priorFindings);
}

function meetsSeverityThreshold(severity: Severity, threshold: Severity): boolean {
  return SEVERITY_RANK[severity] >= SEVERITY_RANK[threshold];
}

function findMatchingFinding(finding: Finding, findings: Finding[]): Finding | undefined {
  return findings.find((candidate) => candidate.id === finding.id || candidate.stableKey === finding.stableKey);
}
