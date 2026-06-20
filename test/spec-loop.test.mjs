import assert from "node:assert/strict";
import { test } from "node:test";
import { makeStableKey } from "../dist/contracts/validators.js";
import { parseCodexFixResultContent, parseFailedFixResult } from "../dist/loop/fix-result.js";
import {
  classifySpecReviewFindings,
  enforceAllowedEditPaths,
  mergeUniqueFindings,
  shouldRunSpecFix,
  terminalSpecStage,
} from "../dist/loop/spec-loop.js";

function finding(id, severity = "medium", title = id, file = "spec.md") {
  return {
    id,
    stableKey: makeStableKey(file, title),
    severity,
    file,
    title,
    evidence: "evidence",
    recommendation: "recommendation",
    requiresCodexFix: true,
    firstSeenRound: 1,
  };
}

function reviewResult(findings, status = "findings") {
  return {
    schemaVersion: "bridge.review_result.v1",
    status,
    summary: "summary",
    findings,
    resolvedFindingIds: [],
    reRaisedFindingIds: [],
    acceptedRejectionIds: [],
    disputedFindingIds: [],
    testGaps: [],
  };
}

test("re-raised rejected finding is parked as a dispute", () => {
  const prior = finding("F1", "medium", "Missing scope");
  const reraised = { ...finding("F-new", "medium", "Missing scope"), firstSeenRound: 2 };
  const classified = classifySpecReviewFindings({
    reviewResult: reviewResult([reraised]),
    priorFindings: [prior],
    priorFixResults: [
      {
        schemaVersion: "bridge.fix_result.v1",
        status: "partial",
        acceptedFindings: [],
        rejectedFindings: [{ id: "F1", reason: "not applicable" }],
        changedFiles: [],
        verification: [],
        finalMessagePath: "codex-final.md",
      },
    ],
    disputedFindings: [],
    round: 2,
    newFindingThreshold: "medium",
  });

  assert.equal(classified.activeFindings.length, 0);
  assert.equal(classified.newDisputes.length, 1);
  assert.equal(classified.newDisputes[0].reason, "not applicable");
});

test("low-severity new findings after round one are ignored when threshold is medium", () => {
  const classified = classifySpecReviewFindings({
    reviewResult: reviewResult([finding("L1", "low")]),
    priorFindings: [finding("M1", "medium")],
    priorFixResults: [],
    disputedFindings: [],
    round: 2,
    newFindingThreshold: "medium",
  });

  assert.equal(classified.activeFindings.length, 0);
  assert.equal(classified.ignoredNewFindings.length, 1);
});

test("ignored low finding re-raised later stays ignored", () => {
  const ignored = finding("L1", "low", "Tiny copy nit");
  const reraised = { ...finding("L2", "low", "Tiny copy nit"), firstSeenRound: 3 };
  const classified = classifySpecReviewFindings({
    reviewResult: reviewResult([reraised]),
    priorFindings: [],
    ignoredFindings: [ignored],
    priorFixResults: [],
    disputedFindings: [],
    round: 3,
    newFindingThreshold: "medium",
  });

  assert.equal(classified.activeFindings.length, 0);
  assert.equal(classified.ignoredNewFindings.length, 1);
});

test("fix phase is skipped when classification has no active findings", () => {
  assert.equal(shouldRunSpecFix({ activeFindings: [] }), false);
  assert.equal(shouldRunSpecFix({ activeFindings: [finding("F1")] }), true);
});

test("prior findings are deduped by id or stable key", () => {
  const first = finding("F1", "medium", "Missing acceptance criteria");
  const reid = finding("F2", "medium", "Missing acceptance criteria");
  const merged = mergeUniqueFindings([first], [reid, finding("F3", "medium", "Other gap")]);

  assert.equal(merged.length, 2);
  assert.deepEqual(
    merged.map((item) => item.id),
    ["F1", "F3"],
  );
});

test("invalid codex fix output becomes partial parse-failed result", () => {
  const result = parseFailedFixResult({
    error: new Error("not json"),
    round: 2,
    finalMessagePath: "codex-final.md",
    changedFiles: ["Planning/spec.md"],
  });

  assert.equal(result.status, "partial");
  assert.equal(result.parseFailed, true);
  assert.deepEqual(result.acceptedFindings, []);
});

test("valid codex fix output preserves rejection audit fields", () => {
  const result = parseCodexFixResultContent({
    raw: JSON.stringify({
      schemaVersion: "bridge.fix_result.v1",
      status: "partial",
      acceptedFindings: ["F1"],
      rejectedFindings: [{ id: "F2", reason: "not applicable" }],
      changedFiles: ["Planning/spec.md"],
      verification: [],
      finalMessagePath: "codex-final.md",
    }),
    round: 2,
    finalMessagePath: "codex-final.md",
    fallbackChangedFiles: [],
  });

  assert.equal(result.round, 2);
  assert.equal(result.status, "partial");
  assert.deepEqual(result.rejectedFindings, [{ id: "F2", reason: "not applicable" }]);
});

test("terminal stage respects minimum reviews and disputes", () => {
  assert.equal(
    terminalSpecStage({
      reviewStatus: "clear",
      activeFindingCount: 0,
      disputedFindingCount: 0,
      round: 1,
      minReviews: 2,
      maxReviews: 5,
    }),
    undefined,
  );
  assert.equal(
    terminalSpecStage({
      reviewStatus: "clear",
      activeFindingCount: 0,
      disputedFindingCount: 1,
      round: 2,
      minReviews: 2,
      maxReviews: 5,
    }),
    "spec_clear_with_disputes",
  );
});

test("allowed edit paths separate spec edits from code edits", () => {
  const scope = enforceAllowedEditPaths(["Planning/spec.md", "docs/notes.md", "src/app.ts"], ["Planning/**", "docs/**", "**/*.md"]);
  assert.deepEqual(scope.allowed, ["Planning/spec.md", "docs/notes.md"]);
  assert.deepEqual(scope.outOfScope, ["src/app.ts"]);
});
