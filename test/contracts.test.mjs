import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseArgs } from "../dist/args.js";
import { DEFAULT_CONFIG, loadConfig } from "../dist/config.js";
import { parseClaudeJsonOutput } from "../dist/contracts/claude-output.js";
import { isValidReviewStatusForMode, makeStableKey, validateBridgeConfig, validateReviewResult } from "../dist/contracts/validators.js";
import { parseNameStatusZ } from "../dist/git/collect.js";
import { extractClaudeUsage } from "../dist/metadata.js";
import { assertSafeClaudeReviewArgs, buildClaudeReviewArgs } from "../dist/providers/claude-cli.js";
import { assertSafeCodexExecArgs, buildCodexExecArgs } from "../dist/providers/codex-cli.js";

test("stable key ignores line number and normalises title", () => {
  const first = makeStableKey("spec.md", "  Missing   adjudication path ");
  const second = makeStableKey("spec.md", "missing adjudication path");
  assert.equal(first, second);
});

test("review status validity is mode-specific", () => {
  assert.equal(isValidReviewStatusForMode("clear", "spec_review"), true);
  assert.equal(isValidReviewStatusForMode("clear_to_merge", "spec_review"), false);
  assert.equal(isValidReviewStatusForMode("clear_to_merge", "pr_review"), true);
  assert.equal(isValidReviewStatusForMode("clear", "pr_review"), false);
});

test("validates a clear spec review result", () => {
  const result = validateReviewResult(
    {
      schemaVersion: "bridge.review_result.v1",
      status: "clear",
      summary: "ok",
      findings: [],
      resolvedFindingIds: [],
      reRaisedFindingIds: [],
      acceptedRejectionIds: [],
      disputedFindingIds: [],
      testGaps: [],
    },
    "spec_review",
  );

  assert.equal(result.status, "clear");
});

test("parses fenced Claude result JSON", () => {
  const parsed = parseClaudeJsonOutput(
    JSON.stringify({
      type: "result",
      result:
        '```json\n{"schemaVersion":"bridge.review_result.v1","status":"clear","summary":"ok","findings":[],"resolvedFindingIds":[],"reRaisedFindingIds":[],"acceptedRejectionIds":[],"disputedFindingIds":[],"testGaps":[]}\n```',
    }),
  );
  const result = validateReviewResult(parsed, "spec_review");
  assert.equal(result.status, "clear");
});

test("parses fenced direct JSON", () => {
  const parsed = parseClaudeJsonOutput(
    '```json\n{"schemaVersion":"bridge.review_result.v1","status":"clear","summary":"ok","findings":[],"resolvedFindingIds":[],"reRaisedFindingIds":[],"acceptedRejectionIds":[],"disputedFindingIds":[],"testGaps":[]}\n```',
  );
  const result = validateReviewResult(parsed, "spec_review");
  assert.equal(result.status, "clear");
});

test("parses Claude envelope result with prose before JSON", () => {
  const parsed = parseClaudeJsonOutput(
    JSON.stringify({
      type: "result",
      result:
        'The fix is resolved.\n\n{"schemaVersion":"bridge.review_result.v1","status":"clear_to_merge","summary":"ok","findings":[],"resolvedFindingIds":["F1"],"reRaisedFindingIds":[],"acceptedRejectionIds":[],"disputedFindingIds":[],"testGaps":[]}',
    }),
  );
  const result = validateReviewResult(parsed, "pr_review");
  assert.equal(result.status, "clear_to_merge");
  assert.deepEqual(result.resolvedFindingIds, ["F1"]);
});

test("validator overwrites bogus model-supplied stable key", () => {
  const result = validateReviewResult(
    {
      schemaVersion: "bridge.review_result.v1",
      status: "findings",
      summary: "one finding",
      findings: [
        {
          id: "N1",
          stableKey: "model-made-this-up",
          severity: "medium",
          file: "spec.md",
          title: "Missing stable identity",
          evidence: "evidence",
          recommendation: "recommendation",
          requiresCodexFix: true,
          firstSeenRound: 1,
        },
      ],
      resolvedFindingIds: [],
      reRaisedFindingIds: [],
      acceptedRejectionIds: [],
      disputedFindingIds: [],
      testGaps: [],
    },
    "spec_review",
  );

  assert.equal(result.findings[0].stableKey, makeStableKey("spec.md", "Missing stable identity"));
});

test("rejects pr-only status in spec review", () => {
  assert.throws(() =>
    validateReviewResult(
      {
        schemaVersion: "bridge.review_result.v1",
        status: "clear_to_merge",
        summary: "bad",
        findings: [],
        resolvedFindingIds: [],
        reRaisedFindingIds: [],
        acceptedRejectionIds: [],
        disputedFindingIds: [],
        testGaps: [],
      },
      "spec_review",
    ),
  );
});

test("parses --flag=value form", () => {
  const parsed = parseArgs(["review", "--cwd=/tmp/example", "--dry-run"]);
  assert.equal(parsed.positional[0], "review");
  assert.equal(parsed.flags.get("cwd"), "/tmp/example");
  assert.equal(parsed.flags.get("dry-run"), true);
});

test("claude review args pin read-only and schema posture", () => {
  const args = buildClaudeReviewArgs({
    prompt: "review",
    schema: '{"type":"object"}',
    config: DEFAULT_CONFIG,
  });
  assertSafeClaudeReviewArgs(args);
  assert.deepEqual(args.slice(0, 8), [
    "-p",
    "review",
    "--output-format",
    "json",
    "--permission-mode",
    "dontAsk",
    "--allowedTools",
    "Read,Grep,Glob",
  ]);
  assert.equal(args.includes("--json-schema"), true);
  assert.equal(args[args.indexOf("--json-schema") + 1], '{"type":"object"}');
  assert.equal(args.includes("--effort"), true);
  assert.equal(args[args.indexOf("--effort") + 1], "high");
});

test("codex exec args pin sandbox and network posture", () => {
  const args = buildCodexExecArgs({
    cwd: "/tmp/repo",
    prompt: "fix",
    outputLastMessagePath: ".automation/final.md",
    config: DEFAULT_CONFIG,
  });
  assertSafeCodexExecArgs(args);
  assert.equal(args.includes("--sandbox"), true);
  assert.equal(args.includes("sandbox_workspace_write.network_access=false"), true);
  assert.equal(args.includes('model_reasoning_effort="high"'), true);
  assert.equal(args.includes("--ignore-user-config"), true);
});

test("git name-status parser keeps renamed target paths with spaces", () => {
  const files = parseNameStatusZ("R100\0old name.md\0new name.md\0M\0normal file.md\0");
  assert.deepEqual(files, [
    { path: "new name.md", status: "renamed" },
    { path: "normal file.md", status: "modified" },
  ]);
});

test("config validation rejects unsafe codex sandbox override", () => {
  assert.equal(validateBridgeConfig(DEFAULT_CONFIG).claude.reviewTimeoutMs, 1_200_000);
  assert.equal(validateBridgeConfig(DEFAULT_CONFIG).claude.effort, "high");
  assert.equal(validateBridgeConfig(DEFAULT_CONFIG).codex.effort, "high");
  assert.throws(() =>
    validateBridgeConfig({
      ...DEFAULT_CONFIG,
      codex: {
        ...DEFAULT_CONFIG.codex,
        sandbox: "danger-full-access",
      },
    }),
  );
  assert.throws(() =>
    validateBridgeConfig({
      ...DEFAULT_CONFIG,
      claude: {
        ...DEFAULT_CONFIG.claude,
        strictMcpConfig: false,
      },
    }),
    /strictMcpConfig must be true/,
  );
  assert.throws(() =>
    validateBridgeConfig({
      ...DEFAULT_CONFIG,
      claude: {
        ...DEFAULT_CONFIG.claude,
        effort: "ultra",
      },
    }),
  );
  assert.throws(() =>
    validateBridgeConfig({
      ...DEFAULT_CONFIG,
      codex: {
        ...DEFAULT_CONFIG.codex,
        effort: "max",
      },
    }),
  );
});

test("config validation rejects spec min reviews greater than max reviews", () => {
  assert.throws(
    () =>
      validateBridgeConfig({
        ...DEFAULT_CONFIG,
        loops: {
          ...DEFAULT_CONFIG.loops,
          spec: {
            ...DEFAULT_CONFIG.loops.spec,
            minReviews: 5,
            maxReviews: 2,
          },
        },
      }),
    /minReviews must be <= maxReviews/,
  );
});

test("loadConfig appends custom deny read patterns to defaults", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "bridge-config-merge-"));
  await writeFile(
    path.join(repo, "bridge.config.json"),
    JSON.stringify({
      redaction: {
        denyReadPatterns: ["custom/private/**", ".env"],
      },
    }),
    "utf8",
  );

  const { config } = await loadConfig(repo);
  assert.equal(config.redaction.denyReadPatterns.includes(".env"), true);
  assert.equal(config.redaction.denyReadPatterns.includes("**/*.pem"), true);
  assert.equal(config.redaction.denyReadPatterns.includes("custom/private/**"), true);
  assert.equal(config.redaction.denyReadPatterns.filter((pattern) => pattern === ".env").length, 1);
});

test("extracts claude cost and usage from raw envelope", () => {
  const usage = extractClaudeUsage(
    JSON.stringify({
      total_cost_usd: 0.0123,
      model: "claude-test",
      usage: { input_tokens: 1, output_tokens: 2 },
    }),
  );

  assert.equal(usage.totalCostUsd, 0.0123);
  assert.equal(usage.rawModel, "claude-test");
  assert.deepEqual(usage.usage, { input_tokens: 1, output_tokens: 2 });
});
