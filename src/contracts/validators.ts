import { createHash } from "node:crypto";
import type { BridgeConfig, Finding, ReviewMode, ReviewResult, ReviewStatus, Severity } from "./types.js";

const severities = new Set<Severity>(["critical", "high", "medium", "low"]);
const reviewStatuses = new Set<ReviewStatus>(["clear", "clear_to_merge", "findings", "blocked"]);

export function normaliseTitle(title: string): string {
  return title.toLowerCase().trim().replace(/\s+/g, " ");
}

export function makeStableKey(file: string | undefined, title: string): string {
  const input = `${file ?? ""}\u0000${normaliseTitle(title)}`;
  return createHash("sha256").update(input).digest("hex");
}

export function isValidReviewStatusForMode(status: ReviewStatus, mode: ReviewMode): boolean {
  if (mode === "pr_review") {
    return status === "clear_to_merge" || status === "findings" || status === "blocked";
  }
  return status === "clear" || status === "findings" || status === "blocked";
}

export function validateFinding(value: unknown): Finding {
  const finding = expectObject(value, "finding");
  const severity = expectString(finding.severity, "finding.severity");
  if (!severities.has(severity as Severity)) {
    throw new Error(`Invalid finding severity: ${severity}`);
  }

  const title = expectString(finding.title, "finding.title");
  const file = optionalString(finding.file, "finding.file");

  return {
    id: expectString(finding.id, "finding.id"),
    stableKey: makeStableKey(file, title),
    severity: severity as Severity,
    file,
    line: optionalNumber(finding.line, "finding.line"),
    title,
    evidence: expectString(finding.evidence, "finding.evidence"),
    recommendation: expectString(finding.recommendation, "finding.recommendation"),
    requiresCodexFix: expectBoolean(finding.requiresCodexFix, "finding.requiresCodexFix"),
    firstSeenRound: expectNumber(finding.firstSeenRound, "finding.firstSeenRound"),
  };
}

export function validateReviewResult(value: unknown, mode: ReviewMode): ReviewResult {
  const result = expectObject(value, "reviewResult");
  if (result.schemaVersion !== "bridge.review_result.v1") {
    throw new Error("Review result schemaVersion must be bridge.review_result.v1");
  }

  const status = expectString(result.status, "reviewResult.status");
  if (!reviewStatuses.has(status as ReviewStatus)) {
    throw new Error(`Invalid review status: ${status}`);
  }
  if (!isValidReviewStatusForMode(status as ReviewStatus, mode)) {
    throw new Error(`Review status ${status} is invalid for ${mode}`);
  }

  return {
    schemaVersion: "bridge.review_result.v1",
    status: status as ReviewStatus,
    summary: expectString(result.summary, "reviewResult.summary"),
    findings: expectArray(result.findings, "reviewResult.findings").map(validateFinding),
    resolvedFindingIds: expectStringArray(result.resolvedFindingIds, "reviewResult.resolvedFindingIds"),
    reRaisedFindingIds: expectStringArray(result.reRaisedFindingIds, "reviewResult.reRaisedFindingIds"),
    acceptedRejectionIds: expectStringArray(result.acceptedRejectionIds, "reviewResult.acceptedRejectionIds"),
    disputedFindingIds: expectStringArray(result.disputedFindingIds, "reviewResult.disputedFindingIds"),
    testGaps: expectStringArray(result.testGaps, "reviewResult.testGaps"),
    blockedReason: optionalString(result.blockedReason, "reviewResult.blockedReason"),
  };
}

export function validateBridgeConfig(value: unknown): BridgeConfig {
  const config = expectObject(value, "bridgeConfig");
  if (config.schemaVersion !== "bridge.config.v1") {
    throw new Error("Config schemaVersion must be bridge.config.v1");
  }
  expectString(config.artifactRoot, "config.artifactRoot");
  expectString(config.defaultBaseBranch, "config.defaultBaseBranch");
  const models = expectObject(config.models, "config.models");
  expectString(models.claudeReviewer, "config.models.claudeReviewer");
  expectString(models.codexImplementer, "config.models.codexImplementer");

  const loops = expectObject(config.loops, "config.loops");
  const specLoop = expectObject(loops.spec, "config.loops.spec");
  expectPositiveInteger(specLoop.minReviews, "config.loops.spec.minReviews");
  expectPositiveInteger(specLoop.maxReviews, "config.loops.spec.maxReviews");
  if (Number(specLoop.minReviews) > Number(specLoop.maxReviews)) {
    throw new Error("config.loops.spec.minReviews must be <= maxReviews");
  }
  expectSeverity(specLoop.newFindingSeverityThresholdAfterRound1, "config.loops.spec.newFindingSeverityThresholdAfterRound1");
  expectStringArray(specLoop.allowedEditPaths, "config.loops.spec.allowedEditPaths");
  expectBoolean(specLoop.autoRevertOutOfScopeEdits, "config.loops.spec.autoRevertOutOfScopeEdits");
  const prLoop = expectObject(loops.pr, "config.loops.pr");
  expectPositiveInteger(prLoop.maxReviews, "config.loops.pr.maxReviews");
  expectSeverity(prLoop.newFindingSeverityThresholdAfterRound1, "config.loops.pr.newFindingSeverityThresholdAfterRound1");
  expectPositiveInteger(prLoop.maxConsecutiveVerificationFailures, "config.loops.pr.maxConsecutiveVerificationFailures");

  const diff = expectObject(config.diff, "config.diff");
  expectPositiveInteger(diff.maxBytes, "config.diff.maxBytes");
  expectStringArray(diff.exclude, "config.diff.exclude");

  const redaction = expectObject(config.redaction, "config.redaction");
  expectStringArray(redaction.denyReadPatterns, "config.redaction.denyReadPatterns");

  const verification = expectObject(config.verification, "config.verification");
  expectArray(verification.commands, "config.verification.commands").forEach((command, index) => {
    const commandConfig = expectObject(command, `config.verification.commands[${index}]`);
    expectString(commandConfig.name, `config.verification.commands[${index}].name`);
    expectString(commandConfig.command, `config.verification.commands[${index}].command`);
    optionalPositiveInteger(commandConfig.timeoutMs, `config.verification.commands[${index}].timeoutMs`);
  });
  expectPositiveInteger(verification.ciWaitSeconds, "config.verification.ciWaitSeconds");

  const git = expectObject(config.git, "config.git");
  expectString(git.branchPrefix, "config.git.branchPrefix");
  expectBoolean(git.autoCommitImplementation, "config.git.autoCommitImplementation");
  expectBoolean(git.autoPush, "config.git.autoPush");
  expectBoolean(git.createDraftPr, "config.git.createDraftPr");
  expectString(git.reviewCommitMessage, "config.git.reviewCommitMessage");
  expectBoolean(git.postPrComments, "config.git.postPrComments");

  const claude = expectObject(config.claude, "config.claude");
  expectBoolean(claude.strictMcpConfig, "config.claude.strictMcpConfig");
  if (claude.strictMcpConfig !== true) {
    throw new Error("config.claude.strictMcpConfig must be true; the bridge always requires --strict-mcp-config to sandbox Claude review sessions");
  }
  const settingSources = expectStringArray(claude.settingSources, "config.claude.settingSources");
  if (settingSources.length !== 1 || settingSources[0] !== "project") {
    throw new Error("config.claude.settingSources must be [\"project\"]");
  }
  expectExactString(claude.sessionStrategy, "fresh", "config.claude.sessionStrategy");
  expectPositiveInteger(claude.reviewTimeoutMs, "config.claude.reviewTimeoutMs");
  const effort = expectString(claude.effort, "config.claude.effort");
  if (!["low", "medium", "high", "xhigh", "max"].includes(effort)) {
    throw new Error("config.claude.effort must be one of low, medium, high, xhigh, max");
  }

  const codex = expectObject(config.codex, "config.codex");
  expectExactString(codex.sandbox, "workspace-write", "config.codex.sandbox");
  expectExactString(codex.sessionStrategy, "fresh", "config.codex.sessionStrategy");
  const codexEffort = expectString(codex.effort, "config.codex.effort");
  if (!["low", "medium", "high"].includes(codexEffort)) {
    throw new Error("config.codex.effort must be one of low, medium, high");
  }
  expectBoolean(codex.networkAccess, "config.codex.networkAccess");
  const dependencyInstallPolicy = expectString(codex.dependencyInstallPolicy, "config.codex.dependencyInstallPolicy");
  if (!["bridge-preinstall", "manual", "allow-codex"].includes(dependencyInstallPolicy)) {
    throw new Error("config.codex.dependencyInstallPolicy is invalid");
  }
  expectBoolean(codex.neutralizeUserConfigWhereSupported, "config.codex.neutralizeUserConfigWhereSupported");
  return config as BridgeConfig;
}

function expectObject(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

function expectArray(value: unknown, name: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`${name} must be an array`);
  }
  return value;
}

function expectStringArray(value: unknown, name: string): string[] {
  return expectArray(value, name).map((item, index) => expectString(item, `${name}[${index}]`));
}

function expectString(value: unknown, name: string): string {
  if (typeof value !== "string") {
    throw new Error(`${name} must be a string`);
  }
  return value;
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return expectString(value, name);
}

function expectNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }
  return value;
}

function expectPositiveInteger(value: unknown, name: string): number {
  const number = expectNumber(value, name);
  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return number;
}

function optionalPositiveInteger(value: unknown, name: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  return expectPositiveInteger(value, name);
}

function optionalNumber(value: unknown, name: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  return expectNumber(value, name);
}

function expectBoolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`${name} must be a boolean`);
  }
  return value;
}

function expectSeverity(value: unknown, name: string): Severity {
  const severity = expectString(value, name);
  if (!severities.has(severity as Severity)) {
    throw new Error(`${name} must be one of critical, high, medium, low`);
  }
  return severity as Severity;
}

function expectExactString(value: unknown, expected: string, name: string): string {
  const actual = expectString(value, name);
  if (actual !== expected) {
    throw new Error(`${name} must be ${expected}`);
  }
  return actual;
}
